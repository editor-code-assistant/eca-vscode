import * as cp from 'child_process';
import * as extractZip from 'extract-zip';
import { https } from 'follow-redirects';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as vscode from 'vscode';
import * as rpc from 'vscode-jsonrpc/node';
import * as ecaApi from './ecaApi';
import * as s from './session';
import * as util from './util';

export enum EcaServerStatus {
    Stopped = 'Stopped',
    Starting = 'Starting',
    Running = 'Running',
    Failed = 'Failed',
}

function isClosable(status?: EcaServerStatus) {
    return status === EcaServerStatus.Starting ||
        status === EcaServerStatus.Running;
}

interface EcaServerArgs {
    serverPathFinder: EcaServerPathFinder,
    channel: vscode.OutputChannel,
    onStarted: (rpcConnection: rpc.MessageConnection) => void,
    onStatusChanged: (status: EcaServerStatus) => void;
}

class EcaServer {
    private _proc?: cp.ChildProcessWithoutNullStreams;
    private _connection?: rpc.MessageConnection;
    private _startCounter = 0;

    private _serverPathFinder: EcaServerPathFinder;
    private _channel: vscode.OutputChannel;
    private _status = EcaServerStatus.Stopped;
    private _onStarted: (rpcConnection: rpc.MessageConnection) => void;
    private _onStatusChanged: (status: EcaServerStatus) => void;

    // Optional log sink. Wired by extension.ts to the shared LogStore so
    // server stderr + lifecycle messages also show up in the webview's
    // Settings → Logs tab. We keep the existing OutputChannel writes
    // unchanged (users who prefer VS Code's native Output panel still
    // see everything) and mirror each line through `onLog` on top.
    onLog: (msg: string) => void = () => {};

    constructor({ serverPathFinder, channel, onStarted, onStatusChanged }: EcaServerArgs) {
        this._serverPathFinder = serverPathFinder;
        this._channel = channel;
        this._onStarted = onStarted;
        this._onStatusChanged = onStatusChanged;
    }

    private log(msg: string) {
        // Mirror every log line to both sinks so the Output panel and
        // the Logs tab stay in sync even if only one is open.
        this._channel.appendLine(msg);
        try { this.onLog(msg); } catch { /* subscriber must not poison producers */ }
    }

    get connection() {
        return this._connection!;
    };

    get status() {
        return this._status;
    }

    private changeStatus(newStatus: EcaServerStatus) {
        this._status = newStatus;
        this._onStatusChanged(newStatus);
    }

