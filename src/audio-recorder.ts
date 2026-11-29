// Records the microphone for voice dictation. VS Code webviews can't use the
// microphone (getUserMedia is blocked by the webview's permissions policy), so
// the extension records with an external program: ffmpeg, else sox's `rec`,
// else `arecord`, or the user's own command. Ported from eca-emacs's
// eca-chat-dictation.el.
//
// This module must not import `vscode`, so it can be bundled and checked
// standalone with node.

import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type Env = { [key: string]: string | undefined };

export interface RecorderOptions {
    /**
     * A command line recording 16 kHz mono 16-bit PCM WAV into the `${file}`
     * placeholder and stopping on SIGINT (or on "q" on stdin for ffmpeg).
     * Empty or undefined finds a recorder.
     */
    recordCommand?: string;
    /**
     * ffmpeg's input arguments, e.g. `-f pulse -i default`. Empty or
     * undefined picks the default microphone of the OS.
     */
    ffmpegInput?: string;
    /** The env to find programs in (its PATH) and to run them with. */
    env?: Env;
}

export interface RecorderCommand {
    program: string;
    args: string[];
    /** How to end the recording gracefully, finalizing the WAV. */
    stop: 'quit' | 'interrupt';
}

export interface RecordingResult {
    /** The WAV, base64-encoded. */
    audio: string;
    mimeType: 'audio/wav';
    bytes: number;
    durationMs: number;
}

/** The longest recording; the webview caps dictations at 5 minutes. */
export const MAX_RECORDING_SECONDS = 360;
/** How long a recorder must keep running for its start to count. */
const START_GRACE_MS = 500;
/** How long a recorder gets to finalize its file before being killed. */
const STOP_GRACE_MS = 3000;
/** A WAV of at most this many bytes has no audio (emacs uses the same). */
const MIN_AUDIO_BYTES = 1024;

export const NO_RECORDER_MESSAGE =
    'No audio recorder found: install ffmpeg, sox or arecord, or set eca.dictation.recordCommand.';

// ---------------------------------------------------------------------------
// Finding programs

function envPath(env: Env): string {
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
    return (key && env[key]) || '';
}

function isExecutableFile(file: string): boolean {
    try {
        if (!fs.statSync(file).isFile()) { return false; }
        if (process.platform !== 'win32') { fs.accessSync(file, fs.constants.X_OK); }
        return true;
    } catch {
        return false;
    }
}

/** The absolute path of the program `name` in env's PATH, or undefined. */
export function findExecutable(name: string, env: Env = process.env): string | undefined {
    if (name.includes('/') || (process.platform === 'win32' && name.includes('\\'))) {
        return isExecutableFile(name) ? path.resolve(name) : undefined;
    }
    const exts = process.platform === 'win32' && !path.extname(name)
        ? (env.PATHEXT || env.Pathext || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
        : [''];
    for (const dir of envPath(env).split(path.delimiter)) {
        if (!dir) { continue; }
        for (const ext of exts) {
            const candidate = path.join(dir, name + ext);
            if (isExecutableFile(candidate)) { return candidate; }
        }
    }
    return undefined;
}

/**
 * Splits a command line into words. Double or single quotes group words with
 * spaces; there's no backslash escaping, so Windows paths work as typed.
 */
export function splitCommandLine(line: string): string[] {
    const words: string[] = [];
    let word = '';
    let inWord = false;
    let quote: string | undefined;
    for (const ch of line) {
        if (quote) {
            if (ch === quote) { quote = undefined; } else { word += ch; }
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            inWord = true;
        } else if (/\s/.test(ch)) {
            if (inWord) { words.push(word); word = ''; inWord = false; }
        } else {
            word += ch;
            inWord = true;
        }
    }
    if (inWord) { words.push(word); }
    return words;
}

function run(program: string, args: string[], env: Env): Promise<string> {
    return new Promise((resolve) => {
        cp.execFile(program, args, { env, timeout: 10000, windowsHide: true, encoding: 'utf8' },
            (_err, stdout, stderr) => resolve(`${stdout ?? ''}\n${stderr ?? ''}`));
    });
}

// ---------------------------------------------------------------------------
// ffmpeg's input

const ffmpegDevicesCache = new Map<string, Promise<string[]>>();

/** The input devices ffmpeg has, e.g. ["alsa", "pulse"], found once. */
export function ffmpegDevices(ffmpeg: string, env: Env): Promise<string[]> {
    let devices = ffmpegDevicesCache.get(ffmpeg);
    if (!devices) {
        devices = run(ffmpeg, ['-hide_banner', '-devices'], env).then((out) => {
            const found: string[] = [];
            for (const m of out.matchAll(/^ *DE? +([\w,]+) /gm)) {
                found.push(...m[1].split(','));
            }
            return found;
        });
        ffmpegDevicesCache.set(ffmpeg, devices);
    }
    return devices;
}

/** The first audio device ffmpeg lists on Windows, or undefined. */
async function dshowDevice(ffmpeg: string, env: Env): Promise<string | undefined> {
    const out = await run(ffmpeg, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], env);
    const audio = /"([^"]+)" \(audio\)/.exec(out);
    if (audio) { return audio[1]; }
    const section = out.indexOf('DirectShow audio devices');
    if (section >= 0) {
        const quoted = /"([^"]+)"/.exec(out.slice(section));
        if (quoted) { return quoted[1]; }
    }
    return undefined;
}

