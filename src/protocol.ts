export interface InitializeParams {
    processId?: number;
    clientInfo: {
        name: string;
        version: string;
    };
    capabilities: {
        codeAssistant: {
            chat: boolean;
            rewrite?: boolean;
            editor?: {
                diagnostics?: boolean;
                definition?: boolean;
                references?: boolean;
            };
            chatCapabilities?: {
                askQuestion?: boolean;
            };
        };
    };
    initializationOptions?: any;
    workspaceFolders: WorkspaceFolder[];
}

export interface WorkspaceFolder {
    name: string;
    uri: string;
}

export interface InitializeResult {}

export type ChatAgent = string;

export interface Position {
    line: number;
    character: number;
}

export interface Range {
    start: Position;
    end: Position;
}

export interface ChatPromptParams {
    chatId?: string;
    requestId: string;
    message: string;
    model?: string;
    agent?: ChatAgent;
    variant?: string;
    trust?: boolean;
    contexts?: ChatContext[];
}

export interface ChatSelectedModelChangedParams {
    chatId?: string;
    model: string;
    variant?: string;
}

export interface ChatSelectedAgentChangedParams {
    chatId?: string;
    agent: ChatAgent;
}

interface FileContext {
    type: 'file';
    path: string;
    linesRange?: {
        start: number,
        end: number,
    }
}

interface DirectoryContext {
    type: 'directory';
    path: string;
}

interface WebContext {
    type: 'web';
    url: string;
}

interface RepoMapContext {
    type: 'repoMap';
}

interface McpResourceContext {
    type: 'mcpResource';
    uri: string;
    name: string;
    description: string;
    mimeType: string;
    server: string;
}

export type ChatContext = FileContext | DirectoryContext | WebContext | RepoMapContext | McpResourceContext;

export interface ChatPromptResult {
    chatId: string;
    model: string;
    status?: 'prompting' | 'login' | 'error';
}

// ── chat/inlinePrompt (request → response) ──
//
// Prompt whose answer is rendered inline in the editor while backed by
// a regular chat session. `chatId` is required and client-minted (e.g.
// a UUID); reuse it across requests for follow-ups. When the id is new
// and `sourceChatId` is given, the server forks that chat's history
// into the inline chat (never replayed to the client — only new turns
// stream). Streaming happens via the usual `chat/contentReceived`
// notifications for the given `chatId`.
export interface ChatInlinePromptParams {
    chatId: string;
    sourceChatId?: string;
    message: string;
    model?: string;
    agent?: ChatAgent;
    variant?: string;
    trust?: boolean;
    contexts?: ChatContext[];
}

export interface ChatToolCallApproveParams {
    chatId: string;
    toolCallId: string;
    save?: string;
}

export interface ChatToolCallRejectParams {
    chatId: string;
    toolCallId: string;
}

export interface ChatPromptStopParams {
    chatId: string;
}

export interface ChatPromptSteerParams {
    chatId: string;
    message: string;
}

export interface ChatDeleteParams {
    chatId: string;
}

export interface ChatClearedParams {
    chatId: string;
    messages: boolean;
}

export interface ChatRollbackParams {
    chatId: string;
    contentId: string;
    include: string[];
}

export interface ChatAddFlagParams {
    chatId: string;
    contentId: string;
    text: string;
}

export interface ChatRemoveFlagParams {
    chatId: string;
    contentId: string;
}

export interface ChatForkParams {
    chatId: string;
    contentId: string;
}

export interface ChatUpdateParams {
    chatId: string;
    title?: string;
    trust?: boolean;
}

export interface ChatDeletedParams {
    chatId: string;
}

export interface ChatOpenedParams {
    chatId: string;
    title?: string;
}

// ── chat/list (request → response) ──
//
// `chat/list` returns summary entries for every non-subagent chat the
// server has persisted, sorted descending by the chosen timestamp (the
// server default is `updatedAt`). Used by the in-webview resume picker
// to populate the list of resumable conversations. The server-side
// projection guarantees a non-nil `id` per entry (the chat-map key).
export interface ChatListParams {
    /** Optional cap on the number of summaries returned. */
    limit?: number;
    /** Sort key; the server defaults to "updatedAt" when omitted. */
    sortBy?: 'updatedAt' | 'createdAt';
}

export interface ChatSummary {
    id: string;
    title?: string;
    status: string;
    messageCount: number;
    createdAt?: number;
    updatedAt?: number;
    model?: string;
    /** 'inline' marks chats created via `chat/inlinePrompt`. */
    kind?: string;
}

export interface ChatListResponse {
    chats: ChatSummary[];
}

