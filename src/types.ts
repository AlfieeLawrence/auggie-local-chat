export type ModelId = string;
export type ThinkingEffort = 'low' | 'medium' | 'high';
export type SetupPhase = 'checking' | 'ok' | 'cli_missing' | 'not_signed_in';

/** High-level agent behavior for the bottom mode selector. */
export type AppMode = 'interactive' | 'ask' | 'plan' | 'debug' | 'autopilot';

/**
 * Permission profile:
 * - manual: ask before tools unless explicitly allowed
 * - assisted: ask for risky ops (shell/write/network), auto for reads
 * - allow_all: run tools without asking
 */
export type PermissionProfile = 'manual' | 'assisted' | 'allow_all';

/** Client-side Auto picker selection (not a real ACP model id). */
export type AutoMode = 'auto:efficient' | 'auto' | 'auto:max';

export type ModelRole = 'triage' | 'coding' | 'planning' | 'research' | 'heavy';

export type AutoEscalationPolicy = 'notify' | 'confirm' | 'off';
export type AutoSubtaskPolicy = 'auto' | 'inherit' | 'triage';

export interface AutoSettings {
  enabledModels: Record<string, boolean>;
  roleOverrides: Partial<Record<ModelRole, string>>;
  escalationPolicy: AutoEscalationPolicy;
  bumpEffortFirst: boolean;
  subtaskPolicy: AutoSubtaskPolicy;
  memoryEnabled: boolean;
}

export const DEFAULT_AUTO_SETTINGS: AutoSettings = {
  enabledModels: {},
  roleOverrides: {},
  escalationPolicy: 'notify',
  bumpEffortFirst: true,
  subtaskPolicy: 'auto',
  memoryEnabled: true,
};

export interface ContextAttachment {
  type: 'file' | 'folder' | 'selection' | 'pinned';
  label: string;
  path: string;
  content?: string;
  pinned?: boolean;
  /** Cosmos workspace path after this file was uploaded for a cloud session. */
  remotePath?: string;
}

export interface McpServerStatus {
  name: string;
  source: 'user' | 'project' | 'local' | 'unknown';
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  detail: string;
}

export interface ActiveFileInfo {
  path: string;
  label: string;
}

export interface ModelOption {
  id: string;
  label: string;
  isDefault?: boolean;
  provider?: string;
  bestFor?: string;
  costTier?: 'lower' | 'balanced' | 'higher';
  qualityTier?: 'general' | 'strong' | 'frontier';
  capabilities?: string[];
  profileSource?: 'account' | 'curated' | 'inferred' | 'unknown';
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
}

export interface TurnModelRoute {
  modelId: string;
  modelLabel: string;
  provider: string;
  routeReason?: string;
  effort?: ThinkingEffort;
  autoMode?: AutoMode;
  role?: ModelRole;
  /** True when Auto cannot route (all eligible models disabled / Prism-only). */
  blocked?: boolean;
  /** Set by escalation helper when policy is confirm/notify. */
  requiresConfirmation?: boolean;
  escalatedFrom?: {
    modelId: string;
    modelLabel: string;
    effort?: ThinkingEffort;
  };
}

export interface BackgroundSubtaskSummary {
  id: string;
  title: string;
  modelLabel: string;
  provider: string;
  state: 'starting' | 'running' | 'completed' | 'failed' | 'cancelled';
  stage: string;
  startedAt: number;
  updatedAt: number;
  summary?: string;
}

export interface AuthStateView {
  phase: SetupPhase;
  cliInstalled: boolean;
  cliVersion?: string;
  signedIn: boolean;
  accountLabel?: string;
  message: string;
}

export interface ContextUsage {
  used: number;
  size: number;
  percent: number;
  checkpointed: boolean;
  /** Where the meter numbers came from. */
  source?: 'acp' | 'estimated' | 'cosmos' | 'stats';
}

export interface ChatSessionInfo {
  id: string;
  startedAt: string;
  storagePath: string;
}