/** ffmpeg's input arguments for the default microphone. */
export async function ffmpegInput(ffmpeg: string, opts: RecorderOptions): Promise<string[]> {
    if (opts.ffmpegInput?.trim()) {
        return splitCommandLine(opts.ffmpegInput);
    }
    const env = opts.env ?? process.env;
    switch (process.platform) {
        case 'darwin':
            return ['-f', 'avfoundation', '-i', ':default'];
        case 'win32': {
            const device = await dshowDevice(ffmpeg, env);
            if (!device) {
                throw new Error('Found no microphone for ffmpeg: set eca.dictation.ffmpegInput, e.g. to -f dshow -i "audio=Your Microphone".');
            }
            return ['-f', 'dshow', '-i', `audio=${device}`];
        }
        default: {
            const hasPulse = (await ffmpegDevices(ffmpeg, env)).includes('pulse')
                && ['pactl', 'pulseaudio', 'pipewire-pulse'].some((p) => findExecutable(p, env));
            return hasPulse ? ['-f', 'pulse', '-i', 'default'] : ['-f', 'alsa', '-i', 'default'];
        }
    }
}

function stopMethod(program: string): 'quit' | 'interrupt' {
    const base = path.basename(program).toLowerCase();
    return base === 'ffmpeg' || base === 'ffmpeg.exe' ? 'quit' : 'interrupt';
}

/** The command recording the microphone into the WAV `file`. */
export async function recorderCommand(file: string, opts: RecorderOptions = {}): Promise<RecorderCommand> {
    const env = opts.env ?? process.env;
    if (opts.recordCommand?.trim()) {
        const words = splitCommandLine(opts.recordCommand).map((w) => w.split('${file}').join(file));
        if (words.length === 0) { throw new Error('eca.dictation.recordCommand is empty.'); }
        const program = findExecutable(words[0], env) ?? words[0];
        return { program, args: words.slice(1), stop: stopMethod(words[0]) };
    }
    const seconds = String(MAX_RECORDING_SECONDS);
    const ffmpeg = findExecutable('ffmpeg', env);
    if (ffmpeg) {
        const input = await ffmpegInput(ffmpeg, opts);
        return {
            program: ffmpeg,
            args: ['-hide_banner', '-loglevel', 'error', '-nostats', ...input, '-t', seconds,
                '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-y', file],
            stop: 'quit',
        };
    }
    const rec = process.platform !== 'win32' ? findExecutable('rec', env) : undefined;
    if (rec) {
        return { program: rec, args: ['-q', '-c', '1', '-r', '16000', '-b', '16', file, 'trim', '0', seconds], stop: 'interrupt' };
    }
    const arecord = findExecutable('arecord', env);
    if (arecord) {
        return {
            program: arecord,
            args: ['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'wav', '-d', seconds, file],
            stop: 'interrupt',
        };
    }
    throw new Error(NO_RECORDER_MESSAGE);
}

// ---------------------------------------------------------------------------
// WAV

/**
 * Fixes the RIFF and data chunk sizes of a WAV whose recorder didn't
 * finalize them (e.g. killed, or streaming with unknown sizes). Returns the
 * number of audio data bytes, or undefined when it isn't a RIFF/WAVE file.
 */
export function fixWavHeader(buf: Buffer): number | undefined {
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
        return undefined;
    }
    let offset = 12;
    while (offset + 8 <= buf.length) {
        const id = buf.toString('ascii', offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        if (id === 'data') {
            const available = buf.length - offset - 8;
            const dataSize = size === 0 || size === 0xffffffff || size > available ? available : size;
            buf.writeUInt32LE(dataSize, offset + 4);
            buf.writeUInt32LE(Math.min(buf.length - 8, 0xffffffff), 4);
            return dataSize;
        }
        offset += 8 + size + (size % 2);
    }
    return undefined;
}

/** A WAV's duration from its fmt chunk's byte rate, or undefined. */
function wavDurationMs(buf: Buffer, dataBytes: number): number | undefined {
    const fmt = buf.indexOf('fmt ', 12, 'ascii');
    if (fmt < 0 || fmt + 20 > buf.length) { return undefined; }
    const byteRate = buf.readUInt32LE(fmt + 16);
    return byteRate > 0 ? Math.round((dataBytes / byteRate) * 1000) : undefined;
}

// ---------------------------------------------------------------------------
// Recording

function lastLine(text: string): string | undefined {
    return text.split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean).pop();
}