// ── chat/open (request → response) ──
//
// Asks the server to replay a persisted chat onto the wire so the
// client can render it. The server emits `chat/cleared` + `chat/opened`
// + N × `chat/contentReceived` + `config/updated` notifications BEFORE
// returning this response. `found: false` is returned when the chat
// does not exist or is a subagent (no notifications are emitted in
// that case).
export interface ChatOpenParams {
    chatId: string;
}

export interface ChatOpenResponse {
    found: boolean;
    chatId?: string;
    title?: string;
}

export interface ChatStatusChangedParams {
    chatId: string;
    status: string;
}

/**
 * A single streamed chat content event. `content` carries many shapes
 * (see protocol.md `ChatContent`); the extension only inspects the
 * fields below and forwards the raw params to the webview untouched,
 * so the shape is kept permissive on purpose.
 */
export interface ChatContent {
    type: string;
    /** toolCall and reason events carry an id. */
    id?: string;
    /** text/reasonText/progress extra text. */
    text?: string;
    /** progress state. */
    state?: 'running' | 'finished';
    /** toolCall* tool name. */
    name?: string;
    /** toolCall* human summary, e.g. 'Reading file "foo"...'. */
    summary?: string;
    /** toolCallRun: whether it awaits manual approval. */
    manualApproval?: boolean;
    /** toolCallRunning: latest progress the tool reported, re-sent while it runs. */
    progress?: ToolCallProgress;
    [key: string]: unknown;
}

/** Progress of a running tool call, mirroring MCP's progress notification params. */
export interface ToolCallProgress {
    /** The progress so far; increases with each report, even if `total` is unknown. */
    progress: number;
    /** Total progress required, if known. */
    total?: number;
    /** Description of the current progress. */
    message?: string;
}

export interface ChatContentReceivedParams {
    chatId: string;
    /** Present when this content belongs to a subagent of `chatId`'s parent. */
    parentChatId?: string;
    role: ChatContentRole;
    content: ChatContent;
}

export type ChatContentRole = 'user' | 'system' | 'assistant';

export interface ToolCallOutput {
    type: 'text';
    text: string;
}

export type ToolCallOrigin = 'mcp' | 'native';

export type ToolCallDetails = FileChangeDetails | JsonOutputsDetails;

export interface FileChangeDetails {
    type: 'fileChange';
    path: string;
    diff: string;
    linesAdded: number;
    linesRemoved: number;
}

interface JsonOutputsDetails {
    type: 'jsonOutputs';
    jsons: string[];
}

export interface ChatQueryContextParams {
    chatId: string;
    query: string;
    contexts: ChatContext[];
}

export interface ChatQueryContextResponse {
    chatId: string;
    contexts: ChatContext[];
}

export interface ChatQueryCommandsParams {
    chatId: string;
    query: string;
}

export interface ChatQueryCommandsResponse {
    chatId: string;
    contexts: ChatCommand[];
}

export interface ChatQueryFilesParams {
    chatId: string;
    query: string;
}

export interface ChatFile {
    path: string;
}

export interface ChatQueryFilesResponse {
    chatId: string;
    files: ChatFile[];
}

export interface ChatCommand {
    name: string;
    description: string;
    type: 'mcpPrompt' | 'native';
    arguments?: Array<{
        name: string;
        description?: string;
        required: boolean;
    }> | null;
}

export interface ConfigUpdatedParams {
    chatId?: string;
    chat?: {
        models?: string[];
        agents?: ChatAgent[];
        selectModel?: string;
        selectAgent?: ChatAgent;
        welcomeMessage?: string;
        variants?: string[];
        selectVariant?: string | null;
        selectTrust?: boolean;
    }
}

export type ToolServerStatus = 'running' | 'starting' | 'stopped' | 'failed' | 'disabled' | 'requires-auth';

interface MCPServerUpdatedParams {
    type: 'mcp';
    name: string;
    command: string;
    args: string[];
    status: ToolServerStatus;
    tools?: ServerTool[];
    hasAuth?: boolean;
}

interface EcaServerUpdatedParams {
    type: 'native';
    name: string;
    status: ToolServerStatus;
    tools: ServerTool[];
}

export type ToolServerUpdatedParams = EcaServerUpdatedParams | MCPServerUpdatedParams;

export interface ServerToolParameters {
    properties: { [key: string]: { type: string, description?: string } },
    required: string[],
}

export interface ServerTool {
    name: string;
    description: string;
    parameters: ServerToolParameters;
    disabled?: boolean;
}

export interface McpStartServerParams {
    name: string;
}

export interface McpStopServerParams {
    name: string;
}

export interface McpConnectServerParams {
    name: string;
}

