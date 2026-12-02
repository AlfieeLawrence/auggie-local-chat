import * as fs from 'fs';
import * as path from 'path';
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
  createCosmosEnvironment,
  createCosmosProject,
  createCosmosSession,
  getDefaultCosmosEnvironment,
  isPersonalVisibility,
  listCosmosAgents,
  listCosmosEnvironments,
  listCosmosExperts,
  listCosmosIntegrations,
  listCosmosProjects,
  syncCosmosSession,
  uploadCosmosFile,
} from './cosmosCatalog';
import { getCosmosConnectorsUrl, getCosmosHomeUrl, listConfiguredMcpServers } from './mcpStatus';
import {
  ensureDefaultModel,
  refreshModelCatalog,
  validateSavedDefault,
  type AvailableModel,
} from './models';
import { takeSessionHandoff, writeSessionHandoff } from './sessionHandoff';
import type {
  AppMode,
  AuthStateView,
  ContextAttachment,
  CosmosAgent,
  CosmosEnvironment,
  CosmosExpert,
  CosmosIntegration,
  CosmosProject,
  CosmosSnapshot,
  CreditSummary,
  ExtensionToWebviewMessage,
  ModelId,
  PermissionProfile,
  ThinkingEffort,
  WebviewToExtensionMessage,
} from './types';
import { collectCreditSummary, summarizeLedger } from './usageLedger';

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('auggieChat');
  return {
    model: cfg.get<string>('defaultModel', 'prism') as ModelId,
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
  private cosmosFolder: string;
  private cosmosPrivate: boolean;
  private environments: CosmosEnvironment[] = [];
  private projects: CosmosProject[] = [];
  private integrations: CosmosIntegration[] = [];
  private auggieStatus?: vscode.StatusBarItem;
  private experts: CosmosExpert[] = [];
  private agents: CosmosAgent[] = [];
  private cosmosStatus = 'Cosmos stays off until you choose it.';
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
  private bootstrapping = false;
  private bootstrapped = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly globalStorageUri: vscode.Uri,
  ) {
    const cfg = getConfig();
    this.model = cfg.model;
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
    this.mcpConfigPath = path.join(globalStorageUri.fsPath, 'merged-mcp.json');
    this.gitRulePath = path.join(globalStorageUri.fsPath, 'git-identity.md');
    fs.mkdirSync(globalStorageUri.fsPath, { recursive: true });
    fs.writeFileSync(this.gitRulePath, GIT_IDENTITY_RULE, 'utf8');
    this.usageLedgerPath = path.join(globalStorageUri.fsPath, 'usage-ledger.json');
    this.usage = summarizeLedger(this.usageLedgerPath, null);

    this.manager = new AuggieManager((msg) => this.onManagerMessage(msg), {
      model: this.model,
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
        this.model = next.model;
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
        this.manager.updateSettings({
          model: next.model,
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
      models: this.models.map((m) => ({
        id: m.id,
        label: m.label,
        isDefault: m.isDefault,
      })),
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

      this.manager.updateSettings({
        model: this.model,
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
        models: this.models.map((m) => ({
          id: m.id,
          label: m.label,
          isDefault: m.isDefault,
        })),
        model: this.model,
      });

      await this.pushInitState();
      this.consumeHandoff();
      this.bootstrapped = true;
      // Start ACP/indexing in the background so the webview becomes usable
      // immediately. sendPrompt() also awaits this if the user types quickly.
      void this.manager.ensureClient();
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
        this.recreateManager();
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
        this.post({
          type: 'modelsUpdated',
          models: this.models.map((m) => ({
            id: m.id,
            label: m.label,
            isDefault: m.isDefault,
          })),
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
          this.manager.updateSettings({ model: picked });
          await this.manager.restart();
        }
        await this.pushInitState();
        break;
      }

      case 'openSettings':
        await openAuthSettings();
        break;

      case 'sendPrompt': {
        if (this.auth.phase !== 'ok') {
          this.post({
            type: 'error',
            message: 'Finish CLI install and sign-in before chatting.',
          });
          break;
        }
        let attachments = msg.attachments ?? [];
        if (this.surface === 'cosmos') {
          attachments = await this.uploadExplicitAttachments(attachments);
        }
        const cfg = getConfig();
        if (cfg.includeActiveFileByDefault) {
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
        await this.manager.sendPrompt(msg.prompt, attachments);
        break;
      }

      case 'cancelPrompt':
        await this.manager.cancel();
        break;

      case 'newChat':
        this.currentChatAuggieId = null;
        this.usage = summarizeLedger(this.usageLedgerPath, null);
        this.cosmosAgentId = '';
        await this.saveChatConfig('cosmosAgentId', '');
        this.syncRuntime();
        if (this.auth.phase === 'ok') {
          await this.manager.newSession();
        }
        await this.openView();
        await this.pushInitState();
        break;

      case 'openSession': {
        const opened = await this.manager.openSession(msg.sessionId);
        if (!opened) {
          this.post({ type: 'notice', message: 'That saved session could not be opened.' });
          break;
        }
        this.currentChatAuggieId = null;
        this.usage = summarizeLedger(this.usageLedgerPath, null);
        await this.openView();
        await this.pushInitState();
        break;
      }

      case 'deleteSession':
        await this.deleteSession(msg.sessionId);
        break;

      case 'refreshUsage':
        void this.refreshUsage(false);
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
          .update('defaultModel', msg.model, vscode.ConfigurationTarget.Global);
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('defaultModelConfigured', true, vscode.ConfigurationTarget.Global);
        this.manager.updateSettings({ model: msg.model });
        if (this.auth.phase === 'ok') {
          await this.manager.restart();
        }
        await this.pushInitState();
        break;

      case 'setThinkingEffort':
        this.thinkingEffort = msg.effort;
        this.manager.updateSettings({ thinkingEffort: msg.effort });
        if (this.auth.phase === 'ok') {
          await this.manager.restart();
        }
        await this.pushInitState();
        break;

      case 'setAppMode':
        this.appMode = msg.mode;
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('appMode', msg.mode, vscode.ConfigurationTarget.Global);
        this.manager.updateSettings({ appMode: msg.mode });
        if (this.auth.phase === 'ok') {
          await this.manager.restart();
        }
        await this.pushInitState();
        break;

      case 'setPermissionProfile':
        this.permissionProfile = msg.profile;
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('permissionProfile', msg.profile, vscode.ConfigurationTarget.Global);
        this.manager.updateSettings({ permissionProfile: msg.profile });
        if (this.auth.phase === 'ok') {
          await this.manager.restart();
        }
        await this.pushInitState();
        break;

      case 'setSandboxTerminal':
        this.sandboxTerminal = msg.enabled;
        await vscode.workspace
          .getConfiguration('auggieChat')
          .update('sandboxTerminal', msg.enabled, vscode.ConfigurationTarget.Global);
        this.manager.updateSettings({ sandboxTerminal: msg.enabled });
        if (this.auth.phase === 'ok') {
          await this.manager.restart();
        }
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
        await this.showSurface(msg.surface);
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
        if (this.cloudMode && this.auth.phase === 'ok') {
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
        const base = getConfig().cosmosBaseUrl;
        const url = msg.path
          ? `${getCosmosHomeUrl(base)}${msg.path.startsWith('/') ? msg.path : `/${msg.path}`}`
          : getCosmosHomeUrl(base);
        await vscode.env.openExternal(vscode.Uri.parse(url));
        break;
      }

      case 'openCosmosConnectors': {
        const url = getCosmosConnectorsUrl(getConfig().cosmosBaseUrl);
        await vscode.env.openExternal(vscode.Uri.parse(url));
        break;
      }

      case 'permissionResponse':
        this.manager.resolvePermission(msg.requestId, msg.optionId, msg.approved);
        break;
    }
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
    const relative = rootDir ? path.relative(rootDir, localPath) : path.basename(localPath);
    const parts = relative.split(/[\\/]/).filter((part) => part && part !== '.' && part !== '..');
    return `/${this.locationSlug()}/${parts.join('/')}`;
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

  private async withCosmosUpload(attachment: ContextAttachment): Promise<ContextAttachment> {
    if (this.surface !== 'cosmos' || attachment.remotePath || attachment.type === 'selection') {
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
        const remotePath = `/${this.locationSlug()}/${path.basename(attachment.path)}`;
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
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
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
    const url = getCosmosHomeUrl(getConfig().cosmosBaseUrl);
    await vscode.env.openExternal(vscode.Uri.parse(url));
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
    this.recreateManager();
    await this.bootstrap();
  }

  private onManagerMessage(msg: ExtensionToWebviewMessage): void {
    this.post(msg);
    if (msg.type === 'turnEnd') {
      void this.refreshUsage(true);
      const cue = this.pendingBrowserHighlight;
      if (cue) {
        this.pendingBrowserHighlight = '';
        this.post({ type: 'userEcho', text: cue });
        void this.manager.sendPrompt(cue, []);
      }
    }
  }

  private async refreshUsage(assignToCurrentChat: boolean): Promise<void> {
    if (this.usageInFlight) {
      this.usagePending = true;
      this.pendingAssign = this.pendingAssign || assignToCurrentChat;
      return;
    }
    this.usageInFlight = true;
    try {
      const cfg = getConfig();
      const result = await collectCreditSummary({
        ledgerPath: this.usageLedgerPath,
        workspaceRoot: this.manager.workspaceRoot,
        auggiePath: cfg.auggiePath,
        currentChatAuggieId: this.currentChatAuggieId,
        assignLatestToChat: assignToCurrentChat,
        includeHistory: !assignToCurrentChat,
      });
      this.currentChatAuggieId = result.currentChatAuggieId;
      this.usage = result.summary;
      this.post({ type: 'usageUpdated', usage: this.usage });
    } finally {
      this.usageInFlight = false;
      if (this.usagePending) {
        const assign = this.pendingAssign;
        this.usagePending = false;
        this.pendingAssign = false;
        void this.refreshUsage(assign);
      }
    }
  }

  private environmentLabel(): string {
    return this.environments.find((item) => item.id === this.cosmosEnvironmentId)?.name ?? '';
  }

  private projectLabel(): string {
    return this.projects.find((item) => item.id === this.cosmosProjectId)?.name ?? '';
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
    };
  }

  private syncRuntime(): void {
    this.manager.updateSettings({
      cloudMode: this.cloudMode,
      cosmosAgentId: this.cosmosAgentId,
      cosmosFolder: this.cosmosFolder,
      cosmosEnvironmentId: this.cosmosEnvironmentId,
      cosmosEnvironmentLabel: this.environmentLabel(),
      cosmosProjectName: this.projectLabel(),
      cosmosPrivate: this.cosmosPrivate,
    });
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
    await vscode.commands.executeCommand('auggieChat.statusView.focus');
    this.updateStatusItem();
    this.post({ type: 'showStatusCard' });
  }

  async pushToCosmosCommand(): Promise<void> {
    await this.pushChatToCosmos();
  }

  async bringToLocalCommand(): Promise<void> {
    await this.bringChatToLocal();
  }

  private async showSurface(surface: 'local' | 'cosmos'): Promise<void> {
    this.surface = surface;
    const wasCloud = this.cloudMode;
    this.cloudMode = surface === 'cosmos';
    this.pendingCosmos = false;
    await this.saveChatConfig('cloudMode', this.cloudMode);
    if (surface === 'cosmos') {
      this.cosmosPrivate = true;
      await this.saveChatConfig('cosmosPrivate', true);
    }
    this.syncRuntime();
    if (this.auth.phase === 'ok' && wasCloud !== this.cloudMode) {
      await this.manager.restart();
    }
    if (surface === 'cosmos') {
      void this.refreshCosmos();
    }
    await this.pushInitState();
  }

  private async setCloudStreaming(enabled: boolean): Promise<void> {
    await this.showSurface(enabled ? 'cosmos' : 'local');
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
    this.post({ type: 'notice', message: `Creating environment ${name.trim()}…` });
    const created = await createCosmosEnvironment({
      auggiePath: getConfig().auggiePath,
      name,
    });
    await this.refreshCosmos();
    const match = this.environments.find(
      (item) => item.name.toLowerCase() === created.name.toLowerCase(),
    );
    if (match) {
      this.cosmosEnvironmentId = match.id;
      await this.saveChatConfig('cosmosEnvironmentId', match.id);
      this.syncRuntime();
    }
    this.cosmosStatus = created.detail;
    this.post({ type: 'notice', message: created.detail });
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
    const created = await createCosmosProject({
      auggiePath: getConfig().auggiePath,
      name,
    });
    await this.refreshCosmos();
    const match =
      this.projects.find((item) => item.id === created.id) ??
      this.projects.find((item) => item.name.toLowerCase() === created.name.toLowerCase());
    if (match) {
      this.cosmosProjectId = match.id;
      await this.saveChatConfig('cosmosProjectId', match.id);
      this.syncRuntime();
    }
    this.cosmosStatus = created.detail;
    this.post({ type: 'notice', message: created.detail });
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
      this.environments = environments;
      this.agents = agents;
      this.projects = projects;
      this.integrations = integrations;
      const expert = this.chosenExpert();
      const personal = expert ? isPersonalVisibility(expert.visibility) : false;
      const location = this.projectLabel() || 'no file location';
      const environment = this.environmentLabel() || 'account default environment';
      this.cosmosStatus = !expert
        ? 'No Cosmos expert is available for this account yet.'
        : `${expert.name} · ${environment} · ${location}.`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.cosmosStatus = `Could not load Cosmos options (${message}).`;
    }
    this.post({ type: 'cosmosUpdated', cosmos: this.cosmosSnapshot() });
  }

  private async setCosmosFolder(folder: string): Promise<void> {
    this.cosmosFolder = folder;
    await this.saveChatConfig('cosmosFolder', folder);
    this.syncRuntime();
    if (this.cloudMode && this.auth.phase === 'ok') {
      await this.manager.restart();
    }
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

  private transcriptForSession(sessionId?: string): string {
    if (!sessionId || sessionId === this.manager.sessionInfo.id) {
      return '';
    }
    const saved = this.manager.listSessions().find((session) => session.id === sessionId);
    if (!saved) {
      return '';
    }
    try {
      return fs.readFileSync(path.join(saved.storagePath, 'transcript.md'), 'utf8');
    } catch {
      return '';
    }
  }

  private async pushChatToCosmos(sessionId?: string): Promise<void> {
    const cfg = getConfig();
    const savedTranscript = this.transcriptForSession(sessionId).trim();
    const transcript = (savedTranscript || (await this.manager.readTranscript())).trim().slice(-8000);
    this.surface = 'cosmos';
    this.cloudMode = true;
    await this.saveChatConfig('cloudMode', true);
    if (this.experts.length === 0 || this.projects.length === 0) {
      await this.refreshCosmos();
    }
    const expert = this.chosenExpert();
    let environment = this.environments.find((item) => item.id === this.cosmosEnvironmentId);
    if (!environment) {
      environment = (await getDefaultCosmosEnvironment(cfg.auggiePath)) ?? undefined;
    }
    const project = this.projects.find((item) => item.id === this.cosmosProjectId);
    let detail = 'This chat is now streaming to Cosmos.';
    if (expert) {
      const created = await createCosmosSession({
        auggiePath: cfg.auggiePath,
        cwd: this.manager.workspaceRoot ?? undefined,
        expertId: expert.id,
        name: project?.name || (this.cosmosPrivate ? 'Auggie private chat' : 'Auggie chat'),
        message: [
          this.cosmosPrivate
            ? 'This session is private to me.'
            : 'This session may use shared team context.',
          project ? `Cosmos file location: ${project.name}.` : 'No Cosmos file location is selected.',
          environment
            ? `Use the Cosmos environment: ${environment.name} (${environment.kind}).`
            : 'Use the account default Cosmos environment.',
          transcript ? `Conversation so far:\n${transcript}` : 'Continue from this new Cosmos chat.',
        ].join('\n\n'),
        environmentKind: environment?.kind,
        environmentId: environment?.id,
      });
      detail = created.detail;
      if (created.agentId) {
        this.cosmosAgentId = created.agentId;
        await this.saveChatConfig('cosmosAgentId', created.agentId);
        if (project) {
          const attached = await attachAgentToProject({
            auggiePath: cfg.auggiePath,
            projectId: project.id,
            agentId: created.agentId,
          });
          detail = attached
            ? `${created.detail} Filed under ${project.name}.`
            : `${created.detail} Could not file it under ${project.name}.`;
        }
      }
    } else {
      detail = 'No Cosmos expert is available. This chat is streaming with --cloud only.';
    }
    if (transcript) {
      this.manager.importContinuity(`[Pushed from local chat]\n${transcript}`);
    }
    this.cosmosStatus = detail;
    this.syncRuntime();
    if (this.auth.phase === 'ok') {
      await this.manager.restart();
    }
    this.post({ type: 'notice', message: detail });
    await this.refreshCosmos();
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
    const missing = this.integrations
      .filter((item) => /not connected|not installed/i.test(item.status))
      .map((item) => item.id)
      .slice(0, 8);
    const prompt = [
      'Set up a web agent for the workspace I have open.',
      'A web agent is a Cosmos session: an expert, a cloud environment, and a Cosmos file location.',
      missing.length
        ? `These integrations are not ready yet: ${missing.join(', ')}.`
        : 'Check which integrations are still missing.',
      'Create a cloud environment I can select in this sidebar, then tell me the environment name and which file location to use.',
      'Ask me before connecting anything that needs a browser sign-in.',
    ].join(' ');
    this.post({ type: 'userEcho', text: prompt });
    await this.manager.sendPrompt(prompt, []);
    this.post({ type: 'notice', message: 'Cosmos Advisor is setting up a web agent.' });
  }

  private async deleteSession(sessionId: string): Promise<void> {
    const saved = this.manager.listSessions().find((session) => session.id === sessionId);
    if (!saved) {
      this.post({ type: 'notice', message: 'That saved session is already gone.' });
      return;
    }
    if (this.manager.sessionInfo.id === sessionId) {
      await this.manager.newSession();
    }
    fs.rmSync(saved.storagePath, { recursive: true, force: true });
    await this.pushInitState();
  }

  private deliverBrowserHighlight(text: string): void {
    if (this.manager.isTurning) {
      this.pendingBrowserHighlight = text;
      this.post({
        type: 'notice',
        message: 'Circled. Auggie will use that highlight when this reply finishes.',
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
        ? 'The shared browser tab is open in this window. Use vscode_browser_read and follow any laser circle.'
        : 'No editor browser tab has been opened from Auggie.',
    ].join('\n\n');
    this.post({ type: 'userEcho', text: prompt });
    await this.manager.sendPrompt(prompt, []);
  }

  private async openCosmosSession(agentId: string): Promise<void> {
    this.surface = 'cosmos';
    this.cloudMode = true;
    this.cosmosAgentId = agentId;
    await this.saveChatConfig('cloudMode', true);
    await this.saveChatConfig('cosmosAgentId', agentId);
    this.syncRuntime();
    if (this.auth.phase === 'ok') {
      await this.manager.restart();
    }
    await this.openView();
    await this.pushInitState();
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
    this.cosmosAgentId = '';
    await this.saveChatConfig('cloudMode', false);
    await this.saveChatConfig('cosmosAgentId', '');
    if (synced.text) {
      this.manager.importContinuity(`[Brought from Cosmos ${id}]\n${synced.text}`);
    }
    this.cosmosStatus = synced.detail;
    this.syncRuntime();
    if (this.auth.phase === 'ok') {
      await this.manager.restart();
    }
    this.post({ type: 'notice', message: synced.detail });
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

  private recreateManager(): void {
    this.manager.dispose();
    const cfg = getConfig();
    this.manager = new AuggieManager((msg) => this.onManagerMessage(msg), {
      model: this.model,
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
    this.manager.dispose();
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