    async start() {
        if (this._status === EcaServerStatus.Starting ||
            this._status === EcaServerStatus.Running) {
            this.log(`[VSCODE] server already ${this._status}, ignoring start request`);
            return;
        }

        this.changeStatus(EcaServerStatus.Starting);
        // Identifies this start attempt so async continuations (download,
        // spawn, initialize) can bail out when a stop/restart superseded them
        // in the meantime, instead of spawning a zombie process.
        const startId = ++this._startCounter;

        // Shell env is a nice-to-have; a broken user shell must not prevent
        // the server from starting with the plain process env.
        const userShellEnv = await util.getUserShellEnv().catch((err) => {
            this.log(`[VSCODE] could not load user shell env (${err}), continuing with process env`);
            return {};
        });

        const config = vscode.workspace.getConfiguration('eca');
        const customServerArgsStr = config.get<string>('serverArgs');
        const customServerArgs = customServerArgsStr?.trim()
            ? customServerArgsStr.split(' ')
            : [];
        // The server watches this PID and exits once it disappears. Inside a
        // sandbox with its own PID namespace (docker, podman) the host PID is
        // invisible, so the server would exit right after starting; users
        // opt out via this setting, like `eca-send-process-id` in eca-emacs.
        const sendProcessId = config.get<boolean>('sendProcessId', true);

        let args = ['server', ...customServerArgs];

        this._serverPathFinder.find().then((serverPath) => {
            if (startId !== this._startCounter || this._status !== EcaServerStatus.Starting) {
                this.log('[VSCODE] server start superseded, not spawning');
                return;
            }

            this.log(`[VSCODE] spawning server: ${serverPath} with args: ${args.join(' ')}`);

            let session = s.getSession()!;
            const envAll = { ...process.env, ...userShellEnv };

            let proc: cp.ChildProcessWithoutNullStreams;
            if (process.platform === 'win32' && serverPath.endsWith('.bat')) {
                // The debug-cli .bat only works when run from its own dir.
                proc = cp.spawn('cmd.exe', ['/s', '/c', 'call', serverPath, ...args], {
                    cwd: path.dirname(serverPath),
                    env: envAll,
                });
            } else {
                // Start from the workspace, like other eca clients do, so a
                // custom `serverPath` wrapper script sees the project in
                // `$PWD` (e.g. the docker sandbox wrapper mounting `$PWD:$PWD`).
                const workspaceUri = session.workspaceFolders[0]?.uri;
                proc = cp.spawn(serverPath, args, {
                    cwd: workspaceUri ? vscode.Uri.parse(workspaceUri).fsPath : undefined,
                    env: envAll,
                });
            }
            this._proc = proc;

            proc.on('close', (code, signal) => {
                this.log(`[VSCODE] server process closed: code=${code} signal=${signal}`);
                // Only react if this is still the current process; a close
                // event from a previous (stopped/restarted) process must not
                // flip the status of the current one.
                if (this._proc !== proc) {
                    return;
                }
                if (this._status !== EcaServerStatus.Stopped &&
                    this._status !== EcaServerStatus.Failed) {
                    if (process.platform === 'darwin' && (signal === 'SIGKILL' || code === 137)) {
                        // macOS SIGKILLs binaries whose code signature fails
                        // validation (e.g. corrupted download). Drop the
                        // version cache so the next start re-downloads a fresh
                        // binary instead of reusing the broken one forever.
                        this.log('[VSCODE] server killed with SIGKILL, likely macOS code signature validation, invalidating downloaded server so the next start fetches a fresh one');
                        this._serverPathFinder.invalidateCache().catch((err) => {
                            this.log(`[VSCODE] could not invalidate downloaded server: ${err}`);
                        });
                    }
                    this.changeStatus(EcaServerStatus.Failed);
                }
            });

            proc.on('error', (err) => {
                this.log(`[VSCODE] server process error: ${err}`);
                if (this._proc === proc &&
                    this._status !== EcaServerStatus.Stopped &&
                    this._status !== EcaServerStatus.Failed) {
                    this.changeStatus(EcaServerStatus.Failed);
                }
            });

            proc.stderr.on('data', (data) => {
                // `data` arrives as chunks, which can split mid-line. We still
                // forward them as-is: the Logs tab and the OutputChannel both
                // tolerate partial lines, and collapsing into lines here would
                // buffer the very errors users most need to see in real time.
                this.log(data.toString());
            });
            this._connection = rpc.createMessageConnection(
                new rpc.StreamMessageReader(proc.stdout),
                new rpc.StreamMessageWriter(proc.stdin));

            this.connection.listen();

            // Fail loudly if the server never answers initialize (e.g. the
            // process died before jsonrpc noticed, or hung) instead of staying
            // on Starting forever with no way out.
            let initTimer: NodeJS.Timeout | undefined;
            const initTimeout = new Promise<never>((_, reject) => {
                initTimer = setTimeout(
                    () => reject(new Error('timed out after 60s waiting for the initialize response')),
                    60000);
            });

            Promise.race([
                this.connection.sendRequest(ecaApi.initialize, {
                    ...(sendProcessId ? { processId: process.pid } : {}),
                    clientInfo: {
                        name: 'VsCode',
                        version: 'XXX'
                    },
                    capabilities: {
                        codeAssistant: {
                            chat: true,
                            rewrite: true,
                            editor: { diagnostics: true, definition: true, references: true },
                            chatCapabilities: { askQuestion: true }
                        }
                    },
                    initializationOptions: {
                        // TODO custom setting chatAgent
                    },
                    workspaceFolders: session.workspaceFolders,
                }),
                initTimeout,
            ]).then((_) => {
                if (this._proc !== proc || this._status !== EcaServerStatus.Starting) {
                    return;
                }
                this.changeStatus(EcaServerStatus.Running);
                this.connection.sendNotification(ecaApi.initialized, {});
                this._onStarted(this.connection);
            }).catch((err) => {
                this.log(`[VSCODE] server initialize failed: ${err}`);
                if (this._proc === proc && this._status === EcaServerStatus.Starting) {
                    this.changeStatus(EcaServerStatus.Failed);
                    this.killProcess();
                }
            }).finally(() => {
                if (initTimer) {
                    clearTimeout(initTimer);
                }
            });
        }).catch((err) => {
            this.log(`[VSCODE] Fail to find eca server path: ${err}`);
            vscode.window.showErrorMessage(`ECA server failed to start: ${err}`);
            if (this._status !== EcaServerStatus.Stopped &&
                this._status !== EcaServerStatus.Failed) {
                this.changeStatus(EcaServerStatus.Failed);
            }
        }
        );
    }