function sentence(text: string): string {
    return /[.!?]$/.test(text) ? text : `${text}.`;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function deleteFile(file: string) {
    try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
}

interface Exit { code: number | null; signal: NodeJS.Signals | null; error?: Error }

class Recording {
    readonly exited: Promise<Exit>;
    exit?: Exit;
    private stderr = '';
    private maxTimer?: NodeJS.Timeout;
    readonly startedAt = Date.now();
    readonly name: string;

    constructor(
        readonly command: RecorderCommand,
        readonly file: string,
        readonly proc: cp.ChildProcess,
        onMaxDuration: () => void,
    ) {
        this.name = path.basename(command.program);
        proc.stderr?.setEncoding('utf8');
        proc.stderr?.on('data', (chunk: string) => {
            this.stderr = (this.stderr + chunk).slice(-4096);
        });
        // A recorder that exited closes its stdin: don't crash on EPIPE.
        proc.stdin?.on('error', () => { /* ignored */ });
        this.exited = new Promise<Exit>((resolve) => {
            proc.once('error', (error) => { this.exit ??= { code: null, signal: null, error }; resolve(this.exit); });
            proc.once('exit', (code, signal) => { this.exit ??= { code, signal }; resolve(this.exit); });
        });
        // Safety net when the webview never stops the recording (its cap is
        // 5 minutes): discard it shortly after the recorder's own limit.
        this.maxTimer = setTimeout(onMaxDuration, (MAX_RECORDING_SECONDS + 10) * 1000);
        void this.exited.then(() => clearTimeout(this.maxTimer));
    }

    get running(): boolean { return !this.exit; }

    /** Why the recorder failed, as a sentence. */
    failure(): string {
        const exit = this.exit;
        if (exit?.error) {
            const code = (exit.error as NodeJS.ErrnoException).code;
            return code === 'ENOENT'
                ? `The recorder ${this.command.program} was not found.`
                : sentence(`Could not start the recorder ${this.name}: ${exit.error.message}`);
        }
        const line = lastLine(this.stderr);
        if (line) { return sentence(`The recorder ${this.name} failed: ${line}`); }
        return `The recorder ${this.name} exited ${exit?.signal ? `on ${exit.signal}` : `with code ${exit?.code}`}.`;
    }

    stderrLastLine(): string | undefined { return lastLine(this.stderr); }

    /** Ends the recording gracefully so the WAV is finalized; kills it if it won't. */
    async end(): Promise<void> {
        if (this.running) {
            if (this.command.stop === 'quit') {
                this.proc.stdin?.write('q');
            } else {
                this.proc.kill('SIGINT');
            }
            await Promise.race([this.exited, sleep(STOP_GRACE_MS)]);
        }
        await this.kill();
    }

    async kill(): Promise<void> {
        if (this.running) {
            this.proc.kill('SIGKILL');
            await Promise.race([this.exited, sleep(2000)]);
        }
        clearTimeout(this.maxTimer);
    }

    killNow() {
        clearTimeout(this.maxTimer);
        if (this.running) {
            try { this.proc.kill('SIGKILL'); } catch { /* already gone */ }
        }
        deleteFile(this.file);
    }
}

/** Records one dictation at a time. */
export class AudioRecorder {
    private current?: Recording;
    /** Bumped by cancel/start/dispose, so a superseded start gives up. */
    private generation = 0;

    /** `log` is never given the audio or transcripts: sizes and durations only. */
    constructor(private readonly log: (message: string) => void = () => {}) {}

    get recording(): boolean { return !!this.current; }

    /** Starts recording, discarding a running recording first. */
    async start(opts: RecorderOptions = {}): Promise<void> {
        await this.cancel();
        const generation = this.generation;
        const env = opts.env ?? process.env;
        const file = path.join(os.tmpdir(), `eca-dictation-${process.pid}-${crypto.randomBytes(6).toString('hex')}.wav`);
        const command = await recorderCommand(file, { ...opts, env });
        if (generation !== this.generation) {
            throw new Error('The recording was cancelled.');
        }
        this.log(`[VSCODE] dictation: recording with ${command.program}`);
        const proc = cp.spawn(command.program, command.args, {
            env,
            cwd: os.tmpdir(),
            stdio: ['pipe', 'ignore', 'pipe'],
            windowsHide: true,
        });
        const recording: Recording = new Recording(command, file, proc, () => {
            if (this.current === recording) {
                this.log(`[VSCODE] dictation: discarding a recording that ran past ${MAX_RECORDING_SECONDS}s`);
                void this.cancel();
            }
        });
        this.current = recording;
        // A recorder that can't open the microphone exits right away.
        await Promise.race([recording.exited, sleep(START_GRACE_MS)]);
        if (this.current !== recording) {
            recording.killNow();
            throw new Error('The recording was cancelled.');
        }
        if (!recording.running) {
            this.current = undefined;
            deleteFile(file);
            throw new Error(recording.failure());
        }
    }

    /** Stops the recording and returns its WAV. */
    async stop(): Promise<RecordingResult> {
        const recording = this.current;
        if (!recording) {
            throw new Error('Nothing is being recorded.');
        }
        try {
            const stoppedEarly = !recording.running;
            await recording.end();
            let buf: Buffer | undefined;
            try { buf = fs.readFileSync(recording.file); } catch { buf = undefined; }
            const dataBytes = buf ? fixWavHeader(buf) : undefined;
            if (!buf || buf.length <= MIN_AUDIO_BYTES || dataBytes === undefined || dataBytes === 0) {
                // A recorder that exited on its own and said why failed.
                const why = stoppedEarly && recording.stderrLastLine() ? recording.failure() : undefined;
                this.log(`[VSCODE] dictation: nothing recorded (${buf?.length ?? 0} bytes)`);
                throw new Error(why ?? 'Nothing was recorded.');
            }
            const durationMs = wavDurationMs(buf, dataBytes) ?? Date.now() - recording.startedAt;
            this.log(`[VSCODE] dictation: recorded ${buf.length} bytes, ${(durationMs / 1000).toFixed(1)}s`);
            return { audio: buf.toString('base64'), mimeType: 'audio/wav', bytes: buf.length, durationMs };
        } finally {
            if (this.current === recording) { this.current = undefined; }
            deleteFile(recording.file);
        }
    }

    /** Stops and discards the recording, if any. */
    async cancel(): Promise<void> {
        this.generation++;
        const recording = this.current;
        this.current = undefined;
        if (recording) {
            await recording.kill();
            deleteFile(recording.file);
            this.log('[VSCODE] dictation: recording discarded');
        }
    }

    /** Discards the recording right away, e.g. when the extension deactivates. */
    dispose() {
        this.generation++;
        this.current?.killNow();
        this.current = undefined;
    }
}
