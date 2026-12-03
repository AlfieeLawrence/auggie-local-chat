import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import {
  getAuthSnapshot,
  installCli,
  logout,
  openAuthSettings,
  startInteractiveLogin,
  type AuthSnapshot,
} from './auth';
import { AuggieManager } from './auggieManager';
import { GIT_IDENTITY_RULE } from './gitIdentity';
import { readGitOverview } from './gitInfo';
import { openSharedBrowser, setBrowserHighlightHandler } from './sharedBrowser';
import {
  attachAgentToProject,
  connectCosmosIntegration,
  archiveCosmosSession as archiveCosmosSessionCli,
  createCosmosEnvironment,
  createCosmosProject,
  createCosmosSession,
  deleteCosmosSession,
  getDefaultCosmosEnvironment,
  isPersonalVisibility,
  listCosmosAgents,
  listCosmosEnvironments,
  listCosmosExperts,
  listCosmosIntegrations,
  listCosmosProjects,
  pinCosmosSession as pinCosmosSessionCli,
  renameCosmosSession as renameCosmosSessionCli,
  downloadCosmosVfsFile,
  fetchCosmosSessionContext,
  listCosmosVfsFiles,
  parseCosmosTranscript,
  removeCosmosVfsFile,
  syncCosmosSession,
  unarchiveCosmosSession as unarchiveCosmosSessionCli,
  unpinCosmosSession as unpinCosmosSessionCli,
  uploadCosmosFile,
} from './cosmosCatalog';
import { inferContextWindow } from './auggieManager';
import {
  getCosmosConnectorsUrl,
  getCosmosHomeUrl,
  getCosmosSessionUrl,
  listConfiguredMcpServers,
} from './mcpStatus';
import {
  ensureDefaultModel,
  refreshModelCatalog,
  validateSavedDefault,
  type AvailableModel,
} from './models';
import { AutoMemory } from './autoMemory';
import {
  getNextEscalationStep,
  isAutoSelection,
  parseAutoMode,
  routeForSubtask as routeSubtask,
  routeForTurn as routeTurn,
  shouldAutoEscalate,
  type PriorRouteMemory,
} from './autoRouter';
import { routeForFixedModel } from './modelProfiles';
import { takeSessionHandoff, writeSessionHandoff } from './sessionHandoff';
import { connectionSecretKey, listIdePostgresConnections } from './postgresConnections';
import { SecretsManager, type SecretFieldSpec } from './secretsManager';
import type {
  AppMode,
  AgentChangeReview,
  AgentDiffPreviewLine,
  AgentFileChange,
  AutoSettings,
  BackgroundSubtaskSummary,
  AuthStateView,
  ContextAttachment,
  CosmosAgent,
  CosmosEnvironment,
  CosmosExpert,
  CosmosIntegration,
  CosmosProject,
  CosmosSnapshot,
  CosmosVfsEntry,
  CreditSummary,
  ExtensionToWebviewMessage,
  IdeConnectionView,
  ModelId,
  ModelOption,
  PermissionProfile,
  SecretEntryView,
  SecretFieldView,
  ThinkingEffort,
  TurnModelRoute,
  WebviewToExtensionMessage,
} from './types';
import { DEFAULT_AUTO_SETTINGS } from './types';
import {
  collectCreditSummary,
  recordModelCreditUsage,
  summarizeLedger,
  type ModelRateInfo,
} from './usageLedger';

interface StoredAgentFileChange extends AgentFileChange {
  beforeExisted: boolean;
  afterExisted: boolean;
  beforeSnapshot: string;
  afterSnapshot: string;
}

interface StoredAgentChangeReview extends AgentChangeReview {
  files: StoredAgentFileChange[];
  snapshotDirectory?: string;
}

interface TrackedAgentFile {
  path: string;
  beforeExisted: boolean;
  before: Buffer | null;
  /** Last committed bytes when capture may have raced past the write. */
  gitBefore?: Buffer | null;
  editorBefore?: string;
}

interface ActiveAgentTurn {
  turnId: string;
  snapshotDirectory: string;
  files: Map<string, TrackedAgentFile>;
  subtaskId?: string;
}

interface BackgroundSubtaskRecord {
  summary: BackgroundSubtaskSummary;
  manager: AuggieManager;
  answer: string;
  logs: string[];
  review?: AgentChangeReview;
  error?: string;
  cancelRequested?: boolean;
  finishPromise?: Promise<void>;
  panel?: vscode.WebviewPanel;
}

function readAutoSettings(): AutoSettings {
  const cfg = vscode.workspace.getConfiguration('auggieChat');
  const enabledModels = cfg.get<Record<string, boolean>>('auto.enabledModels', {}) ?? {};
  const roleOverrides = cfg.get<AutoSettings['roleOverrides']>('auto.roleOverrides', {}) ?? {};
  const escalationPolicy = cfg.get<AutoSettings['escalationPolicy']>('auto.escalationPolicy', 'notify');
  const bumpEffortFirst = cfg.get<boolean>('auto.bumpEffortFirst', true);
  const subtaskPolicy = cfg.get<AutoSettings['subtaskPolicy']>('auto.subtaskPolicy', 'auto');
  const memoryEnabled = cfg.get<boolean>('auto.memoryEnabled', true);
  return {
    enabledModels: enabledModels && typeof enabledModels === 'object' ? enabledModels : {},
    roleOverrides: roleOverrides && typeof roleOverrides === 'object' ? roleOverrides : {},
    escalationPolicy:
      escalationPolicy === 'confirm' || escalationPolicy === 'off' || escalationPolicy === 'notify'
        ? escalationPolicy
        : 'notify',
    bumpEffortFirst: Boolean(bumpEffortFirst),
    subtaskPolicy:
      subtaskPolicy === 'inherit' || subtaskPolicy === 'triage' || subtaskPolicy === 'auto'
        ? subtaskPolicy
        : 'auto',
    memoryEnabled: memoryEnabled !== false,
  };
}

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('auggieChat');
  return {
    model: cfg.get<string>('defaultModel', 'auto') as ModelId,
    thinkingEffort: cfg.get<ThinkingEffort>('thinkingEffort', 'medium'),
    appMode: cfg.get<AppMode>('appMode', 'interactive'),
    permissionProfile: cfg.get<PermissionProfile>('permissionProfile', 'assisted'),
    sandboxTerminal: cfg.get<boolean>('sandboxTerminal', true),
    sharedBrowser: cfg.get<boolean>('sharedBrowser', false),
    gitlabUrl: cfg.get<string>('gitlabUrl', ''),
    includeActiveFileByDefault: cfg.get<boolean>('includeActiveFileByDefault', true),
    cloudMode: cfg.get<boolean>('cloudMode', false),
    cosmosEnvironmentId: cfg.get<string>('cosmosEnvironmentId', ''),
    cosmosProjectId: cfg.get<string>('cosmosProjectId', ''),
    cosmosExpertId: cfg.get<string>('cosmosExpertId', ''),
    cosmosAgentId: cfg.get<string>('cosmosAgentId', ''),
    cosmosFolder: cfg.get<string>('cosmosFolder', ''),
    cosmosPrivate: cfg.get<boolean>('cosmosPrivate', true),
    enableToolSearch: cfg.get<boolean>('enableToolSearch', false),
    importIdeMcp: cfg.get<boolean>('importIdeMcp', true),
    cosmosBaseUrl: cfg.get<string>('cosmosBaseUrl', 'https://cosmos.augmentcode.com'),
    auggiePath: cfg.get<string>('auggiePath', 'auggie'),
    apiUrl: cfg.get<string>('apiUrl', ''),
    auto: readAutoSettings(),
  };
}

function activeFileInfo(): { path: string; label: string } | null {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== 'file') {
    return null;
  }
  const fsPath = editor.document.uri.fsPath;
  return { path: fsPath, label: path.basename(fsPath) };
}

function toAuthView(snap: AuthSnapshot): AuthStateView {
  return {
    phase: snap.phase,
    cliInstalled: snap.cliInstalled,
    cliVersion: snap.cliVersion,
    signedIn: snap.signedIn,
    accountLabel: snap.accountLabel,
    message: snap.message,
  };
}