    private killProcess() {
        const proc = this._proc;
        if (proc && proc.exitCode === null && proc.signalCode === null && !proc.killed) {
            try {
                proc.kill();
            } catch (err) {
                this.log(`[VSCODE] failed to kill server process: ${err}`);
            }
        }
    }

    async stop() {
        const connection = this._connection;
        try {
            if (isClosable(this._status) && connection) {
                // Ask for a graceful shutdown, but don't hang forever when the
                // process is dead or unresponsive: a request written to a dead
                // pipe never settles, which used to make this command a no-op
                // exactly when users most need it.
                const graceful = (async () => {
                    await connection.sendRequest(ecaApi.shutdown, {});
                    connection.sendNotification(ecaApi.exit, {});
                })();
                // Settled via the race below; without this a late rejection
                // (e.g. connection disposed) becomes an unhandled rejection.
                graceful.catch(() => { });
                await Promise.race([
                    graceful,
                    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
                ]);
            }
        } catch (err) {
            this.log(`[VSCODE] error on server shutdown request: ${err}`);
        } finally {
            try {
                connection?.dispose();
            } catch { /* may already be disposed */ }
            this._connection = undefined;
            this.killProcess();
            this._proc = undefined;
            this.changeStatus(EcaServerStatus.Stopped);
        }
    }

    async restart() {
        await this.stop();
        await this.start();
    }
}

const artifacts: { [key: string]: any } = {
    darwin: {
        x64: 'eca-native-macos-amd64.zip',
        arm64: 'eca-native-macos-aarch64.zip',
    },
    linux: {
        x64: 'eca-native-static-linux-amd64.zip',
        arm64: 'eca-native-linux-aarch64.zip',
    },
    win32: {
        x64: 'eca-native-windows-amd64.zip',
    },
};

const versionFileName = 'eca-version';
const versionsDirName = 'versions';
const stageDirPrefix = '.eca-stage-';
// Downloads and stage dirs older than this count as abandoned; younger ones
// may belong to a download still running in another window.
const staleDownloadMs = 60 * 60 * 1000;

// Compares two versions (e.g. `0.60.0`) segment by segment, numerically.
// Returns undefined when either is not made of numeric segments, so callers
// never act on (e.g. delete) something they can't order.
function compareVersions(a: string, b: string): number | undefined {
    const parse = (v: string) => {
        const segments = v.replace(/^v/, '').split('.');
        return segments.every((s) => /^\d+$/.test(s)) ? segments.map(Number) : undefined;
    };
    const x = parse(a);
    const y = parse(b);
    if (!x || !y) {
        return undefined;
    }
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const diff = (x[i] ?? 0) - (y[i] ?? 0);
        if (diff !== 0) {
            return Math.sign(diff);
        }
    }
    return 0;
}

