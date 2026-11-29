import * as vscode from 'vscode';
import * as ecaApi from './ecaApi';
import * as editorActions from './editor-actions';
import { getLogStore } from './log-store';
import * as protocol from './protocol';
import { EcaServerStatus } from './server';
import * as s from './session';
import * as util from './util';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { AudioRecorder } from './audio-recorder';

// Messages the extension answers on its own. Everything else is forwarded to
// the server and only makes sense while it is running.
function isEditorOnlyMessage(type: string): boolean {
    return type === 'webview/ready'
        || type === 'chat/answerQuestion'
        || type.startsWith('editor/')
        || type.startsWith('logs/');
}

// Request/response messages whose webview callers handle an `error` envelope
// (see their try/catch blocks in resolveWebviewView). Other requests are just
// dropped and left to the webview-side timeout, as their callers don't.
const errorEnvelopeMessages = new Set(['chat/list', 'chat/open', 'mcp/addServer', 'mcp/removeServer', 'audio/transcribe']);

function errorMessage(err: unknown): string {
    return (err instanceof Error ? err.message : String(err ?? '')) || 'Unknown error';
}

export class EcaWebviewProvider implements vscode.WebviewViewProvider {
    public providerId = 'eca.webview';
    private _webview?: vscode.Webview;
    private _webviewView?: vscode.WebviewView;
    private _pendingQuestions: Map<string, { resolve: (result: protocol.AskQuestionResult) => void }> = new Map();
    // Cache so a webview that mounts after the server already pushed
    // config/updated still gets the model/agent list on replay.
    private _lastConfigParams?: protocol.ConfigUpdatedParams;
    // Voice dictation: webviews can't use the microphone, so we record.
    private readonly _recorder: AudioRecorder;
    private _recorderEnv?: Promise<{ [key: string]: string | undefined }>;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly _channel: vscode.OutputChannel,
    ) {
        this._recorder = new AudioRecorder((msg) => this._channel.appendLine(msg));
    }

    get webview() {
        return this._webview;
    }

    dispose() {
        // Never leave a recorder running or a recording on disk.
        this._recorder.dispose();
    }

    // The user's shell PATH, as VS Code launched from a desktop may lack
    // entries where ffmpeg & co live. Loaded once.
    private recorderEnv() {
        this._recorderEnv ??= util.getUserShellEnv()
            .catch((err) => {
                this._channel.appendLine(`[VSCODE] dictation: could not load user shell env (${err}), using process env`);
                return {};
            })
            .then((shellEnv) => ({ ...process.env, ...shellEnv }));
        return this._recorderEnv;
    }

    resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken): void | Thenable<void> {
        this._webviewView = webviewView;
        this._webview = webviewView.webview;

        const extensionUri = util.getExtensionUri();

        this._webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(extensionUri, "eca-webview"),
                vscode.Uri.joinPath(extensionUri, "assets"),
            ],
            enableCommandUris: true,
        };

        this._webview.html = this.getWebviewContent(this._webview, extensionUri);

        webviewView.onDidDispose(() => {
            void this._recorder.cancel();
        });

        this._webview.onDidReceiveMessage(async message => {
            // The webview sends server-bound messages as soon as it mounts
            // (e.g. chat/queryContext) and on user actions, regardless of the
            // server state. While the server is starting, stopped or failed
            // there is no usable connection and those used to blow up with
            // "Cannot read properties of undefined (reading 'sendRequest')".
            if (!isEditorOnlyMessage(message.type) && s.getSession()?.server.status !== EcaServerStatus.Running) {
                this._channel.appendLine(`[VSCODE] ignoring webview message ${message.type}: server is not running`);
                if (errorEnvelopeMessages.has(message.type)) {
                    this._webview?.postMessage({
                        type: message.type,
                        data: {
                            requestId: message.data?.requestId,
                            error: { code: 'server_not_running', message: 'ECA server is not running' },
                        },
                    });
                }
                return;
            }
            switch (message.type) {
                case 'webview/ready': {
                    let session = s.getSession()!;
                    this.sessionChanged(session);
                    this.handleNewStatus(session.server.status);
                    this.configUpdated(this._lastConfigParams);
                    // A (re)loaded webview has no dictation going on.
                    void this._recorder.cancel();
                    this._webview?.postMessage({
                        type: 'editor/capabilities',
                        data: { dictation: { recorder: 'host' } },
                    });
                    // get opened editor file path
                    const editor = vscode.window.activeTextEditor;
                    if (editor) {
                        this.onFileFocused(editor);
                    }
                    return;
                }
                case 'chat/userPrompt': {
                    let session = s.getSession()!;
                    session.server.connection.sendRequest(ecaApi.chatPrompt, {
                        chatId: message.data.chatId,
                        message: message.data.prompt,
                        model: message.data.model,
                        agent: message.data.agent,
                        variant: message.data.variant,
                        trust: message.data.trust,
                        requestId: message.data.requestId.toString(),
                        contexts: message.data.contexts,
                    });

                    return;
                }
                case 'chat/selectedModelChanged': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.chatSelectedModelChanged, {
                        chatId: message.data.chatId,
                        model: message.data.model,
                        variant: message.data.variant,
                    });
                    return;
                }
                case 'chat/selectedAgentChanged': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.chatSelectedAgentChanged, {
                        chatId: message.data.chatId,
                        agent: message.data.agent,
                    });
                    return;
                }
                case 'chat/toolCallApprove': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.chatToolCallApprove, {
                        chatId: message.data.chatId,
                        toolCallId: message.data.toolCallId,
                        save: message.data.save,
                    });
                    return;
                }
                case 'chat/toolCallReject': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.chatToolCallReject, {
                        chatId: message.data.chatId,
                        toolCallId: message.data.toolCallId,
                    });
                    return;
                }
                case 'chat/promptStop': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.chatPromptStop, {
                        chatId: message.data.chatId,
                    });
                    return;
                }
                case 'chat/promptSteer': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.chatPromptSteer, {
                        chatId: message.data.chatId,
                        message: message.data.message,
                    });
                    return;
                }
                case 'chat/promptSteerRemove': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.chatPromptSteerRemove, {
                        chatId: message.data.chatId,
                    });
                    return;
                }
                case 'chat/queryContext': {
                    let session = s.getSession()!;
                    session.server.connection.sendRequest(ecaApi.chatQueryContext, message.data)
                        .then((result) => {
                            this._webview?.postMessage({
                                type: 'chat/queryContext',
                                data: result
                            });
                        });
                    return;
                }
                case 'chat/queryCommands': {
                    let session = s.getSession()!;
                    session.server.connection.sendRequest(ecaApi.chatQueryCommands, message.data)
                        .then((result) => {
                            this._webview?.postMessage({
                                type: 'chat/queryCommands',
                                data: result
                            });
                        });
                    return;
                }
                case 'chat/queryFiles': {
                    let session = s.getSession()!;
                    session.server.connection.sendRequest(ecaApi.chatQueryFiles, message.data)
                        .then((result) => {
                            this._webview?.postMessage({
                                type: 'chat/queryFiles',
                                data: result
                            });
                        });
                    return;
                }
                case 'chat/delete': {
                    let session = s.getSession()!;
                    session.server.connection.sendRequest(ecaApi.chatDelete, {
                        chatId: message.data.chatId,
                    });
                    return;
                }
                case 'chat/rollback': {
                    let session = s.getSession()!;
                    const rollbackBoth = 'Rollback messages and changes done by tool calls';
                    const rollbackMessages = 'Rollback only messages';
                    const rollbackTools = 'Rollback only changes done by tool calls';
                    vscode.window.showQuickPick([rollbackBoth, rollbackMessages, rollbackTools], {
                        placeHolder: 'Select which rollback type',
                    }).then((choice) => {
                        const getInclude = () => {
                            switch (choice) {
                                case rollbackBoth: return ['messages', 'tools'];
                                case rollbackMessages: return ['messages'];
                                case rollbackTools: return ['tools'];
                                default: return '';
                            }
                        }

                        const include = getInclude();

                        if (include !== '') {
                            session.server.connection.sendRequest(ecaApi.chatRollback, {
                                chatId: message.data.chatId,
                                contentId: message.data.contentId,
                                include: getInclude(),
                            });
                        }
                    });
                    return;
                }
                case 'chat/addFlag': {
                    let session = s.getSession()!;
                    vscode.window.showInputBox({
                        prompt: 'Enter flag name',
                        placeHolder: 'e.g., auth implemented',
                    }).then((text) => {
                        if (text) {
                            session.server.connection.sendRequest(ecaApi.chatAddFlag, {
                                chatId: message.data.chatId,
                                contentId: message.data.contentId,
                                text,
                            });
                        }
                    });
                    return;
                }
                case 'chat/removeFlag': {
                    let session = s.getSession()!;
                    session.server.connection.sendRequest(ecaApi.chatRemoveFlag, {
                        chatId: message.data.chatId,
                        contentId: message.data.contentId,
                    });
                    return;
                }
                case 'chat/fork': {
                    let session = s.getSession()!;
                    session.server.connection.sendRequest(ecaApi.chatFork, {
                        chatId: message.data.chatId,
                        contentId: message.data.contentId,
                    });
                    return;
                }
                case 'chat/update': {
                    let session = s.getSession()!;
                    session.server.connection.sendRequest(ecaApi.chatUpdate, {
                        chatId: message.data.chatId,
                        title: message.data.title,
                        trust: message.data.trust,
                    });
                    return;
                }
                case 'mcp/startServer': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.mcpStartServer, {
                        name: message.data.name,
                    });
                    return;
                }
                case 'mcp/stopServer': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.mcpStopServer, {
                        name: message.data.name,
                    });
                    return;
                }
                case 'mcp/connectServer': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.mcpConnectServer, {
                        name: message.data.name,
                    });
                    return;
                }
                case 'mcp/logoutServer': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.mcpLogoutServer, {
                        name: message.data.name,
                    });
                    return;
                }
                case 'mcp/disableServer': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.mcpDisableServer, {
                        name: message.data.name,
                    });
                    return;
                }
                case 'mcp/enableServer': {
                    let session = s.getSession()!;
                    session.server.connection.sendNotification(ecaApi.mcpEnableServer, {
                        name: message.data.name,
                    });
                    return;
                }
                case 'mcp/updateServer': {
                    let session = s.getSession()!;
                    session.server.connection.sendRequest(ecaApi.mcpUpdateServer, {
                        name: message.data.name,
                        ...(message.data.command && { command: message.data.command }),
                        ...(message.data.args && { args: message.data.args }),
                        ...(message.data.url && { url: message.data.url }),
                    }).then((result) => {
                        this._webview?.postMessage({
                            type: 'mcp/updateServer',
                            data: { requestId: message.data.requestId, ...result },
                        });
                    });
                    return;
                }
                case 'mcp/addServer': {
                    let session = s.getSession()!;
                    const params: Record<string, unknown> = { name: message.data.name };
                    // Forward only fields the caller provided; the server accepts a
                    // stdio/HTTP union and enforces exclusivity.
                    for (const k of ['command', 'args', 'env', 'url', 'headers',
                                     'clientId', 'clientSecret', 'oauthPort',
                                     'disabled', 'scope', 'workspaceUri'] as const) {
                        if (message.data[k] !== undefined) params[k] = message.data[k];
                    }
                    try {
                        // TS can't prove the union-of-transports invariant
                        // structurally, so we go through `unknown` rather than
                        // direct-cast from Record<string, unknown>.
                        const result = await session.server.connection.sendRequest(
                            ecaApi.mcpAddServer,
                            params as unknown as protocol.McpAddServerParams,
                        );
                        this._webview?.postMessage({
                            type: 'mcp/addServer',
                            data: { requestId: message.data.requestId, ...result },
                        });
                    } catch (err) {
                        this._webview?.postMessage({
                            type: 'mcp/addServer',
                            data: {
                                requestId: message.data.requestId,
                                error: { code: 'rpc_error', message: (err as Error).message ?? 'Unknown error' },
                            },
                        });
                    }
                    return;
                }
                case 'mcp/removeServer': {
                    let session = s.getSession()!;
                    try {
                        const result = await session.server.connection.sendRequest(
                            ecaApi.mcpRemoveServer,
                            { name: message.data.name },
                        );
                        this._webview?.postMessage({
                            type: 'mcp/removeServer',
                            data: { requestId: message.data.requestId, ...result },
                        });
                    } catch (err) {
                        this._webview?.postMessage({
                            type: 'mcp/removeServer',
                            data: {
                                requestId: message.data.requestId,
                                error: { code: 'rpc_error', message: (err as Error).message ?? 'Unknown error' },
                            },
                        });
                    }
                    return;
                }
                case 'providers/list': {
                    let session = s.getSession()!;
                    const provListResult = await session.server.connection.sendRequest(ecaApi.providersList, message.data);
                    this._webview?.postMessage({ type: 'providers/list', data: { ...provListResult, requestId: message.data.requestId } });
                    return;
                }
                case 'providers/login': {
                    let session = s.getSession()!;
                    const provLoginResult = await session.server.connection.sendRequest(ecaApi.providersLogin, message.data);
                    this._webview?.postMessage({ type: 'providers/login', data: { ...provLoginResult, requestId: message.data.requestId } });
                    return;
                }
                case 'providers/loginInput': {
                    let session = s.getSession()!;
                    const provLoginInputResult = await session.server.connection.sendRequest(ecaApi.providersLoginInput, message.data);
                    this._webview?.postMessage({ type: 'providers/loginInput', data: { ...provLoginInputResult, requestId: message.data.requestId } });
                    return;
                }
                case 'providers/logout': {
                    let session = s.getSession()!;
                    const provLogoutResult = await session.server.connection.sendRequest(ecaApi.providersLogout, message.data);
                    this._webview?.postMessage({ type: 'providers/logout', data: { ...provLogoutResult, requestId: message.data.requestId } });
                    return;
                }
                case 'chat/answerQuestion': {
                    const { requestId, answer, cancelled } = message.data;
                    const pending = this._pendingQuestions.get(requestId);
                    if (pending) {
                        pending.resolve({ answer: answer ?? null, cancelled: !!cancelled });
                        this._pendingQuestions.delete(requestId);
                    }
                    return;
                }
                case 'editor/readInput': {
                    vscode.window.showInputBox({
                        prompt: message.data.message,
                        placeHolder: 'Enter the value',
                    }).then((userInput) => {
                        this._webview?.postMessage({
                            type: 'editor/readInput',
                            data: {
                                requestId: message.data.requestId,
                                value: userInput,
                            }
                        });
                    });
                    return;
                }
                case 'editor/openFile': {
                    const fileUri = vscode.Uri.file(message.data.path);
                    vscode.window.showTextDocument(fileUri);
                    return;
                }
                case 'editor/saveFile': {
                    const defaultName = message.data.defaultName || 'chat-export.md';
                    const workspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
                    const defaultUri = workspaceUri
                        ? vscode.Uri.joinPath(workspaceUri, defaultName)
                        : vscode.Uri.file(path.join(os.homedir(), defaultName));
                    vscode.window.showSaveDialog({
                        defaultUri,
                        filters: { 'Markdown': ['md'], 'All Files': ['*'] },
                    }).then((uri) => {
                        if (uri) {
                            vscode.workspace.fs.writeFile(uri, Buffer.from(message.data.content, 'utf-8'));
                        }
                    });
                    return;
                }
                case 'editor/saveClipboardImage': {
                    const { base64Data, mimeType, requestId } = message.data;
                    const extMap: { [key: string]: string } = {
                        'image/png': 'png',
                        'image/jpeg': 'jpg',
                        'image/jpg': 'jpg',
                        'image/gif': 'gif',
                        'image/webp': 'webp',
                        'image/svg+xml': 'svg',
                    };
                    const ext = extMap[mimeType] || 'png';
                    const tmpPath = path.join(os.tmpdir(), `eca-screenshot-${Date.now()}.${ext}`);
                    try {
                        const buffer = Buffer.from(base64Data, 'base64');
                        fs.writeFileSync(tmpPath, buffer);
                        this._webview?.postMessage({
                            type: 'editor/saveClipboardImage',
                            data: { requestId, path: tmpPath },
                        });
                    } catch (error) {
                        const msg = error instanceof Error ? error.message : String(error);
                        vscode.window.showErrorMessage(`Failed to save clipboard image: ${msg}`);
                    }
                    return;
                }
                case 'editor/openUrl': {
                    const url = vscode.Uri.parse(message.data.url);
                    vscode.env.openExternal(url);
                    return;
                }
                // Voice dictation. The webview can't use the microphone, so
                // it asks us to record (see `editor/capabilities`). Never log
                // the audio or transcripts: sizes and durations only.
                case 'editor/startAudioRecording': {
                    const requestId = message.data?.requestId;
                    try {
                        const config = vscode.workspace.getConfiguration('eca.dictation');
                        await this._recorder.start({
                            recordCommand: config.get<string>('recordCommand', ''),
                            ffmpegInput: config.get<string>('ffmpegInput', ''),
                            env: await this.recorderEnv(),
                        });
                        this._webview?.postMessage({ type: 'editor/startAudioRecording', data: { requestId } });
                    } catch (err) {
                        this._channel.appendLine(`[VSCODE] dictation: could not start recording: ${errorMessage(err)}`);
                        this._webview?.postMessage({
                            type: 'editor/startAudioRecording',
                            data: { requestId, error: { message: errorMessage(err) } },
                        });
                    }
                    return;
                }
                case 'editor/stopAudioRecording': {
                    const requestId = message.data?.requestId;
                    try {
                        const { audio, mimeType } = await this._recorder.stop();
                        this._webview?.postMessage({
                            type: 'editor/stopAudioRecording',
                            data: { requestId, audio, mimeType },
                        });
                    } catch (err) {
                        this._webview?.postMessage({
                            type: 'editor/stopAudioRecording',
                            data: { requestId, error: { message: errorMessage(err) } },
                        });
                    }
                    return;
                }
                case 'editor/cancelAudioRecording': {
                    await this._recorder.cancel();
                    return;
                }
                case 'audio/transcribe': {
                    let session = s.getSession()!;
                    const { requestId, chatId, model, audio, mimeType, language } = message.data;
                    const params: protocol.AudioTranscribeParams = { audio, mimeType };
                    if (chatId !== undefined) { params.chatId = chatId; }
                    if (model !== undefined) { params.model = model; }
                    if (language !== undefined) { params.language = language; }
                    const startedAt = Date.now();
                    try {
                        // No timeout here: the webview gives up after its own.
                        const result = await session.server.connection.sendRequest(ecaApi.audioTranscribe, params);
                        this._channel.appendLine(`[VSCODE] dictation: transcribed ${audio?.length ?? 0} base64 chars into ${result?.text?.length ?? 0} chars in ${Date.now() - startedAt}ms`);
                        this._webview?.postMessage({
                            type: 'audio/transcribe',
                            data: { requestId, ...result },
                        });
                    } catch (err) {
                        this._channel.appendLine(`[VSCODE] dictation: transcription failed: ${errorMessage(err)}`);
                        this._webview?.postMessage({
                            type: 'audio/transcribe',
                            data: { requestId, error: { code: 'rpc_error', message: errorMessage(err) } },
                        });
                    }
                    return;
                }
                case 'jobs/list': {
                    let session = s.getSession()!;
                    const jobsListResult = await session.server.connection.sendRequest(ecaApi.jobsList, {});
                    this._webview?.postMessage({ type: 'jobs/list', data: { ...jobsListResult, requestId: message.data.requestId } });
                    return;
                }
                case 'chat/list': {
                    // Resume-picker support. The webview asks for a list of
                    // persisted chats; we forward to the server and echo the
                    // result back keyed by `requestId` so `webviewSendAndGet`
                    // can resolve the calling promise. Errors surface as an
                    // `error` envelope (matching the mcp/addServer pattern)
                    // instead of throwing, so the picker can render an
                    // inline failure state.
                    let session = s.getSession()!;
                    try {
                        const result = await session.server.connection.sendRequest(ecaApi.chatList, {
                            limit: message.data.limit,
                            sortBy: message.data.sortBy,
                        });
                        this._webview?.postMessage({
                            type: 'chat/list',
                            data: { ...result, requestId: message.data.requestId },
                        });
                    } catch (err) {
                        this._webview?.postMessage({
                            type: 'chat/list',
                            data: {
                                requestId: message.data.requestId,
                                error: { code: 'rpc_error', message: (err as Error).message ?? 'Unknown error' },
                            },
                        });
                    }
                    return;
                }
                case 'chat/open': {
                    // Resume a persisted chat. The server emits
                    // `chat/cleared` → `chat/opened` → N × `chat/contentReceived`
                    // → `config/updated` notifications BEFORE this request
                    // resolves; those notifications take the regular path
                    // through the bound onNotification handlers and end up
                    // in redux via `RootWrapper`. We just round-trip the
                    // {found, chatId, title} response back to the webview.
                    let session = s.getSession()!;
                    try {
                        const result = await session.server.connection.sendRequest(ecaApi.chatOpen, {
                            chatId: message.data.chatId,
                        });
                        this._webview?.postMessage({
                            type: 'chat/open',
                            data: { ...result, requestId: message.data.requestId },
                        });
                    } catch (err) {
                        this._webview?.postMessage({
                            type: 'chat/open',
                            data: {
                                requestId: message.data.requestId,
                                error: { code: 'rpc_error', message: (err as Error).message ?? 'Unknown error' },
                            },
                        });
                    }
                    return;
                }
                case 'jobs/readOutput': {
                    let session = s.getSession()!;
                    const jobsReadOutputResult = await session.server.connection.sendRequest(ecaApi.jobsReadOutput, { jobId: message.data.jobId });
                    this._webview?.postMessage({ type: 'jobs/readOutput', data: { ...jobsReadOutputResult, requestId: message.data.requestId } });
                    return;
                }
                case 'jobs/kill': {
                    let session = s.getSession()!;
                    const jobsKillResult = await session.server.connection.sendRequest(ecaApi.jobsKill, { jobId: message.data.jobId });
                    this._webview?.postMessage({ type: 'jobs/kill', data: { ...jobsKillResult, requestId: message.data.requestId } });
                    return;
                }
                case 'editor/openServerLogs': {
                    this._channel.show();
                    return;
                }
                case 'editor/openGlobalConfig': {
                    // Delegated to editor-actions so the same resolution rules
                    // (ECA_CONFIG_PATH > XDG_CONFIG_HOME > platform default) are
                    // shared with readGlobalConfig / writeGlobalConfig below.
                    editorActions.openGlobalConfig();
                    return;
                }
                case 'editor/readGlobalConfig': {
                    const result = editorActions.readGlobalConfig();
                    this._webview?.postMessage({
                        type: 'editor/readGlobalConfig',
                        data: { ...result, requestId: message.data.requestId },
                    });
                    return;
                }
                case 'editor/writeGlobalConfig': {
                    const result = editorActions.writeGlobalConfig({
                        contents: message.data.contents ?? '',
                    });
                    this._webview?.postMessage({
                        type: 'editor/writeGlobalConfig',
                        data: { ...result, requestId: message.data.requestId },
                    });
                    return;
                }
                case 'logs/snapshot': {
                    // Fire-and-forget; the renderer dispatches `setLogEntries`
                    // with the full buffer when this arrives.
                    this._webview?.postMessage({
                        type: 'logs/snapshot',
                        data: getLogStore().snapshot(),
                    });
                    return;
                }
                case 'logs/clear': {
                    // Wipes the in-memory ring buffer only. The on-disk
                    // log file is intentionally preserved for bug reports.
                    getLogStore().clear();
                    return;
                }
                case 'logs/openFolder': {
                    const file = getLogStore().logFilePath();
                    if (file) {
                        // `revealFileInOS` opens the OS file manager with
                        // the log file pre-selected on every platform —
                        // matches desktop's `shell.showItemInFolder` UX.
                        vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
                    }
                    return;
                }
            }
        });
    }

    getWebviewContent(
        webview: vscode.Webview,
        extensionUri: vscode.Uri,
    ): string {
        const nonce = util.randUuid();
        let scriptUri: string;
        let styleMainUri: string;
        const mediaUrl: string = webview
            .asWebviewUri(vscode.Uri.joinPath(extensionUri, "eca-webview", "public"))
            .toString();

        const isDev =
            this.context?.extensionMode === vscode.ExtensionMode.Development;
        if (!isDev) {
            scriptUri = webview
                .asWebviewUri(vscode.Uri.joinPath(extensionUri, "eca-webview/dist/assets/index.js"))
                .toString();
            styleMainUri = webview
                .asWebviewUri(vscode.Uri.joinPath(extensionUri, "eca-webview/dist/assets/index.css"))
                .toString();
        } else {
            scriptUri = "http://localhost:5173/src/main.tsx";
            styleMainUri = "http://localhost:5173/src/index.css";
        }

        const cspSource = webview.cspSource;

        return `<!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline' ${isDev ? "http://localhost:5173" : ""}; script-src 'nonce-${nonce}' ${isDev ? "'unsafe-eval' http://localhost:5173" : ""}; img-src ${cspSource} data:; font-src ${cspSource} ${isDev ? "http://localhost:5173" : ""}; connect-src ${isDev ? "ws://localhost:5173 http://localhost:5173" : ""};">
            <script nonce="${nonce}">const vscode = acquireVsCodeApi();</script>
            <script nonce="${nonce}">window.mediaUrl = "${mediaUrl}"</script>
            <title>ECA</title>
            <link href="${styleMainUri}" rel="stylesheet">
        </head>
        <body>
            <div id="root"></div>

            ${isDev ? `<script type="module" nonce="${nonce}">
                import RefreshRuntime from "http://localhost:5173/@react-refresh"
                RefreshRuntime.injectIntoGlobalHook(window)
                window.$RefreshReg$ = () => {}
                window.$RefreshSig$ = () => (type) => type
                window.__vite_plugin_react_preamble_installed__ = true
                </script>`
                : ""
            }

            <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
            <script nonce="${nonce}">
              localStorage.setItem("editor", '"vscode"');
            </script>
        </body>
        </html>`;
    }

    askQuestion(params: protocol.AskQuestionParams): Promise<protocol.AskQuestionResult> {
        const requestId = `ask-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        return new Promise<protocol.AskQuestionResult>((resolve) => {
            this._pendingQuestions.set(requestId, { resolve });
            this._webview?.postMessage({
                type: 'chat/askQuestion',
                data: { ...params, requestId },
            });
        });
    }

    chatContentReceived(params: protocol.ChatContentReceivedParams) {
        this._webview?.postMessage({
            type: 'chat/contentReceived',
            data: params
        });
    }

    chatCleared(params: protocol.ChatClearedParams) {
        this._webview?.postMessage({
            type: 'chat/cleared',
            data: params
        });
    }

    chatDeleted(params: protocol.ChatDeletedParams) {
        this._webview?.postMessage({
            type: 'chat/deleted',
            data: params.chatId
        });
    }

    chatOpened(params: protocol.ChatOpenedParams) {
        this._webview?.postMessage({
            type: 'chat/opened',
            data: params
        });
    }

    chatStatusChanged(params: protocol.ChatStatusChangedParams) {
        this._webview?.postMessage({
            type: 'chat/statusChanged',
            data: params
        });
    }

    providersUpdated(params: any) {
        this._webview?.postMessage({ type: 'providers/updated', data: params });
    }

    jobsUpdated(params: protocol.JobsUpdatedParams) {
        this._webview?.postMessage({ type: 'jobs/updated', data: params });
    }

    toolServerUpdated(params: protocol.ToolServerUpdatedParams) {
        let session = s.getSession();

        if (session) {
            session.mcpServers[params.name] = params;

            this._webview?.postMessage({
                type: 'tool/serversUpdated',
                data: Object.values(session.mcpServers),
            });
        }
    }

    toolServerRemoved(params: protocol.ToolServerRemovedParams) {
        let session = s.getSession();

        if (session) {
            // `Reflect.deleteProperty` satisfies @typescript-eslint/no-dynamic-delete.
            Reflect.deleteProperty(session.mcpServers, params.name);

            this._webview?.postMessage({
                type: 'tool/serverRemoved',
                data: params,
            });
            // Defensive re-broadcast: any consumer that only listens to
            // 'tool/serversUpdated' still converges to the new list.
            this._webview?.postMessage({
                type: 'tool/serversUpdated',
                data: Object.values(session.mcpServers),
            });
        }
    }

    sessionChanged(session: s.Session) {
        this._webview?.postMessage({
            type: 'server/setWorkspaceFolders',
            data: session.workspaceFolders,
        });
    }

    configUpdated(params?: protocol.ConfigUpdatedParams) {
        if (params) {
            this._lastConfigParams = params;
        }
        const config = vscode.workspace.getConfiguration('eca');
        this._webview?.postMessage({
            type: 'config/updated',
            data: { ...params, ...config },
        });
    }

    handleNewStatus(status: EcaServerStatus) {
        this._webview?.postMessage({
            type: 'server/statusChanged',
            data: status,
        });
    }

    focus(focus?: string) {
        this._webviewView?.show(true);
        if (focus) {
            this._webview?.postMessage({
                type: 'navigateTo',
                data: {
                    path: focus,
                }
            });
        };
    }
    addContextToSystemPrompt(chatContext: protocol.ChatContext) {
        this._webview?.postMessage({
            type: 'chat/addContextToSystemPrompt',
            data: chatContext,
        });
    }

    focusPrompt() {
        this._webview?.postMessage({
            type: 'chat/focusPrompt',
        });
    }

    changeFontSize(action: 'increase' | 'decrease' | 'reset') {
        this._webview?.postMessage({
            type: 'editor/changeFontSize',
            data: { action },
        });
    }

    createNewChat() {
        this._webview?.postMessage({
            type: 'chat/createNewChat',
        });
    }

    selectChat(chatId: string) {
        this.focus('/');
        this._webview?.postMessage({
            type: 'chat/selectChat',
            data: chatId,
        });
    }

    sendPromptToCurrentChat(prompt: string) {
        this._webview?.postMessage({
            type: 'chat/sendPromptToCurrentChat',
            data: { prompt },
        });
    }

    onFileFocused(editor: vscode.TextEditor) {
        const selection = editor.selection;
        this._webview?.postMessage({
            type: 'editor/focusChanged',
            data: {
                type: 'fileFocused',
                path: editor.document.uri.fsPath,
                position: {
                    start: {
                        line: selection.start.line + 1, character: selection.start.character + 1
                    },
                    end: {
                        line: selection.end.line + 1, character: selection.end.character + 1
                    }
                }
            },
        });
    }
};