export interface SavedSession {
  id: string;
  title: string;
  startedAt: string;
  updatedAt: string;
  workspace: string;
  storagePath: string;
  /** When true, title was set by the user and must not be overwritten. */
  titleLocked?: boolean;
  lastModelLabel?: string;
  lastEffort?: string;
  contextUsed?: number;
  contextSize?: number;
  contextPercent?: number;
  contextSource?: ContextUsage['source'];
}

export interface AgentDiffPreviewLine {
  kind: 'added' | 'removed' | 'context';
  text: string;
  /** 1-based line number in the after (or before for deletions) file when known. */
  line?: number;
}

export interface AgentFileChange {
  id: string;
  path: string;
  label: string;
  kind: 'added' | 'modified' | 'deleted';
  /** pending = applied on disk, not yet acknowledged; kept = confirmed; reverted = rolled back. */
  status: 'pending' | 'kept' | 'reverted';
  additions?: number;
  deletions?: number;
  /** Local diff snippet for in-chat preview — never from the model / no extra credits. */
  previewLines?: AgentDiffPreviewLine[];
}

export interface AgentChangeReview {
  id: string;
  turnId: string;
  /** Chat session that produced these edits — reviews must not leak across tabs. */
  sessionId: string;
  files: AgentFileChange[];
  subtaskId?: string;
  subtaskTitle?: string;
  /** True while the turn is still streaming; Keep/Undo are not available yet. */
  provisional?: boolean;
}

export interface ModelCreditBreakdown {
  modelId: string;
  modelLabel: string;
  provider?: string;
  credits: number;
  turns: number;
  shareOfTotal: number;
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
  /** Estimated USD when `auggieChat.usdPerCredit` is set. */
  estimatedUsd?: number | null;
  rateNote?: string;
}

export interface CreditSummary {
  sessionCredits: number | null;
  sessionUnit: string;
  sessionTitle: string;
  overallCredits: number;
  overallUnit: string;
  trackedSessions: number;
  updatedAt: string;
  note: string;
  byModel: ModelCreditBreakdown[];
  totalEstimatedUsd: number | null;
  usdPerCredit: number | null;
}

export interface CosmosEnvironment {
  id: string;
  name: string;
  kind: string;
  visibility: string;
}

export interface CosmosExpert {
  id: string;
  name: string;
  visibility: string;
  description: string;
}

export interface CosmosAgent {
  id: string;
  name: string;
  updatedAt: string;
  projectId?: string;
  location?: string;
  archived?: boolean;
  pinned?: boolean;
}

export interface CosmosProject {
  id: string;
  name: string;
}

export interface CosmosIntegration {
  id: string;
  status: string;
}

export interface CosmosVfsEntry {
  path: string;
  fileId?: string;
  updatedAt?: string;
  deleted?: boolean;
}

export interface CosmosSnapshot {
  environmentId: string;
  environmentLabel: string;
  folder: string;
  projectId: string;
  privateSession: boolean;
  expertId: string;
  agentId: string;
  pending: boolean;
  environments: CosmosEnvironment[];
  experts: CosmosExpert[];
  agents: CosmosAgent[];
  projects: CosmosProject[];
  integrations: CosmosIntegration[];
  status: string;
  vfsPath: string;
  vfsEntries: CosmosVfsEntry[];
  vfsStatus: string;
}