// Whether one of the process command lines runs `p`: a directory (with a
// trailing separator, matching anything inside it) or a file. A file must be
// followed by whitespace or the end of the command line, so `<ext>/eca` doesn't
// match `<ext>/eca-version`. Matching more than needed only keeps a binary
// longer.
function commandsRun(commands: string[], p: string): boolean {
    const isDir = p.endsWith(path.sep);
    return commands.some((command) => {
        for (let i = command.indexOf(p); i !== -1; i = command.indexOf(p, i + 1)) {
            const next = command[i + p.length];
            if (isDir || next === undefined || /\s/.test(next)) {
                return true;
            }
        }
        return false;
    });
}

async function pathExists(p: string): Promise<boolean> {
    return fs.promises
        .stat(p)
        .then(() => true)
        .catch((err) => {
            if (err.code !== 'ENOENT') {
                throw err;
            }
            return false;
        });
}

// Each server version is installed in its own directory,
// `<ext>/versions/<version>/<eca|eca.exe|eca.jar>`, and `<ext>/eca-version`
// points to the current one. The extension dir is shared by every VS Code
// window and each window runs its own server, so installing a new version
// must never replace, move or delete a binary another window's server runs:
// on POSIX that server would keep running an unlinked file, which on macOS
// makes tccd deny it file access (eca-emacs#355). Old versions are deleted
// only once no process runs them.
class EcaServerPathFinder {

    constructor(
        private _context: vscode.ExtensionContext,
        private _channel: vscode.OutputChannel,
    ) {
    }

    private getArtifactName(
        platform: string = process.platform,
        arch: string = process.arch
    ): string {
        return artifacts[platform]?.[arch] ?? 'eca.jar';
    }

    private getServerBinaryName(
        platform: string = process.platform,
        arch: string = process.arch
    ): string {
        let name = this.getArtifactName(platform, arch);
        if (path.extname(name).toLowerCase() !== '.jar') {
            name = platform === 'win32' ? 'eca.exe' : 'eca';
        }
        return name;
    }

    // Where the server got installed before each version had its own
    // directory. Servers started back then may still run it.
    private getLegacyServerPath(): string {
        return path.join(this._context.extensionPath, this.getServerBinaryName());
    }

    private getVersionsDir(): string {
        return path.join(this._context.extensionPath, versionsDirName);
    }

    private getVersionDir(version: string): string {
        return path.join(this.getVersionsDir(), version);
    }

    private getServerPath(version: string): string {
        return path.join(this.getVersionDir(version), this.getServerBinaryName());
    }

    // The binary of the current version if installed, else the legacy one.
    private async getInstalledServerPath(currentVersion?: string): Promise<string | undefined> {
        if (currentVersion) {
            const serverPath = this.getServerPath(currentVersion);
            if (await pathExists(serverPath)) {
                return serverPath;
            }
        }
        const legacyPath = this.getLegacyServerPath();
        if (await pathExists(legacyPath)) {
            return legacyPath;
        }
        return undefined;
    }