export interface McpLogoutServerParams {
    name: string;
}

export interface McpDisableServerParams {
    name: string;
}

export interface McpEnableServerParams {
    name: string;
}

export interface McpUpdateServerParams {
    name: string;
    command?: string;
    args?: string[];
    url?: string;
}

export interface ToolServerRemovedParams {
    name: string;
}

export interface McpAddServerParams {
    name: string;
    // stdio transport
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    // HTTP transport
    url?: string;
    headers?: Record<string, string>;
    clientId?: string;
    clientSecret?: string;
    oauthPort?: number;
    // shared
    disabled?: boolean;
    scope?: 'global' | 'workspace';
    workspaceUri?: string;
}

export interface McpAddServerResult {
    server?: MCPServerUpdatedParams;
    error?: { code: string; message: string; data?: unknown };
}

export interface McpRemoveServerParams {
    name: string;
}

export interface McpRemoveServerResult {
    name?: string;
    removed?: boolean;
    error?: { code: string; message: string; data?: unknown };
}

// === Ask Question ===

export interface AskQuestionOption {
    label: string;
    description?: string;
}

export interface AskQuestionParams {
    chatId: string;
    question: string;
    options: AskQuestionOption[];
    toolCallId?: string;
    allowFreeform?: boolean;
}

export interface AskQuestionResult {
    answer: string | null;
    cancelled: boolean;
}

// === Editor Diagnostics ===

export interface EditorGetDiagnosticsParams {
    uri?: string;
}

export interface EditorDiagnostic {
    uri: string;
    severity: string;
    code: string | null;
    range: Range;
    source: string | null;
    message: string;
}

export interface EditorGetDiagnosticsResult {
    diagnostics: EditorDiagnostic[];
}

// === Editor Definition / References ===
//
// Positions on the wire are 1-based (both request and response) and
// `character` counts UTF-16 code units, matching VS Code's native
// encoding. VS Code positions are 0-based, so handlers convert at the
// boundary.

export interface EditorGetDefinitionParams {
    uri: string;
    position: Position;
}

export interface EditorGetReferencesParams {
    uri: string;
    position: Position;
    /** Whether to include the symbol declaration. Defaults to true when absent. */
    includeDeclaration?: boolean;
}

/**
 * - 'success': locations contain the results (may be empty when the symbol has none).
 * - 'starting': a language server is likely still initializing; the server re-polls.
 * - 'no-server': no language server can be provided for this file at all.
 * - 'error': failed to compute the result; message explains why.
 */
export type EditorNavStatus = 'success' | 'starting' | 'no-server' | 'error';

export interface EditorLocation {
    uri: string;
    /** The location range (1-based). */
    range: Range;
}

export interface EditorNavResult {
    status: EditorNavStatus;
    locations?: EditorLocation[];
    message?: string;
}

export type EditorGetDefinitionResult = EditorNavResult;
export type EditorGetReferencesResult = EditorNavResult;

// === Rewrite ===

export interface RewritePromptParams {
    id: string;
    text: string;
    prompt: string;
    path?: string;
    range: Range;
}

export interface RewritePromptResponse {
    status: 'prompting';
    model: string;
}

export type RewriteContent =
    | { type: 'started' }
    | { type: 'reasoning' }
    | { type: 'text'; text: string }
    | { type: 'error'; message: string }
    | { type: 'finished'; totalTimeMs?: number };

export interface RewriteContentReceivedParams {
    rewriteId: string;
    content: RewriteContent;
}

// === Background Jobs ===

export type JobStatus = 'running' | 'completed' | 'failed' | 'killed';

export interface Job {
    id: string;
    status: JobStatus;
    label: string;
    summary?: string;
    startedAt: string;
    elapsed: string;
    exitCode?: number | null;
    chatId: string;
    chatLabel?: string;
    toolCallId?: string;
}

export interface JobsUpdatedParams {
    jobs: Job[];
}

export interface JobsListResult {
    jobs: Job[];
}

export interface JobsReadOutputParams {
    jobId: string;
}

export interface JobOutputLine {
    text: string;
    stream: 'stdout' | 'stderr';
}

export interface JobsReadOutputResult {
    lines: JobOutputLine[];
    status: string;
    exitCode?: number | null;
}

export interface JobsKillParams {
    jobId: string;
}

export interface JobsKillResult {
    killed: boolean;
}

// Audio transcribe (voice dictation)

export interface AudioTranscribeParams {
    chatId?: string;
    model?: string;
    /** The recording, base64-encoded. */
    audio: string;
    mimeType: string;
    language?: string;
}

export interface AudioTranscribeResult {
    text: string;
    provider: string;
    model?: string;
}