export interface PermissionOptionView {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface SecretFieldView {
  name: string;
  label: string;
  kind: 'text' | 'password' | 'username' | 'host' | 'port' | 'database' | 'token';
  required?: boolean;
  /** Prefill for non-secret fields only. */
  value?: string;
}

export interface SecretEntryView {
  id: string;
  key: string;
  label: string;
  kind: 'credential' | 'connection';
  source?: string;
  publicFields: Record<string, string>;
  secretFields: string[];
  hasSecrets: boolean;
  updatedAt: string;
}

export interface IdeConnectionView {
  id: string;
  label: string;
  source: string;
  host: string;
  port: string;
  database: string;
  username: string;
  hasUsername: boolean;
}

/** Messages sent FROM Webview TO Extension Host */
export type WebviewToExtensionMessage =
  | { type: 'ready' }
  | {
      type: 'sendPrompt';
      prompt: string;
      attachments: ContextAttachment[];
      /** When set, overrides the includeActiveFileByDefault setting for this send. */
      includeActiveFile?: boolean;
    }
  | { type: 'attachImage'; name: string; mimeType: string; dataUrl: string }
  | { type: 'attachGitDiff' }
  | { type: 'attachTerminal' }
  | { type: 'attachPastSession' }
  | { type: 'removeTemporaryAttachment'; path: string }
  | { type: 'reviewAgentFile'; reviewId: string; fileId: string }
  | { type: 'keepAgentFile'; reviewId: string; fileId: string }
  | { type: 'undoAgentFile'; reviewId: string; fileId: string }
  | { type: 'undoAgentTurn'; reviewId: string }
  | { type: 'cancelPrompt' }
  | { type: 'newChat' }
  | { type: 'discardEmptySession'; sessionId?: string }
  | { type: 'setModel'; model: ModelId }
  | { type: 'setThinkingEffort'; effort: ThinkingEffort }
  | { type: 'setAppMode'; mode: AppMode }
  | { type: 'setPermissionProfile'; profile: PermissionProfile }
  | { type: 'setSandboxTerminal'; enabled: boolean }
  | { type: 'setSharedBrowser'; enabled: boolean }
  | { type: 'setCloudMode'; enabled: boolean }
  | { type: 'setEnableToolSearch'; enabled: boolean }
  | { type: 'pickFile' }
  | { type: 'pickOpenFile' }
  | { type: 'pinActiveFile' }
  | { type: 'attachDroppedUris'; uris: string[] }
  | { type: 'pickExternalFolder' }
  | { type: 'selectWorkspace' }
  | { type: 'removeExternalFolder'; path: string }
  | { type: 'openFile'; path: string; line?: number }
  | { type: 'insertCode'; code: string }
  | {
      type: 'permissionResponse';
      requestId: string;
      optionId?: string;
      approved: boolean;
      /** Copilot-style remember scope for similar tool calls. */
      scope?: 'once' | 'session' | 'workspace';
      toolKey?: string;
    }
  | {
      type: 'secretResponse';
      requestId: string;
      cancelled?: boolean;
      /** Field values from the secure form — never re-echoed to the webview. */
      values?: Record<string, string>;
      connectionId?: string;
      key?: string;
      label?: string;
    }
  | { type: 'listSecrets' }
  | {
      type: 'saveSecret';
      key: string;
      label?: string;
      kind?: 'credential' | 'connection';
      publicFields?: Record<string, string>;
      secretFields: Record<string, string>;
      id?: string;
    }
  | { type: 'deleteSecret'; id: string }
  | { type: 'deleteAllSecrets' }
  | { type: 'revealSecret'; id: string; field: string; requestId: string }
  | { type: 'hideSecret'; requestId: string }
  | { type: 'refreshMcp' }
  | { type: 'openCosmos'; path?: string }
  | { type: 'openCosmosConnectors' }
  | { type: 'restartClient' }
  | { type: 'installCli' }
  | { type: 'signIn' }
  | { type: 'signOut' }
  | { type: 'checkAuth' }
  | { type: 'refreshModels' }
  | { type: 'refreshUsage' }
  | { type: 'chooseDefaultModel' }
  | { type: 'openSettings' }
  | { type: 'openControlPanel' }
  | { type: 'setSurface'; surface: 'local' | 'cosmos'; sessionId?: string }
  | { type: 'setCosmosEnvironment'; environmentId: string }
  | { type: 'setCosmosProject'; projectId: string }
  | { type: 'createCosmosEnvironment' }
  | { type: 'createCosmosProject' }
  | { type: 'setCosmosExpert'; expertId: string }
  | { type: 'setCosmosAgent'; agentId: string }
  | { type: 'setCosmosPrivate'; enabled: boolean }
  | { type: 'pickCosmosFolder' }
  | { type: 'clearCosmosFolder' }
  | { type: 'refreshCosmos' }
  | { type: 'listCosmosVfs'; path?: string }
  | { type: 'uploadCosmosVfs'; vfsDirectory?: string }
  | { type: 'downloadCosmosVfs'; path: string; fileId?: string }
  | { type: 'deleteCosmosVfs'; path: string }
  | { type: 'openCosmosVfsInBrowser'; path?: string }
  | { type: 'connectIntegration'; integrationId: string }
  | { type: 'setupWebAgent' }
  | { type: 'openSharedBrowser'; url?: string }
  | { type: 'commentOnScreen' }
  | { type: 'deleteSession'; sessionId: string }
  | { type: 'deleteSessions'; sessionIds: string[] }
  | { type: 'pruneEmptySessions' }
  | { type: 'duplicateSession'; sessionId: string }
  | { type: 'renameSession'; sessionId: string; title: string }
  | { type: 'copySessionTranscript'; sessionId: string }
  | { type: 'exportSessionTranscript'; sessionId: string }
  | { type: 'deleteCosmosSession'; agentId: string }
  | { type: 'deleteCosmosSessions'; agentIds: string[] }
  | { type: 'renameCosmosSession'; agentId: string; name: string }
  | { type: 'archiveCosmosSession'; agentId: string }
  | { type: 'unarchiveCosmosSession'; agentId: string }
  | { type: 'pinCosmosSession'; agentId: string }
  | { type: 'unpinCosmosSession'; agentId: string }
  | { type: 'openBackgroundSubtask'; taskId: string }
  | { type: 'cancelBackgroundSubtask'; taskId: string }
  | { type: 'pushChatToCosmos'; sessionId?: string }
  | { type: 'openCosmosSession'; agentId: string }
  | { type: 'openSession'; sessionId: string }
  | { type: 'bringChatToLocal'; agentId?: string }
  | { type: 'retryWithHeavierModel'; turnId: string }
  | {
      type: 'escalationResponse';
      requestId: string;
      action: 'approve' | 'cancel' | 'pick';
      modelId?: string;
    }
  | { type: 'setAutoSettings'; settings: Partial<AutoSettings> }
  | { type: 'resetAutoSettings' };

/** Messages sent FROM Extension Host TO Webview */
export type ExtensionToWebviewMessage =
  | {
      type: 'initState';
      workspaceRoot: string | null;
      extraWorkspaces: string[];
      activeFile: ActiveFileInfo | null;
      model: ModelId;
      models: ModelOption[];
      thinkingEffort: ThinkingEffort;
      appMode: AppMode;
      permissionProfile: PermissionProfile;
      sandboxTerminal: boolean;
      sharedBrowser: boolean;
      gitlabUrl: string;
      cloudMode: boolean;
      surface: 'local' | 'cosmos';
      enableToolSearch: boolean;
      mcpServers: McpServerStatus[];
      cosmosBaseUrl: string;
      clientReady: boolean;
      statusMessage?: string;
      auth: AuthStateView;
      contextUsage: ContextUsage;
      session: ChatSessionInfo;
      usage: CreditSummary;
      cosmos: CosmosSnapshot;
      sessions: SavedSession[];
      agentChanges: AgentChangeReview[];
      backgroundTasks: BackgroundSubtaskSummary[];
      autoSettings: AutoSettings;
      secrets: SecretEntryView[];
      ideConnections: IdeConnectionView[];
    }
  | { type: 'activeFileChanged'; activeFile: ActiveFileInfo | null }
  | { type: 'workspacesUpdated'; workspaceRoot: string | null; extraWorkspaces: string[] }
  | { type: 'attachmentAdded'; attachment: ContextAttachment }
  | { type: 'mcpUpdated'; mcpServers: McpServerStatus[] }
  | { type: 'modelsUpdated'; models: ModelOption[]; model: ModelId }
  | { type: 'backgroundTasksUpdated'; tasks: BackgroundSubtaskSummary[] }
  | { type: 'authUpdated'; auth: AuthStateView }
  | { type: 'contextUsage'; usage: ContextUsage }
  | { type: 'usageUpdated'; usage: CreditSummary }
  | { type: 'cosmosUpdated'; cosmos: CosmosSnapshot }
  | { type: 'sessionUpdated'; session: ChatSessionInfo }
  | { type: 'sessionsUpdated'; sessions: SavedSession[] }
  | {
      type: 'sessionHistory';
      messages: Array<{ role: 'user' | 'assistant'; text: string }>;
      /** When set, webview ignores the payload if the user already switched away. */
      sessionId?: string;
    }
  | { type: 'sessionSwitchFailed'; sessionId?: string; message?: string }
  /** Host rejected a send before turnStart — webview must clear streaming/queue. */
  | { type: 'promptRejected'; message?: string }
  | { type: 'notice'; message: string }
  | { type: 'showStatusCard' }
  | { type: 'userEcho'; text: string }
  | { type: 'clientStatus'; ready: boolean; message?: string }
  | ({ type: 'turnStart'; turnId: string } & TurnModelRoute)
  | { type: 'thoughtChunk'; turnId: string; text: string }
  | { type: 'textChunk'; turnId: string; text: string }
  | {
      type: 'toolCallStart';
      turnId: string;
      toolCallId: string;
      title: string;
      filePath?: string;
      filePaths?: string[];
      kind?: string;
      /** Plain-English one-liner for the step / tool card. */
      detail?: string;
      /** Shell command when the tool is terminal/bash — shown as a copyable snippet. */
      command?: string;
    }
  | {
      type: 'toolCallEnd';
      turnId: string;
      toolCallId: string;
      status: 'success' | 'error';
      summary?: string;
      filePath?: string;
    }
  | {
      type: 'sessionAgentChanges';
      sessionId: string;
      reviews: AgentChangeReview[];
    }
  | {
      type: 'permissionRequest';
      requestId: string;
      title: string;
      detail: string;
      options: PermissionOptionView[];
      toolKey?: string;
    }
  | {
      type: 'secretRequest';
      requestId: string;
      title: string;
      detail?: string;
      keyHint?: string;
      fields: SecretFieldView[];
      connections?: IdeConnectionView[];
      mode: 'collect' | 'update';
      existingId?: string;
    }
  | { type: 'secretsUpdated'; secrets: SecretEntryView[]; ideConnections: IdeConnectionView[] }
  | {
      type: 'secretRevealed';
      requestId: string;
      id: string;
      field: string;
      value: string;
    }
  | ({ type: 'turnEnd'; turnId: string } & TurnModelRoute)
  | {
      type: 'turnUsageUpdated';
      turnId: string;
      creditDelta: number | null;
      sessionCredits: number | null;
      unit: string;
    }
  | { type: 'agentChangesReady'; review: AgentChangeReview }
  | {
      type: 'agentChangeProgress';
      turnId: string;
      review: AgentChangeReview;
    }
  | {
      type: 'agentChangeStatus';
      reviewId: string;
      fileId: string;
      status: AgentFileChange['status'];
    }
  | {
      type: 'autoEscalationHold';
      turnId: string;
      waitingForConfirm?: boolean;
    }
  | {
      type: 'autoEscalationBanner';
      turnId: string;
      kind: 'effort_up' | 'model_up';
      fromModel: string;
      toModel: string;
      fromEffort?: ThinkingEffort;
      toEffort?: ThinkingEffort;
      reason: string;
    }
  | {
      type: 'autoEscalationConfirm';
      requestId: string;
      turnId: string;
      fromModel: string;
      toModel: string;
      fromEffort?: ThinkingEffort;
      toEffort?: ThinkingEffort;
      reason: string;
      models: ModelOption[];
    }
  | { type: 'autoEscalationReleased'; turnId?: string }
  | { type: 'autoSettingsUpdated'; settings: AutoSettings }
  | { type: 'error'; message: string };