    private downloadFile(url: string, destPath: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const request = https.get(url, (response) => {
                if (response.statusCode !== 200) {
                    response.resume(); // Consume response to free up memory
                    reject(new Error(`HTTP ${response.statusCode}: ${response.statusMessage}`));
                    return;
                }
                // pipeline only settles after the write stream fully flushed
                // and closed (or either side errored). Resolving earlier, e.g.
                // on the response 'end' event, can leave a truncated artifact
                // behind, which corrupts the macOS code signature and gets the
                // binary SIGKILLed on spawn.
                pipeline(response, fs.createWriteStream(destPath))
                    .then(() => resolve())
                    .catch(reject);
            });
            request.on('error', reject);
            // Inactivity timeout so a stalled connection fails loudly instead
            // of leaving the server status on Starting forever.
            request.setTimeout(60000, () => {
                request.destroy(new Error(`Download timed out: ${url}`));
            });
        });
    }

    private async fetchExpectedSha256(artifactUrl: string): Promise<string | undefined> {
        try {
            const content = await util.fetchFromUrl(`${artifactUrl}.sha256`);
            const sha256 = content.trim().split(/\s+/)[0]?.toLowerCase();
            if (sha256 && /^[0-9a-f]{64}$/.test(sha256)) {
                return sha256;
            }
            this._channel.appendLine(`Unexpected content in ${artifactUrl}.sha256, skipping integrity check`);
        } catch (e) {
            this._channel.appendLine(`Could not fetch ${artifactUrl}.sha256 (${e}), skipping integrity check`);
        }
        return undefined;
    }

    private async sha256sum(filePath: string): Promise<string> {
        const hash = crypto.createHash('sha256');
        await pipeline(fs.createReadStream(filePath), hash);
        return hash.digest('hex');
    }

    // Extraction can hang or silently truncate on rare setups: seen in the
    // wild on macOS aarch64, where the trailing ~13KB of the binary (the
    // Mach-O code signature, which sits at the end of the file) never got
    // written even though the zip on disk was checksum-verified, so the
    // kernel SIGKILLed the binary on spawn. Extract into a staging dir,
    // enforce a timeout, and record the sizes the zip declares per entry so
    // the result can be verified before install.
    private async extractToStage(zipPath: string, stageDir: string, entrySizes: Map<string, number>): Promise<void> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('zip extraction timed out after 120s')), 120000);
        });
        try {
            await Promise.race([
                extractZip.default(zipPath, {
                    dir: stageDir,
                    onEntry: (entry) => {
                        if (!entry.fileName.endsWith('/')) {
                            entrySizes.set(entry.fileName, entry.uncompressedSize);
                        }
                    },
                }),
                timeout,
            ]);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
    }

    private async extractedBinaryOk(binaryPath: string, expectedSize?: number): Promise<boolean> {
        try {
            const stat = await fs.promises.stat(binaryPath);
            if (expectedSize !== undefined && stat.size !== expectedSize) {
                this._channel.appendLine(`Extracted ${path.basename(binaryPath)} has ${stat.size} bytes but the zip declares ${expectedSize} bytes`);
                return false;
            }
            return stat.size > 0;
        } catch {
            return false;
        }
    }

    private systemUnzip(zipPath: string, destDir: string): Promise<void> {
        return new Promise((resolve, reject) => {
            cp.execFile('unzip', ['-o', '-q', zipPath, '-d', destDir], { timeout: 120000 }, (err) => {
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            });
        });
    }

    // Extracts the server binary of the downloaded zip into `extractDir`,
    // verifies it and returns its path.
    private async extractServerBinary(zipPath: string, extractDir: string, binaryName: string): Promise<string> {
        const stagedBinary = path.join(extractDir, binaryName);
        const entrySizes = new Map<string, number>();
        const canFallback = process.platform !== 'win32';
        let usedFallback = false;
        try {
            await this.extractToStage(zipPath, extractDir, entrySizes);
        } catch (err) {
            if (!canFallback) {
                throw err;
            }
            this._channel.appendLine(`Extraction failed (${err}), retrying with system unzip...`);
            await this.systemUnzip(zipPath, extractDir);
            usedFallback = true;
        }
        let ok = await this.extractedBinaryOk(stagedBinary, entrySizes.get(binaryName));
        if (!ok && canFallback && !usedFallback) {
            this._channel.appendLine('Extracted binary looks corrupted, retrying with system unzip...');
            await fs.promises.rm(stagedBinary, { force: true });
            await this.systemUnzip(zipPath, extractDir);
            ok = await this.extractedBinaryOk(stagedBinary, entrySizes.get(binaryName));
        }
        if (!ok) {
            throw new Error(`Extracted ${binaryName} is corrupted or missing (does not match the size declared by the zip)`);
        }
        if (path.extname(binaryName) === '') {
            await fs.promises.chmod(stagedBinary, 0o775);
        }
        return stagedBinary;
    }

    // Puts the verified staged binary at the versioned `serverPath` in one
    // atomic step that never replaces an existing file: nothing can observe a
    // partially written binary, and a binary installed already (e.g. by
    // another window, whose server may run it) is kept as is.
    private async installServerBinary(stagedBinary: string, serverPath: string): Promise<void> {
        await fs.promises.mkdir(path.dirname(serverPath), { recursive: true });
        try {
            // Fails with EEXIST instead of replacing the target.
            await fs.promises.link(stagedBinary, serverPath);
        } catch (err: any) {
            if (err?.code !== 'EEXIST' && !(await pathExists(serverPath))) {
                // Hard links unsupported here (e.g. some file systems).
                await fs.promises.rename(stagedBinary, serverPath);
            } else {
                this._channel.appendLine(`ECA server binary already installed at ${serverPath}, keeping it`);
                return;
            }
        }
        this._channel.appendLine(`ECA server binary installed at ${serverPath}`);
    }

    // Deletes what downloads left behind over an hour ago: their stage dirs,
    // and the zip downloaded into the extension dir before each download had
    // its own stage dir. Recent ones may belong to a download still running
    // in another window.
    private async cleanupStaleDownloads(extensionPath: string): Promise<void> {
        const artifactName = this.getArtifactName();
        let entries: string[];
        try {
            entries = await fs.promises.readdir(extensionPath);
        } catch {
            return;
        }
        for (const entry of entries) {
            if (!entry.startsWith(stageDirPrefix) &&
                !(entry === artifactName && path.extname(entry) === '.zip')) {
                continue;
            }
            const entryPath = path.join(extensionPath, entry);
            try {
                const stat = await fs.promises.stat(entryPath);
                if (Date.now() - stat.mtimeMs > staleDownloadMs) {
                    await fs.promises.rm(entryPath, { recursive: true, force: true });
                }
            } catch { /* best-effort */ }
        }
    }

    private async downloadAndVerify(url: string, downloadPath: string): Promise<void> {
        await this.downloadFile(url, downloadPath);
        this._channel.appendLine(`ECA artifact downloaded to ${downloadPath}`);

        const expectedSha256 = await this.fetchExpectedSha256(url);
        if (!expectedSha256) {
            return;
        }
        const actualSha256 = await this.sha256sum(downloadPath);
        if (actualSha256 !== expectedSha256) {
            await fs.promises.rm(downloadPath, { force: true });
            throw new Error(`Checksum mismatch (expected ${expectedSha256}, got ${actualSha256}), download is corrupted`);
        }
        this._channel.appendLine(`Checksum OK (sha256 ${actualSha256})`);
    }

    // Downloads and installs `version` in its own directory, returning the
    // path of its binary.
    private async downloadLatestServer(version: string): Promise<string> {
        const extensionPath = this._context.extensionPath;
        const artifactName = this.getArtifactName();
        const url = `https://github.com/editor-code-assistant/eca/releases/download/${version}/${artifactName}`;
        const serverPath = this.getServerPath(version);

        await this.cleanupStaleDownloads(extensionPath);

        let stageDir: string | undefined;
        try {
            // Download and extract in a dir of our own, so that windows
            // downloading at the same time don't clobber each other's files.
            // Inside the extension dir, so the binary can then be linked or
            // renamed into place (same file system).
            stageDir = await fs.promises.mkdtemp(
                path.join(extensionPath, `${stageDirPrefix}${process.pid}-${Date.now()}-`));
            const downloadPath = path.join(stageDir, artifactName);

            this._channel.appendLine(`Downloading eca from ${url} to ${downloadPath}`);

            try {
                await this.downloadAndVerify(url, downloadPath);
            } catch (e) {
                this._channel.appendLine(`Download failed (${e}), retrying once...`);
                await fs.promises.rm(downloadPath, { force: true });
                await this.downloadAndVerify(url, downloadPath);
            }

            let stagedBinary = downloadPath;
            if (path.extname(downloadPath) === '.zip') {
                // Staged extraction + verification before install.
                stagedBinary = await this.extractServerBinary(
                    downloadPath, path.join(stageDir, 'extract'), path.basename(serverPath));
            } else if (path.extname(serverPath) === '') {
                // Non-zip artifact: the downloaded file is the server itself.
                await fs.promises.chmod(stagedBinary, 0o775);
            }
            await this.installServerBinary(stagedBinary, serverPath);
            // Point to the version only after download, verification and
            // install all succeeded, otherwise a broken attempt would be
            // reused forever instead of re-downloaded on the next start.
            await this.writeVersionFile(version);
            return serverPath;
        } catch (e) {
            throw new Error(`Error downloading eca from ${url}: ${e}`);
        } finally {
            if (stageDir) {
                await fs.promises.rm(stageDir, { recursive: true, force: true }).catch(() => { });
            }
        }
    }

    // Command lines of the running processes, or undefined when they can't
    // be listed. Not on Windows, which refuses to delete a running binary
    // anyway.
    private runningCommands(): Promise<string[] | undefined> {
        return new Promise((resolve) => {
            // `-ww`: never truncate the command lines (e.g. to `$COLUMNS`).
            cp.execFile('ps', ['-A', '-ww', '-o', 'args='],
                { timeout: 5000, maxBuffer: 64 * 1024 * 1024 },
                (err, stdout) => {
                    if (err) {
                        this._channel.appendLine(`Could not list running processes (${err})`);
                        resolve(undefined);
                    } else {
                        resolve(stdout.split('\n').filter((line) => line.trim() !== ''));
                    }
                });
        });
    }

    // Deletes `target` (a version dir or the legacy binary) unless a process
    // runs it. `commands` undefined means unknown, so nothing gets deleted.
    private async deleteUnlessRunning(target: string, isDir: boolean, commands?: string[]): Promise<void> {
        if (process.platform === 'win32') {
            // Windows refuses to delete a running binary.
            await fs.promises.rm(target, { recursive: true, force: true }).catch(() => { });
            return;
        }
        if (!commands || commandsRun(commands, isDir ? target + path.sep : target)) {
            return;
        }
        await fs.promises.rm(target, { recursive: true, force: true });
        this._channel.appendLine(`Deleted unused eca server ${target}`);
    }

    // Deletes the installed versions older than the current one, and the
    // legacy binary, those no process runs. Never the newer versions: another
    // window may be installing them. Never anything while the current
    // version's binary is missing.
    private async pruneOldServers(): Promise<void> {
        const current = await this.readVersionFile();
        if (!current || !(await pathExists(this.getServerPath(current)))) {
            return;
        }
        const versionsDir = this.getVersionsDir();
        const oldDirs: string[] = [];
        for (const entry of await fs.promises.readdir(versionsDir, { withFileTypes: true })) {
            const older = (compareVersions(entry.name, current) ?? 0) < 0;
            if (entry.isDirectory() && older) {
                oldDirs.push(path.join(versionsDir, entry.name));
            }
        }
        const legacyPath = this.getLegacyServerPath();
        const legacyExists = await pathExists(legacyPath);
        if (oldDirs.length === 0 && !legacyExists) {
            return;
        }
        // Listing processes is only worth it when there's something to delete.
        const commands = process.platform === 'win32' ? undefined : await this.runningCommands();
        for (const dir of oldDirs) {
            await this.deleteUnlessRunning(dir, true, commands);
        }
        if (legacyExists) {
            await this.deleteUnlessRunning(legacyPath, false, commands);
        }
    }

    // Prunes in the background: it must never fail nor delay a server start.
    private schedulePruneOldServers() {
        this.pruneOldServers().catch((e) => {
            this._channel.appendLine(`Could not delete old eca servers: ${e}`);
        });
    }

    private async getLatestVersion(): Promise<string> {
        try {
            const releasesJSON = await util.fetchFromUrl(
                'https://api.github.com/repos/editor-code-assistant/eca/releases'
            );
            const releases = JSON.parse(releasesJSON);
            return releases[0].tag_name;
        } catch (err) {
            console.error('Could not fetch latest server version', err);
            return '';
        }
    }

    private getVersionFilePath(): string {
        return path.join(this._context.extensionPath, versionFileName);
    }

    private async readVersionFile(): Promise<string | undefined> {
        const filePath = this.getVersionFilePath();
        try {
            const version = (await fs.promises.readFile(filePath, 'utf8')).trim();
            return version === '' ? undefined : version;
        } catch (e) {
            console.error('Could not read eca version file.', e);
        }
    }

    private async writeVersionFile(version: string) {
        const filePath = this.getVersionFilePath();
        // Write + rename, so other windows never read a partial version.
        const tempPath = `${filePath}.${process.pid}-${Date.now()}.tmp`;
        try {
            await fs.promises.writeFile(tempPath, version);
            await fs.promises.rename(tempPath, filePath);
        } catch (e) {
            console.error('Could not write eca version file.', e);
            await fs.promises.rm(tempPath, { force: true }).catch(() => { });
        }
    }

    // Drops the version marker so the next find() re-downloads the server,
    // and deletes the current binary unless another process runs it. Used
    // when the downloaded binary proves unusable at runtime (e.g. SIGKILLed
    // by macOS for a broken code signature). Never rejects.
    async invalidateCache(): Promise<void> {
        try {
            const current = await this.readVersionFile();
            await fs.promises.rm(this.getVersionFilePath(), { force: true });
            if (current && await pathExists(this.getServerPath(current))) {
                const commands = process.platform === 'win32' ? undefined : await this.runningCommands();
                await this.deleteUnlessRunning(this.getVersionDir(current), true, commands);
            } else if (await pathExists(this.getLegacyServerPath())) {
                const commands = process.platform === 'win32' ? undefined : await this.runningCommands();
                await this.deleteUnlessRunning(this.getLegacyServerPath(), false, commands);
            }
        } catch (e) {
            console.error('Could not invalidate eca server cache.', e);
            this._channel.appendLine(`Could not invalidate eca server cache: ${e}`);
        }
    }

    async find() {
        const config = vscode.workspace.getConfiguration('eca');
        const customServerPath = config.get<string>('serverPath');
        if (customServerPath?.trim() !== "") {
            return customServerPath!;
        }

        const latestVersion = await this.getLatestVersion();
        const currentVersion = await this.readVersionFile();
        const installedPath = await this.getInstalledServerPath(currentVersion);

        if (latestVersion === '' && !installedPath) {
            throw new Error('Could not fetch latest version of eca. Please check your internet connection and try again. You can also download eca manually and set the path in the vscode settings.');
        }

        let serverPath = installedPath;
        if (!installedPath || (latestVersion !== '' && currentVersion !== latestVersion)) {
            try {
                serverPath = await this.downloadLatestServer(latestVersion);
            } catch (e) {
                if (!installedPath) {
                    throw e;
                }
                // E.g. GitHub down mid-download: start what's installed.
                this._channel.appendLine(`Could not update eca server to ${latestVersion} (${e}), using installed ${installedPath}`);
            }
        }

        this.schedulePruneOldServers();
        return serverPath!;
    }

}

export { EcaServer, EcaServerPathFinder };