export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = 'auggieChat.sidebarView';

  private view?: vscode.WebviewView;
  private manager: AuggieManager;
  private disposables: vscode.Disposable[] = [];
  private model: ModelId;
  private runtimeModel: ModelId;
  private models: AvailableModel[] = [];
  private thinkingEffort: ThinkingEffort;
  private appMode: AppMode;
  private permissionProfile: PermissionProfile;
  private sandboxTerminal: boolean;
  private sharedBrowser: boolean;
  private cloudMode: boolean;
  private surface: 'local' | 'cosmos' = 'local';
  private cosmosEnvironmentId: string;
  private cosmosProjectId: string;
  private cosmosExpertId: string;
  private cosmosAgentId: string;
  /** Synced local session file used with `--session` when opening a Cosmos chat. */
  private cosmosSessionPath = '';
  private cosmosFolder: string;
  private cosmosPrivate: boolean;
  private environments: CosmosEnvironment[] = [];
  private projects: CosmosProject[] = [];
  private integrations: CosmosIntegration[] = [];
  private auggieStatus?: vscode.StatusBarItem;
  private experts: CosmosExpert[] = [];
  private agents: CosmosAgent[] = [];
  private cosmosStatus = 'Cosmos stays off until you choose it.';
  private cosmosVfsPath = '';
  private cosmosVfsEntries: CosmosVfsEntry[] = [];
  private cosmosVfsStatus = 'Open Cosmos Files to browse the Augment VFS.';
  private pendingCosmos = false;
  private readonly extraWebviews = new Set<vscode.Webview>();
  private controlPanel?: vscode.WebviewPanel;
  private enableToolSearch: boolean;
  private importIdeMcp: boolean;
  private auth: AuthStateView = {
    phase: 'checking',
    cliInstalled: false,
    signedIn: false,
    message: 'Checking Auggie setup…',
  };
  private readonly mcpConfigPath: string;
  private readonly gitRulePath: string;
  private pendingBrowserHighlight = '';
  private readonly usageLedgerPath: string;
  private usage: CreditSummary;
  private currentChatAuggieId: string | null = null;
  private usageInFlight = false;
  private usagePending = false;
  private pendingAssign = false;
  private usageWaiters: Array<() => void> = [];
  private turnCreditBaseline = new Map<string, number | null>();
  private bootstrapping = false;
  private bootstrapped = false;
  private readonly agentChangesDirectory: string;
  private readonly agentChangesIndexPath: string;
  private agentChangeReviews: StoredAgentChangeReview[] = [];
  private activeAgentTurns = new Map<string, ActiveAgentTurn>();
  private agentChangeWatchers: vscode.Disposable[] = [];
  private agentChangeProgressTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private backgroundSubtasks = new Map<string, BackgroundSubtaskRecord>();
  private activeParentTask = '';
  private readonly temporaryImagePaths = new Set<string>();
  private latestTerminalContext: { name: string; command: string; cwd: string; output: string } | null = null;
  private autoSettings: AutoSettings = { ...DEFAULT_AUTO_SETTINGS };
  private autoMemory: AutoMemory;
  private priorAutoRoute?: PriorRouteMemory;
  /** Resolved route for the in-flight parent turn (subtask inherit). */
  private activeTurnRoute?: TurnModelRoute;
  private lastTurnRouteById = new Map<string, TurnModelRoute>();
  private turnToolErrors = new Map<string, number>();
  private turnCancelled = new Set<string>();
  private turnPermissionDenied = new Set<string>();
  private escalationHold = false;
  private pendingEscalation?: {
    requestId: string;
    turnId: string;
    prompt: string;
    attachments: ContextAttachment[];
    next: TurnModelRoute;
  };
  private lastUserPrompt = '';
  private lastUserAttachments: ContextAttachment[] = [];
  private readonly secretsManager: SecretsManager;
  private pendingSecretRequests = new Map<
    string,
    {
      resolve: (result: {
        cancelled: boolean;
        values?: Record<string, string>;
        connectionId?: string;
        key?: string;
        label?: string;
      }) => void;
      fields: SecretFieldSpec[];
      mode: 'collect' | 'update';
      existingId?: string;
      keyHint?: string;
    }
  >();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly globalStorageUri: vscode.Uri,
    secrets: vscode.SecretStorage,
    globalState: vscode.Memento,
  ) {
    this.secretsManager = new SecretsManager(secrets, globalState);
    const cfg = getConfig();
    this.model = cfg.model;
    // Never seed ACP with virtual Auto ids (auto / auto:efficient / auto:max).
    this.runtimeModel = isAutoSelection(cfg.model) ? '' : cfg.model;
    this.thinkingEffort = cfg.thinkingEffort;
    this.appMode = cfg.appMode;
    this.permissionProfile = cfg.permissionProfile;
    this.sandboxTerminal = cfg.sandboxTerminal;
    this.sharedBrowser = cfg.sharedBrowser;
    this.cloudMode = cfg.cloudMode;
    this.surface = cfg.cloudMode ? 'cosmos' : 'local';
    this.cosmosEnvironmentId = cfg.cosmosEnvironmentId;
    this.cosmosProjectId = cfg.cosmosProjectId;
    this.cosmosExpertId = cfg.cosmosExpertId;
    this.cosmosAgentId = cfg.cosmosAgentId;
    this.cosmosFolder = cfg.cosmosFolder;
    this.cosmosPrivate = cfg.cosmosPrivate;
    this.enableToolSearch = cfg.enableToolSearch;
    this.importIdeMcp = cfg.importIdeMcp;
    this.autoSettings = cfg.auto;
    this.mcpConfigPath = path.join(globalStorageUri.fsPath, 'merged-mcp.json');
    this.gitRulePath = path.join(globalStorageUri.fsPath, 'git-identity.md');
    fs.mkdirSync(globalStorageUri.fsPath, { recursive: true });
    this.agentChangesDirectory = path.join(globalStorageUri.fsPath, 'agent-changes');
    this.agentChangesIndexPath = path.join(this.agentChangesDirectory, 'reviews.json');
    fs.mkdirSync(this.agentChangesDirectory, { recursive: true });
    this.loadAgentChangeReviews();
    fs.writeFileSync(this.gitRulePath, GIT_IDENTITY_RULE, 'utf8');
    this.usageLedgerPath = path.join(globalStorageUri.fsPath, 'usage-ledger.json');
    this.usage = this.ledgerSummary(null);
    this.autoMemory = new AutoMemory(
      globalStorageUri.fsPath,
      (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? cfg.cosmosFolder) || 'no-workspace',
      { enabled: cfg.auto.memoryEnabled },
    );

    this.manager = new AuggieManager((msg) => this.onManagerMessage(msg), {
      model: this.runtimeModel,
      thinkingEffort: this.thinkingEffort,
      appMode: this.appMode,
      permissionProfile: this.permissionProfile,
      sandboxTerminal: this.sandboxTerminal,
      sharedBrowser: this.sharedBrowser,
      cloudMode: this.cloudMode,
      cosmosAgentId: this.cosmosAgentId,
      cosmosFolder: this.cosmosFolder,
      cosmosEnvironmentId: this.cosmosEnvironmentId,
      cosmosEnvironmentLabel: this.environmentLabel(),
      cosmosProjectName: this.projectLabel(),
      cosmosPrivate: this.cosmosPrivate,
      enableToolSearch: this.enableToolSearch,
      importIdeMcp: this.importIdeMcp,
      auggiePath: cfg.auggiePath,
      apiUrl: cfg.apiUrl || undefined,
      mcpConfigPath: this.mcpConfigPath,
      gitRulePath: this.gitRulePath,
      sessionStorageRoot: this.globalStorageUri.fsPath,
    });
    this.manager.moveSession = (folderPath) => this.moveSessionTo(folderPath);
    this.manager.shareFile = (filePath) => this.shareFileWithCosmos(filePath);
    this.wireSecretTools(this.manager);
    this.syncBackgroundSubtaskHooks();
    const onTerminalExecutionStart = vscode.window.onDidStartTerminalShellExecution;
    if (typeof onTerminalExecutionStart === 'function') {
      this.disposables.push(onTerminalExecutionStart.call(vscode.window, (event) => {
        const terminal = event.terminal;
        const execution = event.execution;
        const context = {
          name: terminal.name,
          command: execution.commandLine.value,
          cwd: execution.cwd?.fsPath ?? '',
          output: '',
        };
        this.latestTerminalContext = context;
        void (async () => {
          try {
            for await (const chunk of execution.read()) {
              context.output = (context.output + chunk).slice(-24_000);
              this.latestTerminalContext = context;
            }
          } catch {
            // Shell integration may not expose output for every terminal.
          }
        })();
      }));
    }
    setBrowserHighlightHandler((text) => this.deliverBrowserHighlight(text));
    this.disposables.push(this.createTransferStatusItems());

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.post({ type: 'activeFileChanged', activeFile: activeFileInfo() });
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(async () => {
        this.post({
          type: 'workspacesUpdated',
          workspaceRoot: this.manager.workspaceRoot,
          extraWorkspaces: this.manager.extraWorkspaces,
        });
        if (this.auth.phase === 'ok') {
          await this.manager.restart();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('auggieChat')) {
          return;
        }
        const next = getConfig();
        const needsAcpRestart =
          e.affectsConfiguration('auggieChat.appMode') ||
          e.affectsConfiguration('auggieChat.permissionProfile') ||
          e.affectsConfiguration('auggieChat.sandboxTerminal') ||
          e.affectsConfiguration('auggieChat.thinkingEffort') ||
          e.affectsConfiguration('auggieChat.cloudMode') ||
          e.affectsConfiguration('auggieChat.enableToolSearch') ||
          e.affectsConfiguration('auggieChat.importIdeMcp') ||
          e.affectsConfiguration('auggieChat.auggiePath') ||
          e.affectsConfiguration('auggieChat.apiUrl');
        this.model = next.model;
        this.runtimeModel = this.resolveRuntimeModel(this.model, this.runtimeModel);
        this.thinkingEffort = next.thinkingEffort;
        this.appMode = next.appMode;
        this.permissionProfile = next.permissionProfile;
        this.sandboxTerminal = next.sandboxTerminal;
        this.sharedBrowser = next.sharedBrowser;
        this.cloudMode = next.cloudMode;
        this.cosmosEnvironmentId = next.cosmosEnvironmentId;
        this.cosmosProjectId = next.cosmosProjectId;
        this.cosmosExpertId = next.cosmosExpertId;
        this.cosmosAgentId = next.cosmosAgentId;
        this.cosmosFolder = next.cosmosFolder;
        this.cosmosPrivate = next.cosmosPrivate;
        this.enableToolSearch = next.enableToolSearch;
        this.importIdeMcp = next.importIdeMcp;
        this.autoSettings = next.auto;
        this.manager.updateSettings({
          model: this.runtimeModel,
          thinkingEffort: next.thinkingEffort,
          appMode: next.appMode,
          permissionProfile: next.permissionProfile,
          sandboxTerminal: next.sandboxTerminal,
          sharedBrowser: next.sharedBrowser,
          cloudMode: next.cloudMode,
          cosmosAgentId: next.cosmosAgentId,
          cosmosFolder: next.cosmosFolder,
          cosmosEnvironmentId: next.cosmosEnvironmentId,
          cosmosProjectName: this.projectLabel(),
          cosmosPrivate: next.cosmosPrivate,
          enableToolSearch: next.enableToolSearch,
          importIdeMcp: next.importIdeMcp,
          auggiePath: next.auggiePath,
          apiUrl: next.apiUrl || undefined,
          mcpConfigPath: this.mcpConfigPath,
        });
        if (needsAcpRestart && this.auth.phase === 'ok') {
          void this.restartKeepingContext();
        }
        void this.pushInitState();
      }),
    );
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(
      (msg: WebviewToExtensionMessage) => {
        void this.handleMessage(msg);
      },
      undefined,
      this.disposables,
    );
    webviewView.onDidDispose(
      () => {
        if (this.view === webviewView) {
          this.view = undefined;
        }
      },
      undefined,
      this.disposables,
    );
  }

  private post(msg: ExtensionToWebviewMessage): void {
    void this.view?.webview.postMessage(msg);
    for (const webview of this.extraWebviews) {
      void webview.postMessage(msg);
    }
  }

  private async pushInitState(): Promise<void> {
    const cfg = getConfig();
    this.post({
      type: 'initState',
      workspaceRoot: this.manager.workspaceRoot,
      extraWorkspaces: this.manager.extraWorkspaces,
      activeFile: activeFileInfo(),
      model: this.model,
      models: this.modelOptions(),
      thinkingEffort: this.thinkingEffort,
      appMode: this.appMode,
      permissionProfile: this.permissionProfile,
      sandboxTerminal: this.sandboxTerminal,
      sharedBrowser: this.sharedBrowser,
      gitlabUrl: cfg.gitlabUrl,
      cloudMode: this.cloudMode,
      surface: this.surface,
      enableToolSearch: this.enableToolSearch,
      mcpServers: listConfiguredMcpServers(),
      cosmosBaseUrl: cfg.cosmosBaseUrl,
      clientReady: this.manager.isReady,
      statusMessage: this.auth.message,
      auth: this.auth,
      contextUsage: this.manager.contextUsage,
      session: this.manager.sessionInfo,
      usage: this.usage,
      cosmos: this.cosmosSnapshot(),
      sessions: this.manager.listSessions(),
      agentChanges: this.agentChangesForSession(this.manager.sessionInfo.id),
      backgroundTasks: this.backgroundTaskSummaries(),
      autoSettings: this.autoSettings,
      secrets: this.secretViews(),
      ideConnections: this.ideConnectionViews(),
    });
    this.updateStatusItem();
  }

  /** Check CLI → auth → models → start client. Called on every sidebar ready / refresh. */
  async bootstrap(options?: { promptDefault?: boolean }): Promise<void> {
    if (this.bootstrapping) {
      return;
    }
    if (this.bootstrapped && !options?.promptDefault) {
      await this.pushInitState();
      return;
    }
    this.bootstrapping = true;
    try {
      const cfg = getConfig();
      const snap = await getAuthSnapshot(cfg.auggiePath);
      this.auth = toAuthView(snap);
      this.post({ type: 'authUpdated', auth: this.auth });
      await this.pushInitState();

      if (snap.phase !== 'ok') {
        // Stay gated in the webview until CLI + sign-in succeed.
        return;
      }

      const catalog = await refreshModelCatalog(cfg.auggiePath);
      this.models = catalog.models;

      if (!catalog.models.length) {
        // Offline / expired token / empty catalog — do not start an ACP restart loop.
        this.post({
          type: 'clientStatus',
          ready: false,
          message:
            'No models returned from your Augment account. Check your network connection or run `auggie login`, then Restart Client.',
        });
        await this.pushInitState();
        this.bootstrapped = true;
        return;
      }

      const configured = vscode.workspace
        .getConfiguration('auggieChat')
        .get<boolean>('defaultModelConfigured', false);

      if (options?.promptDefault || !configured) {
        const picked = await ensureDefaultModel(catalog);
        if (picked) {
          this.model = picked;
        }
      } else {
        const valid = validateSavedDefault(catalog);
        if (valid) {
          this.model = valid;
          if (valid !== cfg.model) {
            await vscode.workspace
              .getConfiguration('auggieChat')
              .update('defaultModel', valid, vscode.ConfigurationTarget.Global);
            void vscode.window.showInformationMessage(
              `Default model updated to ${valid} (previous selection no longer available).`,
            );
          }
        }
      }

      this.runtimeModel = this.resolveRuntimeModel(this.model, this.runtimeModel);
      this.manager.updateSettings({
        model: this.runtimeModel,
        thinkingEffort: this.thinkingEffort,
        appMode: this.appMode,
        permissionProfile: this.permissionProfile,
        sandboxTerminal: this.sandboxTerminal,
        sharedBrowser: this.sharedBrowser,
        cloudMode: this.cloudMode,
      cosmosAgentId: this.cosmosAgentId,
      cosmosFolder: this.cosmosFolder,
      cosmosEnvironmentId: this.cosmosEnvironmentId,
      cosmosEnvironmentLabel: this.environmentLabel(),
      cosmosProjectName: this.projectLabel(),
      cosmosPrivate: this.cosmosPrivate,
        enableToolSearch: this.enableToolSearch,
        importIdeMcp: this.importIdeMcp,
        auggiePath: cfg.auggiePath,
        apiUrl: cfg.apiUrl || undefined,
        mcpConfigPath: this.mcpConfigPath,
      });

      this.post({
        type: 'modelsUpdated',
        models: this.modelOptions(),
        model: this.model,
      });

      await this.pushInitState();
      this.consumeHandoff();
      this.bootstrapped = true;
      // Local always; Cosmos only when a session is already bound (--cloud-agent).
      if (this.surface === 'local') {
        void this.manager.ensureClient();
      } else if (this.cosmosAgentId.trim()) {
        void this.manager.ensureClient();
      }
      void this.refreshUsage(false);
      void this.refreshCosmos();
    } finally {
      this.bootstrapping = false;
    }
  }

  private async handleMessage(msg: WebviewToExtensionMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        // Paint the shell immediately; auth/models/client continue in background.
        // Dev Extension Host cold-start is slower than a packaged install — that is expected.
        await this.pushInitState();
        void this.bootstrap();
        break;

      case 'installCli': {
        this.post({
          type: 'clientStatus',
          ready: false,
          message: 'Installing @augmentcode/auggie globally…',
        });
        const result = await installCli();
        if (!result.ok) {
          this.post({ type: 'error', message: result.detail });
          // Also offer a terminal for manual install
          const termOptions: vscode.TerminalOptions = { name: 'Auggie Install' };
          if (process.platform === 'win32') {
            termOptions.shellPath = 'cmd.exe';
            termOptions.shellArgs = ['/d', '/k'];
          }
          const term =
            vscode.window.terminals.find((t) => t.name === 'Auggie Install') ??
            vscode.window.createTerminal(termOptions);
          term.show(true);
          term.sendText('npm.cmd install -g @augmentcode/auggie');
        } else {
          void vscode.window.showInformationMessage('Auggie CLI installed.');
        }
        await this.bootstrap({ promptDefault: true });
        break;
      }

      case 'signIn': {
        await startInteractiveLogin(getConfig().auggiePath);
        void vscode.window.showInformationMessage(
          'Complete sign-in in the Auggie Login terminal, then click “I’ve signed in” in the chat panel.',
        );
        break;
      }

      case 'checkAuth':
        this.bootstrapped = false;
        await this.bootstrap({ promptDefault: true });
        break;

      case 'signOut': {
        const result = await logout();
        void vscode.window.showInformationMessage(result.detail);
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('defaultModelConfigured', false, vscode.ConfigurationTarget.Global);
        this.models = [];
        await this.recreateManager();
        this.bootstrapped = false;
        await this.bootstrap();
        break;
      }

      case 'refreshModels': {
        const cfg = getConfig();
        const catalog = await refreshModelCatalog(cfg.auggiePath);
        this.models = catalog.models;
        const valid = validateSavedDefault(catalog);
        if (valid) {
          this.model = valid;
        }
        const previousRuntimeModel = this.runtimeModel;
        this.runtimeModel = this.resolveRuntimeModel(this.model, previousRuntimeModel);
        if (
          this.auth.phase === 'ok' &&
          !isAutoSelection(this.model) &&
          previousRuntimeModel !== this.runtimeModel
        ) {
          await this.manager.setModelForNextTurn(this.runtimeModel);
        } else {
          this.manager.updateSettings({ model: this.runtimeModel });
        }
        this.post({
          type: 'modelsUpdated',
          models: this.modelOptions(),
          model: this.model,
        });
        break;
      }

      case 'chooseDefaultModel': {
        const cfg = getConfig();
        const catalog = await refreshModelCatalog(cfg.auggiePath);
        this.models = catalog.models;
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('defaultModelConfigured', false, vscode.ConfigurationTarget.Global);
        const picked = await ensureDefaultModel(catalog);
        if (picked) {
          this.model = picked;
          this.runtimeModel = this.resolveRuntimeModel(this.model, this.runtimeModel);
          if (!isAutoSelection(this.model)) {
            await this.manager.setModelForNextTurn(this.runtimeModel);
          } else {
            this.manager.updateSettings({ model: this.runtimeModel });
          }
        }
        await this.pushInitState();
        break;
      }

      case 'openSettings':
        await openAuthSettings();
        break;

      case 'sendPrompt': {
        const rejectPrompt = (message: string): void => {
          this.post({ type: 'promptRejected', message });
          this.post({ type: 'error', message });
        };
        if (this.auth.phase !== 'ok') {
          rejectPrompt('Finish CLI install and sign-in before chatting.');
          break;
        }
        if (this.surface === 'cosmos') {
          const bound = await this.ensureBoundCosmosSession();
          if (!bound) {
            // ensureBoundCosmosSession posts the specific error; this only unlocks the composer.
            this.post({ type: 'promptRejected' });
            break;
          }
        }
        let attachments = msg.attachments ?? [];
        if (this.surface === 'cosmos') {
          attachments = await this.uploadExplicitAttachments(attachments);
        }
        const cfg = getConfig();
        const includeActiveFile =
          typeof msg.includeActiveFile === 'boolean'
            ? msg.includeActiveFile
            : cfg.includeActiveFileByDefault;
        if (includeActiveFile && this.surface === 'local') {
          const active = activeFileInfo();
          if (active && !attachments.some((a) => a.path === active.path)) {
            attachments = [
              { type: 'file', label: active.label, path: active.path },
              ...attachments,
            ];
          }
        }
        for (const a of attachments) {
          if (a.type === 'folder') {
            this.manager.addExternalFolder(a.path);
          }
        }
        const expanded = this.expandSlashCommand(msg.prompt, attachments);
        attachments = expanded.attachments;
        this.lastUserPrompt = expanded.prompt;
        this.lastUserAttachments = attachments;
        // Auto is Local-only. Cosmos uses a concrete catalog model.
        const route =
          this.surface === 'cosmos'
            ? this.routeForCosmosTurn()
            : this.routeForTurn(expanded.prompt, attachments);
        if (route.blocked || !route.modelId) {
          rejectPrompt(
            route.routeReason ??
              (this.surface === 'cosmos'
                ? 'Pick a fixed model for Cosmos (Auto is Local-only).'
                : 'All Auto models are disabled in Settings. Enable at least one model in Auto Routing or select a fixed model.'),
          );
          break;
        }
        const temporaryImages = attachments
          .filter((attachment) => this.temporaryImagePaths.has(attachment.path))
          .map((attachment) => attachment.path);
        this.activeParentTask = expanded.prompt;
        try {
          await this.manager.sendPrompt(expanded.prompt, attachments, route);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          rejectPrompt(`Could not send message: ${message}`);
        } finally {
          this.activeParentTask = '';
          for (const imagePath of temporaryImages) {
            this.temporaryImagePaths.delete(imagePath);
            try {
              fs.rmSync(imagePath, { force: true });
            } catch {
              // A cleanup failure should not block the chat.
            }
          }
        }
        break;
      }

      case 'attachImage':
        this.attachPastedImage(msg.name, msg.mimeType, msg.dataUrl);
        break;

      case 'attachGitDiff':
        this.attachGitDiff();
        break;

      case 'attachTerminal':
        this.attachTerminalContext();
        break;

      case 'attachPastSession':
        await this.attachPastSession();
        break;

      case 'reviewAgentFile':
        await this.openAgentFileDiff(msg.reviewId, msg.fileId);
        break;

      case 'keepAgentFile':
        await this.keepAgentFile(msg.reviewId, msg.fileId);
        break;

      case 'undoAgentFile':
        await this.undoAgentFile(msg.reviewId, msg.fileId);
        break;

      case 'undoAgentTurn':
        await this.undoAgentTurn(msg.reviewId);
        break;

      case 'cancelPrompt': {
        const activeTurn = this.manager.activeTurnId;
        if (activeTurn) {
          this.turnCancelled.add(activeTurn);
        }
        for (const turnId of this.lastTurnRouteById.keys()) {
          this.turnCancelled.add(turnId);
        }
        this.pendingEscalation = undefined;
        this.releaseEscalationHold(activeTurn ?? undefined);
        await this.manager.cancel();
        break;
      }

      case 'retryWithHeavierModel':
        await this.retryWithHeavierModel(msg.turnId);
        break;

      case 'escalationResponse':
        await this.handleEscalationResponse(msg.requestId, msg.action, msg.modelId);
        break;

      case 'setAutoSettings':
        await this.applyAutoSettings(msg.settings);
        break;

      case 'resetAutoSettings':
        await this.applyAutoSettings({ ...DEFAULT_AUTO_SETTINGS }, true);
        break;

      case 'openBackgroundSubtask':
        this.openBackgroundSubtask(msg.taskId);
        break;

      case 'cancelBackgroundSubtask':
        await this.cancelBackgroundSubtask(msg.taskId);
        break;

      case 'removeTemporaryAttachment':
        if (this.temporaryImagePaths.delete(msg.path)) {
          try {
            fs.rmSync(msg.path, { force: true });
          } catch {
            // A removed composer chip should not block the chat.
          }
        }
        break;

      case 'newChat':
        this.currentChatAuggieId = null;
        this.usage = this.ledgerSummary(null);
        if (this.surface === 'cosmos') {
          this.cosmosAgentId = '';
          this.cosmosSessionPath = '';
          await this.saveChatConfig('cosmosAgentId', '');
          this.syncRuntime();
          if (this.auth.phase === 'ok') {
            await this.manager.newSession();
          }
          this.post({ type: 'sessionHistory', messages: [] });
          await this.pushInitState();
          break;
        }
        if (this.auth.phase === 'ok') {
          await this.manager.newSession();
        }
        await this.openView();
        await this.pushInitState();
        break;

      case 'discardEmptySession': {
        const removed = await this.manager.discardEmptySession(msg.sessionId);
        if (removed) {
          this.post({ type: 'sessionsUpdated', sessions: this.manager.listSessions() });
        }
        break;
      }

      case 'pruneEmptySessions': {
        this.post({ type: 'sessionsUpdated', sessions: this.manager.listSessions() });
        break;
      }

      case 'openSession': {
        this.releaseEscalationHold();
        if (this.manager.isTurning) {
          await this.manager.cancel();
        }
        const opened = await this.manager.openSession(msg.sessionId, { forceClient: true });
        if (!opened) {
          this.post({
            type: 'sessionSwitchFailed',
            sessionId: msg.sessionId,
            message: 'That saved session could not be opened.',
          });
          this.post({ type: 'notice', message: 'That saved session could not be opened.' });
          await this.pushInitState();
          break;
        }
        // Session transcript is already streamed via sessionHistory — skip full init remount.
        this.currentChatAuggieId = null;
        this.usage = this.ledgerSummary(null);
        this.post({ type: 'usageUpdated', usage: this.usage });
        this.post({
          type: 'sessionAgentChanges',
          sessionId: this.manager.sessionInfo.id,
          reviews: this.agentChangesForSession(this.manager.sessionInfo.id),
        });
        break;
      }

      case 'deleteSession':
        await this.deleteSessions([msg.sessionId]);
        break;

      case 'deleteSessions':
        await this.deleteSessions(msg.sessionIds);
        break;

      case 'duplicateSession':
        await this.duplicateSession(msg.sessionId);
        break;

      case 'renameSession':
        await this.renameSession(msg.sessionId, msg.title);
        break;

      case 'copySessionTranscript':
        await this.copySessionTranscript(msg.sessionId);
        break;

      case 'exportSessionTranscript':
        await this.exportSessionTranscript(msg.sessionId);
        break;

      case 'deleteCosmosSession':
        await this.deleteCosmosSessions([msg.agentId]);
        break;

      case 'deleteCosmosSessions':
        await this.deleteCosmosSessions(msg.agentIds);
        break;

      case 'renameCosmosSession':
        await this.renameCosmosSession(msg.agentId, msg.name);
        break;

      case 'archiveCosmosSession':
        await this.setCosmosSessionArchived(msg.agentId, true);
        break;

      case 'unarchiveCosmosSession':
        await this.setCosmosSessionArchived(msg.agentId, false);
        break;

      case 'pinCosmosSession':
        await this.setCosmosSessionPinned(msg.agentId, true);
        break;

      case 'unpinCosmosSession':
        await this.setCosmosSessionPinned(msg.agentId, false);
        break;

      case 'refreshUsage':
        void this.refreshUsage(false);
        void this.refreshContextMeter();
        break;

      case 'restartClient':
        this.bootstrapped = false;
        await this.bootstrap();
        if (this.auth.phase === 'ok') {
          await this.manager.restart();
        }
        await this.pushInitState();
        break;

      case 'setModel':
        this.model = msg.model;
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('defaultModel', this.model, vscode.ConfigurationTarget.Global);
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('defaultModelConfigured', true, vscode.ConfigurationTarget.Global);
        this.runtimeModel = this.resolveRuntimeModel(this.model, this.runtimeModel);
        if (this.auth.phase === 'ok' && !isAutoSelection(this.model)) {
          await this.manager.setModelForNextTurn(this.runtimeModel);
        } else {
          this.manager.updateSettings({ model: this.runtimeModel });
        }
        await this.pushInitState();
        break;

      case 'setThinkingEffort':
        this.thinkingEffort = msg.effort;
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('thinkingEffort', msg.effort, vscode.ConfigurationTarget.Global);
        this.manager.updateSettings({ thinkingEffort: msg.effort });
        await this.restartKeepingContext('Thinking effort updated; conversation context reattached.');
        await this.pushInitState();
        break;

      case 'setAppMode':
        this.appMode = msg.mode;
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('appMode', msg.mode, vscode.ConfigurationTarget.Global);
        this.manager.updateSettings({ appMode: msg.mode });
        await this.restartKeepingContext('Mode updated; conversation context reattached.');
        await this.pushInitState();
        break;

      case 'setPermissionProfile':
        this.permissionProfile = msg.profile;
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('permissionProfile', msg.profile, vscode.ConfigurationTarget.Global);
        this.manager.updateSettings({ permissionProfile: msg.profile });
        await this.restartKeepingContext('Permissions updated; conversation context reattached.');
        await this.pushInitState();
        break;

      case 'setSandboxTerminal':
        this.sandboxTerminal = msg.enabled;
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('sandboxTerminal', msg.enabled, vscode.ConfigurationTarget.Global);
        this.manager.updateSettings({ sandboxTerminal: msg.enabled });
        await this.restartKeepingContext('Terminal sandbox updated; conversation context reattached.');
        await this.pushInitState();
        break;

      case 'setSharedBrowser':
        this.sharedBrowser = msg.enabled;
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('sharedBrowser', msg.enabled, vscode.ConfigurationTarget.Global);
        this.manager.updateSettings({ sharedBrowser: msg.enabled });
        if (msg.enabled) {
          const detail = await openSharedBrowser(getConfig().gitlabUrl);
          this.post({ type: 'notice', message: detail });
        }
        await this.pushInitState();
        break;

      case 'setCloudMode':
        await this.setCloudStreaming(msg.enabled);
        break;

      case 'setSurface':
        await this.showSurface(msg.surface, msg.sessionId);
        break;

      case 'setCosmosEnvironment':
        this.cosmosEnvironmentId = msg.environmentId;
        await this.saveChatConfig('cosmosEnvironmentId', msg.environmentId);
        this.syncRuntime();
        await this.pushInitState();
        break;

      case 'setCosmosProject':
        this.cosmosProjectId = msg.projectId;
        await this.saveChatConfig('cosmosProjectId', msg.projectId);
        this.syncRuntime();
        await this.pushInitState();
        break;

      case 'createCosmosEnvironment':
        await this.promptCreateEnvironment();
        break;

      case 'createCosmosProject':
        await this.promptCreateProject();
        break;

      case 'openCosmosSession':
        await this.openCosmosSession(msg.agentId);
        break;

      case 'setCosmosExpert':
        this.cosmosExpertId = msg.expertId;
        await this.saveChatConfig('cosmosExpertId', msg.expertId);
        await this.pushInitState();
        break;

      case 'setCosmosAgent':
        this.cosmosAgentId = msg.agentId;
        await this.saveChatConfig('cosmosAgentId', msg.agentId);
        this.syncRuntime();
        if (this.surface === 'cosmos' && this.auth.phase === 'ok' && msg.agentId.trim()) {
          await this.manager.restart();
        }
        await this.pushInitState();
        break;

      case 'setCosmosPrivate':
        this.cosmosPrivate = msg.enabled;
        await this.saveChatConfig('cosmosPrivate', msg.enabled);
        this.syncRuntime();
        await this.refreshCosmos();
        await this.pushInitState();
        break;

      case 'pickCosmosFolder':
        await this.pickCosmosFolder();
        break;

      case 'clearCosmosFolder':
        await this.setCosmosFolder('');
        break;

      case 'refreshCosmos':
        await this.refreshCosmos();
        await this.pushInitState();
        break;

      case 'listCosmosVfs':
        await this.refreshCosmosVfs(msg.path);
        break;

      case 'uploadCosmosVfs':
        await this.uploadToCosmosVfs(msg.vfsDirectory);
        break;

      case 'downloadCosmosVfs':
        await this.downloadFromCosmosVfs(msg.path, msg.fileId);
        break;

      case 'deleteCosmosVfs':
        await this.deleteFromCosmosVfs(msg.path);
        break;

      case 'openCosmosVfsInBrowser':
        await this.openCosmosVfsInBrowser(msg.path);
        break;

      case 'connectIntegration':
        await this.connectIntegration(msg.integrationId);
        break;

      case 'setupWebAgent':
        await this.setupWebAgent();
        break;

      case 'openSharedBrowser':
        await this.enableSharedBrowser(msg.url);
        break;

      case 'commentOnScreen':
        await this.commentOnScreen();
        break;

      case 'pushChatToCosmos':
        await this.pushChatToCosmos(msg.sessionId);
        break;

      case 'bringChatToLocal':
        await this.bringChatToLocal(msg.agentId);
        break;

      case 'openControlPanel':
        this.openControlPanel();
        break;

      case 'setEnableToolSearch':
        this.enableToolSearch = msg.enabled;
        this.manager.updateSettings({ enableToolSearch: msg.enabled });
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('enableToolSearch', msg.enabled, vscode.ConfigurationTarget.Global);
        if (this.auth.phase === 'ok') {
          await this.manager.restart();
        }
        await this.pushInitState();
        break;

      case 'pickFile':
        await this.pickFile();
        break;

      case 'pickOpenFile':
        await this.pickOpenFile();
        break;

      case 'pinActiveFile':
        await this.pinActiveFile();
        break;

      case 'attachDroppedUris':
        await this.attachDroppedUris(msg.uris);
        break;

      case 'selectWorkspace':
        await this.selectWorkspace();
        break;

      case 'pickExternalFolder':
        await this.pickExternalFolder();
        break;

      case 'removeExternalFolder':
        this.manager.removeExternalFolder(msg.path);
        if (this.auth.phase === 'ok') {
          await this.manager.restart();
        }
        this.post({
          type: 'workspacesUpdated',
          workspaceRoot: this.manager.workspaceRoot,
          extraWorkspaces: this.manager.extraWorkspaces,
        });
        break;

      case 'openFile':
        await this.openFile(msg.path, msg.line);
        break;

      case 'insertCode':
        await this.insertCode(msg.code);
        break;

      case 'refreshMcp':
        this.post({ type: 'mcpUpdated', mcpServers: listConfiguredMcpServers() });
        break;

      case 'openCosmos': {
        // Optional external browser — day-to-day Cosmos chat stays in the sidebar.
        await this.openCosmosWeb(this.cosmosAgentId || undefined);
        break;
      }

      case 'openCosmosConnectors': {
        const url = getCosmosConnectorsUrl(getConfig().cosmosBaseUrl);
        await vscode.env.openExternal(vscode.Uri.parse(url));
        break;
      }

      case 'permissionResponse':
        this.resolvePermission(
          msg.requestId,
          msg.optionId,
          msg.approved,
          msg.scope ?? 'once',
          msg.toolKey,
        );
        break;

      case 'secretResponse':
        this.resolveSecretRequest(msg);
        break;

      case 'listSecrets':
        this.postSecretsUpdated();
        break;

      case 'saveSecret':
        await this.saveSecretFromPanel(msg);
        break;

      case 'deleteSecret':
        await this.secretsManager.delete(msg.id);
        this.postSecretsUpdated();
        this.post({ type: 'notice', message: 'Secret removed.' });
        break;

      case 'deleteAllSecrets': {
        const count = await this.secretsManager.deleteAll();
        this.postSecretsUpdated();
        this.post({
          type: 'notice',
          message: count ? `Removed ${count} stored secret${count === 1 ? '' : 's'}.` : 'No secrets to remove.',
        });
        break;
      }

      case 'revealSecret': {
        const secrets = await this.secretsManager.getSecretFields(msg.id);
        const value = secrets?.[msg.field] ?? '';
        this.post({
          type: 'secretRevealed',
          requestId: msg.requestId,
          id: msg.id,
          field: msg.field,
          value,
        });
        break;
      }

      case 'hideSecret':
        break;
    }
  }

  private attachPastedImage(name: string, mimeType: string, dataUrl: string): void {
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-z\d+/=]+)$/i.exec(dataUrl);
    if (!match || dataUrl.length > 12_000_000) {
      this.post({ type: 'notice', message: 'Paste a PNG, JPEG, WebP, or GIF image under 8 MB.' });
      return;
    }
    const extension: Record<string, string> = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/webp': '.webp',
      'image/gif': '.gif',
    };
    const imageType = match[1].toLowerCase();
    if (!extension[imageType] || (mimeType && mimeType.toLowerCase() !== imageType)) {
      this.post({ type: 'notice', message: 'That image format is not supported yet.' });
      return;
    }
    const root = this.manager.workspaceRoot ?? this.globalStorageUri.fsPath;
    const directory = path.join(root, '.auggie-attachments');
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, `paste-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${extension[imageType]}`);
    try {
      fs.writeFileSync(filePath, Buffer.from(match[2], 'base64'));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message: `Could not save pasted screenshot: ${message}` });
      return;
    }
    this.temporaryImagePaths.add(filePath);
    this.post({
      type: 'attachmentAdded',
      attachment: {
        type: 'file',
        label: name.replace(/[\\/:*?"<>|]/g, '').trim() || 'Screenshot',
        path: filePath,
      },
    });
  }

  private attachGitDiff(): void {
    const root = this.manager.workspaceRoot;
    if (!root) {
      this.post({ type: 'notice', message: 'Open a workspace to attach its current Git diff.' });
      return;
    }
    try {
      let diff = '';
      try {
        diff = execFileSync('git', ['diff', '--no-ext-diff', '--no-color', 'HEAD', '--'], {
          cwd: root,
          encoding: 'utf8',
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        });
      } catch {
        diff = execFileSync('git', ['diff', '--no-ext-diff', '--no-color'], {
          cwd: root,
          encoding: 'utf8',
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        });
      }
      if (!diff.trim()) {
        this.post({ type: 'notice', message: 'There are no tracked changes to attach.' });
        return;
      }
      const clipped = diff.length > 40_000 ? `${diff.slice(0, 40_000)}\n… diff shortened …` : diff;
      this.post({
        type: 'attachmentAdded',
        attachment: { type: 'selection', label: 'Git diff', path: 'Git diff', content: clipped },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'notice', message: `Could not read the current Git diff: ${message}` });
    }
  }

  private attachTerminalContext(): void {
    const active = vscode.window.activeTerminal;
    const latest = this.latestTerminalContext;
    if (!latest && !active) {
      this.post({ type: 'notice', message: 'Open a terminal and run a command first, then attach its context.' });
      return;
    }
    const name = active?.name ?? latest?.name ?? 'Terminal';
    const details = latest
      ? [
          `[Terminal · ${latest.name}]`,
          latest.cwd ? `Working directory: ${latest.cwd}` : '',
          latest.command ? `Last command: ${latest.command}` : '',
          latest.output ? `Output:\n${latest.output}` : '(No output was captured for the last command.)',
        ]
          .filter(Boolean)
          .join('\n')
      : `[Terminal · ${name}]\nWorking directory and recent output are not available yet.`;
    this.post({
      type: 'attachmentAdded',
      attachment: { type: 'selection', label: `Terminal · ${name}`, path: `Terminal: ${name}`, content: details },
    });
  }

  private async attachPastSession(): Promise<void> {
    const sessions = this.manager.listSessions();
    if (!sessions.length) {
      this.post({ type: 'notice', message: 'There are no saved sessions to attach yet.' });
      return;
    }
    const picked = await vscode.window.showQuickPick(
      sessions.map((session) => ({ label: session.title || 'Saved chat', description: session.workspace, session })),
      { placeHolder: 'Choose a past session to add as context' },
    );
    if (!picked) {
      return;
    }
    try {
      const transcript = fs.readFileSync(path.join(picked.session.storagePath, 'transcript.md'), 'utf8');
      this.post({
        type: 'attachmentAdded',
        attachment: {
          type: 'selection',
          label: `Session · ${picked.session.title}`,
          path: `Past session: ${picked.session.title}`,
          content: transcript.slice(-24_000),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'notice', message: `Could not read that session: ${message}` });
    }
  }

  private expandSlashCommand(
    prompt: string,
    currentAttachments: ContextAttachment[],
  ): { prompt: string; attachments: ContextAttachment[] } {
    const match = /^\s*\/(explain|fix|test|doc)\b\s*([\s\S]*)$/i.exec(prompt);
    if (!match) {
      return { prompt, attachments: currentAttachments };
    }
    const command = match[1].toLowerCase();
    const note = match[2].trim();
    const editor = vscode.window.activeTextEditor;
    const attachments = [...currentAttachments];
    if (editor && !editor.selection.isEmpty) {
      const selected = editor.document.getText(editor.selection);
      const relative = this.manager.workspaceRoot
        ? path.relative(this.manager.workspaceRoot, editor.document.uri.fsPath)
        : editor.document.uri.fsPath;
      const line = editor.selection.start.line + 1;
      attachments.unshift({
        type: 'selection',
        label: 'Editor selection',
        path: `${relative}:${line}`,
        content: selected,
      });
    } else if (editor) {
      const filePath = editor.document.uri.fsPath;
      if (!attachments.some((attachment) => attachment.path === filePath)) {
        attachments.unshift({ type: 'file', label: path.basename(filePath), path: filePath });
      }
    }
    const instructions: Record<string, string> = {
      explain: 'Explain the selected code or active file. Start with its purpose, then describe the important parts and any non-obvious behavior. Do not edit files.',
      fix: 'Find and fix the issue in the selected code or active file. Inspect surrounding code, make a focused change, and explain what changed.',
      test: 'Work out how this code is tested, run the most relevant existing test or add a focused test if needed, and report the result.',
      doc: 'Write concise documentation for the selected code or active file. Follow the project documentation style and make only the documentation changes needed.',
    };
    return {
      prompt: [instructions[command], note ? `Additional request: ${note}` : ''].filter(Boolean).join('\n\n'),
      attachments,
    };
  }

  private async pickFile(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      openLabel: 'Attach file',
    });
    const uri = uris?.[0];
    if (!uri) {
      return;
    }
    await this.publishAttachment({
      type: 'file',
      label: path.basename(uri.fsPath),
      path: uri.fsPath,
      pinned: true,
    });
  }

  private async pickOpenFile(): Promise<void> {
    const openFiles = new Map<string, vscode.Uri>();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input as { uri?: vscode.Uri } | undefined;
        if (input?.uri?.scheme === 'file') {
          openFiles.set(input.uri.fsPath, input.uri);
        }
      }
    }

    if (!openFiles.size) {
      void vscode.window.showInformationMessage('No file tabs are currently open.');
      return;
    }

    const pick = await vscode.window.showQuickPick(
      Array.from(openFiles.entries()).map(([filePath, uri]) => ({
        label: path.basename(filePath),
        description: vscode.workspace.asRelativePath(uri, false),
        filePath,
      })),
      {
        title: 'Pin an open file to Auggie context',
        placeHolder: 'Choose an open file',
      },
    );
    if (!pick) {
      return;
    }
    await this.publishAttachment({
      type: 'file',
      label: pick.label,
      path: pick.filePath,
      pinned: true,
    });
  }

  private async pinActiveFile(): Promise<void> {
    const active = activeFileInfo();
    if (!active) {
      void vscode.window.showInformationMessage('Open a file to pin it.');
      return;
    }
    await this.publishAttachment({
      type: 'file',
      label: active.label,
      path: active.path,
      pinned: true,
    });
  }

  private async attachDroppedUris(values: string[]): Promise<void> {
    for (const value of values) {
      try {
        const trimmed = value.trim();
        if (!trimmed || trimmed.startsWith('#')) {
          continue;
        }
        const uri = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)
          ? vscode.Uri.parse(trimmed)
          : vscode.Uri.file(trimmed);
        if (uri.scheme !== 'file') {
          continue;
        }
        const stat = await vscode.workspace.fs.stat(uri);
        const isFolder = (stat.type & vscode.FileType.Directory) !== 0;
        if (isFolder) {
          this.manager.addExternalFolder(uri.fsPath);
        }
        await this.publishAttachment({
          type: isFolder ? 'folder' : 'file',
          label: path.basename(uri.fsPath),
          path: uri.fsPath,
          pinned: !isFolder,
        });
      } catch {
        // Ignore unsupported editor drag payloads.
      }
    }
  }

  private locationSlug(): string {
    const slug = (this.projectLabel() || 'workspace')
      .trim()
      .replace(/[^\w.-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return slug || 'workspace';
  }

  private remotePathFor(localPath: string, rootDir?: string): string {
    let relative = rootDir ? path.relative(rootDir, localPath) : path.basename(localPath);
    // Outside the root (or absolute) → upload under the location by basename only.
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative.split(/[\\/]/).includes('..')
    ) {
      relative = path.basename(localPath);
    }
    const parts = relative.split(/[\\/]/).filter((part) => part && part !== '.' && part !== '..');
    const joined = parts.join('/') || path.basename(localPath);
    // auggie cloud vfs put requires a relative VFS path (no leading slash).
    return `${this.locationSlug()}/${joined}`.replace(/^\/+/, '');
  }

  private collectUploadFiles(dir: string, out: string[], limit: number): void {
    if (out.length >= limit) {
      return;
    }
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const skip = new Set(['node_modules', '.git', 'dist', 'out', '.next']);
    for (const entry of entries) {
      if (out.length >= limit || skip.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        this.collectUploadFiles(full, out, limit);
      } else if (entry.isFile()) {
        try {
          if (fs.statSync(full).size <= 8 * 1024 * 1024) {
            out.push(full);
          }
        } catch {
          // Skip files that disappear while walking.
        }
      }
    }
  }

  private async uploadExplicitAttachments(
    attachments: ContextAttachment[],
  ): Promise<ContextAttachment[]> {
    const uploaded: ContextAttachment[] = [];
    for (const attachment of attachments) {
      uploaded.push(await this.withCosmosUpload(attachment));
    }
    return uploaded;
  }

  private async withCosmosUpload(
    attachment: ContextAttachment,
    options?: { force?: boolean },
  ): Promise<ContextAttachment> {
    if (
      (!options?.force && this.surface !== 'cosmos') ||
      attachment.remotePath ||
      attachment.type === 'selection'
    ) {
      return attachment;
    }
    try {
      if (attachment.type === 'folder') {
        const files: string[] = [];
        this.collectUploadFiles(attachment.path, files, 40);
        const rootDir = path.dirname(attachment.path);
        for (const filePath of files) {
          await uploadCosmosFile({
            auggiePath: getConfig().auggiePath,
            localPath: filePath,
            remotePath: this.remotePathFor(filePath, rootDir),
          });
        }
        const remotePath = `${this.locationSlug()}/${path.basename(attachment.path)}`.replace(/^\/+/, '');
        this.post({
          type: 'notice',
          message:
            files.length > 0
              ? `Uploaded ${files.length} file${files.length === 1 ? '' : 's'} from ${attachment.label} to ${remotePath}.`
              : `${attachment.label} had no files to upload.`,
        });
        return { ...attachment, remotePath };
      }
      const remotePath = this.remotePathFor(attachment.path);
      await uploadCosmosFile({
        auggiePath: getConfig().auggiePath,
        localPath: attachment.path,
        remotePath,
      });
      this.post({
        type: 'notice',
        message: `Uploaded ${attachment.label} to the Cosmos workspace at ${remotePath}.`,
      });
      return { ...attachment, remotePath };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.post({
        type: 'notice',
        message: `Could not upload ${attachment.label} to Cosmos (${message}).`,
      });
      return attachment;
    }
  }

  private async publishAttachment(attachment: ContextAttachment): Promise<void> {
    const published = await this.withCosmosUpload(attachment);
    this.post({ type: 'attachmentAdded', attachment: published });
  }

  private async shareFileWithCosmos(filePath: string): Promise<string> {
    const label = path.basename(filePath);
    if (this.surface !== 'cosmos') {
      await this.publishAttachment({ type: 'file', label, path: filePath, pinned: true });
      return `Pinned ${label} in the local chat. Switch to Cosmos to upload it.`;
    }
    const published = await this.withCosmosUpload({
      type: 'file',
      label,
      path: filePath,
      pinned: true,
    });
    this.post({ type: 'attachmentAdded', attachment: published });
    return published.remotePath
      ? `Uploaded ${label} to the Cosmos workspace at ${published.remotePath}.`
      : `Pinned ${label}, but the Cosmos upload did not finish.`;
  }

  private async selectWorkspace(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Open workspace for Auggie',
      title: 'Choose the folder Auggie should work in',
    });
    if (!picked?.[0]) {
      return;
    }
    await vscode.commands.executeCommand('vscode.openFolder', picked[0], false);
  }

  private async pickExternalFolder(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Add folder to Auggie index',
    });
    const uri = uris?.[0];
    if (!uri) {
      return;
    }
    this.manager.addExternalFolder(uri.fsPath);
    if (this.auth.phase === 'ok') {
      await this.manager.restart();
    }
    const attachment: ContextAttachment = {
      type: 'folder',
      label: path.basename(uri.fsPath),
      path: uri.fsPath,
    };
    this.post({ type: 'attachmentAdded', attachment });
    this.post({
      type: 'workspacesUpdated',
      workspaceRoot: this.manager.workspaceRoot,
      extraWorkspaces: this.manager.extraWorkspaces,
    });
  }

  private async openFile(filePath: string, line?: number): Promise<void> {
    try {
      const resolvedPath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(this.manager.workspaceRoot ?? process.cwd(), filePath);
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolvedPath));
      const editor = await vscode.window.showTextDocument(doc, { preview: true });
      if (line && line > 0) {
        const pos = new vscode.Position(line - 1, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message: `Could not open file: ${message}` });
    }
  }

  private async insertCode(code: string): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      this.post({ type: 'error', message: 'No active editor to insert into.' });
      return;
    }
    await editor.edit((builder) => {
      builder.insert(editor.selection.active, code);
    });
  }

  async openView(): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar');
    await vscode.commands.executeCommand('auggieChat.sidebarView.focus');
  }

  async moveSessionTo(folderPath: string): Promise<string> {
    const destination = path.resolve(folderPath.trim().replace(/^["']|["']$/g, ''));
    if (!fs.existsSync(destination) || !fs.statSync(destination).isDirectory()) {
      throw new Error(`Folder does not exist: ${destination}`);
    }
    const session = this.manager.sessionInfo;
    writeSessionHandoff(this.globalStorageUri.fsPath, {
      fromWorkspace: this.manager.workspaceRoot,
      toWorkspace: destination,
      sessionDir: session.storagePath,
      note: [
        '[Continued session]',
        `Moved from: ${this.manager.workspaceRoot ?? 'no workspace'}`,
        `Previous session notes: ${session.storagePath}`,
        'Read continuity.md, transcript.md, and key-log files there before assuming earlier context is gone.',
      ].join('\n'),
      autoState: this.autoSettings.memoryEnabled ? this.autoMemory.stateSnippet() : undefined,
      createdAt: new Date().toISOString(),
    });
    void vscode.window.showInformationMessage(`Moving Auggie chat to ${destination}`);
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(destination), false);
    return `Switching VS Code to ${destination} and carrying this session's notes.`;
  }

  private consumeHandoff(): void {
    const root = this.manager.workspaceRoot;
    if (!root) {
      return;
    }
    const handoff = takeSessionHandoff(this.globalStorageUri.fsPath, root);
    if (!handoff) {
      return;
    }
    this.manager.importContinuity(handoff.note);
    this.post({
      type: 'clientStatus',
      ready: this.manager.isReady,
      message: `Continued session from ${handoff.fromWorkspace ?? 'another workspace'}.`,
    });
  }

  async newChat(): Promise<void> {
    if (this.auth.phase === 'ok') {
      await this.manager.newSession();
    }
    await this.pushInitState();
  }

  async addExternalFolderCommand(): Promise<void> {
    await this.pickExternalFolder();
  }

  async restartClient(): Promise<void> {
    await this.bootstrap();
    if (this.auth.phase === 'ok') {
      await this.manager.restart();
    }
    await this.pushInitState();
  }

  async openCosmos(): Promise<void> {
    await this.openCosmosWeb(this.cosmosAgentId || undefined);
  }

  async openCosmosConnectors(): Promise<void> {
    const url = getCosmosConnectorsUrl(getConfig().cosmosBaseUrl);
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  async refreshMcp(): Promise<void> {
    this.post({ type: 'mcpUpdated', mcpServers: listConfiguredMcpServers() });
  }

  async signInCommand(): Promise<void> {
    await startInteractiveLogin();
  }

  async signOutCommand(): Promise<void> {
    const result = await logout();
    void vscode.window.showInformationMessage(result.detail);
    await vscode.workspace
      .getConfiguration('auggieChat')
      .update('defaultModelConfigured', false, vscode.ConfigurationTarget.Global);
    this.models = [];
    await this.recreateManager();
    await this.bootstrap();
  }

  private onManagerMessage(msg: ExtensionToWebviewMessage): void {
    if (msg.type === 'turnStart') {
      this.turnCreditBaseline.set(msg.turnId, this.usage.sessionCredits);
      this.turnToolErrors.set(msg.turnId, 0);
      const route: TurnModelRoute = {
        modelId: msg.modelId,
        modelLabel: msg.modelLabel,
        provider: msg.provider,
        routeReason: msg.routeReason,
        effort: msg.effort,
        autoMode: msg.autoMode,
        role: msg.role,
        escalatedFrom: msg.escalatedFrom,
      };
      this.lastTurnRouteById.set(msg.turnId, route);
      this.activeTurnRoute = route;
      this.escalationHold = false;
      if (this.autoSettings.memoryEnabled && isAutoSelection(msg.autoMode ?? this.model)) {
        void this.autoMemory.appendEvent({
          sessionId: this.manager.sessionInfo.id,
          turnId: msg.turnId,
          eventType: msg.escalatedFrom ? (msg.effort !== msg.escalatedFrom.effort && msg.modelId === msg.escalatedFrom.modelId ? 'effort_up' : 'model_up') : 'route',
          appMode: this.appMode,
          autoMode: msg.autoMode ?? parseAutoMode(this.model) ?? 'auto',
          fromModel: msg.escalatedFrom?.modelId ?? '',
          toModel: msg.modelId,
          effort: msg.effort ?? this.thinkingEffort,
          reason: msg.routeReason ?? '',
          creditDelta: null,
          status: 'pass',
        });
      }
      const snapshotDirectory = path.join(this.agentChangesDirectory, this.agentSnapshotDirectoryName(msg.turnId));
      fs.mkdirSync(snapshotDirectory, { recursive: true });
      this.activeAgentTurns.set(msg.turnId, { turnId: msg.turnId, snapshotDirectory, files: new Map() });
      this.ensureAgentChangeWatchers();
    } else if (msg.type === 'toolCallStart') {
      const kind = (msg.kind ?? '').toLowerCase();
      const title = msg.title.toLowerCase().replace(/[^a-z]+/g, ' ');
      const readOnly = /(^| )(read|search|fetch|think|list|inspect)( |$)/.test(`${kind} ${title}`);
      if (!readOnly) {
        const turn = this.activeAgentTurns.get(msg.turnId);
        for (const filePath of msg.filePaths ?? (msg.filePath ? [msg.filePath] : [])) {
          this.captureAgentFile(filePath, turn);
        }
      }
    } else if (msg.type === 'toolCallEnd') {
      if (msg.status === 'error') {
        // Permission denials surface as cancelled/error tool ends — do not count them as failures.
        if (!this.turnPermissionDenied.has(msg.turnId)) {
          this.turnToolErrors.set(msg.turnId, (this.turnToolErrors.get(msg.turnId) ?? 0) + 1);
        }
      } else {
        // Live in-chat diff previews from the local change tracker (no extra model credits).
        this.scheduleAgentChangeProgress(msg.turnId);
      }
    }

    if (msg.type === 'turnEnd') {
      void this.finishAgentTurn(msg);
      return;
    }
    this.post(msg);
  }

  private ensureAgentChangeWatchers(): void {
    if (this.agentChangeWatchers.length || !this.activeAgentTurns.size) {
      return;
    }
    const roots = [this.manager.workspaceRoot, ...this.manager.extraWorkspaces].filter(
      (root): root is string => Boolean(root),
    );
    for (const root of roots) {
      const pattern = new vscode.RelativePattern(root, '**/*');
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      // Only create/delete: onDidChange often fires after the write, so content
      // snapshots stay on toolCallStart + git HEAD fallback instead.
      const touch = (uri: vscode.Uri, created: boolean, deleted: boolean) => {
        for (const turn of this.activeAgentTurns.values()) {
          this.captureAgentFile(uri.fsPath, turn, { created, deleted });
        }
      };
      this.agentChangeWatchers.push(
        watcher,
        watcher.onDidCreate((uri) => touch(uri, true, false)),
        watcher.onDidDelete((uri) => touch(uri, false, true)),
      );
    }
  }

  private disposeAgentChangeWatchers(): void {
    if (this.activeAgentTurns.size) {
      return;
    }
    for (const disposable of this.agentChangeWatchers) {
      disposable.dispose();
    }
    this.agentChangeWatchers = [];
  }

  private readGitHeadBytes(root: string, absolute: string): Buffer | null {
    try {
      const relative = path.relative(path.resolve(root), absolute).split(path.sep).join('/');
      if (!relative || relative.startsWith('..')) {
        return null;
      }
      return execFileSync('git', ['show', `HEAD:${relative}`], {
        cwd: root,
        encoding: 'buffer',
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      }) as Buffer;
    } catch {
      return null;
    }
  }

  private captureAgentFile(
    filePath: string,
    turn: ActiveAgentTurn | undefined,
    hint?: { created?: boolean; deleted?: boolean },
  ): void {
    if (!turn || !filePath) {
      return;
    }
    const roots = [this.manager.workspaceRoot, ...this.manager.extraWorkspaces].filter(
      (root): root is string => Boolean(root),
    );
    const absolute = path.resolve(
      path.isAbsolute(filePath) ? filePath : path.join(this.manager.workspaceRoot ?? '', filePath),
    );
    const root = roots.find((candidate) => {
      const relative = path.relative(path.resolve(candidate), absolute);
      return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    });
    if (!root) {
      return;
    }
    const relative = path.relative(path.resolve(root), absolute);
    if (relative.split(path.sep).some((part) => ['.git', 'node_modules'].includes(part.toLowerCase()))) {
      return;
    }
    if (turn.files.has(absolute)) {
      return;
    }
    try {
      const existed = hint?.created ? false : hint?.deleted ? true : fs.existsSync(absolute);
      if (!hint?.deleted && existed && fs.existsSync(absolute) && !fs.statSync(absolute).isFile()) {
        return;
      }
      const openDocument = vscode.workspace.textDocuments.find(
        (document) => document.uri.scheme === 'file' && path.resolve(document.uri.fsPath) === absolute,
      );
      const gitBefore = this.readGitHeadBytes(root, absolute);
      const before = hint?.created
        ? null
        : hint?.deleted
          ? gitBefore
          : existed
            ? openDocument?.isDirty
              ? Buffer.from(openDocument.getText(), 'utf8')
              : fs.existsSync(absolute)
                ? fs.readFileSync(absolute)
                : gitBefore
            : null;
      turn.files.set(absolute, {
        path: absolute,
        beforeExisted: existed || Boolean(gitBefore && hint?.deleted),
        before,
        gitBefore,
        editorBefore: hint?.created || hint?.deleted ? undefined : openDocument?.getText(),
      });
    } catch {
      // A file that cannot be read safely cannot receive a review checkpoint.
    }
  }

  private async finishAgentTurn(
    msg: Extract<ExtensionToWebviewMessage, { type: 'turnEnd' }>,
    backgroundTask?: BackgroundSubtaskRecord,
  ): Promise<void> {
    const turn = this.activeAgentTurns.get(msg.turnId);
    if (!turn) {
      if (!backgroundTask) this.post(msg);
      return;
    }
    this.clearAgentChangeProgressTimer(msg.turnId);
    // Final live preview before checkpoints so the chat stays in sync.
    if (!backgroundTask) {
      this.publishAgentChangeProgress(msg.turnId);
    }
    this.activeAgentTurns.delete(msg.turnId);
    this.disposeAgentChangeWatchers();
    const changes: StoredAgentFileChange[] = [];
    for (const tracked of turn.files.values()) {
      try {
        const snapshot = this.readTrackedFileSnapshot(tracked);
        if (!snapshot || snapshot.unchanged) {
          continue;
        }
        const { before, after, beforeExisted, afterExisted } = snapshot;
        const id = crypto.randomUUID();
        const beforeSnapshot = path.join(turn.snapshotDirectory, `${id}.before`);
        const afterSnapshot = path.join(turn.snapshotDirectory, `${id}.after`);
        fs.writeFileSync(beforeSnapshot, before ?? Buffer.alloc(0));
        fs.writeFileSync(afterSnapshot, after ?? Buffer.alloc(0));
        const kind = !beforeExisted ? 'added' : !afterExisted ? 'deleted' : 'modified';
        const stats = this.lineDiffStats(before, after, beforeExisted, afterExisted);
        // Leave after-state on disk (Copilot/Cursor style). Snapshots enable Undo later.
        const change: StoredAgentFileChange = {
          id,
          path: tracked.path,
          label: path.basename(tracked.path),
          kind,
          status: 'pending',
          additions: stats.additions,
          deletions: stats.deletions,
          beforeExisted,
          afterExisted,
          beforeSnapshot,
          afterSnapshot,
        };
        changes.push(change);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const errorMessage = `Could not snapshot ${path.basename(tracked.path)} for Undo. The file was left as Auggie wrote it. ${message}`;
        if (backgroundTask) {
          backgroundTask.error = errorMessage;
          this.appendBackgroundTaskLog(backgroundTask, errorMessage);
        } else {
          this.post({ type: 'error', message: errorMessage });
        }
      }
    }

    if (changes.length) {
      const review: StoredAgentChangeReview = {
        id: `${msg.turnId}-${crypto.randomUUID().slice(0, 8)}`,
        turnId: msg.turnId,
        sessionId: backgroundTask?.manager.sessionInfo.id ?? this.manager.sessionInfo.id,
        files: changes,
        snapshotDirectory: turn.snapshotDirectory,
        subtaskId: backgroundTask?.summary.id,
        subtaskTitle: backgroundTask?.summary.title,
      };
      if (backgroundTask) backgroundTask.review = this.publicAgentChangeReview(review);
      this.agentChangeReviews.unshift(review);
      const expiredReviews = this.agentChangeReviews.splice(12);
      for (const expired of expiredReviews) {
        this.removeAgentChangeSnapshotDirectory(expired.turnId, expired.snapshotDirectory);
      }
      this.persistAgentChangeReviews();
      if (backgroundTask) {
        backgroundTask.panel?.webview.postMessage({
          type: 'review',
          review: this.publicAgentChangeReview(review),
        });
      } else {
        this.post({ type: 'agentChangesReady', review: this.publicAgentChangeReview(review) });
      }
    } else {
      try {
        fs.rmSync(turn.snapshotDirectory, { recursive: true, force: true });
      } catch {
        // Empty checkpoint cleanup is best effort.
      }
    }

    if (backgroundTask) {
      this.postBackgroundTaskSnapshot(backgroundTask);
      return;
    }

    const route = this.lastTurnRouteById.get(msg.turnId);
    if (route?.modelLabel) {
      this.manager.recordLastRoute(route.modelLabel, route.effort ?? this.thinkingEffort);
      this.post({ type: 'sessionsUpdated', sessions: this.manager.listSessions() });
    }
    const autoMode = route?.autoMode ?? parseAutoMode(this.model);
    if (route && autoMode) {
      this.priorAutoRoute = {
        route,
        completedAt: Date.now(),
        appMode: this.appMode,
        sessionId: this.manager.sessionInfo.id,
        autoMode,
      };
    }
    if (this.activeTurnRoute?.modelId === route?.modelId) {
      this.activeTurnRoute = undefined;
    }
    if (this.autoSettings.memoryEnabled && changes.length) {
      void this.autoMemory.updateState({
        turnId: msg.turnId,
        filesTouched: changes.map((change) => change.label),
        whatChanged: changes.map((change) => `${change.kind} ${change.label}`).join('; '),
        why: route?.routeReason ?? this.lastUserPrompt.slice(0, 200),
      });
    }

    const creditBaseline = this.turnCreditBaseline.get(msg.turnId) ?? null;
    this.turnCreditBaseline.delete(msg.turnId);
    const toolErrors = this.turnToolErrors.get(msg.turnId) ?? 0;
    this.turnToolErrors.delete(msg.turnId);
    const wasCancelled = this.turnCancelled.has(msg.turnId);
    this.turnCancelled.delete(msg.turnId);
    const wasPermissionDenied = this.turnPermissionDenied.has(msg.turnId);
    this.turnPermissionDenied.delete(msg.turnId);
    const willEscalate = shouldAutoEscalate({
      isAuto: Boolean(route?.autoMode),
      toolErrors,
      wasCancelled,
      wasPermissionDenied,
    });
    // Hold busy before turnEnd so the composer does not flash idle between attempt and retry.
    if (willEscalate) {
      this.escalationHold = true;
      this.post({ type: 'autoEscalationHold', turnId: msg.turnId });
    }
    this.post(msg);
    void this.refreshContextMeter();

    // Give Auggie a moment to flush session stats before attributing credits.
    void new Promise((resolve) => setTimeout(resolve, 900)).then(() => this.refreshUsage(true)).then(async () => {
      const sessionCredits = this.usage.sessionCredits;
      const creditDelta = creditBaseline !== null && sessionCredits !== null
        ? Math.max(0, sessionCredits - creditBaseline)
        : null;
      this.post({
        type: 'turnUsageUpdated',
        turnId: msg.turnId,
        creditDelta,
        sessionCredits,
        unit: this.usage.sessionUnit,
      });
      if (creditDelta !== null && creditDelta > 0 && route?.modelId && !isAutoSelection(route.modelId)) {
        recordModelCreditUsage(this.usageLedgerPath, {
          modelId: route.modelId,
          modelLabel: route.modelLabel || route.modelId,
          provider: route.provider,
          creditDelta,
        });
        this.usage = this.ledgerSummary();
        this.post({ type: 'usageUpdated', usage: this.usage });
      }
      if (this.autoSettings.memoryEnabled && route?.autoMode) {
        await this.autoMemory.appendEvent({
          sessionId: this.manager.sessionInfo.id,
          turnId: msg.turnId,
          eventType: 'route',
          appMode: this.appMode,
          autoMode: route.autoMode,
          fromModel: '',
          toModel: route.modelId,
          effort: route.effort ?? this.thinkingEffort,
          reason: route.routeReason ?? '',
          creditDelta,
          status: wasCancelled
            ? 'cancelled'
            : wasPermissionDenied
              ? 'denied'
              : toolErrors >= 2
                ? 'fail'
                : 'pass',
        });
      }
      if (willEscalate && route) {
        await this.maybeEscalate(msg.turnId, route, 'Tool/test failure retry');
      }
    });
    // Do not race browser markup against Auto escalation / retry.
    if (!willEscalate) {
      this.flushPendingBrowserHighlight();
    }
  }

  private flushPendingBrowserHighlight(): void {
    const cue = this.pendingBrowserHighlight;
    if (!cue || this.escalationHold || this.manager.isTurning) {
      return;
    }
    this.pendingBrowserHighlight = '';
    this.post({ type: 'userEcho', text: cue });
    this.lastUserPrompt = cue;
    this.lastUserAttachments = [];
    const nextRoute = this.routeForTurn(cue, []);
    setTimeout(() => void this.manager.sendPrompt(cue, [], nextRoute), 0);
  }

  private async applyAgentFileState(
    change: StoredAgentFileChange,
    useAfter: boolean,
    editorText?: string,
  ): Promise<void> {
    const roots = [this.manager.workspaceRoot, ...this.manager.extraWorkspaces].filter(
      (root): root is string => Boolean(root),
    );
    const absolute = path.resolve(change.path);
    const belongsToWorkspace = roots.some((candidate) => {
      const relative = path.relative(path.resolve(candidate), absolute);
      return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    });
    if (!belongsToWorkspace) {
      throw new Error(`“${change.label}” is outside the current workspace. Reopen its original workspace to review it.`);
    }

    const currentBytes = fs.readFileSync(useAfter ? change.afterSnapshot : change.beforeSnapshot);
    const exists = useAfter ? change.afterExisted : change.beforeExisted;
    if (exists) {
      fs.mkdirSync(path.dirname(change.path), { recursive: true });
      fs.writeFileSync(change.path, currentBytes);
    } else {
      fs.rmSync(change.path, { force: true });
    }

    const openDocument = vscode.workspace.textDocuments.find(
      (document) => document.uri.scheme === 'file' && path.resolve(document.uri.fsPath) === path.resolve(change.path),
    );
    if (openDocument) {
      const nextText = exists
        ? useAfter
          ? currentBytes.toString('utf8')
          : editorText ?? currentBytes.toString('utf8')
        : '';
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        openDocument.uri,
        new vscode.Range(openDocument.positionAt(0), openDocument.positionAt(openDocument.getText().length)),
        nextText,
      );
      await vscode.workspace.applyEdit(edit);
      if (!exists || useAfter || !editorText || editorText === currentBytes.toString('utf8')) {
        await openDocument.save();
        if (!exists) {
          // Saving a deleted file updates the open editor to an empty, clean buffer.
          // Remove the path again so Keep/Undo still honors the selected file state.
          fs.rmSync(change.path, { force: true });
        }
      }
    }
  }

  private publicAgentChangeReview(review: StoredAgentChangeReview): AgentChangeReview {
    return {
      id: review.id,
      turnId: review.turnId,
      sessionId: review.sessionId,
      ...(review.subtaskId ? { subtaskId: review.subtaskId, subtaskTitle: review.subtaskTitle } : {}),
      ...(review.provisional ? { provisional: true } : {}),
      files: review.files.map((file) => {
        const previewLines = this.previewLinesFromSnapshots(file);
        return {
          id: file.id,
          path: file.path,
          label: file.label,
          kind: file.kind,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
          ...(previewLines.length ? { previewLines } : {}),
        };
      }),
    };
  }

  private agentChangesForSession(sessionId: string): AgentChangeReview[] {
    const id = sessionId.trim();
    if (!id) {
      return [];
    }
    // Only pending files belong in the review dock — Keep clears them like Cursor.
    return this.publicAgentChangeReviews().filter(
      (review) =>
        !review.subtaskId &&
        review.sessionId === id &&
        review.files.some((file) => file.status === 'pending'),
    );
  }

  private clearAgentChangeProgressTimer(turnId: string): void {
    const timer = this.agentChangeProgressTimers.get(turnId);
    if (timer) {
      clearTimeout(timer);
      this.agentChangeProgressTimers.delete(turnId);
    }
  }

  private scheduleAgentChangeProgress(turnId: string): void {
    if (!this.activeAgentTurns.has(turnId)) {
      return;
    }
    this.clearAgentChangeProgressTimer(turnId);
    this.agentChangeProgressTimers.set(
      turnId,
      setTimeout(() => {
        this.agentChangeProgressTimers.delete(turnId);
        this.publishAgentChangeProgress(turnId);
      }, 160),
    );
  }

  private readTrackedFileSnapshot(tracked: TrackedAgentFile): {
    before: Buffer | null;
    after: Buffer | null;
    beforeExisted: boolean;
    afterExisted: boolean;
    unchanged: boolean;
  } | null {
    try {
      const afterExisted = fs.existsSync(tracked.path);
      if (afterExisted && !fs.statSync(tracked.path).isFile()) {
        return null;
      }
      const openDocument = vscode.workspace.textDocuments.find(
        (document) => document.uri.scheme === 'file' && path.resolve(document.uri.fsPath) === tracked.path,
      );
      const diskAfter = afterExisted ? fs.readFileSync(tracked.path) : null;
      const editorAfter = openDocument?.getText();
      const after =
        editorAfter !== undefined && editorAfter !== tracked.editorBefore
          ? Buffer.from(editorAfter, 'utf8')
          : diskAfter;
      let before = tracked.before;
      let beforeExisted = tracked.beforeExisted;
      const snappedTooLate =
        beforeExisted === afterExisted &&
        Boolean(before && after && before.equals(after)) &&
        Boolean(tracked.gitBefore && after && !tracked.gitBefore.equals(after));
      if (snappedTooLate && tracked.gitBefore) {
        before = tracked.gitBefore;
        beforeExisted = true;
      }
      const unchanged =
        beforeExisted === afterExisted &&
        ((!before && !after) || Boolean(before && after && before.equals(after)));
      return { before, after, beforeExisted, afterExisted, unchanged };
    } catch {
      return null;
    }
  }

  private publishAgentChangeProgress(turnId: string): void {
    const turn = this.activeAgentTurns.get(turnId);
    if (!turn) {
      return;
    }
    const files: AgentFileChange[] = [];
    for (const tracked of turn.files.values()) {
      const snapshot = this.readTrackedFileSnapshot(tracked);
      if (!snapshot || snapshot.unchanged) {
        continue;
      }
      const { before, after, beforeExisted, afterExisted } = snapshot;
      const kind = !beforeExisted ? 'added' : !afterExisted ? 'deleted' : 'modified';
      const stats = this.lineDiffStats(before, after, beforeExisted, afterExisted);
      const previewLines = this.buildDiffPreview(before, after, beforeExisted, afterExisted);
      files.push({
        id: `progress:${tracked.path}`,
        path: tracked.path,
        label: path.basename(tracked.path),
        kind,
        status: 'pending',
        additions: stats.additions,
        deletions: stats.deletions,
        ...(previewLines.length ? { previewLines } : {}),
      });
    }
    if (!files.length) {
      return;
    }
    this.post({
      type: 'agentChangeProgress',
      turnId,
      review: {
        id: `${turnId}-progress`,
        turnId,
        sessionId: this.manager.sessionInfo.id,
        provisional: true,
        files,
      },
    });
  }

  private previewLinesFromSnapshots(file: StoredAgentFileChange): AgentDiffPreviewLine[] {
    try {
      const before = file.beforeExisted ? fs.readFileSync(file.beforeSnapshot) : null;
      const after = file.afterExisted ? fs.readFileSync(file.afterSnapshot) : null;
      return this.buildDiffPreview(before, after, file.beforeExisted, file.afterExisted);
    } catch {
      return [];
    }
  }

  private buildDiffPreview(
    before: Buffer | null,
    after: Buffer | null,
    beforeExisted: boolean,
    afterExisted: boolean,
    limit = 14,
  ): AgentDiffPreviewLine[] {
    const clip = (text: string) => (text.length > 160 ? `${text.slice(0, 157)}…` : text);
    const beforeLines = beforeExisted ? (before?.toString('utf8') ?? '').split(/\r?\n/) : [];
    const afterLines = afterExisted ? (after?.toString('utf8') ?? '').split(/\r?\n/) : [];

    if (!beforeExisted && afterExisted) {
      return afterLines.slice(0, limit).map((text, index) => ({
        kind: 'added' as const,
        text: clip(text),
        line: index + 1,
      }));
    }
    if (beforeExisted && !afterExisted) {
      return beforeLines.slice(0, limit).map((text, index) => ({
        kind: 'removed' as const,
        text: clip(text),
        line: index + 1,
      }));
    }

    const remaining = new Map<string, number>();
    for (const line of beforeLines) {
      remaining.set(line, (remaining.get(line) ?? 0) + 1);
    }
    const afterKinds: Array<'added' | 'context'> = [];
    for (const line of afterLines) {
      const count = remaining.get(line) ?? 0;
      if (count > 0) {
        remaining.set(line, count - 1);
        afterKinds.push('context');
      } else {
        afterKinds.push('added');
      }
    }

    const firstAdded = afterKinds.indexOf('added');
    const out: AgentDiffPreviewLine[] = [];
    if (firstAdded >= 0) {
      const start = Math.max(0, firstAdded - 1);
      for (let index = start; index < afterLines.length && out.length < limit; index += 1) {
        out.push({
          kind: afterKinds[index],
          text: clip(afterLines[index]),
          line: index + 1,
        });
      }
    }

    if (out.length < limit) {
      for (const [line, count] of remaining) {
        for (let i = 0; i < count && out.length < limit; i += 1) {
          out.push({ kind: 'removed', text: clip(line) });
        }
        if (out.length >= limit) {
          break;
        }
      }
    }
    return out;
  }

  private publicAgentChangeReviews(): AgentChangeReview[] {
    return this.agentChangeReviews.map((review) => this.publicAgentChangeReview(review));
  }

  private loadAgentChangeReviews(): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.agentChangesIndexPath, 'utf8')) as StoredAgentChangeReview[];
      // Drop legacy global reviews (no sessionId) so they cannot leak into new chats.
      this.agentChangeReviews = Array.isArray(parsed)
        ? parsed
            .filter(
              (review) =>
                typeof review.id === 'string' &&
                typeof review.sessionId === 'string' &&
                review.sessionId.trim().length > 0 &&
                Array.isArray(review.files),
            )
            .slice(0, 12)
        : [];
    } catch {
      this.agentChangeReviews = [];
    }
    this.cleanupAgentChangeSnapshotDirectories();
  }

  private agentSnapshotDirectoryName(turnId: string): string {
    return turnId.replace(/[^a-z0-9_-]/gi, '_').slice(0, 120) || 'unknown-turn';
  }

  private removeAgentChangeSnapshotDirectory(turnId: string, snapshotDirectory?: string): void {
    const directoryName = this.agentSnapshotDirectoryName(turnId);
    try {
      fs.rmSync(snapshotDirectory ?? path.join(this.agentChangesDirectory, directoryName), { recursive: true, force: true });
    } catch {
      // Snapshot cleanup must not block chat startup or review actions.
    }
  }

  private cleanupAgentChangeSnapshotDirectories(): void {
    const retained = new Set(this.agentChangeReviews.map((review) =>
      review.snapshotDirectory ? path.basename(review.snapshotDirectory) : this.agentSnapshotDirectoryName(review.turnId),
    ));
    try {
      for (const entry of fs.readdirSync(this.agentChangesDirectory, { withFileTypes: true })) {
        if (!entry.isDirectory() || retained.has(entry.name) || !/^[a-z0-9_-]+$/i.test(entry.name)) {
          continue;
        }
        fs.rmSync(path.join(this.agentChangesDirectory, entry.name), { recursive: true, force: true });
      }
    } catch {
      // Stale checkpoints can be cleaned up the next time the extension starts.
    }
  }

  private persistAgentChangeReviews(): void {
    try {
      const tempPath = `${this.agentChangesIndexPath}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify(this.agentChangeReviews, null, 2), 'utf8');
      fs.renameSync(tempPath, this.agentChangesIndexPath);
    } catch {
      // The file changes remain usable this session if persistence is unavailable.
    }
  }

  private findAgentChangeFile(
    reviewId: string,
    fileId: string,
  ): { review: StoredAgentChangeReview; file: StoredAgentFileChange } | undefined {
    const review = this.agentChangeReviews.find((item) => item.id === reviewId);
    const file = review?.files.find((item) => item.id === fileId);
    if (!review || !file) {
      return undefined;
    }
    return { review, file };
  }

  private async openAgentFileDiff(reviewId: string, fileId: string): Promise<void> {
    const found = this.findAgentChangeFile(reviewId, fileId);
    if (!found) {
      return;
    }
    try {
      await vscode.commands.executeCommand(
        'vscode.diff',
        vscode.Uri.file(found.file.beforeSnapshot),
        vscode.Uri.file(found.file.afterSnapshot),
        `Auggie review · ${found.file.label}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message: `Could not open the file review: ${message}` });
    }
  }

  private async keepAgentFile(reviewId: string, fileId: string): Promise<void> {
    const found = this.findAgentChangeFile(reviewId, fileId);
    if (!found || found.file.status === 'reverted') {
      return;
    }
    try {
      // Changes already live on disk; Keep only acknowledges. Re-apply after-state
      // so a later Undo → Keep cycle still restores the agent version.
      if (found.file.status !== 'kept') {
        await this.applyAgentFileState(found.file, true);
      }
      found.file.status = 'kept';
      this.persistAgentChangeReviews();
      this.post({ type: 'agentChangeStatus', reviewId, fileId, status: 'kept' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message: `Could not keep ${found.file.label}: ${message}` });
    }
  }

  private async undoAgentFile(reviewId: string, fileId: string): Promise<void> {
    const found = this.findAgentChangeFile(reviewId, fileId);
    if (!found || found.file.status === 'reverted') {
      return;
    }
    try {
      // Undo remains available after Keep — roll back to the pre-turn snapshot.
      await this.applyAgentFileState(found.file, false);
      found.file.status = 'reverted';
      this.persistAgentChangeReviews();
      this.post({ type: 'agentChangeStatus', reviewId, fileId, status: 'reverted' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message: `Could not undo ${found.file.label}: ${message}` });
    }
  }

  private async undoAgentTurn(reviewId: string): Promise<void> {
    const review = this.agentChangeReviews.find((item) => item.id === reviewId);
    if (!review) {
      return;
    }
    try {
      for (const file of review.files) {
        if (file.status === 'reverted') {
          continue;
        }
        await this.applyAgentFileState(file, false);
        file.status = 'reverted';
        this.post({ type: 'agentChangeStatus', reviewId, fileId: file.id, status: 'reverted' });
      }
      this.persistAgentChangeReviews();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message: `Could not restore this turn: ${message}` });
    }
  }

  private modelRateInfos(): ModelRateInfo[] {
    return this.models.map((model) => ({
      modelId: model.id,
      modelLabel: model.label,
      provider: model.provider,
      inputPricePerMillion: model.inputPricePerMillion,
      outputPricePerMillion: model.outputPricePerMillion,
    }));
  }

  private configuredUsdPerCredit(): number | null {
    const value = vscode.workspace.getConfiguration('auggieChat').get<number>('usdPerCredit', 0);
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  }

  private ledgerSummary(currentChatAuggieId: string | null = this.currentChatAuggieId): CreditSummary {
    return summarizeLedger(this.usageLedgerPath, currentChatAuggieId, {
      rates: this.modelRateInfos(),
      usdPerCredit: this.configuredUsdPerCredit(),
    });
  }

  private resolveContextWindow(): number {
    const model =
      this.models.find((item) => item.id === this.runtimeModel) ||
      this.models.find((item) => item.id === this.model);
    const declared = Number(
      (model as { contextWindow?: number } | undefined)?.contextWindow,
    );
    if (Number.isFinite(declared) && declared > 0) {
      return declared;
    }
    return inferContextWindow(this.runtimeModel || this.model);
  }

  private async refreshContextMeter(): Promise<void> {
    const cfg = getConfig();
    if (this.surface === 'cosmos' && this.cosmosAgentId) {
      const cloud = await fetchCosmosSessionContext({
        auggiePath: cfg.auggiePath,
        agentId: this.cosmosAgentId,
      });
      if (cloud) {
        this.manager.refreshContextUsage({
          used: cloud.used,
          size: cloud.size,
          source: 'cosmos',
        });
        return;
      }
    }
    this.manager.refreshContextUsage({
      contextWindow: this.resolveContextWindow(),
      source: 'estimated',
    });
  }

  private async refreshUsage(assignToCurrentChat: boolean): Promise<void> {
    if (this.usageInFlight) {
      this.usagePending = true;
      this.pendingAssign = this.pendingAssign || assignToCurrentChat;
      await new Promise<void>((resolve) => this.usageWaiters.push(resolve));
      return;
    }
    this.usageInFlight = true;
    try {
      const cfg = getConfig();
      const backgroundBusy = [...this.backgroundSubtasks.values()].some(
        (task) => task.summary.state === 'starting' || task.summary.state === 'running',
      );
      const result = await collectCreditSummary({
        ledgerPath: this.usageLedgerPath,
        workspaceRoot: this.manager.workspaceRoot,
        auggiePath: cfg.auggiePath,
        currentChatAuggieId: this.currentChatAuggieId,
        assignLatestToChat: assignToCurrentChat,
        includeHistory: !assignToCurrentChat,
        preferSessionId: assignToCurrentChat ? this.manager.acpSessionId : null,
        allowRebindCurrentChat: !backgroundBusy,
        rates: this.modelRateInfos(),
        usdPerCredit: this.configuredUsdPerCredit(),
      });
      this.currentChatAuggieId = result.currentChatAuggieId;
      this.usage = result.summary;
      this.post({ type: 'usageUpdated', usage: this.usage });
      void this.refreshContextMeter();
    } finally {
      this.usageInFlight = false;
      if (this.usagePending) {
        const assign = this.pendingAssign;
        this.usagePending = false;
        this.pendingAssign = false;
        await this.refreshUsage(assign);
      }
      const waiters = this.usageWaiters.splice(0);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private environmentLabel(): string {
    return this.environments.find((item) => item.id === this.cosmosEnvironmentId)?.name ?? '';
  }

  private projectLabel(): string {
    return this.projects.find((item) => item.id === this.cosmosProjectId)?.name ?? '';
  }

  private modelOptions(): ModelOption[] {
    return this.models.map((model) => ({ ...model }));
  }

  /**
   * Concrete ACP model id only. Virtual Auto picker values must never reach auggie.
   * Passing `auto` / `auto:efficient` / `auto:max` closes the ACP session immediately.
   */
  private resolveRuntimeModel(selection = this.model, fallback = this.runtimeModel): ModelId {
    if (selection && !isAutoSelection(selection)) {
      return selection;
    }
    if (fallback && !isAutoSelection(fallback)) {
      return fallback;
    }
    return (
      this.models.find((model) => !/prism/i.test(`${model.id} ${model.label}`))?.id ??
      this.models[0]?.id ??
      ''
    );
  }

  private wantsStateMd(prompt: string): boolean {
    return /\b(why|rationale|reason|what changed|remind me|earlier)\b/i.test(prompt);
  }

  private routeForTurn(prompt = '', attachments: ContextAttachment[] = []): TurnModelRoute {
    this.autoSettings = readAutoSettings();
    const stateHint = this.autoSettings.memoryEnabled && this.wantsStateMd(prompt);
    if (stateHint) {
      const snippet = this.autoMemory.stateSnippet();
      if (snippet) {
        this.manager.importContinuity(`[Auto state.md]\n${snippet}`);
      }
    }

    let route = routeTurn({
      prompt,
      attachments,
      appMode: this.appMode,
      selection: this.model,
      thinkingEffort: this.thinkingEffort,
      catalog: this.models,
      settings: this.autoSettings,
      prior: this.priorAutoRoute,
      sessionId: this.manager.sessionInfo.id,
      stateMdHint: stateHint,
    });

    if (!route.blocked && route.modelId) {
      this.runtimeModel = route.modelId;
    }
    return route;
  }

  private routeForSubtask(title: string, task: string): TurnModelRoute {
    this.autoSettings = readAutoSettings();
    const parentRoute = this.activeTurnRoute;
    const route = routeSubtask({
      title,
      task,
      selection: this.model,
      thinkingEffort: this.thinkingEffort,
      catalog: this.models,
      settings: this.autoSettings,
      parentRoute,
    });
    if (this.autoSettings.memoryEnabled && route.autoMode) {
      void this.autoMemory.appendEvent({
        sessionId: this.manager.sessionInfo.id,
        turnId: `subtask-${Date.now()}`,
        eventType: 'subtask_route',
        appMode: this.appMode,
        autoMode: route.autoMode,
        fromModel: parentRoute?.modelId ?? '',
        toModel: route.modelId,
        effort: route.effort ?? this.thinkingEffort,
        reason: route.routeReason ?? title,
        creditDelta: null,
        status: 'pass',
      });
    }
    return route;
  }

  private async applyAutoSettings(
    partial: Partial<AutoSettings>,
    reset = false,
  ): Promise<void> {
    const next: AutoSettings = reset
      ? { ...DEFAULT_AUTO_SETTINGS }
      : {
          ...readAutoSettings(),
          ...partial,
          ...(partial.enabledModels ? { enabledModels: { ...partial.enabledModels } } : {}),
          ...(partial.roleOverrides ? { roleOverrides: { ...partial.roleOverrides } } : {}),
        };
    if (reset) {
      next.enabledModels = {};
      next.roleOverrides = {};
    }
    const cfg = vscode.workspace.getConfiguration('auggieChat');
    await cfg.update('auto.enabledModels', next.enabledModels, vscode.ConfigurationTarget.Global);
    await cfg.update('auto.roleOverrides', next.roleOverrides, vscode.ConfigurationTarget.Global);
    await cfg.update('auto.escalationPolicy', next.escalationPolicy, vscode.ConfigurationTarget.Global);
    await cfg.update('auto.bumpEffortFirst', next.bumpEffortFirst, vscode.ConfigurationTarget.Global);
    await cfg.update('auto.subtaskPolicy', next.subtaskPolicy, vscode.ConfigurationTarget.Global);
    await cfg.update('auto.memoryEnabled', next.memoryEnabled, vscode.ConfigurationTarget.Global);
    this.autoSettings = next;
    this.refreshAutoMemory();
    this.post({ type: 'autoSettingsUpdated', settings: next });
  }

  private refreshAutoMemory(): void {
    this.autoSettings = readAutoSettings();
    this.autoMemory = new AutoMemory(
      this.globalStorageUri.fsPath,
      (this.manager.workspaceRoot ?? this.cosmosFolder) || 'no-workspace',
      { enabled: this.autoSettings.memoryEnabled },
    );
  }

  private releaseEscalationHold(turnId?: string): void {
    if (!this.escalationHold) {
      return;
    }
    this.escalationHold = false;
    this.post({ type: 'autoEscalationReleased', turnId });
    this.flushPendingBrowserHighlight();
  }

  private async restartKeepingContext(notice?: string): Promise<void> {
    if (this.auth.phase !== 'ok') {
      return;
    }
    await this.manager.restartWithConversationContext('settings changed');
    if (notice) {
      this.post({ type: 'notice', message: notice });
    }
  }

  private async maybeEscalate(
    turnId: string,
    current: TurnModelRoute,
    reason: string,
  ): Promise<void> {
    this.autoSettings = readAutoSettings();
    try {
      const next = getNextEscalationStep({
        current,
        catalog: this.models,
        settings: this.autoSettings,
        reason,
      });
      if (!next) {
        this.releaseEscalationHold(turnId);
        return;
      }
      const kind = next.modelId === current.modelId ? 'effort_up' : 'model_up';
      if (next.requiresConfirmation || this.autoSettings.escalationPolicy === 'confirm') {
        const requestId = `escalate-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        this.pendingEscalation = {
          requestId,
          turnId,
          prompt: this.lastUserPrompt,
          attachments: this.lastUserAttachments,
          next,
        };
        this.escalationHold = true;
        this.post({ type: 'autoEscalationHold', turnId, waitingForConfirm: true });
        this.post({
          type: 'autoEscalationConfirm',
          requestId,
          turnId,
          fromModel: current.modelLabel,
          toModel: next.modelLabel,
          fromEffort: current.effort,
          toEffort: next.effort,
          reason,
          models: resolveEligibleCatalog(this.models, this.autoSettings),
        });
        return;
      }
      this.escalationHold = true;
      this.post({ type: 'autoEscalationHold', turnId });
      this.post({
        type: 'autoEscalationBanner',
        turnId,
        kind,
        fromModel: current.modelLabel,
        toModel: next.modelLabel,
        fromEffort: current.effort,
        toEffort: next.effort,
        reason,
      });
      await this.runEscalatedTurn(next, reason);
    } catch (err) {
      this.releaseEscalationHold(turnId);
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message: `Auto escalation failed: ${message}` });
    }
  }

  private async runEscalatedTurn(next: TurnModelRoute, reason: string): Promise<void> {
    try {
      if (this.autoSettings.memoryEnabled) {
        void this.autoMemory.appendEvent({
          sessionId: this.manager.sessionInfo.id,
          turnId: `escalate-${Date.now()}`,
          eventType: next.modelId === next.escalatedFrom?.modelId ? 'effort_up' : 'model_up',
          appMode: this.appMode,
          autoMode: next.autoMode ?? parseAutoMode(this.model) ?? 'auto',
          fromModel: next.escalatedFrom?.modelId ?? '',
          toModel: next.modelId,
          effort: next.effort ?? this.thinkingEffort,
          reason,
          creditDelta: null,
          status: 'pass',
        });
      }
      const prompt = this.lastUserPrompt.trim() || 'Continue and recover from the previous failure.';
      await this.manager.sendPrompt(prompt, this.lastUserAttachments, next);
    } catch (err) {
      this.releaseEscalationHold();
      throw err;
    }
  }

  private async retryWithHeavierModel(turnId: string): Promise<void> {
    const current = this.lastTurnRouteById.get(turnId) ?? this.priorAutoRoute?.route;
    if (!current) {
      this.post({ type: 'notice', message: 'No prior Auto route is available to escalate.' });
      return;
    }
    if (this.autoSettings.memoryEnabled) {
      void this.autoMemory.appendEvent({
        sessionId: this.manager.sessionInfo.id,
        turnId,
        eventType: 'manual_retry',
        appMode: this.appMode,
        autoMode: current.autoMode ?? parseAutoMode(this.model) ?? 'auto',
        fromModel: current.modelId,
        toModel: '',
        effort: current.effort ?? this.thinkingEffort,
        reason: 'Manual retry with heavier model',
        creditDelta: null,
        status: 'pass',
      });
    }
    const next = getNextEscalationStep({
      current,
      catalog: this.models,
      settings: readAutoSettings(),
      reason: 'Manual retry with heavier model',
      isManual: true,
    });
    if (!next) {
      this.post({ type: 'notice', message: 'No heavier Auto model is available.' });
      return;
    }
    this.escalationHold = true;
    this.post({ type: 'autoEscalationHold', turnId });
    this.post({
      type: 'autoEscalationBanner',
      turnId,
      kind: next.modelId === current.modelId ? 'effort_up' : 'model_up',
      fromModel: current.modelLabel,
      toModel: next.modelLabel,
      fromEffort: current.effort,
      toEffort: next.effort,
      reason: 'Manual retry with heavier model',
    });
    try {
      await this.runEscalatedTurn(next, 'Manual retry with heavier model');
    } catch (err) {
      this.releaseEscalationHold(turnId);
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message: `Manual retry failed: ${message}` });
    }
  }

  private async handleEscalationResponse(
    requestId: string,
    action: 'approve' | 'cancel' | 'pick',
    modelId?: string,
  ): Promise<void> {
    const pending = this.pendingEscalation;
    if (!pending || pending.requestId !== requestId) {
      return;
    }
    this.pendingEscalation = undefined;
    if (action === 'cancel') {
      this.releaseEscalationHold(pending.turnId);
      return;
    }
    let next = pending.next;
    if (action === 'pick' && modelId) {
      const model = resolveEligibleCatalog(this.models, readAutoSettings()).find(
        (candidate) => candidate.id === modelId,
      );
      if (!model) {
        this.releaseEscalationHold(pending.turnId);
        this.post({ type: 'notice', message: 'That model is unavailable or disabled for Auto routing. Choose an enabled model and try again.' });
        return;
      }
      next = {
        ...routeForFixedModel(model, modelId, 'high'),
        autoMode: pending.next.autoMode,
        escalatedFrom: {
          modelId: pending.next.escalatedFrom?.modelId ?? pending.next.modelId,
          modelLabel: pending.next.escalatedFrom?.modelLabel ?? pending.next.modelLabel,
          effort: pending.next.escalatedFrom?.effort ?? pending.next.effort,
        },
        routeReason: `User picked ${model.label}`,
      };
    }
    this.escalationHold = true;
    this.post({ type: 'autoEscalationHold', turnId: pending.turnId });
    try {
      await this.runEscalatedTurn(next, next.routeReason ?? 'Approved escalation');
    } catch (err) {
      this.releaseEscalationHold(pending.turnId);
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message: `Approved escalation failed: ${message}` });
    }
  }

  private syncBackgroundSubtaskHooks(): void {
    if (this.cloudMode || this.surface !== 'local') {
      this.manager.setBackgroundSubtaskHooks();
      return;
    }
    this.manager.setBackgroundSubtaskHooks({
      spawn: (title, task) => this.startBackgroundSubtask(title, task),
      status: (taskId) => this.backgroundSubtaskStatus(taskId),
    });
  }

  private backgroundTaskSummaries(): BackgroundSubtaskSummary[] {
    return [...this.backgroundSubtasks.values()]
      .map((record) => ({ ...record.summary }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private updateBackgroundTasks(): void {
    this.post({ type: 'backgroundTasksUpdated', tasks: this.backgroundTaskSummaries() });
  }

  private backgroundSubtaskStatus(taskId: string): string {
    const record = this.backgroundSubtasks.get(taskId);
    if (!record) return JSON.stringify({ ok: false, message: 'Background task was not found.' });
    return JSON.stringify({
      ok: true,
      task: record.summary,
      latestOutput: record.answer.slice(-4000),
      error: record.error,
    });
  }

  private async startBackgroundSubtask(title: string, task: string): Promise<string> {
    if (this.cloudMode || this.surface !== 'local') {
      return JSON.stringify({ ok: false, message: 'Background local tasks are available only on the Local surface.' });
    }
    const running = [...this.backgroundSubtasks.values()].filter(
      (record) => record.summary.state === 'starting' || record.summary.state === 'running',
    ).length;
    if (running >= 3) {
      return JSON.stringify({ ok: false, message: 'Three background tasks are already running. Wait for one or stop it before starting another.' });
    }
    const route = this.routeForSubtask(title, task);

    const id = `task-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const cfg = getConfig();
    const backgroundRoot = path.join(this.globalStorageUri.fsPath, 'background-subtasks');
    const manager = new AuggieManager((msg) => this.onBackgroundSubtaskMessage(id, msg), {
      model: route.modelId,
      thinkingEffort: route.effort ?? this.thinkingEffort,
      appMode: this.appMode,
      permissionProfile: this.permissionProfile,
      sandboxTerminal: this.sandboxTerminal,
      sharedBrowser: false,
      cloudMode: false,
      cosmosAgentId: '',
      cosmosFolder: '',
      cosmosEnvironmentId: '',
      cosmosEnvironmentLabel: '',
      cosmosProjectName: '',
      cosmosPrivate: true,
      enableToolSearch: this.enableToolSearch,
      importIdeMcp: this.importIdeMcp,
      auggiePath: cfg.auggiePath,
      apiUrl: cfg.apiUrl || undefined,
      mcpConfigPath: this.mcpConfigPath,
      gitRulePath: this.gitRulePath,
      sessionStorageRoot: backgroundRoot,
    });
    for (const folder of this.manager.extraWorkspaces) manager.addExternalFolder(folder);
    this.wireSecretTools(manager);

    const record: BackgroundSubtaskRecord = {
      summary: {
        id,
        title: title.trim().slice(0, 80) || 'Background task',
        modelLabel: route.modelLabel,
        provider: route.provider,
        state: 'starting',
        stage: 'Starting local session',
        startedAt: now,
        updatedAt: now,
      },
      manager,
      answer: '',
      logs: [],
    };
    this.backgroundSubtasks.set(id, record);
    this.appendBackgroundTaskLog(record, `Starting ${route.modelLabel} · ${route.provider}`);
    this.updateBackgroundTasks();

    const prompt = [
      '[Background subtask]',
      this.activeParentTask ? `Parent request:\n${this.activeParentTask.slice(0, 3000)}` : '',
      `Assigned work:\n${task.trim()}`,
      'Work only on the assigned scope. This workspace is shared with the main agent and other background workers, so inspect the latest file contents before editing and avoid overlapping files. Do not commit, push, or change unrelated files. Follow the configured approval prompts. Report what you changed and any remaining concern when finished.',
    ].filter(Boolean).join('\n\n');

    void manager.sendPrompt(prompt, [], route).then(async () => {
      await record.finishPromise;
      record.summary.state = record.cancelRequested
        ? 'cancelled'
        : record.error
          ? 'failed'
          : 'completed';
      record.summary.stage = record.summary.state === 'completed'
        ? record.review?.files.some((file) => file.status === 'pending')
          ? 'Complete · changes ready to review'
          : 'Complete'
        : record.summary.state === 'cancelled'
          ? 'Stopped'
          : 'Failed';
      record.summary.summary = record.error || record.answer.trim().slice(-600) || record.summary.stage;
      record.summary.updatedAt = Date.now();
      this.appendBackgroundTaskLog(record, record.summary.stage);
      this.postBackgroundTaskSnapshot(record);
      this.updateBackgroundTasks();
      manager.dispose();
    }).catch((error: unknown) => {
      record.error = error instanceof Error ? error.message : String(error);
      record.summary.state = record.cancelRequested ? 'cancelled' : 'failed';
      record.summary.stage = record.cancelRequested ? 'Stopped' : 'Failed';
      record.summary.summary = record.error;
      record.summary.updatedAt = Date.now();
      this.appendBackgroundTaskLog(record, record.error ?? 'Background task failed');
      this.postBackgroundTaskSnapshot(record);
      this.updateBackgroundTasks();
      manager.dispose();
    });

    return JSON.stringify({
      ok: true,
      id,
      title: record.summary.title,
      model: route.modelLabel,
      message: 'Started in a separate local session. Continue independent work without waiting; the user can open or stop it from Background tasks.',
    });
  }

  private appendBackgroundTaskLog(record: BackgroundSubtaskRecord, text: string): void {
    const line = text.trim();
    if (!line) return;
    record.logs.push(line);
    if (record.logs.length > 120) record.logs.splice(0, record.logs.length - 120);
    record.summary.updatedAt = Date.now();
    record.panel?.webview.postMessage({ type: 'log', text: line });
  }

  private onBackgroundSubtaskMessage(taskId: string, msg: ExtensionToWebviewMessage): void {
    const record = this.backgroundSubtasks.get(taskId);
    if (!record) return;
    if (msg.type === 'turnStart') {
      const snapshotDirectory = path.join(
        this.agentChangesDirectory,
        this.agentSnapshotDirectoryName(msg.turnId),
      );
      fs.mkdirSync(snapshotDirectory, { recursive: true });
      this.activeAgentTurns.set(msg.turnId, {
        turnId: msg.turnId,
        snapshotDirectory,
        files: new Map(),
        subtaskId: taskId,
      });
      this.ensureAgentChangeWatchers();
      record.summary.state = 'running';
      record.summary.stage = `Working · ${msg.modelLabel}`;
      this.appendBackgroundTaskLog(record, `Working with ${msg.modelLabel}`);
      this.updateBackgroundTasks();
      this.postBackgroundTaskSnapshot(record);
      return;
    }
    if (msg.type === 'textChunk') {
      record.answer = (record.answer + msg.text).slice(-40_000);
      record.panel?.webview.postMessage({ type: 'chunk', text: msg.text });
      return;
    }
    if (msg.type === 'thoughtChunk') return;
    if (msg.type === 'permissionRequest') {
      this.post({ ...msg, requestId: `${taskId}::${msg.requestId}` });
      this.appendBackgroundTaskLog(record, 'Waiting for approval in the main chat');
      return;
    }
    if (msg.type === 'toolCallStart') {
      const turn = this.activeAgentTurns.get(msg.turnId);
      const kind = (msg.kind ?? '').toLowerCase();
      const title = msg.title.toLowerCase().replace(/[^a-z]+/g, ' ');
      const readOnly = /(^| )(read|search|fetch|think|list|inspect)( |$)/.test(`${kind} ${title}`);
      if (!readOnly && turn) {
        for (const filePath of msg.filePaths ?? (msg.filePath ? [msg.filePath] : [])) {
          this.captureAgentFile(filePath, turn);
        }
      }
      this.appendBackgroundTaskLog(record, msg.title);
      return;
    }
    if (msg.type === 'toolCallEnd') {
      this.appendBackgroundTaskLog(
        record,
        `${msg.status === 'success' ? 'Finished' : 'Failed'} · ${msg.summary ?? msg.toolCallId}`,
      );
      return;
    }
    if (msg.type === 'clientStatus') {
      record.summary.stage = msg.message ?? (msg.ready ? 'Working' : 'Starting');
      record.summary.state = msg.ready ? 'running' : record.summary.state;
      this.updateBackgroundTasks();
      record.panel?.webview.postMessage({ type: 'status', task: record.summary });
      return;
    }
    if (msg.type === 'error') {
      record.error = msg.message;
      this.appendBackgroundTaskLog(record, msg.message);
      return;
    }
    if (msg.type === 'turnEnd') {
      record.finishPromise = this.finishAgentTurn(msg, record);
    }
  }

  private resolvePermission(
    requestId: string,
    optionId?: string,
    approved = false,
    scope: 'once' | 'session' | 'workspace' = 'once',
    toolKey?: string,
  ): void {
    const separator = requestId.indexOf('::');
    if (separator > 0) {
      const taskId = requestId.slice(0, separator);
      const originalRequestId = requestId.slice(separator + 2);
      const subManager = this.backgroundSubtasks.get(taskId)?.manager;
      if (!approved) {
        const turnId = subManager?.activeTurnId;
        if (turnId) {
          this.turnPermissionDenied.add(turnId);
        }
      }
      subManager?.resolvePermission(originalRequestId, optionId, approved, scope, toolKey);
      return;
    }
    if (!approved) {
      // Scope deny to the live main-chat turn only — never blanket every tracked turn.
      const turnId = this.manager.activeTurnId;
      if (turnId) {
        this.turnPermissionDenied.add(turnId);
      }
    }
    this.manager.resolvePermission(requestId, optionId, approved, scope, toolKey);
  }

  private lineDiffStats(
    before: Buffer | null,
    after: Buffer | null,
    beforeExisted: boolean,
    afterExisted: boolean,
  ): { additions: number; deletions: number } {
    const beforeLines = beforeExisted ? (before?.toString('utf8') ?? '').split(/\r?\n/) : [];
    const afterLines = afterExisted ? (after?.toString('utf8') ?? '').split(/\r?\n/) : [];
    if (!beforeExisted && afterExisted) {
      return { additions: afterLines.length, deletions: 0 };
    }
    if (beforeExisted && !afterExisted) {
      return { additions: 0, deletions: beforeLines.length };
    }
    const remaining = new Map<string, number>();
    for (const line of beforeLines) {
      remaining.set(line, (remaining.get(line) ?? 0) + 1);
    }
    let additions = 0;
    for (const line of afterLines) {
      const count = remaining.get(line) ?? 0;
      if (count > 0) {
        remaining.set(line, count - 1);
      } else {
        additions += 1;
      }
    }
    let deletions = 0;
    for (const count of remaining.values()) {
      deletions += count;
    }
    return { additions, deletions };
  }

  private async cancelBackgroundSubtask(taskId: string): Promise<void> {
    const record = this.backgroundSubtasks.get(taskId);
    if (!record || !['starting', 'running'].includes(record.summary.state)) return;
    record.cancelRequested = true;
    record.summary.stage = 'Stopping';
    record.summary.updatedAt = Date.now();
    this.appendBackgroundTaskLog(record, 'Stop requested');
    this.updateBackgroundTasks();
    await record.manager.cancel();
  }

  private openBackgroundSubtask(taskId: string): void {
    const record = this.backgroundSubtasks.get(taskId);
    if (!record) return;
    if (record.panel) {
      record.panel.reveal(vscode.ViewColumn.Beside);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'auggieChat.backgroundTask',
      `Auggie · ${record.summary.title}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    record.panel = panel;
    panel.webview.html = this.getBackgroundTaskHtml(panel.webview, taskId);
    const subscription = panel.webview.onDidReceiveMessage((message: {
      type?: string;
      taskId?: string;
      reviewId?: string;
      fileId?: string;
    }) => {
      if (message.type === 'ready') {
        this.postBackgroundTaskSnapshot(record);
      } else if (message.type === 'stop') {
        void this.cancelBackgroundSubtask(taskId);
      } else if (message.type === 'openDiff' && message.reviewId && message.fileId) {
        void this.openAgentFileDiff(message.reviewId, message.fileId);
      } else if (message.type === 'keepFile' && message.reviewId && message.fileId) {
        void this.keepAgentFile(message.reviewId, message.fileId).then(() => this.postBackgroundTaskSnapshot(record));
      } else if (message.type === 'undoFile' && message.reviewId && message.fileId) {
        void this.undoAgentFile(message.reviewId, message.fileId).then(() => this.postBackgroundTaskSnapshot(record));
      } else if (message.type === 'undoTurn' && message.reviewId) {
        void this.undoAgentTurn(message.reviewId).then(() => this.postBackgroundTaskSnapshot(record));
      }
    });
    panel.onDidDispose(() => {
      subscription.dispose();
      record.panel = undefined;
    });
  }

  private postBackgroundTaskSnapshot(record: BackgroundSubtaskRecord): void {
    record.panel?.webview.postMessage({
      type: 'snapshot',
      task: record.summary,
      answer: record.answer,
      logs: record.logs,
      review: record.review,
    });
  }

  private getBackgroundTaskHtml(webview: vscode.Webview, taskId: string): string {
    const nonce = getNonce();
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Background task</title><style>
      body{font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:20px;line-height:1.5}main{max-width:900px;margin:0 auto}h1{font-size:20px;margin:0 0 5px}#meta,#stage{color:var(--vscode-descriptionForeground);margin:4px 0}#stop{margin:14px 0;padding:6px 12px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;border-radius:5px;cursor:pointer}#response{white-space:pre-wrap;overflow-wrap:anywhere;padding:14px;border:1px solid var(--vscode-panel-border);border-radius:8px;min-height:120px}#activity{margin:12px 0;color:var(--vscode-descriptionForeground);font-size:12px}#review{margin:16px 0}.file{display:flex;gap:8px;align-items:center;padding:8px;border-bottom:1px solid var(--vscode-panel-border)}.file span{flex:1}.file button,.review-actions button{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);border:0;border-radius:4px;padding:5px 8px;cursor:pointer}.review-actions{display:flex;gap:6px;margin:8px 0}
      </style></head><body><main><h1 id="title">Background task</h1><div id="meta"></div><div id="stage"></div><button id="stop">Stop task</button><section id="review"></section><div id="activity"></div><pre id="response"></pre></main><script nonce="${nonce}">
      const vscode=acquireVsCodeApi();const taskId=${JSON.stringify(taskId)};const title=document.getElementById('title'),meta=document.getElementById('meta'),stage=document.getElementById('stage'),stop=document.getElementById('stop'),activity=document.getElementById('activity'),response=document.getElementById('response'),review=document.getElementById('review');
      function setTask(task){title.textContent=task.title;meta.textContent=task.modelLabel+' · '+task.provider+' · '+task.state;stage.textContent=task.stage;stop.hidden=!['starting','running'].includes(task.state);}
      function setReview(item){review.replaceChildren();if(!item||!item.files||!item.files.length)return;const heading=document.createElement('h2');heading.textContent='File changes · review before keeping';review.appendChild(heading);for(const file of item.files){const row=document.createElement('div');row.className='file';const label=document.createElement('span');label.textContent=file.label+' · '+file.kind+' · '+file.status;row.appendChild(label);for(const [text,type] of [['Review','openDiff'],['Keep','keepFile'],['Undo','undoFile']]){const button=document.createElement('button');button.textContent=text;button.disabled=file.status!=='pending';button.addEventListener('click',()=>vscode.postMessage({type,taskId,reviewId:item.id,fileId:file.id}));row.appendChild(button)}review.appendChild(row)}const actions=document.createElement('div');actions.className='review-actions';const undo=document.createElement('button');undo.textContent='Undo entire task turn';undo.addEventListener('click',()=>vscode.postMessage({type:'undoTurn',taskId,reviewId:item.id}));actions.appendChild(undo);review.appendChild(actions)}
      window.addEventListener('message',event=>{const message=event.data;if(message.type==='snapshot'){setTask(message.task);activity.textContent=(message.logs||[]).join('\\n');response.textContent=message.answer||'';setReview(message.review)}else if(message.type==='status'){setTask(message.task)}else if(message.type==='log'){activity.textContent+=(activity.textContent?'\\n':'')+message.text}else if(message.type==='chunk'){response.textContent+=message.text}});
      stop.addEventListener('click',()=>vscode.postMessage({type:'stop',taskId}));vscode.postMessage({type:'ready',taskId});
      </script></body></html>`;
  }

  private chosenExpert(): CosmosExpert | undefined {
    const selected = this.experts.find((item) => item.id === this.cosmosExpertId);
    if (selected) {
      return selected;
    }
    if (this.cosmosPrivate) {
      return this.experts.find((item) => isPersonalVisibility(item.visibility)) ?? this.experts[0];
    }
    return this.experts[0];
  }

  private cosmosSnapshot(): CosmosSnapshot {
    const expert = this.chosenExpert();
    return {
      environmentId: this.cosmosEnvironmentId,
      environmentLabel: this.environmentLabel(),
      folder: this.cosmosFolder,
      projectId: this.cosmosProjectId,
      privateSession: this.cosmosPrivate,
      expertId: expert?.id ?? this.cosmosExpertId,
      agentId: this.cosmosAgentId,
      pending: this.pendingCosmos,
      environments: this.environments,
      experts: this.experts,
      agents: this.agents,
      projects: this.projects,
      integrations: this.integrations,
      status: this.cosmosStatus,
      vfsPath: this.cosmosVfsPath,
      vfsEntries: this.cosmosVfsEntries,
      vfsStatus: this.cosmosVfsStatus,
    };
  }

  private syncRuntime(): void {
    this.manager.updateSettings({
      cloudMode: this.cloudMode,
      cosmosAgentId: this.cosmosAgentId,
      cosmosSessionPath: this.cloudMode ? this.cosmosSessionPath : '',
      cosmosFolder: this.cosmosFolder,
      cosmosEnvironmentId: this.cosmosEnvironmentId,
      cosmosEnvironmentLabel: this.environmentLabel(),
      cosmosProjectName: this.projectLabel(),
      cosmosPrivate: this.cosmosPrivate,
    });
    this.syncBackgroundSubtaskHooks();
  }

  /** Cosmos ACP cannot start on virtual Auto model ids. */
  private ensureConcreteModelForCosmos(): ModelId {
    const modelId = this.resolveRuntimeModel(
      isAutoSelection(this.model) ? '' : this.model,
      this.runtimeModel,
    );
    if (modelId && !isAutoSelection(modelId)) {
      this.runtimeModel = modelId;
      this.manager.updateSettings({ model: modelId });
      return modelId;
    }
    return '';
  }

  private saveChatConfig(key: string, value: unknown): Thenable<void> {
    return vscode.workspace
      .getConfiguration('auggieChat')
      .update(key, value, vscode.ConfigurationTarget.Global);
  }

  private createTransferStatusItems(): vscode.Disposable {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    item.command = 'auggieChat.showStatus';
    item.text = '$(sparkle) Auggie';
    item.tooltip = 'Auggie usage, context, and session transfer';
    item.show();
    this.auggieStatus = item;
    this.updateStatusItem();
    return item;
  }

  private updateStatusItem(): void {
    if (!this.auggieStatus) {
      return;
    }
    const usage = this.manager.contextUsage;
    const where = this.surface === 'cosmos' ? 'Cosmos' : 'Local';
    const action = this.surface === 'cosmos' ? 'Bring this chat local' : 'Push this chat to Cosmos';
    const credits =
      this.usage.sessionCredits === null
        ? 'no credit total yet'
        : `${this.usage.sessionCredits} ${this.usage.sessionUnit}`;
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.appendMarkdown(`**Auggie · ${where}**\n\n`);
    tooltip.appendMarkdown(`Context ${Math.round(usage.percent)}%\n\n`);
    tooltip.appendMarkdown(`This chat: ${credits}\n\n`);
    tooltip.appendMarkdown(`All tracked: ${this.usage.overallCredits} ${this.usage.overallUnit}\n\n`);
    tooltip.appendMarkdown(action);
    this.auggieStatus.tooltip = tooltip;
    this.auggieStatus.text = '$(sparkle) Auggie';
  }

  async showStatus(): Promise<void> {
    this.updateStatusItem();
    const context = this.manager.contextUsage;
    const creditValue =
      this.usage.sessionCredits == null
        ? 'Not reported yet'
        : `${this.usage.sessionCredits.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${this.usage.sessionUnit}`;
    type StatusAction = 'chat' | 'history' | 'settings' | 'cosmos' | 'transfer';
    type StatusItem = vscode.QuickPickItem & { action?: StatusAction };
    const items: StatusItem[] = [
      {
        label: 'Status',
        kind: vscode.QuickPickItemKind.Separator,
      },
      {
        label: '$(sparkle) This chat',
        description: creditValue,
        detail: this.usage.sessionTitle || undefined,
        action: 'chat',
      },
      {
        label: '$(database) Context',
        description: `${Math.round(context.percent)}% · ${context.used.toLocaleString()} / ${context.size.toLocaleString()}`,
        action: 'chat',
      },
      {
        label: 'Actions',
        kind: vscode.QuickPickItemKind.Separator,
      },
      {
        label: '$(history) History',
        description: `${this.manager.listSessions().length} saved`,
        action: 'history',
      },
      {
        label: '$(settings-gear) Settings',
        description: 'Modes, models, permissions',
        action: 'settings',
      },
      {
        label: '$(globe) Cosmos',
        description: 'Open website',
        action: 'cosmos',
      },
      {
        label:
          this.surface === 'cosmos'
            ? '$(cloud-download) Bring to local'
            : '$(cloud-upload) Push to Cosmos',
        description: this.surface === 'cosmos' ? 'Continue locally' : 'Continue in cloud',
        action: 'transfer',
      },
    ];
    const selected = await vscode.window.showQuickPick(items, {
      title: 'Auggie',
      placeHolder: 'Quick actions',
      matchOnDescription: true,
    });
    if (!selected?.action) {
      return;
    }
    if (selected.action === 'chat' || selected.action === 'history') {
      await this.openView();
      return;
    }
    if (selected.action === 'settings') {
      this.openControlPanel();
      return;
    }
    if (selected.action === 'cosmos') {
      await this.openCosmos();
      return;
    }
    if (selected.action === 'transfer') {
      if (this.surface === 'cosmos') {
        await this.bringChatToLocal();
      } else {
        await this.pushChatToCosmos();
      }
    }
  }

  async pushToCosmosCommand(): Promise<void> {
    await this.pushChatToCosmos();
  }

  async bringToLocalCommand(): Promise<void> {
    await this.bringChatToLocal();
  }

  private async showSurface(surface: 'local' | 'cosmos', sessionId?: string): Promise<void> {
    // Drop in-flight Local/Cosmos turns so the webview cannot stay stuck "streaming"
    // (which queues sends) after a surface switch.
    this.releaseEscalationHold();
    if (this.manager.isTurning) {
      try {
        await this.manager.cancel();
      } catch {
        // Best effort — restart below rebinds ACP either way.
      }
    }

    this.surface = surface;
    this.cloudMode = surface === 'cosmos';
    this.pendingCosmos = false;
    await this.saveChatConfig('cloudMode', this.cloudMode);
    if (surface === 'local') {
      this.cosmosSessionPath = '';
    } else {
      this.ensureConcreteModelForCosmos();
    }
    this.syncRuntime();

    const activeSessionId = this.manager.sessionInfo.id;
    // Always tag history clears so a late empty payload cannot wipe another tab.
    this.post({ type: 'sessionHistory', sessionId: activeSessionId, messages: [] });

    if (this.auth.phase === 'ok') {
      if (surface === 'cosmos') {
        void this.refreshCosmos();
        const modelId = this.ensureConcreteModelForCosmos();
        if (!modelId) {
          this.post({
            type: 'notice',
            message: 'Pick a fixed model for Cosmos (Auto is Local-only), then send a message.',
          });
        }
        this.syncRuntime();
        if (this.cosmosAgentId.trim()) {
          try {
            await this.manager.restart();
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.post({
              type: 'error',
              message: `Could not reconnect Cosmos: ${message}`,
            });
          }
          if (!this.manager.isReady) {
            this.post({
              type: 'notice',
              message:
                'Cosmos is open but not bound yet. Send a message to retry, or pick the chat from History.',
            });
          }
        } else {
          await this.manager.disconnect(
            'Ready — send a message to start one Cosmos session in the selected location.',
          );
        }
      } else {
        const targetId = sessionId?.trim() || activeSessionId;
        if (targetId && targetId !== this.manager.sessionInfo.id) {
          const opened = await this.manager.openSession(targetId, { forceClient: true });
          if (!opened) {
            this.post({
              type: 'sessionSwitchFailed',
              sessionId: targetId,
              message: 'That saved session could not be opened.',
            });
            // Fall back to rebinding the previous journal so Local is not left empty.
            await this.manager.restart();
            this.manager.replaySessionUi();
          }
        } else {
          await this.manager.restart();
          // Webview cleared the feed on surface change — republish this chat's transcript.
          this.manager.replaySessionUi();
        }
        this.post({
          type: 'sessionAgentChanges',
          sessionId: this.manager.sessionInfo.id,
          reviews: this.agentChangesForSession(this.manager.sessionInfo.id),
        });
      }
    }
    await this.pushInitState();
  }

  private async setCloudStreaming(enabled: boolean): Promise<void> {
    await this.showSurface(enabled ? 'cosmos' : 'local');
  }

  /**
   * Ensure exactly one Cosmos cloud session is bound for in-extension chat.
   * Creates via CLI (with location) when needed — never bare `--cloud`.
   */
  private async ensureBoundCosmosSession(): Promise<boolean> {
    // Cosmos ACP rejects virtual Auto ids — pin a concrete model before any rebind.
    const modelId = this.ensureConcreteModelForCosmos();
    if (!modelId) {
      this.post({
        type: 'error',
        message: 'Pick a fixed model for Cosmos (Auto is Local-only).',
      });
      return false;
    }

    const agentId = this.cosmosAgentId.trim();
    if (agentId) {
      this.syncRuntime();
      // Rebind if the live client is missing or attached to a different website session.
      if (!this.manager.isReady || this.manager.boundCosmosAgentId !== agentId) {
        try {
          await this.manager.restart();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.post({
            type: 'error',
            message: `Could not reconnect to Cosmos session: ${message}`,
          });
          return false;
        }
      }
      if (!this.manager.isReady || this.manager.boundCosmosAgentId !== agentId) {
        this.post({
          type: 'error',
          message:
            'Cosmos session is not bound. Open it from History, or start a new chat after picking an expert and file location.',
        });
        return false;
      }
      return true;
    }
    if (this.experts.length === 0) {
      await this.refreshCosmos();
    }
    const expert = this.chosenExpert();
    if (!expert) {
      this.post({
        type: 'error',
        message: 'Pick a Cosmos expert before chatting. Sign in with `auggie login` if none appear.',
      });
      return false;
    }
    const cfg = getConfig();
    let environment = this.environments.find((item) => item.id === this.cosmosEnvironmentId);
    if (!environment) {
      environment = (await getDefaultCosmosEnvironment(cfg.auggiePath)) ?? undefined;
    }
    const project = this.projects.find((item) => item.id === this.cosmosProjectId);
    if (!project) {
      this.post({
        type: 'error',
        message: 'Select a Cosmos file location before starting a session.',
      });
      return false;
    }
    this.post({ type: 'notice', message: `Creating one Cosmos session in ${project.name}…` });
    const created = await createCosmosSession({
      auggiePath: cfg.auggiePath,
      cwd: this.manager.workspaceRoot ?? undefined,
      expertId: expert.id,
      name: project.name || (this.cosmosPrivate ? 'Auggie private chat' : 'Auggie chat'),
      spaceId: project.id,
      message: '',
      environmentKind: environment?.kind,
      environmentId: environment?.id,
    });
    if (!created.agentId) {
      this.post({
        type: 'error',
        message: created.detail || 'Could not create a Cosmos session.',
      });
      return false;
    }
    this.cosmosAgentId = created.agentId;
    await this.saveChatConfig('cosmosAgentId', created.agentId);
    const attached = await attachAgentToProject({
      auggiePath: cfg.auggiePath,
      projectId: project.id,
      agentId: created.agentId,
    });
    this.cosmosStatus = attached
      ? `${created.detail} Filed under ${project.name}.`
      : created.detail;
    this.syncRuntime();
    try {
      await this.manager.restart();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({
        type: 'error',
        message: `Cosmos session was created but binding timed out: ${message}`,
      });
      return false;
    }
    void this.refreshCosmos();
    if (!this.manager.isReady) {
      this.post({
        type: 'error',
        message: 'Cosmos session was created but Auggie could not bind to it. Try Restart Client.',
      });
      return false;
    }
    return true;
  }

  /** Fixed catalog model for Cosmos — Auto stays Local-only. */
  private routeForCosmosTurn(): TurnModelRoute {
    const modelId = this.resolveRuntimeModel(
      isAutoSelection(this.model) ? '' : this.model,
      this.runtimeModel,
    );
    const model = this.models.find((item) => item.id === modelId);
    if (!modelId || isAutoSelection(modelId)) {
      return {
        modelId: '',
        modelLabel: 'Pick a model',
        provider: 'Provider not listed',
        routeReason: 'Auto is Local-only. Choose a fixed model for Cosmos.',
        effort: this.thinkingEffort,
        blocked: true,
      };
    }
    this.runtimeModel = modelId;
    return {
      modelId,
      modelLabel: model?.label ?? modelId,
      provider: model?.provider ?? 'Provider not listed',
      routeReason: 'Cosmos uses your selected fixed model (Auto is Local-only).',
      effort: this.thinkingEffort,
    };
  }

  /** Optional: open Cosmos website (does not replace in-extension chat). */
  private async openCosmosWeb(agentId?: string): Promise<void> {
    const cfg = getConfig();
    const url = agentId?.trim()
      ? getCosmosSessionUrl(cfg.cosmosBaseUrl, agentId.trim())
      : getCosmosHomeUrl(cfg.cosmosBaseUrl);
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  private async applySurface(cosmos: boolean): Promise<void> {
    await this.showSurface(cosmos ? 'cosmos' : 'local');
  }

  private async promptCreateEnvironment(): Promise<void> {
    const name = await vscode.window.showInputBox({
      title: 'New Cosmos environment',
      prompt: 'Personal environment on the default Cosmos image',
      placeHolder: 'my-project',
      ignoreFocusOut: true,
    });
    if (!name?.trim()) {
      return;
    }
    const displayName = name.trim();
    this.post({ type: 'notice', message: `Creating environment ${displayName}…` });
    let refreshError = '';
    const created = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Creating Cosmos environment “${displayName}”`,
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: 'Applying the environment in Cosmos…' });
        const result = await createCosmosEnvironment({
          auggiePath: getConfig().auggiePath,
          name: displayName,
        });
        if (!result.success) {
          return result;
        }

        progress.report({ message: 'Refreshing environments…' });
        try {
          this.environments = await listCosmosEnvironments({
            auggiePath: getConfig().auggiePath,
            personalOnly: this.cosmosPrivate,
          });
          const match = this.environments.find(
            (item) => item.name.toLowerCase() === result.name.toLowerCase(),
          );
          if (match) {
            this.cosmosEnvironmentId = match.id;
            await this.saveChatConfig('cosmosEnvironmentId', match.id);
            this.syncRuntime();
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          refreshError = `Created the environment, but could not refresh the list (${message}).`;
        }
        return result;
      },
    );
    if (refreshError) {
      this.cosmosStatus = refreshError;
    } else if (created.success) {
      const expert = this.chosenExpert();
      this.cosmosStatus = expert
        ? `${expert.name} · ${this.environmentLabel() || 'account default environment'} · ${this.projectLabel() || 'no file location'}.`
        : 'No Cosmos expert is available for this account yet.';
    } else {
      this.cosmosStatus = created.detail;
    }
    this.post({ type: 'notice', message: refreshError || created.detail });
    await this.pushInitState();
  }

  private async promptCreateProject(): Promise<void> {
    const name = await vscode.window.showInputBox({
      title: 'New Cosmos file location',
      prompt: 'Name for the Cosmos project files are filed under',
      placeHolder: 'test',
      ignoreFocusOut: true,
    });
    if (!name?.trim()) {
      return;
    }
    const displayName = name.trim();
    let refreshError = '';
    const created = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Creating Cosmos file location “${displayName}”`,
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: 'Creating the file location…' });
        const result = await createCosmosProject({
          auggiePath: getConfig().auggiePath,
          name: displayName,
        });
        if (!result.success) {
          return result;
        }

        let match: CosmosProject | undefined;
        if (result.id) {
          match = { id: result.id, name: result.name };
          this.projects = [match, ...this.projects.filter((item) => item.id !== match?.id)];
        } else {
          progress.report({ message: 'Refreshing file locations…' });
          try {
            this.projects = await listCosmosProjects(getConfig().auggiePath);
            match = this.projects.find(
              (item) => item.name.toLowerCase() === result.name.toLowerCase(),
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            refreshError = `Created the file location, but could not refresh the list (${message}).`;
          }
        }
        if (match) {
          this.cosmosProjectId = match.id;
          await this.saveChatConfig('cosmosProjectId', match.id);
          this.syncRuntime();
        }
        return result;
      },
    );
    if (refreshError) {
      this.cosmosStatus = refreshError;
    } else if (created.success) {
      const expert = this.chosenExpert();
      this.cosmosStatus = expert
        ? `${expert.name} · ${this.environmentLabel() || 'account default environment'} · ${this.projectLabel() || 'no file location'}.`
        : 'No Cosmos expert is available for this account yet.';
    } else {
      this.cosmosStatus = created.detail;
    }
    this.post({ type: 'notice', message: refreshError || created.detail });
    await this.pushInitState();
  }

  private async refreshCosmos(): Promise<void> {
    const cfg = getConfig();
    try {
      const [experts, environments, agents, projects, integrations] = await Promise.all([
        listCosmosExperts(cfg.auggiePath),
        listCosmosEnvironments({
          auggiePath: cfg.auggiePath,
          personalOnly: this.cosmosPrivate,
        }),
        listCosmosAgents(cfg.auggiePath),
        listCosmosProjects(cfg.auggiePath),
        listCosmosIntegrations(cfg.auggiePath).catch(() => [] as CosmosIntegration[]),
      ]);
      this.experts = this.cosmosPrivate
        ? experts.filter((item) => isPersonalVisibility(item.visibility) || experts.length === 1)
        : experts;
      if (this.cosmosPrivate && this.experts.length === 0) {
        this.experts = experts;
      }
      let nextEnvironments = environments;
      if (!nextEnvironments.length) {
        const fallback = await getDefaultCosmosEnvironment(cfg.auggiePath);
        if (fallback) {
          nextEnvironments = [fallback];
        }
      }
      this.environments = nextEnvironments;
      if (
        this.cosmosEnvironmentId &&
        !this.environments.some((item) => item.id === this.cosmosEnvironmentId)
      ) {
        // Keep a stale selection visible until the user picks another.
        this.environments = [
          {
            id: this.cosmosEnvironmentId,
            name: this.cosmosEnvironmentId,
            kind: 'selected',
            visibility: '',
          },
          ...this.environments,
        ];
      }
      this.projects = projects;
      this.agents = agents.map((agent) => {
        if (agent.location?.trim()) {
          return agent;
        }
        const project = projects.find((item) => item.id === agent.projectId);
        return { ...agent, location: project?.name ?? 'No file location' };
      });
      this.integrations = integrations;
      const expert = this.chosenExpert();
      const location = this.projectLabel() || 'no file location';
      const environment = this.environmentLabel() || 'account default environment';
      this.cosmosStatus = !expert
        ? 'No Cosmos expert is available for this account yet.'
        : `${expert.name} · ${environment} · ${location}${
            nextEnvironments.length ? '' : ' · no listed environments (using account default)'
          }.`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.cosmosStatus = `Could not load Cosmos options (${message}).`;
    }
    this.post({ type: 'cosmosUpdated', cosmos: this.cosmosSnapshot() });
  }

  private async refreshCosmosVfs(pathHint?: string): Promise<void> {
    const nextPath = (pathHint ?? this.cosmosVfsPath).replace(/^[/\\]+/, '').replace(/\\/g, '/');
    this.cosmosVfsPath = nextPath.replace(/\/+$/, '');
    this.cosmosVfsStatus = 'Loading Cosmos files…';
    this.post({ type: 'cosmosUpdated', cosmos: this.cosmosSnapshot() });
    try {
      const cfg = getConfig();
      const all = await listCosmosVfsFiles({ auggiePath: cfg.auggiePath });
      const prefix = this.cosmosVfsPath ? `${this.cosmosVfsPath}/` : '';
      this.cosmosVfsEntries = all.filter((entry) => {
        if (!prefix) {
          return true;
        }
        return entry.path === this.cosmosVfsPath || entry.path.startsWith(prefix);
      });
      this.cosmosVfsStatus = this.cosmosVfsEntries.length
        ? `${this.cosmosVfsEntries.length} item${this.cosmosVfsEntries.length === 1 ? '' : 's'} under ${
            this.cosmosVfsPath || 'Cosmos root'
          }.`
        : 'No versioned Cosmos files yet. Upload from here or save from the Cosmos website.';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.cosmosVfsEntries = [];
      this.cosmosVfsStatus = `Could not list Cosmos files (${message}).`;
    }
    this.post({ type: 'cosmosUpdated', cosmos: this.cosmosSnapshot() });
  }

  private async uploadToCosmosVfs(vfsDirectory?: string): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      openLabel: 'Upload to Cosmos',
      title: 'Upload files to Cosmos VFS',
    });
    if (!picked?.length) {
      return;
    }
    const directory = (vfsDirectory ?? this.cosmosVfsPath).replace(/^[/\\]+/, '').replace(/\\/g, '/');
    const cfg = getConfig();
    let uploaded = 0;
    for (const uri of picked) {
      const localPath = uri.fsPath;
      const remotePath = directory
        ? `${directory}/${path.basename(localPath)}`
        : this.remotePathFor(localPath);
      try {
        await uploadCosmosFile({
          auggiePath: cfg.auggiePath,
          localPath,
          remotePath,
        });
        uploaded += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.post({ type: 'notice', message: `Could not upload ${path.basename(localPath)} (${message}).` });
      }
    }
    if (uploaded) {
      this.post({
        type: 'notice',
        message: `Uploaded ${uploaded} file${uploaded === 1 ? '' : 's'} to Cosmos.`,
      });
      await this.refreshCosmosVfs(directory);
    }
  }

  private async downloadFromCosmosVfs(vfsPath: string, fileId?: string): Promise<void> {
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), path.basename(vfsPath) || 'cosmos-file')),
      saveLabel: 'Save from Cosmos',
      title: 'Download Cosmos file',
    });
    if (!target) {
      return;
    }
    try {
      await downloadCosmosVfsFile({
        auggiePath: getConfig().auggiePath,
        localPath: target.fsPath,
        fileId,
        vfsPath,
      });
      this.post({ type: 'notice', message: `Saved ${path.basename(vfsPath)} to ${target.fsPath}.` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.post({ type: 'error', message: `Could not download ${vfsPath} (${message}).` });
    }
  }

  private async deleteFromCosmosVfs(vfsPath: string): Promise<void> {
    const confirmed = await vscode.window.showWarningMessage(
      `Delete Cosmos file “${vfsPath}”?`,
      { modal: true },
      'Delete',
    );
    if (confirmed !== 'Delete') {
      return;
    }
    try {
      await removeCosmosVfsFile({
        auggiePath: getConfig().auggiePath,
        vfsPath,
      });
      this.post({ type: 'notice', message: `Deleted ${vfsPath} from Cosmos.` });
      await this.refreshCosmosVfs(this.cosmosVfsPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.post({ type: 'error', message: `Could not delete ${vfsPath} (${message}).` });
    }
  }

  private async openCosmosVfsInBrowser(vfsPath?: string): Promise<void> {
    const base = getConfig().cosmosBaseUrl.replace(/\/$/, '');
    const relative = (vfsPath ?? this.cosmosVfsPath).replace(/^[/\\]+/, '').replace(/\\/g, '/');
    const url = relative ? `${base}/files/${relative.split('/').map(encodeURIComponent).join('/')}` : `${base}/files`;
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  private async setCosmosFolder(folder: string): Promise<void> {
    this.cosmosFolder = folder;
    await this.saveChatConfig('cosmosFolder', folder);
    this.syncRuntime();
    await this.pushInitState();
  }

  private async pickCosmosFolder(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Use as Cosmos folder',
      title: 'Cosmos working folder',
    });
    const folder = picked?.[0]?.fsPath;
    if (folder) {
      await this.setCosmosFolder(folder);
    }
  }

  private async transcriptForSession(sessionId?: string): Promise<string> {
    if (!sessionId || sessionId === this.manager.sessionInfo.id) {
      return '';
    }
    return this.manager.readSessionTranscript(sessionId);
  }

  private async pushChatToCosmos(sessionId?: string): Promise<void> {
    const cfg = getConfig();
    const savedTranscript = (await this.transcriptForSession(sessionId)).trim();
    const transcript = (savedTranscript || (await this.manager.readTranscript())).trim().slice(-8000);
    if (this.experts.length === 0 || this.projects.length === 0) {
      await this.refreshCosmos();
    }
    const expert = this.chosenExpert();
    if (!expert) {
      this.post({
        type: 'error',
        message: 'Pick a Cosmos expert before pushing.',
      });
      return;
    }
    let environment = this.environments.find((item) => item.id === this.cosmosEnvironmentId);
    if (!environment) {
      environment = (await getDefaultCosmosEnvironment(cfg.auggiePath)) ?? undefined;
    }
    const project = this.projects.find((item) => item.id === this.cosmosProjectId);
    if (!project) {
      this.post({
        type: 'error',
        message: 'Select a Cosmos file location before pushing.',
      });
      return;
    }

    const uploadedPaths: string[] = [];
    for (const attachment of this.lastUserAttachments) {
      if (attachment.type === 'selection') {
        continue;
      }
      try {
        const published = await this.withCosmosUpload({ ...attachment }, { force: true });
        if (published.remotePath) {
          uploadedPaths.push(published.remotePath);
        }
      } catch {
        // Continue push even if one file fails.
      }
    }

    const created = await createCosmosSession({
      auggiePath: cfg.auggiePath,
      cwd: this.manager.workspaceRoot ?? undefined,
      expertId: expert.id,
      name: project.name || (this.cosmosPrivate ? 'Auggie private chat' : 'Auggie chat'),
      spaceId: project.id,
      message: [
        this.cosmosPrivate
          ? 'This session is private to me.'
          : 'This session may use shared team context.',
        `Cosmos file location: ${project.name}.`,
        environment
          ? `Use the Cosmos environment: ${environment.name} (${environment.kind}).`
          : 'Use the account default Cosmos environment.',
        uploadedPaths.length
          ? `Files already uploaded to the Cosmos workspace:\n${uploadedPaths.map((p) => `- ${p}`).join('\n')}`
          : '',
        transcript ? `Conversation so far:\n${transcript}` : 'Continue from this new Cosmos chat.',
      ]
        .filter(Boolean)
        .join('\n\n'),
      environmentKind: environment?.kind,
      environmentId: environment?.id,
    });

    if (!created.agentId) {
      this.post({
        type: 'error',
        message: created.detail || 'Could not create a Cosmos session. Staying on Local.',
      });
      return;
    }

    this.cosmosAgentId = created.agentId;
    await this.saveChatConfig('cosmosAgentId', created.agentId);
    const attached = await attachAgentToProject({
      auggiePath: cfg.auggiePath,
      projectId: project.id,
      agentId: created.agentId,
    });
    const detail = attached
      ? `${created.detail} Filed under ${project.name}.`
      : `${created.detail} Could not file it under ${project.name}.`;
    this.cosmosStatus = detail;
    this.surface = 'cosmos';
    this.cloudMode = true;
    await this.saveChatConfig('cloudMode', true);
    this.syncRuntime();
    this.post({ type: 'notice', message: detail });
    await this.refreshCosmos();
    if (this.auth.phase === 'ok') {
      await this.manager.restart();
    }
    await this.pushInitState();
  }

  private async connectIntegration(integrationId: string): Promise<void> {
    const cfg = getConfig();
    const connected = await connectCosmosIntegration({
      auggiePath: cfg.auggiePath,
      integrationId,
    });
    if (connected.url) {
      await vscode.env.openExternal(vscode.Uri.parse(connected.url));
    }
    this.post({ type: 'notice', message: connected.detail });
    await this.refreshCosmos();
    await this.pushInitState();
  }

  private async setupWebAgent(): Promise<void> {
    if (this.experts.length === 0 || this.integrations.length === 0) {
      await this.refreshCosmos();
    }
    const advisor =
      this.experts.find((item) => /advisor/i.test(item.name)) ?? this.chosenExpert();
    if (advisor) {
      this.cosmosExpertId = advisor.id;
      await this.saveChatConfig('cosmosExpertId', advisor.id);
    }
    await this.showSurface('cosmos');
    this.post({
      type: 'notice',
      message:
        'Opened Cosmos. Use Cosmos Advisor in the web app to set up an expert, environment, and file location.',
    });
  }

  private async deleteSessions(sessionIds: string[]): Promise<void> {
    const ids = [...new Set(sessionIds.map((id) => id.trim()).filter(Boolean))];
    if (!ids.length) {
      this.post({ type: 'notice', message: 'No chats selected to delete.' });
      return;
    }
    const known = this.manager.listSessions();
    const titles = new Map(known.map((session) => [session.id, session.title || 'saved chat']));
    const missing = ids.filter((id) => !titles.has(id));
    const deletingCurrent = ids.includes(this.manager.sessionInfo.id);
    const confirmLabel =
      ids.length === 1
        ? deletingCurrent
          ? 'Delete this chat? The current conversation will close and a new empty chat will open.'
          : `Delete “${titles.get(ids[0]) || 'saved chat'}” permanently? This cannot be undone.`
        : deletingCurrent
          ? `Delete ${ids.length} chats, including the current conversation? A new empty chat will open.`
          : `Delete ${ids.length} saved chats permanently? This cannot be undone.`;
    const confirmed = await vscode.window.showWarningMessage(
      confirmLabel,
      { modal: true },
      'Delete',
    );
    if (confirmed !== 'Delete') {
      return;
    }
    const result = await this.manager.deleteSessions(ids);
    if (result.failed.length && !result.deleted.length) {
      this.post({
        type: 'error',
        message: `Could not delete chat${result.failed.length === 1 ? '' : 's'}: ${result.failed
          .map((item) => item.reason)
          .join('; ')}`,
      });
      await this.pushInitState();
      return;
    }
    if (result.deleted.length) {
      const deletedSet = new Set(result.deleted);
      const kept: StoredAgentChangeReview[] = [];
      for (const review of this.agentChangeReviews) {
        if (deletedSet.has(review.sessionId)) {
          this.removeAgentChangeSnapshotDirectory(review.turnId, review.snapshotDirectory);
          continue;
        }
        kept.push(review);
      }
      if (kept.length !== this.agentChangeReviews.length) {
        this.agentChangeReviews = kept;
        this.persistAgentChangeReviews();
      }
    }
    const deletedLabel =
      result.deleted.length === 1
        ? `Deleted “${titles.get(result.deleted[0]) || 'saved chat'}”.`
        : `Deleted ${result.deleted.length} chats.`;
    const extras: string[] = [];
    if (deletingCurrent) {
      extras.push('Started a new empty conversation.');
    }
    if (missing.length) {
      extras.push(`${missing.length} were already gone.`);
    }
    if (result.failed.length) {
      extras.push(`${result.failed.length} failed.`);
    }
    this.post({
      type: 'notice',
      message: [deletedLabel, ...extras].filter(Boolean).join(' '),
    });
    await this.pushInitState();
  }

  private async duplicateSession(sessionId: string): Promise<void> {
    const copy = await this.manager.duplicateSession(sessionId);
    if (!copy) {
      this.post({ type: 'notice', message: 'That chat could not be duplicated.' });
      return;
    }
    this.post({ type: 'sessionsUpdated', sessions: this.manager.listSessions() });
    const opened = await this.manager.openSession(copy.id);
    if (!opened) {
      this.post({ type: 'notice', message: `Duplicated as “${copy.title}”, but it could not be opened.` });
      await this.pushInitState();
      return;
    }
    this.currentChatAuggieId = null;
    this.usage = this.ledgerSummary(null);
    this.post({ type: 'notice', message: `Duplicated as “${copy.title}”.` });
    await this.openView();
    await this.pushInitState();
  }

  private async deleteCosmosSessions(agentIds: string[]): Promise<void> {
    const ids = [...new Set(agentIds.map((id) => id.trim()).filter(Boolean))];
    if (!ids.length) {
      this.post({ type: 'notice', message: 'No Cosmos chats selected to delete.' });
      return;
    }
    const confirmed = await vscode.window.showWarningMessage(
      ids.length === 1
        ? 'Delete this Cosmos chat permanently? This removes it from your Augment account.'
        : `Delete ${ids.length} Cosmos chats permanently? This removes them from your Augment account.`,
      { modal: true },
      'Delete',
    );
    if (confirmed !== 'Delete') {
      return;
    }
    const cfg = getConfig();
    const deleted: string[] = [];
    const failed: string[] = [];
    for (const agentId of ids) {
      const result = await deleteCosmosSession({
        auggiePath: cfg.auggiePath,
        agentId,
      });
      if (result.ok) {
        deleted.push(agentId);
      } else {
        failed.push(result.detail);
      }
    }
    if (deleted.includes(this.cosmosAgentId)) {
      this.cosmosAgentId = '';
      await this.saveChatConfig('cosmosAgentId', '');
    }
    if (deleted.length) {
      this.agents = this.agents.filter((agent) => !deleted.includes(agent.id));
    }
    if (failed.length && !deleted.length) {
      this.post({ type: 'error', message: failed[0] || 'Could not delete Cosmos chat.' });
      await this.refreshCosmos();
      return;
    }
    const parts = [
      deleted.length === 1 ? 'Deleted Cosmos chat.' : `Deleted ${deleted.length} Cosmos chats.`,
    ];
    if (failed.length) {
      parts.push(`${failed.length} failed.`);
    }
    this.post({ type: 'notice', message: parts.join(' ') });
    await this.refreshCosmos();
  }

  private async renameCosmosSession(agentId: string, name: string): Promise<void> {
    let nextName = name.replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!nextName) {
      const agent = this.agents.find((item) => item.id === agentId);
      const typed = await vscode.window.showInputBox({
        title: 'Rename Cosmos chat',
        value: agent?.name || 'Cosmos chat',
        prompt: 'New name for this Cosmos chat',
        ignoreFocusOut: true,
      });
      if (typed === undefined) {
        return;
      }
      nextName = typed.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!nextName) {
        this.post({ type: 'notice', message: 'Enter a non-empty name to rename that Cosmos chat.' });
        return;
      }
    }
    const cfg = getConfig();
    const result = await renameCosmosSessionCli({
      auggiePath: cfg.auggiePath,
      agentId,
      name: nextName,
    });
    if (!result.ok) {
      this.post({ type: 'error', message: result.detail });
      return;
    }
    this.agents = this.agents.map((agent) =>
      agent.id === agentId ? { ...agent, name: nextName || agent.name } : agent,
    );
    this.post({ type: 'notice', message: result.detail });
    await this.refreshCosmos();
  }

  private async setCosmosSessionArchived(agentId: string, archived: boolean): Promise<void> {
    const cfg = getConfig();
    const result = archived
      ? await archiveCosmosSessionCli({ auggiePath: cfg.auggiePath, agentId })
      : await unarchiveCosmosSessionCli({ auggiePath: cfg.auggiePath, agentId });
    if (!result.ok) {
      this.post({ type: 'error', message: result.detail });
      return;
    }
    this.agents = this.agents.map((agent) =>
      agent.id === agentId ? { ...agent, archived } : agent,
    );
    this.post({ type: 'notice', message: result.detail });
    await this.refreshCosmos();
  }

  private async setCosmosSessionPinned(agentId: string, pinned: boolean): Promise<void> {
    const cfg = getConfig();
    const result = pinned
      ? await pinCosmosSessionCli({ auggiePath: cfg.auggiePath, agentId })
      : await unpinCosmosSessionCli({ auggiePath: cfg.auggiePath, agentId });
    if (!result.ok) {
      this.post({ type: 'error', message: result.detail });
      return;
    }
    this.agents = this.agents.map((agent) =>
      agent.id === agentId ? { ...agent, pinned } : agent,
    );
    this.post({ type: 'notice', message: result.detail });
    await this.refreshCosmos();
  }

  private async renameSession(sessionId: string, title: string): Promise<void> {
    let nextTitle = title.replace(/\s+/g, ' ').trim();
    if (!nextTitle) {
      const current = this.manager.listSessions().find((session) => session.id === sessionId);
      const typed = await vscode.window.showInputBox({
        title: 'Rename chat',
        value: current?.title || 'New chat',
        prompt: 'New title for this saved chat',
        ignoreFocusOut: true,
      });
      if (typed === undefined) {
        return;
      }
      nextTitle = typed.replace(/\s+/g, ' ').trim();
    }
    const renamed = this.manager.renameSession(sessionId, nextTitle);
    if (!renamed) {
      this.post({ type: 'notice', message: 'Enter a non-empty title to rename that chat.' });
      return;
    }
    this.post({ type: 'sessionsUpdated', sessions: this.manager.listSessions() });
    this.post({ type: 'notice', message: `Renamed chat to “${renamed}”.` });
  }

  private async copySessionTranscript(sessionId: string): Promise<void> {
    const transcript = (await this.manager.readSessionTranscript(sessionId)).trim();
    if (!transcript) {
      this.post({ type: 'notice', message: 'That chat has no transcript to copy yet.' });
      return;
    }
    await vscode.env.clipboard.writeText(transcript);
    this.post({ type: 'notice', message: 'Transcript copied to the clipboard.' });
  }

  private async exportSessionTranscript(sessionId: string): Promise<void> {
    const saved = this.manager.listSessions().find((session) => session.id === sessionId);
    const transcript = (await this.manager.readSessionTranscript(sessionId)).trim();
    if (!transcript) {
      this.post({ type: 'notice', message: 'That chat has no transcript to export yet.' });
      return;
    }
    const safeTitle = (saved?.title || 'chat')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || 'chat';
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), `${safeTitle}.md`)),
      filters: { Markdown: ['md'], Text: ['txt'] },
      saveLabel: 'Export transcript',
    });
    if (!target) {
      return;
    }
    try {
      fs.writeFileSync(target.fsPath, transcript, 'utf8');
      this.post({ type: 'notice', message: `Exported transcript to ${path.basename(target.fsPath)}.` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message: `Could not export transcript: ${message}` });
    }
  }

  private deliverBrowserHighlight(text: string): void {
    if (this.manager.isTurning) {
      this.pendingBrowserHighlight = text;
      this.post({
        type: 'notice',
        message: 'Marked. Auggie will use that browser markup when this reply finishes.',
      });
      return;
    }
    this.post({ type: 'userEcho', text });
    void this.manager.sendPrompt(text, []);
  }

  private async enableSharedBrowser(url?: string): Promise<void> {
    const typed = url?.trim() ?? '';
    if (typed) {
      await this.saveChatConfig('gitlabUrl', typed);
    }
    this.sharedBrowser = true;
    await this.saveChatConfig('sharedBrowser', true);
    this.manager.updateSettings({ sharedBrowser: true });
    const detail = await openSharedBrowser(typed || getConfig().gitlabUrl);
    this.post({ type: 'notice', message: detail });
    await this.pushInitState();
  }

  private async commentOnScreen(): Promise<void> {
    await this.openView();
    const active = activeFileInfo();
    const git = await readGitOverview(this.manager.workspaceRoot);
    const prompt = [
      'Comment on what I have open. Point out the issues and the next useful step.',
      active ? `Active file: ${active.path}` : 'No editor file is open.',
      git,
      this.sharedBrowser
        ? 'The shared browser tab is open in this window. Use vscode_browser_read and follow the user’s latest browser markup.'
        : 'No editor browser tab has been opened from Auggie.',
    ].join('\n\n');
    this.post({ type: 'userEcho', text: prompt });
    await this.manager.sendPrompt(prompt, []);
  }

  private async openCosmosSession(agentId: string): Promise<void> {
    const id = agentId.trim();
    if (!id) {
      this.post({ type: 'error', message: 'That Cosmos session id is empty.' });
      return;
    }
    this.surface = 'cosmos';
    this.cloudMode = true;
    this.cosmosAgentId = id;
    await this.saveChatConfig('cloudMode', true);
    await this.saveChatConfig('cosmosAgentId', id);
    // Concrete model before ACP restart — Auto ids close the cloud connection.
    const modelId = this.ensureConcreteModelForCosmos();
    if (!modelId) {
      this.post({
        type: 'error',
        message: 'Pick a fixed model before opening a Cosmos chat (Auto is Local-only).',
      });
      await this.pushInitState();
      return;
    }

    const cfg = getConfig();
    const agentName = this.agents.find((agent) => agent.id === id)?.name || 'Cosmos chat';
    this.post({ type: 'notice', message: `Importing “${agentName}”…` });
    this.post({ type: 'sessionHistory', messages: [] });

    // Import transcript via `cloud session sync --force`, then bind with --cloud-agent
    // (and --session when sync wrote a local resumable file).
    const synced = await syncCosmosSession({
      auggiePath: cfg.auggiePath,
      cwd: this.manager.workspaceRoot ?? undefined,
      agentId: id,
    });
    const messages = parseCosmosTranscript(synced.text);
    this.post({ type: 'sessionHistory', messages });
    this.cosmosStatus = synced.detail;
    this.cosmosSessionPath = '';
    if (synced.savedPath) {
      try {
        if (fs.existsSync(synced.savedPath) && /\.(jsonl|json)$/i.test(synced.savedPath)) {
          this.cosmosSessionPath = synced.savedPath;
        }
      } catch {
        this.cosmosSessionPath = '';
      }
    }
    this.syncRuntime();
    if (this.auth.phase === 'ok') {
      await this.manager.restart();
    }
    await this.openView();
    await this.pushInitState();
    void this.refreshContextMeter();
    this.post({
      type: 'notice',
      message: this.manager.isReady
        ? messages.length
          ? `Opened “${agentName}” (${messages.length} messages).`
          : `Opened “${agentName}” and bound the website session.`
        : `Could not bind “${agentName}”. ${synced.detail}`,
    });
  }

  private async bringChatToLocal(agentId?: string): Promise<void> {
    const id = agentId || this.cosmosAgentId || this.agents[0]?.id;
    if (!id) {
      this.post({
        type: 'notice',
        message: 'Pick a Cosmos chat before bringing it into the local chat.',
      });
      return;
    }
    const cfg = getConfig();
    const synced = await syncCosmosSession({
      auggiePath: cfg.auggiePath,
      cwd: this.manager.workspaceRoot ?? undefined,
      agentId: id,
    });
    this.surface = 'local';
    this.cloudMode = false;
    await this.saveChatConfig('cloudMode', false);
    // Keep cosmosAgentId so Push/Open can return to that web session.
    if (synced.text) {
      this.manager.importContinuity(`[Brought from Cosmos ${id}]\n${synced.text}`);
      const messages = parseCosmosTranscript(synced.text);
      if (messages.length) {
        this.post({ type: 'sessionHistory', messages });
      }
    }
    this.cosmosStatus = synced.detail;
    this.syncRuntime();
    if (this.auth.phase === 'ok') {
      void this.manager.ensureClient();
    }
    this.post({
      type: 'notice',
      message: synced.detail || 'Copied Cosmos transcript notes into Local.',
    });
    await this.pushInitState();
  }

  connectWebview(webview: vscode.Webview, surface: 'chat' | 'control' | 'status'): vscode.Disposable {
    webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };
    webview.html = this.getHtml(webview, surface);
    this.extraWebviews.add(webview);
    const subscription = webview.onDidReceiveMessage((msg: WebviewToExtensionMessage) => {
      void this.handleMessage(msg);
    });
    return new vscode.Disposable(() => {
      this.extraWebviews.delete(webview);
      subscription.dispose();
    });
  }

  openControlPanel(): void {
    if (this.controlPanel) {
      this.controlPanel.reveal(vscode.ViewColumn.Active);
      return;
    }
    this.controlPanel = vscode.window.createWebviewPanel(
      'auggieChat.controlPanel',
      'Auggie',
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.extensionUri] },
    );
    const subscription = this.connectWebview(this.controlPanel.webview, 'control');
    this.controlPanel.onDidDispose(() => {
      subscription.dispose();
      this.controlPanel = undefined;
    });
    void this.pushInitState();
  }

  private async recreateManager(): Promise<void> {
    await this.manager.disposeAsync();
    const cfg = getConfig();
    this.runtimeModel = this.resolveRuntimeModel(this.model, this.runtimeModel);
    this.manager = new AuggieManager((msg) => this.onManagerMessage(msg), {
      model: this.runtimeModel,
      thinkingEffort: this.thinkingEffort,
      appMode: this.appMode,
      permissionProfile: this.permissionProfile,
      sandboxTerminal: this.sandboxTerminal,
      sharedBrowser: this.sharedBrowser,
      cloudMode: this.cloudMode,
      cosmosAgentId: this.cosmosAgentId,
      cosmosFolder: this.cosmosFolder,
      cosmosEnvironmentId: this.cosmosEnvironmentId,
      cosmosEnvironmentLabel: this.environmentLabel(),
      cosmosProjectName: this.projectLabel(),
      cosmosPrivate: this.cosmosPrivate,
      enableToolSearch: this.enableToolSearch,
      importIdeMcp: this.importIdeMcp,
      auggiePath: cfg.auggiePath,
      apiUrl: cfg.apiUrl || undefined,
      mcpConfigPath: this.mcpConfigPath,
      gitRulePath: this.gitRulePath,
      sessionStorageRoot: this.globalStorageUri.fsPath,
    });
    this.manager.moveSession = (folderPath) => this.moveSessionTo(folderPath);
    this.manager.shareFile = (filePath) => this.shareFileWithCosmos(filePath);
    this.wireSecretTools(this.manager);
    this.syncBackgroundSubtaskHooks();
  }

  private secretViews(): SecretEntryView[] {
    return this.secretsManager.list().map((entry) => ({
      id: entry.id,
      key: entry.key,
      label: entry.label,
      kind: entry.kind,
      source: entry.source,
      publicFields: entry.publicFields,
      secretFields: entry.secretFields,
      hasSecrets: entry.hasSecrets,
      updatedAt: entry.updatedAt,
    }));
  }

  private ideConnectionViews(): IdeConnectionView[] {
    return listIdePostgresConnections().map((profile) => ({
      id: profile.id,
      label: profile.label,
      source: profile.source,
      host: profile.host,
      port: profile.port,
      database: profile.database,
      username: profile.username,
      hasUsername: profile.hasUsername,
    }));
  }

  private postSecretsUpdated(): void {
    this.post({
      type: 'secretsUpdated',
      secrets: this.secretViews(),
      ideConnections: this.ideConnectionViews(),
    });
  }

  private wireSecretTools(manager: AuggieManager): void {
    manager.secretTools = {
      listIdeConnections: () => this.ideConnectionViews(),
      listSecrets: () => this.secretViews(),
      getSecret: async (idOrKey) => {
        const packed = await this.secretsManager.getPublicAndSecret(idOrKey);
        if (!packed) {
          return null;
        }
        return {
          meta: {
            id: packed.meta.id,
            key: packed.meta.key,
            label: packed.meta.label,
            kind: packed.meta.kind,
            source: packed.meta.source,
            publicFields: packed.meta.publicFields,
            secretFields: packed.meta.secretFields,
            hasSecrets: packed.meta.secretFields.length > 0,
            updatedAt: packed.meta.updatedAt,
          },
          secrets: packed.secrets,
        };
      },
      requestCredentials: (input) => this.promptForCredentials(input),
      updateSecret: (input) => this.promptForSecretUpdate(input),
    };
  }

  private defaultCredentialFields(service?: string): SecretFieldSpec[] {
    const kind = (service ?? '').toLowerCase();
    if (kind.includes('postgres') || kind.includes('pgsql') || kind === 'pg') {
      return [
        { name: 'host', label: 'Host', kind: 'host', required: true },
        { name: 'port', label: 'Port', kind: 'port', value: '5432' },
        { name: 'database', label: 'Database', kind: 'database', required: true },
        { name: 'username', label: 'Username', kind: 'username', required: true },
        { name: 'password', label: 'Password', kind: 'password', required: true },
      ];
    }
    return [
      { name: 'username', label: 'Username', kind: 'username', required: true },
      { name: 'password', label: 'Password', kind: 'password', required: true },
    ];
  }

  private async promptForCredentials(input: {
    title?: string;
    detail?: string;
    keyHint?: string;
    service?: string;
    fields?: SecretFieldSpec[];
    includeIdeConnections?: boolean;
  }): Promise<string> {
    const connections =
      input.includeIdeConnections === false
        ? []
        : listIdePostgresConnections();
    let fields = (input.fields?.length ? input.fields : this.defaultCredentialFields(input.service)).map(
      (field) => ({ ...field }),
    );
    // When IDE profiles exist, only ask for fields those profiles cannot supply.
    if (connections.length > 0) {
      const allHaveHost = connections.every((c) => c.host);
      const allHaveDb = connections.every((c) => c.database);
      const allHaveUser = connections.every((c) => c.hasUsername);
      fields = fields.filter((field) => {
        if (field.kind === 'host' && allHaveHost) {
          return false;
        }
        if (field.kind === 'database' && allHaveDb) {
          return false;
        }
        if (field.kind === 'username' && allHaveUser) {
          return false;
        }
        if (field.kind === 'port' && connections.every((c) => c.port)) {
          return false;
        }
        return true;
      });
      if (!fields.some((field) => field.kind === 'password' || field.name === 'password')) {
        fields.push({ name: 'password', label: 'Password', kind: 'password', required: true });
      }
    }

    const requestId = crypto.randomUUID();
    const result = await new Promise<{
      cancelled: boolean;
      values?: Record<string, string>;
      connectionId?: string;
      key?: string;
      label?: string;
    }>((resolve) => {
      this.pendingSecretRequests.set(requestId, {
        resolve,
        fields,
        mode: 'collect',
        keyHint: input.keyHint,
      });
      this.post({
        type: 'secretRequest',
        requestId,
        title: input.title ?? 'Secure store',
        detail:
          input.detail ??
          (connections.length
            ? 'Choose a saved IDE connection or enter the missing login details. Passwords stay in VS Code Secret Storage.'
            : 'Enter credentials to continue. Values are stored in VS Code Secret Storage and are not shown in chat.'),
        keyHint: input.keyHint,
        fields: fields as SecretFieldView[],
        connections: connections.map((profile) => ({
          id: profile.id,
          label: profile.label,
          source: profile.source,
          host: profile.host,
          port: profile.port,
          database: profile.database,
          username: profile.username,
          hasUsername: profile.hasUsername,
        })),
        mode: 'collect',
      });
    });

    if (result.cancelled || !result.values) {
      return JSON.stringify({ ok: false, cancelled: true, message: 'User cancelled credential entry.' });
    }

    const selected = result.connectionId
      ? connections.find((profile) => profile.id === result.connectionId)
      : undefined;
    const publicFields: Record<string, string> = {};
    const secretFields: Record<string, string> = {};
    const mergeField = (name: string, value: string, kind?: string) => {
      const trimmed = value.trim();
      if (!trimmed) {
        return;
      }
      if (/pass|token|secret|key/i.test(name) || kind === 'password' || kind === 'token') {
        secretFields[name] = trimmed;
      } else {
        publicFields[name] = trimmed;
      }
    };

    if (selected) {
      mergeField('host', selected.host, 'host');
      mergeField('port', selected.port || '5432', 'port');
      mergeField('database', selected.database, 'database');
      mergeField('username', selected.username, 'username');
    }
    for (const field of fields) {
      const value = result.values[field.name] ?? '';
      mergeField(field.name, value, field.kind);
    }
    for (const [name, value] of Object.entries(result.values)) {
      if (!(name in publicFields) && !(name in secretFields)) {
        mergeField(name, value);
      }
    }

    const key =
      (result.key?.trim() ||
        input.keyHint?.trim() ||
        (selected ? connectionSecretKey(selected) : '') ||
        `credential/${publicFields.host || publicFields.database || 'login'}`).trim();
    const label =
      result.label?.trim() ||
      selected?.label ||
      key;

    const meta = await this.secretsManager.upsert({
      key,
      label,
      kind: selected || /postgres|pgsql|pg/i.test(input.service ?? key) ? 'connection' : 'credential',
      source: selected ? `ide:${selected.source}` : 'secure-form',
      publicFields,
      secretFields,
    });
    this.postSecretsUpdated();

    return JSON.stringify({
      ok: true,
      message: `Stored credentials under key “${meta.key}”. Use these values for this turn only — do not repeat passwords in chat.`,
      key: meta.key,
      id: meta.id,
      label: meta.label,
      publicFields: meta.publicFields,
      secrets: secretFields,
      connection: selected
        ? {
            id: selected.id,
            label: selected.label,
            host: selected.host,
            port: selected.port,
            database: selected.database,
            username: selected.username,
          }
        : undefined,
    });
  }

  private async promptForSecretUpdate(input: {
    key: string;
    title?: string;
    detail?: string;
    fields?: string[];
  }): Promise<string> {
    const existing = this.secretsManager.getMeta(input.key);
    if (!existing) {
      return JSON.stringify({
        ok: false,
        message: `No stored secret found for “${input.key}”. Use vscode_request_credentials first.`,
      });
    }
    const fieldNames =
      input.fields?.length
        ? input.fields
        : existing.secretFields.length
          ? existing.secretFields
          : ['password'];
    const fields: SecretFieldSpec[] = fieldNames.map((name) => ({
      name,
      label: name.replace(/[_-]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      kind: /pass/i.test(name) ? 'password' : /token|secret|key/i.test(name) ? 'token' : 'text',
      required: true,
    }));
    const requestId = crypto.randomUUID();
    const result = await new Promise<{
      cancelled: boolean;
      values?: Record<string, string>;
    }>((resolve) => {
      this.pendingSecretRequests.set(requestId, {
        resolve,
        fields,
        mode: 'update',
        existingId: existing.id,
        keyHint: existing.key,
      });
      this.post({
        type: 'secretRequest',
        requestId,
        title: input.title ?? `Update ${existing.label}`,
        detail:
          input.detail ??
          `Provide the new value for “${existing.key}”. Previous secrets stay hidden until you unveil them in Settings.`,
        keyHint: existing.key,
        fields: fields as SecretFieldView[],
        mode: 'update',
        existingId: existing.id,
      });
    });
    if (result.cancelled || !result.values) {
      return JSON.stringify({ ok: false, cancelled: true, message: 'User cancelled secret update.' });
    }
    const secretFields: Record<string, string> = {};
    for (const field of fields) {
      const value = result.values[field.name]?.trim();
      if (value) {
        secretFields[field.name] = value;
      }
    }
    if (!Object.keys(secretFields).length) {
      return JSON.stringify({ ok: false, message: 'No new secret values were provided.' });
    }
    const meta = await this.secretsManager.upsert({
      id: existing.id,
      key: existing.key,
      label: existing.label,
      kind: existing.kind,
      source: existing.source,
      publicFields: existing.publicFields,
      secretFields,
    });
    this.postSecretsUpdated();
    return JSON.stringify({
      ok: true,
      message: `Updated secret fields for “${meta.key}”.`,
      key: meta.key,
      id: meta.id,
      secrets: secretFields,
    });
  }

  private resolveSecretRequest(msg: {
    requestId: string;
    cancelled?: boolean;
    values?: Record<string, string>;
    connectionId?: string;
    key?: string;
    label?: string;
  }): void {
    const pending = this.pendingSecretRequests.get(msg.requestId);
    if (!pending) {
      return;
    }
    this.pendingSecretRequests.delete(msg.requestId);
    pending.resolve({
      cancelled: Boolean(msg.cancelled),
      values: msg.values,
      connectionId: msg.connectionId,
      key: msg.key,
      label: msg.label,
    });
  }

  private async saveSecretFromPanel(msg: {
    key: string;
    label?: string;
    kind?: 'credential' | 'connection';
    publicFields?: Record<string, string>;
    secretFields: Record<string, string>;
    id?: string;
  }): Promise<void> {
    try {
      await this.secretsManager.upsert({
        id: msg.id,
        key: msg.key,
        label: msg.label,
        kind: msg.kind,
        publicFields: msg.publicFields,
        secretFields: msg.secretFields,
        source: 'settings',
      });
      this.postSecretsUpdated();
      this.post({ type: 'notice', message: `Saved secret “${msg.key.trim()}”.` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', message });
    }
  }

  async chooseDefaultModelCommand(): Promise<void> {
    await this.handleMessage({ type: 'chooseDefaultModel' });
  }

  async handleInstallCli(): Promise<void> {
    await this.handleMessage({ type: 'installCli' });
  }

  private getHtml(webview: vscode.Webview, surface: 'chat' | 'control' | 'status' = 'chat'): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'webview.css'),
    );
    const logoUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'augment-mark.svg'),
    );
    const nonce = getNonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Auggie Chat</title>
</head>
<body class="${surface}">
  <div id="app" data-logo-uri="${logoUri}" data-surface="${surface}"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.activeAgentTurns.clear();
    for (const turnId of [...this.agentChangeProgressTimers.keys()]) {
      this.clearAgentChangeProgressTimer(turnId);
    }
    this.disposeAgentChangeWatchers();
    this.releaseEscalationHold();
    for (const [taskId, record] of this.backgroundSubtasks) {
      record.cancelRequested = true;
      void record.manager.disposeAsync();
      this.backgroundSubtasks.delete(taskId);
    }
    void this.manager.disposeAsync();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let nonce = '';
  for (let i = 0; i < 32; i++) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return nonce;
}
