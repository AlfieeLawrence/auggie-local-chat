import { marked } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import python from 'highlight.js/lib/languages/python';
import xml from 'highlight.js/lib/languages/xml';
import css from 'highlight.js/lib/languages/css';
import markdown from 'highlight.js/lib/languages/markdown';
import type {
  ActiveFileInfo,
  AgentChangeReview,
  AgentDiffPreviewLine,
  AgentFileChange,
  AppMode,
  AuthStateView,
  AutoSettings,
  BackgroundSubtaskSummary,
  ChatSessionInfo,
  ContextAttachment,
  ContextUsage,
  CreditSummary,
  ExtensionToWebviewMessage,
  McpServerStatus,
  ModelId,
  ModelOption,
  ModelRole,
  IdeConnectionView,
  PermissionProfile,
  SecretEntryView,
  ThinkingEffort,
  WebviewToExtensionMessage,
} from '../types';
import { DEFAULT_AUTO_SETTINGS } from '../types';
import { normalizeAvailableModel } from '../modelProfiles';

hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('shell', bash);
hljs.registerLanguage('python', python);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('css', css);
hljs.registerLanguage('markdown', markdown);

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToExtensionMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();

type PersistedWebviewState = {
  openLocalTabs?: Array<{ id: string; title: string }>;
};

function readPersistedState(): PersistedWebviewState {
  const raw = vscode.getState();
  return raw && typeof raw === 'object' ? (raw as PersistedWebviewState) : {};
}

function persistOpenTabs(): void {
  const previous = readPersistedState();
  vscode.setState({ ...previous, openLocalTabs: state.openLocalTabs });
}

const HISTORY_CLOCK_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="5.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M8 5v3.25L10 9.5" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>';

marked.setOptions({
  gfm: true,
  breaks: true,
});

interface TurnState {
  id: string;
  root: HTMLElement;
  thinkingDetails: HTMLDetailsElement | null;
  thinkingBody: HTMLElement | null;
  tools: Map<string, HTMLElement>;
  markdownEl: HTMLElement | null;
  text: string;
  thought: string;
  taskList: HTMLDetailsElement | null;
  steps: Map<
    string,
    {
      item: HTMLLIElement;
      status: 'working' | 'success' | 'error';
      title: string;
      kind?: string;
      filePath?: string;
      detail?: string;
      summary?: string;
      command?: string;
      card?: HTMLElement;
    }
  >;
  changeReviews: Map<string, AgentChangeReview>;
  modelMeta: {
    modelLabel: string;
    provider: string;
    routeReason?: string;
    effort?: ThinkingEffort;
    autoMode?: string;
    creditDelta?: number | null;
    sessionCredits?: number | null;
    unit?: string;
  } | null;
  modelMetaEl: HTMLElement | null;
  retryEl: HTMLElement | null;
}

const state = {
  workspaceRoot: null as string | null,
  extraWorkspaces: [] as string[],
  activeFile: null as ActiveFileInfo | null,
  includeActiveFile: false,
  model: 'auto' as ModelId,
  models: [] as ModelOption[],
  thinkingEffort: 'medium' as ThinkingEffort,
  appMode: 'interactive' as AppMode,
  permissionProfile: 'assisted' as PermissionProfile,
  sandboxTerminal: true,
  sharedBrowser: false,
  gitlabUrl: '',
  cloudMode: false,
  surface: 'local' as 'local' | 'cosmos',
  cosmos: {
    environmentId: '',
    environmentLabel: '',
    folder: '',
    projectId: '',
    privateSession: true,
    expertId: '',
    agentId: '',
    environments: [] as Array<{ id: string; name: string; kind: string; visibility: string }>,
    experts: [] as Array<{ id: string; name: string; visibility: string; description: string }>,
    agents: [] as Array<{
      id: string;
      name: string;
      updatedAt: string;
      projectId?: string;
      location?: string;
      archived?: boolean;
      pinned?: boolean;
    }>,
    projects: [] as Array<{ id: string; name: string }>,
    integrations: [] as Array<{ id: string; status: string }>,
    status: '',
    pending: false,
    vfsPath: '',
    vfsEntries: [] as Array<{ path: string; fileId?: string; updatedAt?: string; deleted?: boolean }>,
    vfsStatus: '',
  },
  cosmosHistoryFilter: '',
  cosmosShowArchived: false,
  enableToolSearch: false,
  mcpServers: [] as McpServerStatus[],
  cosmosBaseUrl: 'https://cosmos.augmentcode.com',
  clientReady: false,
  statusMessage: '',
  attachments: [] as ContextAttachment[],
  streaming: false,
  queue: [] as Array<{ id: string; prompt: string }>,
  interruptPrompt: null as string | null,
  escalationHold: false,
  statusCardOpen: false,
  turns: new Map<string, TurnState>(),
  agentChanges: [] as AgentChangeReview[],
  backgroundTasks: [] as BackgroundSubtaskSummary[],
  backgroundTaskMenuOpen: false,
  promptMenuOpen: false,
  promptMenuIndex: 0,
  expandedControlCards: new Set<string>(),
  mcpOpen: false,
  settingsOpen: false,
  controlsOpen: false,
  historyOpen: false,
  historyFilter: '',
  historySelectMode: false,
  selectedLocalIds: new Set<string>(),
  selectedCosmosIds: new Set<string>(),
  /** Local chats open as Cursor-style tabs (switch via openSession). */
  openLocalTabs: [] as Array<{ id: string; title: string }>,
  surfaceTransitioning: false,
  /** After Local↔Cosmos (or a failed switch), force openSession even for the same tab id. */
  needsSessionResync: false,
  settingsModelOpen: false,
  autoSettings: { ...DEFAULT_AUTO_SETTINGS } as AutoSettings,
  sessions: [] as Array<{
    id: string;
    title: string;
    startedAt: string;
    updatedAt: string;
    workspace: string;
    storagePath: string;
    lastModelLabel?: string;
    lastEffort?: string;
  }>,
  contextUsage: {
    used: 0,
    size: 0,
    percent: 0,
    checkpointed: false,
  } as ContextUsage,
  session: {
    id: 'starting',
    startedAt: new Date().toISOString(),
    storagePath: '',
  } as ChatSessionInfo,
  usage: {
    sessionCredits: null,
    sessionUnit: 'credits',
    sessionTitle: '',
    overallCredits: 0,
    overallUnit: 'credits',
    trackedSessions: 0,
    updatedAt: '',
    note: 'Credits update from auggie session stats after each reply.',
    byModel: [],
    totalEstimatedUsd: null,
    usdPerCredit: null,
  } as CreditSummary,
  usageExpandedModelId: '' as string,
  auth: {
    phase: 'checking',
    cliInstalled: false,
    signedIn: false,
    message: 'Checking Auggie setup…',
  } as AuthStateView,
  secrets: [] as SecretEntryView[],
  ideConnections: [] as IdeConnectionView[],
  /** Unveiled secret values keyed by `${id}:${field}` — cleared when hidden. */
  revealedSecrets: {} as Record<string, string>,
};

const CONTROL_STATE_MESSAGES = new Set([
  'initState',
  'authUpdated',
  'modelsUpdated',
  'usageUpdated',
  'sessionsUpdated',
  'cosmosUpdated',
  'mcpUpdated',
  'autoSettingsUpdated',
  'secretsUpdated',
  'secretRevealed',
]);

const CONTROL_FORCE_REMOUNT = new Set([
  'initState',
  'authUpdated',
  'modelsUpdated',
  'autoSettingsUpdated',
  'secretsUpdated',
  'secretRevealed',
]);

const app = document.getElementById('app')!;

function post(msg: WebviewToExtensionMessage): void {
  vscode.postMessage(msg);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text != null) {
    node.textContent = text;
  }
  return node;
}

function basename(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || p;
}

function workspaceLabel(): string {
  if (state.surface === 'cosmos') {
    const project = (state.cosmos.projects ?? []).find((item) => item.id === state.cosmos.projectId);
    if (project) {
      return project.name;
    }
    if (state.workspaceRoot) {
      return basename(state.workspaceRoot);
    }
    return 'Cosmos';
  }
  if (!state.workspaceRoot) {
    return 'No workspace';
  }
  return basename(state.workspaceRoot);
}

function renderMarkdown(raw: string): string {
  const html = marked.parse(raw, { async: false }) as string;
  const clean = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
  });
  return enhanceCodeBlocks(linkFileReferences(clean));
}

function linkFileReferences(html: string): string {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = html;
  const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const parent = node.parentElement;
    if (
      !parent?.closest('pre, code, a, button, .file-ref') &&
      /[\\/]/.test(node.textContent ?? '')
    ) {
      textNodes.push(node);
    }
  }
  const reference = /(?<![\w./\\-])((?:[A-Za-z]:[\\/])?(?:[\w.@-]+[\\/])+[\w.@-]+\.[A-Za-z0-9_-]+|[\w.@-]+\.[A-Za-z0-9_-]+(?::\d+))(?::(\d+))?/g;
  for (const node of textNodes) {
    const text = node.textContent ?? '';
    reference.lastIndex = 0;
    let match: RegExpExecArray | null;
    let offset = 0;
    const fragment = document.createDocumentFragment();
    let found = false;
    while ((match = reference.exec(text))) {
      found = true;
      fragment.append(document.createTextNode(text.slice(offset, match.index)));
      const link = el('a', 'file-ref', match[0]);
      link.href = '#';
      link.dataset.path = match[1].replace(/:\d+$/, '');
      link.dataset.line = match[2] ?? (match[1].match(/:(\d+)$/)?.[1] ?? '');
      fragment.appendChild(link);
      offset = match.index + match[0].length;
    }
    if (found && node.parentNode) {
      fragment.append(document.createTextNode(text.slice(offset)));
      node.parentNode.replaceChild(fragment, node);
    }
  }
  return wrapper.innerHTML;
}

function enhanceCodeBlocks(html: string): string {
  const wrap = document.createElement('div');
  wrap.innerHTML = html;
  wrap.querySelectorAll('pre > code').forEach((codeEl) => {
    const code = codeEl as HTMLElement;
    const pre = code.parentElement as HTMLElement;
    const langMatch = /language-([\w-]+)/.exec(code.className);
    const lang = langMatch?.[1] ?? 'text';

    try {
      if (lang !== 'text' && hljs.getLanguage(lang)) {
        code.innerHTML = hljs.highlight(code.textContent ?? '', { language: lang }).value;
      } else {
        code.innerHTML = hljs.highlightAuto(code.textContent ?? '').value;
      }
    } catch {
      // keep plain
    }

    const block = el('div', 'code-block');
    const header = el('div', 'code-block-header');
    header.appendChild(el('span', 'lang', lang));

    const copyBtn = el('button', undefined, 'Copy');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', async () => {
      const text = code.textContent ?? '';
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = 'Copied';
        setTimeout(() => {
          copyBtn.textContent = 'Copy';
        }, 1200);
      } catch {
        copyBtn.textContent = 'Failed';
      }
    });

    const insertBtn = el('button', undefined, 'Insert');
    insertBtn.type = 'button';
    insertBtn.addEventListener('click', () => {
      post({ type: 'insertCode', code: code.textContent ?? '' });
    });

    header.append(copyBtn, insertBtn);
    pre.replaceWith(block);
    block.append(header, pre);
  });
  return wrap.innerHTML;
}

function mount(): void {
  if (app.dataset.surface === 'control') {
    mountControl();
    return;
  }
  if (app.dataset.surface === 'status') {
    mountStatus();
    return;
  }
  mountChat();
}

function mountChat(): void {
  app.innerHTML = '';

  const persisted = readPersistedState();
  if (Array.isArray(persisted.openLocalTabs) && persisted.openLocalTabs.length) {
    state.openLocalTabs = persisted.openLocalTabs
      .filter((tab) => tab && typeof tab.id === 'string')
      .map((tab) => ({ id: tab.id, title: tab.title || 'New chat' }))
      .slice(0, 12);
  }

  // Header — Cursor-style: surface + tabs + compact actions
  const header = el('div', 'header');
  const topRow = el('div', 'header-top');
  const switcher = el('div', 'surface-switch');
  switcher.id = 'surface-switch';

  const actions = el('div', 'header-actions');
  const newBtn = iconButton('＋', 'New chat', () => {
    state.historyOpen = false;
    renderHistoryMenu();
    startNewChat();
  });
  const historyBtn = iconButton('', 'Chat history', () => {
    state.historyOpen = !state.historyOpen;
    renderHistoryMenu();
    if (state.historyOpen && state.surface === 'cosmos') {
      post({ type: 'refreshCosmos' });
    }
  });
  historyBtn.id = 'history-button';
  historyBtn.classList.add('history-clock');
  historyBtn.innerHTML = HISTORY_CLOCK_SVG;
  const tasksBtn = iconButton('···', 'Background tasks', () => {
    state.backgroundTaskMenuOpen = !state.backgroundTaskMenuOpen;
    renderBackgroundTasks();
  });
  tasksBtn.id = 'background-tasks-button';
  const settingsBtn = iconButton('⚙', 'Chat settings', () => {
    state.settingsOpen = !state.settingsOpen;
    renderStatus();
    if (state.settingsOpen) {
      post({ type: 'refreshUsage' });
    }
  });
  settingsBtn.id = 'settings-button';
  actions.append(newBtn, historyBtn, tasksBtn, settingsBtn);
  topRow.append(switcher, actions);

  const tabRow = el('div', 'session-tabs');
  tabRow.id = 'session-tabs';
  header.append(topRow, tabRow);

  // Status strip
  const statusStrip = el('div', 'status-strip');
  statusStrip.id = 'status-strip';

  // Feed
  const feed = el('div', 'feed');
  feed.id = 'feed';
  feed.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a.file-ref') : null;
    if (!target) {
      return;
    }
    event.preventDefault();
    post({
      type: 'openFile',
      path: target.dataset.path ?? '',
      line: Number(target.dataset.line) || undefined,
    });
  });

  // Composer
  const composer = el('div', 'composer');
  composer.id = 'composer';
  const promptMenu = el('div', 'prompt-menu');
  promptMenu.id = 'prompt-menu';
  const enableDropTarget = (target: HTMLElement) => {
    target.addEventListener('dragenter', (event) => {
      event.preventDefault();
      composer.classList.add('drop-active');
    });
    target.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    });
    target.addEventListener('dragleave', (event) => {
      if (!target.contains(event.relatedTarget as Node | null)) {
        composer.classList.remove('drop-active');
      }
    });
    target.addEventListener('drop', (event) => {
      event.preventDefault();
      composer.classList.remove('drop-active');
      const uris = collectDroppedUris(event.dataTransfer);
      if (uris.length) {
        post({ type: 'attachDroppedUris', uris });
      }
    });
  };
  enableDropTarget(feed);
  enableDropTarget(composer);
  const chips = el('div', 'chips-row');
  chips.id = 'chips';

  const inputShell = el('div', 'input-shell');
  const textarea = el('textarea');
  textarea.id = 'prompt';
  textarea.placeholder = 'Ask about your code, request an edit, or run a task…';
  textarea.rows = 2;

  textarea.addEventListener('keydown', (e) => {
    if (state.promptMenuOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const count = promptMenu.querySelectorAll('.prompt-menu-item').length;
      if (count) {
        state.promptMenuIndex = (state.promptMenuIndex + (e.key === 'ArrowDown' ? 1 : count - 1)) % count;
        updatePromptMenuSelection(promptMenu);
      }
      return;
    }
    if (state.promptMenuOpen && e.key === 'Escape') {
      e.preventDefault();
      promptMenu.classList.remove('open');
      state.promptMenuOpen = false;
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (state.promptMenuOpen) {
        activatePromptMenuItem(promptMenu);
      } else {
        void submit();
      }
    }
    if (e.key === '#' && textarea.selectionStart === textarea.value.length) {
      // Soft hint: open file picker when typing # at end
      setTimeout(() => {
        if (textarea.value.endsWith('#')) {
          textarea.value = textarea.value.slice(0, -1);
          post({ type: 'pickFile' });
        }
      }, 0);
    }
  });

  textarea.addEventListener('input', () => {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(160, textarea.scrollHeight)}px`;
    renderQueue();
    renderPromptMenu(promptMenu);
  });

  textarea.addEventListener('paste', (event) => {
    const image = Array.from(event.clipboardData?.items ?? []).find((item) => item.type.startsWith('image/'));
    const file = image?.getAsFile();
    if (!file) {
      return;
    }
    event.preventDefault();
    if (file.size > 8 * 1024 * 1024) {
      showInlineNotice('That screenshot is over 8 MB. Resize it and paste again.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        post({ type: 'attachImage', name: file.name || 'Screenshot', mimeType: file.type, dataUrl: reader.result });
      }
    };
    reader.onerror = () => showInlineNotice('Could not read that screenshot from the clipboard.');
    reader.readAsDataURL(file);
  });

  const controls = el('div', 'controls');

  const modelSelect = document.createElement('select');
  modelSelect.id = 'model';
  modelSelect.className = 'model-select';
  modelSelect.title = 'Choose a model available to your account.';
  modelSelect.setAttribute('aria-label', 'Model. Choose an Auto effort level or a fixed model.');
  modelSelect.addEventListener('change', () => {
    state.model = modelSelect.value;
    post({ type: 'setModel', model: modelSelect.value });
  });

  const modeButton = el('button', 'mode-button') as HTMLButtonElement;
  modeButton.id = 'mode-button';
  modeButton.type = 'button';
  modeButton.setAttribute('aria-haspopup', 'menu');
  modeButton.setAttribute('aria-expanded', 'false');
  modeButton.addEventListener('click', () => {
    state.controlsOpen = !state.controlsOpen;
    modeButton.setAttribute('aria-expanded', state.controlsOpen ? 'true' : 'false');
    renderControlsMenu();
  });

  // Cosmos: sits where Local mode lives — left of the model picker inside the composer.
  const privacyToggle = el('label', 'cosmos-private composer-private') as HTMLLabelElement;
  privacyToggle.id = 'composer-private';
  privacyToggle.hidden = true;
  const privacyInput = document.createElement('input');
  privacyInput.type = 'checkbox';
  privacyInput.checked = state.cosmos.privateSession;
  privacyInput.title = 'Prefer personal environments. Off includes shared team environments.';
  privacyInput.setAttribute('aria-label', 'Private Cosmos session');
  privacyInput.addEventListener('change', () => {
    state.cosmos = { ...state.cosmos, privateSession: privacyInput.checked };
    post({ type: 'setCosmosPrivate', enabled: privacyInput.checked });
  });
  privacyToggle.append(privacyInput, document.createTextNode('Private'));

  const expertSelect = document.createElement('select');
  expertSelect.id = 'expert-select';
  expertSelect.className = 'expert-select';
  expertSelect.title = 'Default Cosmos expert for new sessions';
  expertSelect.setAttribute('aria-label', 'Cosmos expert');
  expertSelect.hidden = true;
  expertSelect.addEventListener('change', () => {
    state.cosmos = { ...state.cosmos, expertId: expertSelect.value };
    post({ type: 'setCosmosExpert', expertId: expertSelect.value });
  });

  const sendBtn = el('button', 'send-btn', '↑') as HTMLButtonElement;
  sendBtn.id = 'send';
  sendBtn.type = 'button';
  sendBtn.title = 'Send message (Enter)';
  sendBtn.setAttribute('aria-label', 'Send message');
  sendBtn.addEventListener('click', () => {
    if (state.streaming) {
      post({ type: 'cancelPrompt' });
      // Hard recovery if the host never clears busy (hung model switch / soft cancel).
      window.setTimeout(() => {
        if (!state.streaming) {
          return;
        }
        state.escalationHold = false;
        state.interruptPrompt = null;
        setStreaming(false);
        drainQueue();
      }, 2500);
    } else {
      void submit();
    }
  });

  const contextMeter = el('button', 'context-meter') as HTMLButtonElement;
  contextMeter.id = 'context-meter';
  contextMeter.type = 'button';
  contextMeter.title = 'Refresh usage. Full details are available from the Auggie status bar item.';
  contextMeter.setAttribute('aria-label', 'Refresh usage details');
  contextMeter.addEventListener('click', () => {
    post({ type: 'refreshUsage' });
  });

  const attachBtn = el('button', 'attach-btn', '＋') as HTMLButtonElement;
  attachBtn.id = 'attach-btn';
  attachBtn.type = 'button';
  attachBtn.title = 'Attach a file';
  attachBtn.setAttribute('aria-label', 'Attach a file');
  attachBtn.addEventListener('click', () => post({ type: 'pickFile' }));

  controls.append(modeButton, privacyToggle, modelSelect, contextMeter, attachBtn, sendBtn);
  inputShell.append(textarea, controls);
  const cosmosTarget = el('div', 'cosmos-target');
  cosmosTarget.id = 'cosmos-target';
  // Expert lives in the Cosmos meta row — keep the select in the DOM for sync.
  cosmosTarget.appendChild(expertSelect);
  const composerDock = el('div', 'composer-dock');
  composerDock.id = 'composer-dock';
  const queue = el('div', 'queue');
  queue.id = 'queue';
  queue.hidden = true;
  const sessionChangeBar = el('div', 'session-change-bar');
  sessionChangeBar.id = 'session-change-bar';
  sessionChangeBar.hidden = true;
  composerDock.append(queue, sessionChangeBar);
  composer.append(chips, cosmosTarget, composerDock, inputShell);

  const controlsMenu = el('div', 'controls-popover');
  controlsMenu.id = 'controls-popover';
  const statusCard = el('div', 'usage-popover status-card');
  statusCard.id = 'status-card';
  const historyPopover = el('div', 'history-popover');
  historyPopover.id = 'history-popover';
  composer.append(controlsMenu, statusCard, promptMenu);
  header.appendChild(historyPopover);
  const sessionMenu = el('div', 'session-menu');
  sessionMenu.id = 'session-menu';

  app.append(header, statusStrip, feed, composer, sessionMenu);

  renderStatus();
  renderChips();
  renderPromptMenu(promptMenu);
  renderControlsMenu();
  renderModelMenu();
  updateContextMeter();
  renderFeedGate();
  renderSurfaceChrome();
  renderSessionTabs();
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeSessionMenu();
      if (state.backgroundTaskMenuOpen) {
        state.backgroundTaskMenuOpen = false;
        renderBackgroundTasks();
      }
    }
  });
  document.getElementById('history-popover')?.addEventListener('click', (event) => {
    // Keep outside-click close from racing after innerHTML rebuilds (archived toggle, Select).
    event.stopPropagation();
  });
  document.addEventListener('click', (event) => {
    const target = event.target as Node;
    const inHistoryChrome =
      document.getElementById('history-button')?.contains(target) ||
      document.getElementById('history-popover')?.contains(target) ||
      document.getElementById('session-menu')?.contains(target);
    if (!inHistoryChrome && state.historyOpen) {
      state.historyOpen = false;
      renderHistoryMenu();
    }
    if (!document.getElementById('session-menu')?.contains(target)) {
      closeSessionMenu();
    }
    const inBackgroundTasks =
      document.getElementById('background-tasks-button')?.contains(target) ||
      document.getElementById('background-task-menu')?.contains(target);
    if (!inBackgroundTasks && state.backgroundTaskMenuOpen) {
      state.backgroundTaskMenuOpen = false;
      renderBackgroundTasks();
    }
    if (!promptMenu.contains(target) && target !== textarea) {
      promptMenu.classList.remove('open');
      state.promptMenuOpen = false;
    }
    const settingsPanel = document.getElementById('status-strip');
    const settingsButton = document.getElementById('settings-button');
    if (
      state.settingsOpen &&
      settingsPanel &&
      !settingsPanel.contains(target) &&
      !settingsButton?.contains(target)
    ) {
      if (document.activeElement instanceof HTMLElement && settingsPanel.contains(document.activeElement)) {
        document.activeElement.blur();
      }
      state.settingsOpen = false;
      renderStatus();
    }
    if (
      state.statusCardOpen &&
      !document.getElementById('status-card')?.contains(target)
    ) {
      state.statusCardOpen = false;
      renderStatusCard();
    }
    if (state.settingsModelOpen && !(target instanceof Element && target.closest('.settings-model'))) {
      state.settingsModelOpen = false;
      if (state.settingsOpen) {
        renderStatus();
      }
    }
  });
  post({ type: 'ready' });
}

function modelOptionTitle(model: ModelOption): string {
  const cost = model.costTier ? `Estimated relative token cost: ${model.costTier}.` : '';
  const rates = model.inputPricePerMillion !== undefined && model.outputPricePerMillion !== undefined
    ? `Catalog rates: $${model.inputPricePerMillion}/M input, $${model.outputPricePerMillion}/M output.`
    : 'Per-turn usage is reported after the response when Auggie provides it.';
  const profile = model.profileSource === 'unknown'
    ? 'No model profile is available; Auto prefers models with known profiles.'
    : '';
  return [model.provider, model.bestFor, cost, rates, profile].filter(Boolean).join(' ');
}

const AUTO_MODEL_OPTIONS: ModelOption[] = [
  {
    id: 'auto:efficient',
    label: 'Auto Efficient',
    bestFor: 'Prefer lower-cost models and escalate only when needed.',
  },
  {
    id: 'auto',
    label: 'Auto (Regular)',
    bestFor: 'Balance model capability, quality, and cost for each reply.',
  },
  {
    id: 'auto:max',
    label: 'Auto Max',
    bestFor: 'Quality-first routing for harder turns.',
  },
];

function isAutoModelId(modelId: string): boolean {
  return AUTO_MODEL_OPTIONS.some((model) => model.id === modelId);
}

function availableModels(): ModelOption[] {
  const fallback = [
    { id: 'sonnet4.5', label: 'Sonnet 4.5' },
    { id: 'opus4.1', label: 'Opus 4.1' },
    { id: 'haiku4.5', label: 'Haiku 4.5' },
    { id: 'gpt5', label: 'GPT-5' },
    { id: 'sonnet4', label: 'Sonnet 4' },
  ];
  const sourceModels = state.models.length > 0
    ? state.models
    : fallback.map(normalizeAvailableModel).filter((model): model is ModelOption => model !== undefined);
  const models = [
    ...sourceModels.filter((model) => !/prism/i.test(`${model.id} ${model.label}`)),
  ];
  if (!models.some((m) => m.id === state.model) && state.model && !isAutoModelId(state.model)) {
    return [{ id: state.model, label: state.model }, ...models];
  }
  return models;
}

function selectedModelLabel(modelId = state.model): string {
  return (
    AUTO_MODEL_OPTIONS.find((model) => model.id === modelId)?.label ??
    availableModels().find((model) => model.id === modelId)?.label ??
    modelId
  );
}

function renderModelMenu(): void {
  const select = document.getElementById('model') as HTMLSelectElement | null;
  if (!select) {
    return;
  }
  const models = availableModels();
  const showAuto = state.surface === 'local';
  // Cosmos cannot show Auto — fall back to a concrete catalog model for the control.
  // Host pins runtimeModel via ensureConcreteModelForCosmos; keep Auto as the saved Local preference.
  let displayModel = state.model;
  if (!showAuto && isAutoModelId(displayModel)) {
    displayModel = models[0]?.id ?? '';
  }
  const signature = JSON.stringify([showAuto ? AUTO_MODEL_OPTIONS : [], models, displayModel, state.surface]);
  if (select.dataset.optionsSignature !== signature) {
    select.replaceChildren();
    if (showAuto) {
      appendSelectGroupLabel(select, 'Auto routing');
      for (const model of AUTO_MODEL_OPTIONS) {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = model.label;
        option.title = model.bestFor ?? model.label;
        select.appendChild(option);
      }
    }
    appendSelectGroupLabel(select, 'Fixed models');
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model.id;
      option.textContent = model.label;
      option.title = modelOptionTitle(model);
      select.appendChild(option);
    }
    select.dataset.optionsSignature = signature;
  }
  if (displayModel && [...select.options].some((option) => option.value === displayModel)) {
    select.value = displayModel;
  } else if (select.options.length) {
    select.selectedIndex = 0;
  }
  select.title = isAutoModelId(state.model) && showAuto
    ? 'Auto picks a model from your account catalog for each reply (Local only).'
    : 'Choose a model available to your account.';
}

function iconButton(glyph: string, title: string, onClick: () => void): HTMLButtonElement {
  const btn = el('button', 'icon-btn', glyph) as HTMLButtonElement;
  btn.type = 'button';
  btn.title = title;
  btn.addEventListener('click', onClick);
  return btn;
}

function tabTitleFor(sessionId: string, fallback = 'New chat'): string {
  const saved = state.sessions.find((session) => session.id === sessionId);
  return (saved?.title || fallback).trim() || 'New chat';
}

function syncOpenTabTitles(): void {
  let changed = false;
  state.openLocalTabs = state.openLocalTabs.map((tab) => {
    const title = tabTitleFor(tab.id, tab.title);
    if (title !== tab.title) {
      changed = true;
      return { ...tab, title };
    }
    return tab;
  });
  if (changed) {
    persistOpenTabs();
  }
}

function titleFromPrompt(prompt: string, fallback = 'New chat'): string {
  return prompt.replace(/\s+/g, ' ').trim().slice(0, 80) || fallback;
}

function ensureLocalTab(sessionId: string, title?: string): void {
  const id = sessionId.trim();
  if (!id || id === 'starting') {
    return;
  }
  const existing = state.openLocalTabs.find((tab) => tab.id === id);
  const nextTitle = title?.trim() || tabTitleFor(id);
  if (existing) {
    if (nextTitle && existing.title !== nextTitle) {
      existing.title = nextTitle;
      persistOpenTabs();
    }
    return;
  }
  state.openLocalTabs = [...state.openLocalTabs, { id, title: nextTitle }].slice(-12);
  persistOpenTabs();
}

/** True when this id was never saved with a user message (blank New chat). */
function isUnsavedBlankSession(sessionId: string): boolean {
  const id = sessionId.trim();
  if (!id || id === 'starting') {
    return true;
  }
  return !state.sessions.some((session) => session.id === id);
}

/** Blank chats stay off the tab bar until the user actually sends a message. */
function shouldShowLocalTab(sessionId: string, title?: string): boolean {
  const id = sessionId.trim();
  if (!id || id === 'starting') {
    return false;
  }
  if (!isUnsavedBlankSession(id)) {
    return true;
  }
  const label = (title || tabTitleFor(id)).trim();
  return Boolean(label) && label !== 'New chat';
}

function removeLocalTab(sessionId: string): void {
  const id = sessionId.trim();
  if (!id) {
    return;
  }
  const next = state.openLocalTabs.filter((tab) => tab.id !== id);
  if (next.length === state.openLocalTabs.length) {
    return;
  }
  state.openLocalTabs = next;
  persistOpenTabs();
}

/** Drop a blank New chat from the tab bar when leaving it for another session. */
function dropBlankTabIfUnused(sessionId: string, keepId?: string): void {
  const id = sessionId.trim();
  if (!id || (keepId && id === keepId) || !isUnsavedBlankSession(id)) {
    return;
  }
  removeLocalTab(id);
  post({ type: 'discardEmptySession', sessionId: id });
}

/** Start a blank chat on the current surface (Local or Cosmos). */
function startNewChat(): void {
  resetComposerBusyState();
  state.needsSessionResync = false;
  clearFeed(true);
  state.agentChanges = [];
  renderSessionChangeBar();
  post({ type: 'newChat' });
}

/** Used when the last Local tab is closed — always stays on Local. */
function startNewLocalTab(): void {
  if (state.surface !== 'local') {
    requestSurfaceChange('local');
  }
  startNewChat();
}

function isSessionSwitchingUi(): boolean {
  return Boolean(document.getElementById('feed')?.querySelector('.session-switching'));
}

function resetComposerBusyState(): void {
  state.streaming = false;
  state.escalationHold = false;
  state.queue = [];
  state.interruptPrompt = null;
  setStreaming(false);
  renderQueue();
  setComposerEnabled(state.auth.phase === 'ok');
}

function activateLocalTab(sessionId: string, title?: string): void {
  const id = sessionId.trim();
  if (!id) {
    return;
  }
  const leavingId = state.session.id;
  if (leavingId && leavingId !== id) {
    dropBlankTabIfUnused(leavingId, id);
  }
  ensureLocalTab(id, title);

  // Switching from Cosmos: host showSurface rebinds Local ACP and opens the target session
  // in one serialized path — avoid racing a parallel openSession against restart().
  if (state.surface !== 'local') {
    state.session = { ...state.session, id };
    state.agentChanges = [];
    state.needsSessionResync = true;
    resetComposerBusyState();
    renderSessionChangeBar();
    showSessionSwitching();
    requestSurfaceChange('local', id);
    renderSessionTabs();
    return;
  }

  const sameSession = id === state.session.id;
  if (sameSession && !state.needsSessionResync && !isSessionSwitchingUi()) {
    renderSessionTabs();
    return;
  }

  // Switch the active tab immediately; host confirms via sessionUpdated / sessionHistory.
  state.needsSessionResync = false;
  state.session = { ...state.session, id };
  state.agentChanges = [];
  resetComposerBusyState();
  renderSessionChangeBar();
  showSessionSwitching();
  post({ type: 'openSession', sessionId: id });
  renderSessionTabs();
}

function closeLocalTab(sessionId: string): void {
  const id = sessionId.trim();
  const index = state.openLocalTabs.findIndex((tab) => tab.id === id);
  if (index < 0) {
    return;
  }
  const wasActive = state.session.id === id;
  state.openLocalTabs = state.openLocalTabs.filter((tab) => tab.id !== id);
  persistOpenTabs();
  // Blank chats are not worth keeping in history once the tab is gone.
  post({ type: 'discardEmptySession', sessionId: id });
  if (!wasActive) {
    renderSessionTabs();
    return;
  }
  const next = state.openLocalTabs[Math.max(0, index - 1)];
  if (next) {
    activateLocalTab(next.id);
    return;
  }
  // Last tab: open a blank chat. Clear the active id first so renderSessionTabs →
  // ensureLocalTab cannot resurrect the tab we just closed before newChat lands.
  state.session = {
    ...state.session,
    id: 'starting',
    title: 'New chat',
    updatedAt: new Date().toISOString(),
  };
  startNewLocalTab();
  renderSessionTabs();
}

function renderSessionTabs(): void {
  const row = document.getElementById('session-tabs');
  if (!row) {
    return;
  }
  row.innerHTML = '';
  const show = state.surface === 'local';
  row.hidden = !show;
  row.classList.toggle('open', show);
  if (!show) {
    return;
  }
  // Only auto-add sessions that already have a real message / saved title.
  if (state.session.id && shouldShowLocalTab(state.session.id)) {
    ensureLocalTab(state.session.id);
  }
  // Drop blank "New chat" placeholders — they appear after the first typed send.
  const pruned = state.openLocalTabs.filter((tab) => shouldShowLocalTab(tab.id, tab.title));
  if (pruned.length !== state.openLocalTabs.length) {
    state.openLocalTabs = pruned;
    persistOpenTabs();
  }
  syncOpenTabTitles();
  for (const tab of state.openLocalTabs) {
    const button = el(
      'button',
      `session-tab${tab.id === state.session.id ? ' active' : ''}${
        tab.id === state.session.id && state.streaming ? ' busy' : ''
      }`,
    ) as HTMLButtonElement;
    button.type = 'button';
    button.title = tab.title;
    const mark = el('span', 'session-tab-mark', tab.id === state.session.id && state.streaming ? '✦' : '💬');
    const label = el('span', 'session-tab-label', tab.title);
    const close = el('button', 'session-tab-close', '×') as HTMLButtonElement;
    close.type = 'button';
    close.title = 'Close tab';
    close.setAttribute('aria-label', `Close ${tab.title}`);
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      closeLocalTab(tab.id);
    });
    button.append(mark, label, close);
    button.addEventListener('click', () => activateLocalTab(tab.id));
    row.appendChild(button);
  }
  if (!state.openLocalTabs.length) {
    row.appendChild(el('div', 'session-tabs-empty', 'No open chats'));
  }
}

type PromptMenuAction = 'insert' | 'active' | 'file' | 'folder' | 'diff' | 'terminal' | 'session';

interface PromptMenuItem {
  token: string;
  title: string;
  description: string;
  action: PromptMenuAction;
}

const slashMenuItems: PromptMenuItem[] = [
  { token: '/explain', title: '/explain', description: 'Explain the selection or active file', action: 'insert' },
  { token: '/fix', title: '/fix', description: 'Find and fix an issue', action: 'insert' },
  { token: '/test', title: '/test', description: 'Run or add a focused test', action: 'insert' },
  { token: '/doc', title: '/doc', description: 'Write concise documentation', action: 'insert' },
];

const contextMenuItems: PromptMenuItem[] = [
  { token: '@active', title: 'Active file', description: 'Attach the file open in the editor', action: 'active' },
  { token: '@file', title: 'File…', description: 'Choose a file from your workspace', action: 'file' },
  { token: '@folder', title: 'Folder…', description: 'Choose a folder for context', action: 'folder' },
  { token: '@diff', title: 'Git diff', description: 'Attach current working tree changes', action: 'diff' },
  { token: '@terminal', title: 'Terminal', description: 'Attach the last terminal command and output', action: 'terminal' },
  { token: '@session', title: 'Past session…', description: 'Bring a saved conversation into this chat', action: 'session' },
];

function promptTrigger(input: HTMLTextAreaElement): { token: string; start: number } | undefined {
  const beforeCursor = input.value.slice(0, input.selectionStart);
  const match = /(^|\s)([@/][\w-]*)$/.exec(beforeCursor);
  return match ? { token: match[2], start: match.index + match[1].length } : undefined;
}

function promptItemsFor(token: string): PromptMenuItem[] {
  const items = token.startsWith('/') ? slashMenuItems : contextMenuItems;
  const query = token.toLowerCase();
  return items.filter((item) => item.token.toLowerCase().startsWith(query));
}

function renderPromptMenu(menu: HTMLElement): void {
  const input = document.getElementById('prompt') as HTMLTextAreaElement | null;
  if (!input) {
    return;
  }
  const trigger = promptTrigger(input);
  const items = trigger ? promptItemsFor(trigger.token) : [];
  menu.replaceChildren();
  if (!items.length) {
    menu.classList.remove('open');
    state.promptMenuOpen = false;
    return;
  }
  state.promptMenuIndex = Math.min(state.promptMenuIndex, items.length - 1);
  items.forEach((item, index) => {
    const button = el('button', `prompt-menu-item${index === state.promptMenuIndex ? ' active' : ''}`) as HTMLButtonElement;
    button.type = 'button';
    button.dataset.token = item.token;
    button.append(el('strong', 'prompt-menu-title', item.title), el('span', 'prompt-menu-description', item.description));
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => runPromptMenuAction(item));
    menu.appendChild(button);
  });
  menu.classList.add('open');
  state.promptMenuOpen = true;
}

function updatePromptMenuSelection(menu: HTMLElement): void {
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('.prompt-menu-item'));
  items.forEach((item, index) => item.classList.toggle('active', index === state.promptMenuIndex));
  items[state.promptMenuIndex]?.scrollIntoView({ block: 'nearest' });
}

function activatePromptMenuItem(menu: HTMLElement): void {
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('.prompt-menu-item'));
  const selected = items[state.promptMenuIndex];
  const item = [...slashMenuItems, ...contextMenuItems].find((entry) => entry.token === selected?.dataset.token);
  if (item) {
    runPromptMenuAction(item);
  }
}

function runPromptMenuAction(item: PromptMenuItem): void {
  const input = document.getElementById('prompt') as HTMLTextAreaElement | null;
  if (!input) {
    return;
  }
  const trigger = promptTrigger(input);
  if (trigger) {
    input.value = `${input.value.slice(0, trigger.start)}${input.value.slice(input.selectionStart)}`;
    input.selectionStart = input.selectionEnd = trigger.start;
  }
  const menu = document.getElementById('prompt-menu');
  menu?.classList.remove('open');
  state.promptMenuOpen = false;
  if (item.action === 'insert') {
    const cursor = input.selectionStart;
    input.value = `${input.value.slice(0, cursor)}${item.token} ${input.value.slice(cursor)}`;
    input.selectionStart = input.selectionEnd = cursor + item.token.length + 1;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    return;
  }
  switch (item.action) {
    case 'active':
      if (state.activeFile) {
        if (!state.attachments.some((attachment) => attachment.path === state.activeFile?.path)) {
          state.attachments.push({ type: 'file', label: state.activeFile.label, path: state.activeFile.path });
        }
        renderChips();
      } else {
        post({ type: 'pickOpenFile' });
      }
      break;
    case 'file':
      post({ type: 'pickFile' });
      break;
    case 'folder':
      post({ type: 'pickExternalFolder' });
      break;
    case 'diff':
      post({ type: 'attachGitDiff' });
      break;
    case 'terminal':
      post({ type: 'attachTerminal' });
      break;
    case 'session':
      post({ type: 'attachPastSession' });
      break;
  }
  input.focus();
}

function appendDismissibleBanner(
  feed: HTMLElement,
  className: string,
  message: string,
  dataset?: Record<string, string>,
): HTMLDivElement {
  const banner = el('div', `${className} dismissible-banner`) as HTMLDivElement;
  if (dataset) {
    for (const [key, value] of Object.entries(dataset)) {
      banner.dataset[key] = value;
    }
  }
  const text = el('div', 'dismissible-banner-text', message);
  const close = el('button', 'dismissible-banner-close', '×') as HTMLButtonElement;
  close.type = 'button';
  close.title = 'Dismiss';
  close.setAttribute('aria-label', 'Dismiss');
  close.addEventListener('click', (event) => {
    event.stopPropagation();
    banner.remove();
  });
  banner.append(text, close);
  feed.appendChild(banner);
  return banner;
}

function setDismissibleBannerText(banner: HTMLDivElement, message: string): void {
  const text = banner.querySelector('.dismissible-banner-text');
  if (text) {
    text.textContent = message;
    return;
  }
  banner.textContent = message;
}

function showInlineNotice(message: string): void {
  const feed = document.getElementById('feed');
  if (!feed) {
    return;
  }
  appendDismissibleBanner(feed, 'notice-banner', message);
  scrollFeed();
}

function makeToggle(
  labelText: string,
  checked: boolean,
  onChange: (v: boolean) => void,
): HTMLLabelElement {
  const label = el('label', 'toggle') as HTMLLabelElement;
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  label.append(input, document.createTextNode(labelText));
  return label;
}

function collectDroppedUris(dataTransfer: DataTransfer | null): string[] {
  if (!dataTransfer) {
    return [];
  }
  const values = new Set<string>();
  for (const type of [
    'application/vnd.code.uri-list',
    'text/uri-list',
    'text/plain',
  ]) {
    const raw = dataTransfer.getData(type);
    for (const line of raw.split(/\r?\n/)) {
      const value = line.trim();
      if (
        value &&
        !value.startsWith('#') &&
        (value.startsWith('file:') ||
          /^[a-zA-Z]:[\\/]/.test(value) ||
          value.startsWith('/'))
      ) {
        values.add(value);
      }
    }
  }
  return Array.from(values);
}

const MODE_DETAILS: Record<AppMode, { label: string; icon: string; description: string }> = {
  interactive: {
    label: 'Interactive',
    icon: '◎',
    description: 'Agentic turn-by-turn chat that can use tools and edit code',
  },
  ask: {
    label: 'Ask',
    icon: '?',
    description: 'Read and explain without changing code',
  },
  plan: {
    label: 'Plan',
    icon: '≡',
    description: 'Investigate and create an implementation plan',
  },
  debug: {
    label: 'Debug',
    icon: '◇',
    description: 'Diagnose with evidence before making changes',
  },
  autopilot: {
    label: 'Autopilot',
    icon: '✦',
    description: 'Implement, run tools, and verify autonomously',
  },
};

const PERMISSION_DETAILS: Record<
  PermissionProfile,
  { label: string; icon: string; description: string; recommended?: boolean }
> = {
  manual: {
    label: 'Manual permissions',
    icon: '⌁',
    description: 'Ask before reads, terminal, and MCP. Workspace file edits apply in place.',
  },
  assisted: {
    label: 'Assisted permissions',
    icon: '✧',
    description: 'Ask before terminal and MCP. Workspace file edits apply in place.',
    recommended: true,
  },
  allow_all: {
    label: 'Allow all',
    icon: '△',
    description: 'Run eligible tools without prompts; terminal guard can still ask',
  },
};

function renderExpertSelect(): void {
  const select = document.getElementById('expert-select') as HTMLSelectElement | null;
  if (!select) {
    return;
  }
  const onCosmos = state.surface === 'cosmos';
  select.hidden = !onCosmos;
  select.classList.toggle('meta-select', true);
  if (!onCosmos) {
    return;
  }
  const options = state.cosmos.experts.map((expert) => ({
    id: expert.id,
    label: expert.name,
  }));
  syncSelectOptions(
    select,
    options,
    state.cosmos.expertId,
    options.length ? 'Expert' : 'No experts',
  );
  select.title = 'Default Cosmos expert for new sessions';
}

function renderControlsMenu(): void {
  const menu = document.getElementById('controls-popover');
  const modeButton = document.getElementById('mode-button') as HTMLButtonElement | null;
  if (!menu || !modeButton) {
    return;
  }
  const onCosmos = state.surface === 'cosmos';
  modeButton.hidden = onCosmos;
  if (onCosmos) {
    state.controlsOpen = false;
    modeButton.setAttribute('aria-expanded', 'false');
    menu.classList.remove('open');
    menu.innerHTML = '';
    return;
  }
  const mode = MODE_DETAILS[state.appMode];
  modeButton.innerHTML = `<span class="mode-icon">${mode.icon}</span><span>${mode.label}</span><span class="chevron">⌃</span>`;
  modeButton.title = `${mode.label}: ${mode.description}`;
  menu.classList.toggle('open', state.controlsOpen);
  menu.innerHTML = '';
  if (!state.controlsOpen) {
    return;
  }

  const title = el('div', 'popover-title');
  title.append(el('span', undefined, 'Agent mode'), el('span', 'popover-current', mode.label));
  menu.appendChild(title);

  const modeList = el('div', 'option-list');
  for (const [value, detail] of Object.entries(MODE_DETAILS) as Array<
    [AppMode, (typeof MODE_DETAILS)[AppMode]]
  >) {
    const item = el('button', `option-row${state.appMode === value ? ' selected' : ''}`) as HTMLButtonElement;
    item.type = 'button';
    item.append(
      el('span', 'option-icon', detail.icon),
      el('span', 'option-copy'),
      el('span', 'option-check', state.appMode === value ? '✓' : ''),
    );
    const copy = item.querySelector('.option-copy')!;
    copy.append(el('strong', undefined, detail.label), el('small', undefined, detail.description));
    item.addEventListener('click', () => {
      state.appMode = value;
      state.controlsOpen = false;
      post({ type: 'setAppMode', mode: value });
      renderControlsMenu();
    });
    modeList.appendChild(item);
  }
  menu.appendChild(modeList);

  menu.appendChild(el('div', 'popover-divider'));
  menu.appendChild(el('div', 'popover-section-label', 'PERMISSIONS'));
  const permissionList = el('div', 'option-list');
  for (const [value, detail] of Object.entries(PERMISSION_DETAILS) as Array<
    [PermissionProfile, (typeof PERMISSION_DETAILS)[PermissionProfile]]
  >) {
    const item = el(
      'button',
      `option-row compact${state.permissionProfile === value ? ' selected' : ''}`,
    ) as HTMLButtonElement;
    item.type = 'button';
    item.append(
      el('span', 'option-icon', detail.icon),
      el('span', 'option-copy'),
      el('span', 'option-check', state.permissionProfile === value ? '✓' : ''),
    );
    const copy = item.querySelector('.option-copy')!;
    const title = el('strong');
    title.appendChild(document.createTextNode(detail.label));
    if (detail.recommended) {
      title.appendChild(el('span', 'recommended-pill', 'Recommended'));
    }
    copy.append(title, el('small', undefined, detail.description));
    item.addEventListener('click', () => {
      state.permissionProfile = value;
      post({ type: 'setPermissionProfile', profile: value });
      renderControlsMenu();
    });
    permissionList.appendChild(item);
  }
  menu.appendChild(permissionList);

  const guard = el('label', 'guard-row');
  const guardCopy = el('span', 'option-copy');
  guardCopy.append(
    el('strong', undefined, 'Sandboxing for terminal'),
    el('small', undefined, 'Ask before shell commands (workspace guard, not full OS isolation)'),
  );
  const guardToggle = document.createElement('input');
  guardToggle.type = 'checkbox';
  guardToggle.checked = state.sandboxTerminal;
  guardToggle.addEventListener('change', () => {
    state.sandboxTerminal = guardToggle.checked;
    post({ type: 'setSandboxTerminal', enabled: guardToggle.checked });
  });
  guard.append(el('span', 'option-icon', '⬡'), guardCopy, guardToggle);
  menu.appendChild(guard);
  menu.appendChild(
    el('div', 'cosmos-hint', 'Configured local MCP servers can connect when Auggie starts. Assisted mode asks before their tools run.'),
  );

  const browserRow = el('label', 'guard-row');
  const browserCopy = el('span', 'option-copy');
  browserCopy.append(
    el('strong', undefined, 'Shared browser'),
    el(
      'small',
      undefined,
      'Headed Playwright browser the agent can watch and control',
    ),
  );
  const browserToggle = document.createElement('input');
  browserToggle.type = 'checkbox';
  browserToggle.checked = state.sharedBrowser;
  browserToggle.addEventListener('change', () => {
    state.sharedBrowser = browserToggle.checked;
    post({ type: 'setSharedBrowser', enabled: browserToggle.checked });
  });
  browserRow.append(el('span', 'option-icon', '◫'), browserCopy, browserToggle);
  menu.appendChild(browserRow);
}

function formatCredits(value: number | null, unit: string): string {
  if (value == null || !Number.isFinite(value)) {
    return 'Not reported yet';
  }
  const rounded = value.toLocaleString(undefined, {
    maximumFractionDigits: 2,
  });
  const label = !unit || unit === 'unknown' ? 'credits' : unit;
  return `${rounded} ${label}`;
}

function formatUsd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) {
    return '';
  }
  return value.toLocaleString(undefined, {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 4,
  });
}

function appendCreditBreakdown(host: HTMLElement, compact = false): void {
  const totalRow = el('div', 'settings-value-row credit-total-row');
  totalRow.append(
    el('span', 'grow muted', 'Total'),
    el('strong', undefined, formatCredits(state.usage.overallCredits, state.usage.overallUnit)),
  );
  host.appendChild(totalRow);
  if (state.usage.totalEstimatedUsd != null) {
    const costRow = el('div', 'settings-value-row');
    costRow.append(
      el('span', 'grow muted', 'Estimated'),
      el('strong', undefined, formatUsd(state.usage.totalEstimatedUsd)),
    );
    host.appendChild(costRow);
  }
  const thisChat = el('div', 'settings-value-row');
  thisChat.append(
    el('span', 'grow muted', 'This chat'),
    el('span', undefined, formatCredits(state.usage.sessionCredits, state.usage.sessionUnit)),
  );
  host.appendChild(thisChat);

  const models = state.usage.byModel ?? [];
  if (!models.length) {
    if (!compact) {
      host.appendChild(
        el('div', 'settings-hint', 'Per-model totals appear after replies.'),
      );
    }
  } else {
    const list = el('div', 'credit-model-list');
    for (const model of models) {
      const open = state.usageExpandedModelId === model.modelId;
      const row = el('button', `credit-model-row${open ? ' open' : ''}`) as HTMLButtonElement;
      row.type = 'button';
      const title = el('div', 'credit-model-title');
      title.append(
        el('strong', undefined, model.modelLabel || model.modelId),
        el(
          'span',
          'muted',
          `${formatCredits(model.credits, state.usage.overallUnit)}${
            model.estimatedUsd != null ? ` · ${formatUsd(model.estimatedUsd)}` : ''
          }`,
        ),
      );
      row.appendChild(title);
      if (open) {
        const detail = el('div', 'credit-model-detail');
        detail.append(
          el(
            'div',
            'cosmos-hint',
            `${model.turns} turn${model.turns === 1 ? '' : 's'} · ${Math.round(model.shareOfTotal * 100)}% of tracked credits`,
          ),
          el('div', 'cosmos-hint', model.rateNote || 'No catalog rate on file'),
        );
        if (model.provider) {
          detail.appendChild(el('div', 'cosmos-hint', model.provider));
        }
        row.appendChild(detail);
      }
      row.addEventListener('click', () => {
        state.usageExpandedModelId =
          state.usageExpandedModelId === model.modelId ? '' : model.modelId;
        if (app.dataset.surface === 'control') {
          renderControl();
        } else {
          renderStatus();
        }
      });
      list.appendChild(row);
    }
    host.appendChild(list);
  }

  host.appendChild(
    el(
      'div',
      'cosmos-hint',
      `${state.usage.trackedSessions} session${state.usage.trackedSessions === 1 ? '' : 's'} · ${state.usage.note}`,
    ),
  );
}

function compactNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}m`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return String(value);
}

function makeProgressBar(percent: number): HTMLElement {
  const track = el('div', 'progress-track');
  const fill = el('div', `progress-fill${percent >= 80 ? ' warning' : ''}`);
  fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  track.appendChild(fill);
  return track;
}

function updateContextMeter(): void {
  const meter = document.getElementById('context-meter');
  if (!meter) {
    return;
  }
  const percent = state.contextUsage.percent;
  meter.innerHTML = '';
  const ring = el('span', `context-ring${percent >= 80 ? ' warning' : ''}`);
  ring.style.setProperty('--context-percent', `${Math.max(0, Math.min(100, percent)) * 3.6}deg`);
  meter.append(ring, document.createTextNode(`${Math.round(percent)}%`));
  const source =
    state.contextUsage.source === 'estimated'
      ? ' · estimated from transcript'
      : state.contextUsage.source === 'cosmos'
        ? ' · Cosmos session'
        : state.contextUsage.source === 'acp'
          ? ' · live session'
          : '';
  meter.title = `Context: ${compactNumber(state.contextUsage.used)} / ${compactNumber(state.contextUsage.size)} tokens${source}${
    state.contextUsage.checkpointed ? ' · continuity checkpoint saved' : ''
  }. Click to refresh.`;
}

function renderStatus(): void {
  const strip = document.getElementById('status-strip');
  if (!strip) {
    return;
  }
  strip.innerHTML = '';
  strip.classList.toggle('open', state.settingsOpen);
  if (!state.settingsOpen) {
    return;
  }

  const panelHeader = el('div', 'settings-header');
  panelHeader.appendChild(el('div', 'settings-title', 'Settings'));
  const close = el('button', 'icon-btn', '×') as HTMLButtonElement;
  close.type = 'button';
  close.title = 'Close settings';
  close.addEventListener('click', () => {
    state.settingsOpen = false;
    renderStatus();
  });
  panelHeader.appendChild(close);
  strip.appendChild(panelHeader);

  const accountSection = el('section', 'settings-section');
  const authRow = el('div', 'settings-value-row');
  authRow.append(
    el('span', `account-dot${state.auth.signedIn ? ' online' : ''}`),
    el(
      'span',
      'grow truncate',
      state.auth.accountLabel ??
        (state.auth.signedIn ? 'Signed in' : 'Not signed in'),
    ),
  );
  if (state.auth.signedIn) {
    const signOut = el('button', 'quiet-btn', 'Sign out') as HTMLButtonElement;
    signOut.type = 'button';
    signOut.addEventListener('click', () => post({ type: 'signOut' }));
    authRow.appendChild(signOut);
  }
  accountSection.appendChild(authRow);
  strip.appendChild(accountSection);

  const modelSection = el('section', 'settings-section two-column');
  const modelGroup = el('label', 'settings-field');
  modelGroup.appendChild(el('span', 'settings-label', 'Model'));
  const modelSelect = el('select', 'settings-select') as HTMLSelectElement;
  appendSelectGroupLabel(modelSelect, 'Auto routing');
  for (const model of AUTO_MODEL_OPTIONS) {
    const option = el('option', undefined, model.label) as HTMLOptionElement;
    option.value = model.id;
    option.title = model.bestFor ?? model.label;
    modelSelect.appendChild(option);
  }
  appendSelectGroupLabel(modelSelect, 'Fixed models');
  for (const model of availableModels()) {
    const option = el('option', undefined, model.label) as HTMLOptionElement;
    option.value = model.id;
    option.title = modelOptionTitle(model);
    modelSelect.appendChild(option);
  }
  modelSelect.value = state.model;
  modelSelect.addEventListener('change', () =>
    post({ type: 'setModel', model: modelSelect.value }),
  );
  modelGroup.appendChild(modelSelect);
  const effortGroup = el('label', 'settings-field');
  effortGroup.appendChild(el('span', 'settings-label', 'Thinking'));
  const effort = el('select', 'settings-select') as HTMLSelectElement;
  for (const value of ['low', 'medium', 'high'] as const) {
    const option = el(
      'option',
      undefined,
      value[0].toUpperCase() + value.slice(1),
    ) as HTMLOptionElement;
    option.value = value;
    effort.appendChild(option);
  }
  effort.value = state.thinkingEffort;
  effort.addEventListener('change', () =>
    post({ type: 'setThinkingEffort', effort: effort.value as ThinkingEffort }),
  );
  effortGroup.appendChild(effort);
  modelSection.append(modelGroup, effortGroup);
  const visibleModels = state.models.filter(
    (model) => !/prism/i.test(`${model.id} ${model.label}`),
  );
  const modelCatalog = el('details', 'model-catalog');
  modelCatalog.appendChild(el('summary', undefined, `${visibleModels.length} models`));
  const modelCatalogList = el('div', 'model-catalog-list');
  for (const model of visibleModels) {
    const row = el('div', 'model-catalog-row');
    row.append(
      el('strong', 'model-catalog-name', model.label),
      el(
        'span',
        'model-catalog-provider',
        model.provider ?? 'Provider not listed',
      ),
    );
    modelCatalogList.appendChild(row);
  }
  if (!modelCatalogList.childElementCount) {
    modelCatalogList.appendChild(
      el('span', 'settings-hint', 'Sign in to load account models.'),
    );
  }
  modelCatalog.appendChild(modelCatalogList);
  modelSection.appendChild(modelCatalog);
  strip.appendChild(modelSection);

  const sessionSection = el('section', 'settings-section');
  sessionSection.appendChild(el('div', 'settings-label', 'Context'));
  const usageRow = el('div', 'settings-value-row');
  usageRow.append(
    el('span', 'grow', `${Math.round(state.contextUsage.percent)}%`),
    el(
      'span',
      'muted',
      `${compactNumber(state.contextUsage.used)} / ${compactNumber(state.contextUsage.size)}`,
    ),
  );
  sessionSection.append(usageRow, makeProgressBar(state.contextUsage.percent));
  strip.appendChild(sessionSection);

  const creditSection = el('section', 'settings-section');
  creditSection.appendChild(el('div', 'settings-label', 'Usage'));
  appendCreditBreakdown(creditSection, true);
  const refreshCredits = el('button', 'quiet-btn', 'Refresh') as HTMLButtonElement;
  refreshCredits.type = 'button';
  refreshCredits.addEventListener('click', () => post({ type: 'refreshUsage' }));
  creditSection.appendChild(refreshCredits);
  strip.appendChild(creditSection);

  const more = el('section', 'settings-section');
  more.appendChild(el('div', 'settings-label', 'More'));
  const links = el('div', 'settings-links');
  const link = (label: string, onClick: () => void) => {
    const button = el('button', 'settings-link', label) as HTMLButtonElement;
    button.type = 'button';
    button.addEventListener('click', onClick);
    links.appendChild(button);
  };
  link(`MCP · ${state.mcpServers.length}`, () => {
    state.mcpOpen = !state.mcpOpen;
    renderStatus();
    post({ type: 'refreshMcp' });
  });
  link('Connectors', () => post({ type: 'openCosmosConnectors' }));
  link('Cosmos', () => post({ type: 'openCosmos' }));
  link('VS Code settings', () => post({ type: 'openSettings' }));
  link('Restart', () => post({ type: 'restartClient' }));
  more.appendChild(links);
  const toolSearch = makeToggle('MCP tool search', state.enableToolSearch, (enabled) =>
    post({ type: 'setEnableToolSearch', enabled }),
  );
  toolSearch.classList.add('settings-toggle');
  more.appendChild(toolSearch);
  strip.appendChild(more);

  if (state.mcpOpen) {
    const mcp = el('div', 'mcp-panel open');
    mcp.id = 'mcp-panel';
    if (!state.mcpServers.length) {
      mcp.appendChild(
        el('div', 'mcp-empty', 'No local MCP servers configured yet.'),
      );
    } else {
      for (const s of state.mcpServers) {
        const item = el('div', 'mcp-item');
        item.appendChild(el('div', 'mcp-name', s.name));
        item.appendChild(el('div', 'mcp-source', `${s.source} · ${s.transport}`));
        mcp.appendChild(item);
      }
    }
    strip.appendChild(mcp);
  }
}

function renderMcpPanel(): void {
  const panel = document.getElementById('mcp-panel');
  if (!panel) {
    renderStatus();
    return;
  }
  panel.classList.toggle('open', state.mcpOpen);
}

function renderChips(): void {
  const chips = document.getElementById('chips');
  if (!chips) {
    return;
  }
  chips.innerHTML = '';

  if (state.activeFile) {
    const chip = el('span', `chip active-file${state.includeActiveFile ? '' : ' muted'}`);
    chip.appendChild(document.createTextNode(`Open: ${state.activeFile.label}`));
    const pin = el('button', 'chip-pin', '+') as HTMLButtonElement;
    pin.type = 'button';
    pin.title = 'Add the open file to chat context';
    pin.setAttribute('aria-label', `Add ${state.activeFile.label} to chat context`);
    pin.addEventListener('click', () => post({ type: 'pinActiveFile' }));
    chip.appendChild(pin);
    if (state.includeActiveFile) {
      const x = el('button', undefined, '×') as HTMLButtonElement;
      x.type = 'button';
      x.title = 'Skip active file for next prompt';
      x.addEventListener('click', () => {
        state.includeActiveFile = false;
        renderChips();
      });
      chip.appendChild(x);
    }
    chips.appendChild(chip);
  }

  for (const a of state.attachments) {
    const chip = el('span', `chip${a.pinned ? ' pinned' : ''}`);
    const prefix = a.type === 'folder' ? '@' : a.type === 'selection' ? 'SEL' : /\.(png|jpe?g|webp|gif)$/i.test(a.path) ? 'IMG' : '#';
    chip.appendChild(document.createTextNode(`${a.pinned ? '⌖ ' : ''}${prefix}${a.label}`));
    if (a.remotePath) {
      chip.title = `Uploaded to ${a.remotePath}`;
    }
    const x = el('button', undefined, '×') as HTMLButtonElement;
    x.type = 'button';
    x.addEventListener('click', () => {
      state.attachments = state.attachments.filter((x) => x !== a);
      post({ type: 'removeTemporaryAttachment', path: a.path });
      if (a.type === 'folder') {
        post({ type: 'removeExternalFolder', path: a.path });
      }
      renderChips();
    });
    chip.appendChild(x);
    chips.appendChild(chip);
  }

  // Attach lives on the composer toolbar; only show this row when there is context.
  chips.hidden = chips.childElementCount === 0;
}

function setCosmosComposerVisible(visible: boolean): void {
  const composer = document.getElementById('composer') ?? document.querySelector('.composer');
  if (composer instanceof HTMLElement) {
    composer.hidden = !visible;
    composer.style.display = visible ? '' : 'none';
  }
  const controls = document.getElementById('controls') ?? document.querySelector('.composer-controls');
  if (controls instanceof HTMLElement) {
    controls.hidden = !visible;
  }
}

function renderFeedGate(): void {
  const feed = document.getElementById('feed');
  if (!feed) {
    return;
  }

  if (state.auth.phase === 'checking') {
    setComposerEnabled(false);
    feed.innerHTML = '';
    const loading = el('div', 'setup-gate loading-gate');
    loading.id = 'setup-gate';
    const logo = document.createElement('img');
    logo.className = 'setup-logo logo-pulse';
    logo.src = app.dataset.logoUri ?? '';
    logo.alt = 'Augment';
    loading.append(
      logo,
      el('h2', undefined, 'Getting Auggie ready'),
      el('p', undefined, 'Checking your CLI, account, models, and workspace…'),
    );
    feed.appendChild(loading);
    return;
  }

  if (state.auth.phase === 'cli_missing') {
    setComposerEnabled(false);
    feed.innerHTML = '';
    state.turns.clear();
    const gate = el('div', 'setup-gate');
    gate.id = 'setup-gate';
    gate.appendChild(el('div', 'setup-icon', '↓'));
    gate.appendChild(el('div', 'eyebrow', 'ONE-TIME SETUP'));
    gate.appendChild(el('h2', undefined, 'Install Auggie CLI'));
    gate.appendChild(
      el(
        'p',
        undefined,
        state.auth.message ||
          'This chat runs on the local Auggie CLI. Install it once, then sign in with your company Augment account.',
      ),
    );
    const actions = el('div', 'setup-actions');
    const install = el('button', 'primary-btn', 'Install CLI') as HTMLButtonElement;
    install.type = 'button';
    install.addEventListener('click', () => post({ type: 'installCli' }));
    const retry = el('button', 'chip-add', 'I installed it — check again') as HTMLButtonElement;
    retry.type = 'button';
    retry.addEventListener('click', () => post({ type: 'checkAuth' }));
    actions.append(install, retry);
    gate.appendChild(actions);
    feed.appendChild(gate);
    return;
  }

  if (state.auth.phase === 'not_signed_in') {
    setComposerEnabled(false);
    feed.innerHTML = '';
    state.turns.clear();
    const gate = el('div', 'setup-gate');
    gate.id = 'setup-gate';
    const signInLogo = document.createElement('img');
    signInLogo.className = 'setup-logo';
    signInLogo.src = app.dataset.logoUri ?? '';
    signInLogo.alt = 'Augment';
    gate.appendChild(signInLogo);
    gate.appendChild(el('div', 'eyebrow', 'CONNECT YOUR ACCOUNT'));
    gate.appendChild(el('h2', undefined, 'Sign in to Augment'));
    gate.appendChild(
      el(
        'p',
        undefined,
        state.auth.message ||
          'Sign in so Auggie can load models your team allows and use local + team MCP connections.',
      ),
    );
    const actions = el('div', 'setup-actions');
    const signIn = el('button', 'primary-btn', 'Sign in') as HTMLButtonElement;
    signIn.type = 'button';
    signIn.addEventListener('click', () => post({ type: 'signIn' }));
    const done = el('button', 'chip-add', 'I’ve signed in') as HTMLButtonElement;
    done.type = 'button';
    done.addEventListener('click', () => post({ type: 'checkAuth' }));
    actions.append(signIn, done);
    gate.appendChild(actions);
    feed.appendChild(gate);
    return;
  }

  setCosmosComposerVisible(true);

  if (!state.workspaceRoot && state.surface !== 'cosmos') {
    setComposerEnabled(false);
    feed.innerHTML = '';
    state.turns.clear();
    const gate = el('div', 'setup-gate');
    gate.id = 'setup-gate';
    const logo = document.createElement('img');
    logo.className = 'setup-logo';
    logo.src = app.dataset.logoUri ?? '';
    logo.alt = 'Augment';
    gate.append(logo, el('div', 'eyebrow', 'CHOOSE A WORKSPACE'));
    gate.appendChild(el('h2', undefined, 'Open your project'));
    gate.appendChild(
      el(
        'p',
        undefined,
        'Auggie uses the folder open in VS Code as its working directory and codebase context.',
      ),
    );
    const actions = el('div', 'setup-actions');
    const choose = el('button', 'primary-btn', 'Choose folder') as HTMLButtonElement;
    choose.type = 'button';
    choose.addEventListener('click', () => post({ type: 'selectWorkspace' }));
    actions.appendChild(choose);
    gate.appendChild(actions);
    feed.appendChild(gate);
    return;
  }

  // Signed in — show empty welcome only when there is no chat yet.
  setComposerEnabled(true);
  if (feed.querySelector('.msg-user, .turn, .error-banner')) {
    return;
  }
  if (feed.querySelector('#setup-gate')) {
    feed.innerHTML = '';
  }
  if (feed.children.length > 0) {
    return;
  }
  const empty = el('div', 'empty-state');
  empty.id = 'empty-state';
  const onCosmos = state.surface === 'cosmos';
  empty.appendChild(el('div', 'eyebrow', onCosmos ? 'COSMOS' : 'LOCAL'));
  empty.appendChild(
    el('h2', undefined, onCosmos ? 'Start a cloud session' : `Ready in ${workspaceLabel()}`),
  );
  empty.appendChild(
    el(
      'p',
      undefined,
      onCosmos
        ? 'One session per chat. Pick expert, environment, and location below.'
        : 'Ask anything about this workspace.',
    ),
  );
  const actions = el('div', 'empty-actions');
  const suggestions: Array<[string, string]> = onCosmos
    ? [
        ['What’s selected?', 'Which Cosmos environment and file location are selected for this session?'],
        ['Help me build', 'Help me plan the next change in the selected Cosmos file location.'],
      ]
    : [
        ['Explain this workspace', 'Give me a concise overview of this workspace and its architecture.'],
        ['Find problems', 'Inspect the current workspace for likely bugs or diagnostics and suggest fixes.'],
        ['Help me build', 'Help me plan and implement the next useful improvement in this project.'],
      ];
  for (const [label, prompt] of suggestions) {
    const suggestion = el('button', 'suggestion-link', label) as HTMLButtonElement;
    suggestion.type = 'button';
    suggestion.addEventListener('click', () => {
      const input = document.getElementById('prompt') as HTMLTextAreaElement | null;
      if (input) {
        input.value = prompt;
        input.focus();
      }
    });
    actions.appendChild(suggestion);
  }
  empty.appendChild(actions);
  feed.appendChild(empty);
}

function setComposerEnabled(enabled: boolean): void {
  const prompt = document.getElementById('prompt') as HTMLTextAreaElement | null;
  const send = document.getElementById('send') as HTMLButtonElement | null;
  const composer = document.querySelector('.composer');
  if (prompt) {
    prompt.disabled = !enabled;
  }
  if (send) {
    send.disabled = state.streaming ? false : !enabled;
    send.title = state.streaming ? 'Stop response' : 'Send message (Enter)';
  }
  composer?.classList.toggle('disabled', !enabled && !state.streaming);
}

function clearFeed(showEmpty: boolean): void {
  const feed = document.getElementById('feed');
  if (!feed) {
    return;
  }
  feed.innerHTML = '';
  state.turns.clear();
  if (showEmpty) {
    renderFeedGate();
  }
}

function ensureFeedClearEmpty(): HTMLElement {
  const feed = document.getElementById('feed')!;
  document.getElementById('empty-state')?.remove();
  document.getElementById('setup-gate')?.remove();
  return feed;
}

function setStreaming(streaming: boolean): void {
  state.streaming = streaming;
  const btn = document.getElementById('send') as HTMLButtonElement | null;
  if (btn) {
    btn.textContent = streaming ? '■' : '↑';
    btn.title = streaming ? 'Stop response' : 'Send message (Enter)';
    btn.classList.toggle('stop', streaming);
  }
  const badgeDot = document.querySelector('.workspace-badge .dot');
  if (badgeDot) {
    badgeDot.classList.toggle('busy', streaming);
    badgeDot.classList.toggle('ready', state.clientReady && !streaming);
  }
  renderSessionTabs();
  renderQueue();
}

function deliverPrompt(prompt: string): void {
  if (state.auth.phase !== 'ok') {
    renderFeedGate();
    return;
  }
  const feed = ensureFeedClearEmpty();
  const user = el('div', 'msg-user');
  if (state.attachments.length || (state.activeFile && state.includeActiveFile)) {
    const chips = el('div', 'chips');
    if (state.activeFile && state.includeActiveFile) {
      chips.appendChild(el('span', 'chip active-file', `Active: ${state.activeFile.label}`));
    }
    for (const a of state.attachments) {
      chips.appendChild(el('span', 'chip', `${a.type === 'folder' ? '@' : '#'}${a.label}`));
    }
    user.appendChild(chips);
  }
  user.appendChild(document.createTextNode(prompt));
  feed.appendChild(user);
  feed.scrollTop = feed.scrollHeight;
  const attachments = [...state.attachments];
  const includeActiveFile = state.includeActiveFile;
  renderChips();
  // First typed message creates/names the Local tab from the prompt.
  if (state.surface === 'local' && state.session.id && state.session.id !== 'starting') {
    ensureLocalTab(state.session.id, titleFromPrompt(prompt));
    renderSessionTabs();
  }
  setStreaming(true);
  post({ type: 'sendPrompt', prompt, attachments, includeActiveFile });
}

function interruptWith(prompt: string): void {
  state.interruptPrompt = prompt;
  post({ type: 'cancelPrompt' });
  renderQueue();
}

function renderQueue(): void {
  const host = document.getElementById('queue');
  if (!host) {
    return;
  }
  host.replaceChildren();
  const draft = (document.getElementById('prompt') as HTMLTextAreaElement | null)?.value.trim() ?? '';
  const queued = [...state.queue];
  if (state.interruptPrompt) {
    queued.unshift({ id: 'interrupt', prompt: state.interruptPrompt });
  }
  const visible = queued.length > 0 || (state.streaming && Boolean(draft) && !state.interruptPrompt);
  host.hidden = !visible;
  host.classList.toggle('open', visible);
  syncComposerDock();
  if (!visible) {
    return;
  }

  const details = el('details', 'dock-panel queue-panel') as HTMLDetailsElement;
  details.open = host.dataset.open !== '0';
  details.addEventListener('toggle', () => {
    host.dataset.open = details.open ? '1' : '0';
  });

  const summary = el('summary', 'dock-panel-summary');
  const count = queued.length || (draft ? 1 : 0);
  summary.appendChild(
    el('strong', undefined, `${count} Queued Message${count === 1 ? '' : 's'}`),
  );
  if (state.streaming) {
    const stop = el('button', 'dock-text-btn', 'Stop') as HTMLButtonElement;
    stop.type = 'button';
    stop.title = 'Stop the current reply';
    stop.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      post({ type: 'cancelPrompt' });
    });
    summary.appendChild(stop);
  }
  details.appendChild(summary);

  const body = el('div', 'dock-panel-body');
  if (state.interruptPrompt) {
    body.appendChild(el('div', 'queue-hint', 'Stopping the current reply, then sending.'));
  }
  for (const item of queued) {
    const row = el('div', 'queue-item');
    row.appendChild(el('div', 'queue-text', item.prompt));
    if (item.id !== 'interrupt') {
      const actions = el('div', 'queue-item-actions');
      const now = el('button', 'dock-text-btn', 'Send now') as HTMLButtonElement;
      now.type = 'button';
      now.addEventListener('click', () => {
        state.queue = state.queue.filter((queuedItem) => queuedItem.id !== item.id);
        interruptWith(item.prompt);
      });
      const remove = el('button', 'dock-text-btn', 'Remove') as HTMLButtonElement;
      remove.type = 'button';
      remove.addEventListener('click', () => {
        state.queue = state.queue.filter((queuedItem) => queuedItem.id !== item.id);
        renderQueue();
      });
      actions.append(now, remove);
      row.appendChild(actions);
    }
    body.appendChild(row);
  }
  if (state.streaming && draft && !state.interruptPrompt && !state.queue.length) {
    const row = el('div', 'queue-item draft');
    row.appendChild(el('div', 'queue-text', draft));
    const actions = el('div', 'queue-item-actions');
    const queueBtn = el('button', 'dock-text-btn', 'Queue') as HTMLButtonElement;
    queueBtn.type = 'button';
    queueBtn.addEventListener('click', () => {
      void submit();
    });
    const now = el('button', 'dock-text-btn', 'Send now') as HTMLButtonElement;
    now.type = 'button';
    now.addEventListener('click', () => {
      const textarea = document.getElementById('prompt') as HTMLTextAreaElement | null;
      const prompt = textarea?.value.trim() ?? '';
      if (!textarea || !prompt) {
        return;
      }
      textarea.value = '';
      textarea.style.height = 'auto';
      interruptWith(prompt);
    });
    actions.append(queueBtn, now);
    row.appendChild(actions);
    body.appendChild(row);
  }
  details.appendChild(body);
  host.appendChild(details);
}

function syncComposerDock(): void {
  const dock = document.getElementById('composer-dock');
  const queue = document.getElementById('queue');
  const files = document.getElementById('session-change-bar');
  if (!dock) {
    return;
  }
  const open = Boolean(queue && !queue.hidden) || Boolean(files && !files.hidden);
  dock.classList.toggle('open', open);
  dock.hidden = !open;
}

function drainQueue(): void {
  if (state.streaming) {
    renderQueue();
    return;
  }
  if (state.interruptPrompt) {
    const prompt = state.interruptPrompt;
    state.interruptPrompt = null;
    deliverPrompt(prompt);
    return;
  }
  const next = state.queue.shift();
  renderQueue();
  if (next) {
    deliverPrompt(next.prompt);
  }
}

async function submit(): Promise<void> {
  const textarea = document.getElementById('prompt') as HTMLTextAreaElement;
  const prompt = textarea.value.trim();
  if (!prompt) {
    return;
  }
  if (state.auth.phase !== 'ok') {
    renderFeedGate();
    return;
  }
  textarea.value = '';
  textarea.style.height = 'auto';
  if (state.streaming) {
    state.queue.push({ id: `q-${Date.now()}`, prompt });
    renderQueue();
    return;
  }
  deliverPrompt(prompt);
}

function getOrCreateTurn(turnId: string): TurnState {
  let turn = state.turns.get(turnId);
  if (turn) {
    return turn;
  }
  const feed = ensureFeedClearEmpty();
  const root = el('div', 'turn');
  root.dataset.turnId = turnId;
  feed.appendChild(root);
  turn = {
    id: turnId,
    root,
    thinkingDetails: null,
    thinkingBody: null,
    tools: new Map(),
    markdownEl: null,
    text: '',
    thought: '',
    taskList: null,
    steps: new Map(),
    changeReviews: new Map(),
    modelMeta: null,
    modelMetaEl: null,
    retryEl: null,
  };
  state.turns.set(turnId, turn);
  return turn;
}

function ensureThinking(turn: TurnState): void {
  if (turn.thinkingDetails) {
    return;
  }
  const details = el('details', 'thinking-block') as HTMLDetailsElement;
  details.open = true;
  const summary = el('summary', undefined, 'Thinking…');
  const body = el('div', 'thinking-content');
  details.append(summary, body);
  turn.root.insertBefore(details, turn.root.firstChild);
  turn.thinkingDetails = details;
  turn.thinkingBody = body;
}

function ensureMarkdown(turn: TurnState): HTMLElement {
  if (!turn.markdownEl) {
    turn.markdownEl = el('div', 'markdown');
    if (turn.taskList) {
      turn.root.insertBefore(turn.markdownEl, turn.taskList);
    } else {
      turn.root.appendChild(turn.markdownEl);
    }
  }
  return turn.markdownEl;
}

function renderTurnModelMeta(turn: TurnState): void {
  const meta = turn.modelMeta;
  if (!meta) return;
  if (!turn.modelMetaEl) {
    turn.modelMetaEl = el('div', 'turn-model-meta');
    turn.root.appendChild(turn.modelMetaEl);
  }
  const parts: string[] = [];
  if (meta.autoMode === 'auto:efficient' || meta.autoMode === 'auto' || meta.autoMode === 'auto:max') {
    parts.push(meta.autoMode === 'auto:max' ? 'Auto Max' : meta.autoMode === 'auto:efficient' ? 'Auto Efficient' : 'Auto Regular');
    parts.push(`→ ${meta.modelLabel}`);
  } else {
    parts.push('Model');
    parts.push(meta.modelLabel);
  }
  if (meta.effort) {
    parts.push(meta.effort);
  }
  if (meta.provider && meta.provider !== 'Provider not listed' && !meta.modelLabel.toLowerCase().includes(meta.provider.toLowerCase())) {
    parts.push(meta.provider);
  }
  if (meta.routeReason) {
    parts.push(meta.routeReason);
  }
  if (meta.creditDelta != null && meta.unit) {
    parts.push(`${meta.creditDelta >= 0 ? '+' : ''}${meta.creditDelta.toLocaleString(undefined, { maximumFractionDigits: 4 })} ${meta.unit} this turn`);
  } else if (meta.sessionCredits != null && meta.unit) {
    parts.push(`Session: ${meta.sessionCredits.toLocaleString(undefined, { maximumFractionDigits: 4 })} ${meta.unit}`);
  } else if (meta.creditDelta === null) {
    parts.push('Turn usage not reported');
  }
  turn.modelMetaEl.textContent = parts.join(' · ');
  turn.modelMetaEl.title = meta.routeReason || 'Model selected for this response';
  turn.modelMetaEl.setAttribute('aria-label', parts.join(', '));
}

function ensureRetryButton(turn: TurnState): void {
  if (turn.retryEl || app.dataset.surface !== 'chat') {
    return;
  }
  const row = el('div', 'auto-retry-row');
  const button = el('button', 'text-button', 'Retry with heavier model') as HTMLButtonElement;
  button.type = 'button';
  button.title = 'Escalate effort or model for this turn';
  button.addEventListener('click', () => post({ type: 'retryWithHeavierModel', turnId: turn.id }));
  row.appendChild(button);
  turn.root.appendChild(row);
  turn.retryEl = row;
}

function appendAutoBanner(kind: 'effort_up' | 'model_up', text: string): void {
  const feed = document.getElementById('feed');
  if (!feed) return;
  const banner = el('div', `auto-banner ${kind === 'effort_up' ? 'effort' : 'model'}`, text);
  feed.appendChild(banner);
  scrollFeed();
}

function appendEscalationConfirm(msg: Extract<ExtensionToWebviewMessage, { type: 'autoEscalationConfirm' }>): void {
  const feed = document.getElementById('feed');
  if (!feed) return;
  const card = el('div', 'auto-confirm-card');
  card.appendChild(
    el(
      'div',
      'auto-confirm-copy',
      `Step stuck on ${msg.fromModel}${msg.fromEffort ? ` (${msg.fromEffort})` : ''}. Upgrade to ${msg.toModel}${msg.toEffort ? ` (${msg.toEffort})` : ''}? ${msg.reason}`,
    ),
  );
  const actions = el('div', 'auto-confirm-actions');
  const approve = el('button', 'change-action', 'Approve') as HTMLButtonElement;
  approve.type = 'button';
  approve.addEventListener('click', () => {
    state.escalationHold = true;
    setStreaming(true);
    post({ type: 'escalationResponse', requestId: msg.requestId, action: 'approve' });
    card.remove();
  });
  const pick = document.createElement('select');
  pick.className = 'settings-select';
  for (const model of msg.models.filter((item) => !/prism/i.test(`${item.id} ${item.label}`))) {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = model.label;
    pick.appendChild(option);
  }
  const pickBtn = el('button', 'change-action secondary', 'Pick model') as HTMLButtonElement;
  pickBtn.type = 'button';
  pickBtn.addEventListener('click', () => {
    state.escalationHold = true;
    setStreaming(true);
    post({ type: 'escalationResponse', requestId: msg.requestId, action: 'pick', modelId: pick.value });
    card.remove();
  });
  const cancel = el('button', 'change-action subtle', 'Cancel') as HTMLButtonElement;
  cancel.type = 'button';
  cancel.addEventListener('click', () => {
    state.escalationHold = false;
    setStreaming(false);
    post({ type: 'escalationResponse', requestId: msg.requestId, action: 'cancel' });
    card.remove();
    drainQueue();
  });
  actions.append(approve, pick, pickBtn, cancel);
  card.appendChild(actions);
  feed.appendChild(card);
  scrollFeed();
}

function fileTypeGlyph(fileName: string): string {
  const ext = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase() : '';
  if (ext === 'ts' || ext === 'tsx') {
    return 'TS';
  }
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') {
    return 'JS';
  }
  if (ext === 'json' || ext === 'jsonc') {
    return '{}';
  }
  if (ext === 'css' || ext === 'scss' || ext === 'less') {
    return '#';
  }
  if (ext === 'md' || ext === 'mdx') {
    return '↓';
  }
  if (ext === 'py') {
    return 'PY';
  }
  if (ext === 'html' || ext === 'htm') {
    return '<>';
  }
  return '·';
}

function appendDiffPreviewLines(host: HTMLElement, lines: AgentDiffPreviewLine[]): void {
  const body = el('div', 'change-preview-body');
  for (const line of lines) {
    const row = el('div', `change-preview-line ${line.kind}`);
    const gutter = el(
      'span',
      'change-preview-gutter',
      line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' ',
    );
    const number = el(
      'span',
      'change-preview-lineno',
      typeof line.line === 'number' ? String(line.line) : '',
    );
    const code = el('code', 'change-preview-code', line.text || ' ');
    row.append(gutter, number, code);
    body.appendChild(row);
  }
  host.appendChild(body);
}

function sessionReviews(includeProvisional = true): AgentChangeReview[] {
  const sessionId = state.session.id;
  if (!sessionId) {
    return [];
  }
  return state.agentChanges.filter(
    (review) =>
      !review.subtaskId &&
      review.sessionId === sessionId &&
      (includeProvisional || !review.provisional),
  );
}

/** Only unreviewed (pending) files — Keep/Undo remove them from the bar like Cursor. */
function pendingSessionFiles(): Array<{
  review: AgentChangeReview;
  file: AgentChangeReview['files'][number];
}> {
  const rows: Array<{ review: AgentChangeReview; file: AgentChangeReview['files'][number] }> = [];
  for (const review of sessionReviews(true)) {
    for (const file of review.files) {
      if (file.status === 'pending') {
        rows.push({ review, file });
      }
    }
  }
  return rows;
}

function renderSessionChangeBar(): void {
  const bar = document.getElementById('session-change-bar');
  if (!bar || app.dataset.surface !== 'chat') {
    return;
  }
  const pending = pendingSessionFiles();
  // Latest pending row per path wins (newer turns replace older pending entries in the list).
  const uniquePaths = new Map<string, { review: AgentChangeReview; file: AgentChangeReview['files'][number] }>();
  for (const row of pending) {
    uniquePaths.set(row.file.path, row);
  }
  const files = [...uniquePaths.values()];
  if (!files.length) {
    bar.hidden = true;
    bar.replaceChildren();
    syncComposerDock();
    return;
  }

  bar.hidden = false;
  bar.replaceChildren();

  const actionable = files.filter((row) => !row.review.provisional);
  const additions = files.reduce((sum, row) => sum + (row.file.additions ?? 0), 0);
  const deletions = files.reduce((sum, row) => sum + (row.file.deletions ?? 0), 0);
  const fileCount = files.length;

  const details = el('details', 'dock-panel files-panel') as HTMLDetailsElement;
  details.open = bar.dataset.open !== '0';
  details.addEventListener('toggle', () => {
    bar.dataset.open = details.open ? '1' : '0';
  });

  const summary = el('summary', 'dock-panel-summary');
  const titleGroup = el('span', 'dock-panel-title');
  titleGroup.append(
    el('strong', undefined, `${fileCount} File${fileCount === 1 ? '' : 's'}`),
  );
  const stats = el('span', 'session-change-stats');
  if (additions > 0) {
    stats.appendChild(el('span', 'change-add', `+${additions}`));
  }
  if (deletions > 0) {
    stats.appendChild(el('span', 'change-del', `-${deletions}`));
  }
  titleGroup.appendChild(stats);
  summary.appendChild(titleGroup);

  const actions = el('div', 'session-change-actions');
  if (actionable.length) {
    const undoAll = el('button', 'dock-text-btn', 'Undo') as HTMLButtonElement;
    undoAll.type = 'button';
    undoAll.title = 'Roll back every pending change in this chat';
    undoAll.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const reviewIds = [...new Set(actionable.map((row) => row.review.id))];
      for (const reviewId of reviewIds) {
        post({ type: 'undoAgentTurn', reviewId });
      }
    });
    actions.appendChild(undoAll);

    const keepAll = el('button', 'dock-primary-btn', 'Keep') as HTMLButtonElement;
    keepAll.type = 'button';
    keepAll.title = 'Keep all pending changes — they leave this bar';
    keepAll.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      for (const row of actionable) {
        post({ type: 'keepAgentFile', reviewId: row.review.id, fileId: row.file.id });
      }
    });
    actions.appendChild(keepAll);
  } else if (state.streaming) {
    const stop = el('button', 'dock-text-btn', 'Stop') as HTMLButtonElement;
    stop.type = 'button';
    stop.title = 'Stop the current reply';
    stop.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      post({ type: 'cancelPrompt' });
    });
    actions.appendChild(stop);
  }
  summary.appendChild(actions);
  details.appendChild(summary);

  const list = el('div', 'session-change-list');
  for (const row of files) {
    const item = el('button', 'session-change-file') as HTMLButtonElement;
    item.type = 'button';
    item.title = row.review.provisional ? row.file.path : `Review ${row.file.path}`;
    item.addEventListener('click', () => {
      if (row.review.provisional) {
        post({ type: 'openFile', path: row.file.path });
        return;
      }
      post({ type: 'reviewAgentFile', reviewId: row.review.id, fileId: row.file.id });
    });
    item.append(
      el('span', 'change-file-icon', fileTypeGlyph(row.file.label)),
      el('span', 'change-file-name', row.file.label),
    );
    const fileStats = el('span', 'change-file-stats');
    if (typeof row.file.additions === 'number' && row.file.additions > 0) {
      fileStats.appendChild(el('span', 'change-add', `+${row.file.additions}`));
    }
    if (typeof row.file.deletions === 'number' && row.file.deletions > 0) {
      fileStats.appendChild(el('span', 'change-del', `-${row.file.deletions}`));
    }
    if (!fileStats.childNodes.length) {
      fileStats.appendChild(el('span', 'change-kind', row.file.kind));
    }
    item.appendChild(fileStats);
    list.appendChild(item);
  }
  details.appendChild(list);
  bar.appendChild(details);
  syncComposerDock();
}

function renderChangePreviewStack(review: AgentChangeReview): void {
  if (app.dataset.surface !== 'chat') {
    return;
  }
  if (review.sessionId && state.session.id && review.sessionId !== state.session.id) {
    return;
  }
  const turn = getOrCreateTurn(review.turnId);
  turn.changeReviews.set(review.id, review);

  // Drop the streaming progress stack once the final review arrives.
  if (!review.provisional) {
    turn.root.querySelector(`[data-review-id="${review.turnId}-progress"]`)?.remove();
    turn.changeReviews.delete(`${review.turnId}-progress`);
  }

  let stack = turn.root.querySelector<HTMLDivElement>(`[data-review-id="${review.id}"]`);
  if (!stack) {
    stack = el('div', `change-preview-stack${review.provisional ? ' provisional' : ''}`) as HTMLDivElement;
    stack.dataset.reviewId = review.id;
    stack.dataset.turnId = review.turnId;
    if (turn.markdownEl) {
      turn.root.insertBefore(stack, turn.markdownEl);
    } else {
      turn.root.appendChild(stack);
    }
  } else {
    stack.classList.toggle('provisional', Boolean(review.provisional));
  }
  stack.replaceChildren();

  // Only pending files stay visible — Keep/Undo clear them from the tally and this preview.
  const visibleFiles = review.files.filter((file) => file.status === 'pending');
  if (!visibleFiles.length && !review.provisional) {
    stack.remove();
    turn.changeReviews.delete(review.id);
    renderSessionChangeBar();
    return;
  }

  if (review.provisional) {
    stack.appendChild(
      el(
        'div',
        'change-preview-live',
        `Updating ${visibleFiles.length || review.files.length} file${
          (visibleFiles.length || review.files.length) === 1 ? '' : 's'
        }…`,
      ),
    );
  } else {
    stack.appendChild(
      el(
        'div',
        'change-preview-summary',
        `${visibleFiles.length} file${visibleFiles.length === 1 ? '' : 's'} changed`,
      ),
    );
  }

  for (const file of visibleFiles) {
    const card = el('div', 'change-preview-card');
    const header = el('button', 'change-preview-header') as HTMLButtonElement;
    header.type = 'button';
    header.title = review.provisional ? file.path : 'Review changes';
    header.addEventListener('click', () => {
      if (review.provisional) {
        post({ type: 'openFile', path: file.path });
        return;
      }
      post({ type: 'reviewAgentFile', reviewId: review.id, fileId: file.id });
    });
    const icon = el('span', 'change-file-icon', fileTypeGlyph(file.label));
    const name = el('span', 'change-file-name', file.label);
    name.title = file.path;
    const stats = el('span', 'change-file-stats');
    if (typeof file.additions === 'number' && file.additions > 0) {
      stats.appendChild(el('span', 'change-add', `+${file.additions}`));
    }
    if (typeof file.deletions === 'number' && file.deletions > 0) {
      stats.appendChild(el('span', 'change-del', `-${file.deletions}`));
    }
    if (!stats.childNodes.length) {
      stats.appendChild(el('span', 'change-kind', file.kind));
    }
    header.append(icon, name, stats);
    card.appendChild(header);
    if (file.previewLines?.length) {
      appendDiffPreviewLines(card, file.previewLines);
    }
    stack.appendChild(card);
  }
  renderSessionChangeBar();
  scrollFeed();
}

function renderChangeReview(review: AgentChangeReview): void {
  renderChangePreviewStack(review);
}

function ensureTaskList(turn: TurnState): HTMLDetailsElement {
  if (!turn.taskList) {
    const details = el('details', 'task-list') as HTMLDetailsElement;
    const summary = el('summary', undefined, 'Steps');
    const list = el('ol', 'task-steps');
    details.append(summary, list);
    turn.root.appendChild(details);
    turn.taskList = details;
  }
  return turn.taskList;
}

function addTaskStep(
  turn: TurnState,
  id: string,
  title: string,
  meta?: {
    kind?: string;
    filePath?: string;
    detail?: string;
    command?: string;
    card?: HTMLElement;
  },
): void {
  if (turn.steps.has(id)) {
    return;
  }
  const list = ensureTaskList(turn).querySelector('.task-steps')!;
  const item = el('li', 'task-step working') as HTMLLIElement;
  item.tabIndex = 0;
  item.title = 'Show what this step did';
  item.append(el('span', 'task-step-status', '◌'), el('span', 'task-step-title', title));
  const detailHost = el('div', 'task-step-detail');
  detailHost.hidden = true;
  item.appendChild(detailHost);
  list.appendChild(item);

  const step = {
    item,
    status: 'working' as const,
    title,
    kind: meta?.kind,
    filePath: meta?.filePath,
    detail: meta?.detail,
    command: meta?.command,
    card: meta?.card,
  };
  turn.steps.set(id, step);

  const paintDetail = (): void => {
    detailHost.replaceChildren();
    const lines: string[] = [];
    if (step.detail) {
      lines.push(step.detail);
    }
    if (step.summary && step.summary !== step.detail && step.summary !== step.title) {
      lines.push(step.summary);
    }
    if (step.filePath && !lines.some((line) => line.includes(step.filePath!))) {
      lines.push(step.filePath);
    }
    if (!lines.length && !step.command) {
      detailHost.appendChild(el('p', undefined, 'No extra detail for this step.'));
      return;
    }
    for (const line of lines) {
      detailHost.appendChild(el('p', undefined, line));
    }
    if (step.command) {
      const pre = el('pre', 'task-step-command', step.command);
      detailHost.appendChild(pre);
    }
  };

  const toggleDetail = (): void => {
    paintDetail();
    detailHost.hidden = !detailHost.hidden;
    item.classList.toggle('open', !detailHost.hidden);
    step.card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const cardDetail = step.card?.querySelector<HTMLElement>('.tool-card-detail');
    if (cardDetail && !detailHost.hidden) {
      cardDetail.hidden = false;
    }
  };
  item.addEventListener('click', (event) => {
    event.preventDefault();
    toggleDetail();
  });
  item.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggleDetail();
    }
  });

  const summary = turn.taskList?.querySelector('summary');
  if (summary) {
    summary.textContent = `Steps · ${turn.steps.size}`;
  }
  if (turn.markdownEl && turn.taskList) {
    turn.root.appendChild(turn.taskList);
  }
}

function finishTaskStep(
  turn: TurnState | undefined,
  id: string,
  status: 'success' | 'error',
  summary?: string,
  filePath?: string,
): void {
  const step = turn?.steps.get(id);
  if (!step) {
    return;
  }
  step.status = status;
  if (summary) {
    step.summary = summary;
  }
  if (filePath) {
    step.filePath = filePath;
  }
  step.item.classList.remove('working');
  step.item.classList.add(status);
  const marker = step.item.querySelector('.task-step-status');
  if (marker) {
    marker.textContent = status === 'success' ? '✓' : '×';
  }
  const cardDetail = step.card?.querySelector<HTMLElement>('.tool-card-detail');
  if (cardDetail && (step.summary || step.detail || step.command)) {
    cardDetail.replaceChildren();
    if (step.detail) {
      cardDetail.appendChild(el('p', undefined, step.detail));
    }
    if (step.summary && step.summary !== step.detail) {
      cardDetail.appendChild(el('p', undefined, step.summary.slice(0, 500)));
    }
    if (step.command) {
      cardDetail.appendChild(el('pre', 'task-step-command', step.command));
    }
  }
}

function handleHostMessage(msg: ExtensionToWebviewMessage): void {
  switch (msg.type) {
    case 'initState':
      state.workspaceRoot = msg.workspaceRoot;
      state.extraWorkspaces = msg.extraWorkspaces;
      state.activeFile = msg.activeFile;
      state.model = msg.model;
      state.models = msg.models ?? [];
      state.thinkingEffort = msg.thinkingEffort;
      state.appMode = msg.appMode;
      state.permissionProfile = msg.permissionProfile;
      state.sandboxTerminal = msg.sandboxTerminal;
      state.sharedBrowser = msg.sharedBrowser;
      state.gitlabUrl = msg.gitlabUrl ?? '';
      state.cloudMode = msg.cloudMode;
      state.surface = msg.surface ?? (msg.cloudMode ? 'cosmos' : 'local');
      if (msg.cosmos) {
        state.cosmos = {
          ...msg.cosmos,
          vfsPath: msg.cosmos.vfsPath ?? '',
          vfsEntries: msg.cosmos.vfsEntries ?? [],
          vfsStatus: msg.cosmos.vfsStatus ?? '',
        };
      }
      state.enableToolSearch = msg.enableToolSearch;
      state.mcpServers = msg.mcpServers;
      state.cosmosBaseUrl = msg.cosmosBaseUrl;
      state.clientReady = msg.clientReady;
      state.statusMessage = msg.statusMessage ?? '';
      state.auth = msg.auth;
      state.contextUsage = msg.contextUsage;
      state.session = msg.session;
      if (msg.usage) {
        state.usage = {
          ...msg.usage,
          byModel: msg.usage.byModel ?? [],
          totalEstimatedUsd: msg.usage.totalEstimatedUsd ?? null,
          usdPerCredit: msg.usage.usdPerCredit ?? null,
        };
      }
      if (msg.sessions) {
        state.sessions = msg.sessions;
      }
      state.agentChanges = (msg.agentChanges ?? []).filter(
        (review) => !review.sessionId || review.sessionId === msg.session.id,
      );
      state.backgroundTasks = msg.backgroundTasks ?? [];
      state.autoSettings = msg.autoSettings ?? { ...DEFAULT_AUTO_SETTINGS };
      state.secrets = msg.secrets ?? [];
      state.ideConnections = msg.ideConnections ?? [];
      if (state.surface === 'local' && msg.session?.id && shouldShowLocalTab(msg.session.id)) {
        ensureLocalTab(msg.session.id);
      }
      syncControlsFromState();
      renderStatus();
      renderChips();
      updateBadge();
      renderFeedGate();
      renderControlsMenu();
      updateContextMeter();
      renderHistoryMenu();
      renderSessionTabs();
      renderBackgroundTasks();
      if (state.auth.phase === 'ok') {
        for (const review of state.agentChanges) {
          if (review.files.some((file) => file.status === 'pending')) {
            renderChangeReview(review);
          }
        }
      }
      renderSessionChangeBar();
      renderQueue();
      break;

    case 'authUpdated':
      state.auth = msg.auth;
      state.statusMessage = msg.auth.message;
      renderStatus();
      renderFeedGate();
      break;

    case 'modelsUpdated':
      state.models = msg.models;
      state.model = msg.model;
      syncControlsFromState();
      break;

    case 'backgroundTasksUpdated':
      state.backgroundTasks = msg.tasks;
      renderBackgroundTasks();
      break;

    case 'contextUsage':
      state.contextUsage = msg.usage;
      updateContextMeter();
      if (state.settingsOpen) {
        renderStatus();
      }
      break;

    case 'usageUpdated':
      state.usage = {
        ...msg.usage,
        byModel: msg.usage.byModel ?? [],
        totalEstimatedUsd: msg.usage.totalEstimatedUsd ?? null,
        usdPerCredit: msg.usage.usdPerCredit ?? null,
      };
      if (state.settingsOpen) {
        renderStatus();
      }
      break;

    case 'sessionsUpdated':
      state.sessions = msg.sessions;
      // Drop tabs for deleted sessions; keep ones that earned a real title from a typed prompt.
      state.openLocalTabs = state.openLocalTabs.filter(
        (tab) =>
          msg.sessions.some((session) => session.id === tab.id) ||
          shouldShowLocalTab(tab.id, tab.title),
      );
      // Promote the live chat into the tab bar once it has a saved/derived title.
      if (
        state.surface === 'local' &&
        state.session.id &&
        shouldShowLocalTab(state.session.id)
      ) {
        const saved = msg.sessions.find((session) => session.id === state.session.id);
        ensureLocalTab(state.session.id, saved?.title);
      }
      syncOpenTabTitles();
      persistOpenTabs();
      renderSessionTabs();
      // Avoid remounting the history chrome mid multi-select (focus/scroll loss).
      if (state.historyOpen && !state.historySelectMode) {
        renderHistoryMenu();
      }
      break;

    case 'sessionHistory':
      if (msg.sessionId && msg.sessionId !== state.session.id) {
        break;
      }
      state.needsSessionResync = false;
      showSessionHistory(msg.messages);
      break;

    case 'sessionSwitchFailed':
      if (msg.sessionId && msg.sessionId !== state.session.id) {
        break;
      }
      state.needsSessionResync = true;
      resetComposerBusyState();
      clearFeed(true);
      if (msg.message) {
        const feed = ensureFeedClearEmpty();
        appendDismissibleBanner(feed, 'notice-banner', msg.message);
      }
      renderSessionTabs();
      break;

    case 'promptRejected':
      // Host bailed before turnStart (Cosmos bind/model/auth) — never leave streaming stuck.
      state.escalationHold = false;
      setStreaming(false);
      renderQueue();
      setComposerEnabled(state.auth.phase === 'ok');
      if (msg.message) {
        const feed = ensureFeedClearEmpty();
        appendDismissibleBanner(feed, 'error-banner', msg.message);
        scrollFeed();
      }
      break;

    case 'cosmosUpdated':
      state.cosmos = {
        ...msg.cosmos,
        vfsPath: msg.cosmos.vfsPath ?? '',
        vfsEntries: msg.cosmos.vfsEntries ?? [],
        vfsStatus: msg.cosmos.vfsStatus ?? '',
      };
      // Avoid wiping Select-mode mid multi-select (same as local sessionsUpdated).
      if (state.historyOpen && !state.historySelectMode) {
        renderHistoryMenu();
      }
      if (state.controlsOpen) {
        renderControlsMenu();
      }
      if (app.dataset.surface === 'control') {
        renderControl();
      }
      break;

    case 'userEcho': {
      if (!document.getElementById('feed')) {
        break;
      }
      const feed = ensureFeedClearEmpty();
      const user = el('div', 'msg-user');
      user.appendChild(document.createTextNode(msg.text));
      feed.appendChild(user);
      setStreaming(true);
      scrollFeed();
      break;
    }

    case 'showStatusCard':
      if (app.dataset.surface !== 'status') {
        break;
      }
      state.statusCardOpen = true;
      renderStatusCard();
      break;

    case 'notice':
      state.cosmos = { ...state.cosmos, status: msg.message };
      if (app.dataset.surface !== 'control') {
        const feed = ensureFeedClearEmpty();
        appendDismissibleBanner(feed, 'notice-banner', msg.message);
        scrollFeed();
      }
      break;

    case 'sessionUpdated':
      state.session = msg.session;
      if (state.surface === 'local') {
        if (shouldShowLocalTab(msg.session.id)) {
          ensureLocalTab(msg.session.id);
        }
        renderSessionTabs();
      }
      // Keep last known context meter; host will push contextUsage when available.
      updateContextMeter();
      state.agentChanges = state.agentChanges.filter(
        (review) => !review.sessionId || review.sessionId === msg.session.id,
      );
      renderSessionChangeBar();
      break;

    case 'sessionAgentChanges':
      if (msg.sessionId !== state.session.id) {
        break;
      }
      state.agentChanges = msg.reviews;
      renderSessionChangeBar();
      break;

    case 'activeFileChanged':
      state.activeFile = msg.activeFile;
      // Keep mute/include choice; do not force-attach on every editor focus change.
      renderChips();
      break;

    case 'workspacesUpdated':
      state.workspaceRoot = msg.workspaceRoot;
      state.extraWorkspaces = msg.extraWorkspaces;
      updateBadge();
      break;

    case 'attachmentAdded':
      {
        const existing = state.attachments.find(
          (a) => a.path === msg.attachment.path && a.type === msg.attachment.type,
        );
        if (existing) {
          existing.pinned = existing.pinned || msg.attachment.pinned;
          if (msg.attachment.remotePath) {
            existing.remotePath = msg.attachment.remotePath;
          }
        } else {
          state.attachments.push(msg.attachment);
        }
      }
      renderChips();
      break;

    case 'mcpUpdated':
      state.mcpServers = msg.mcpServers;
      renderStatus();
      break;

    case 'clientStatus':
      state.clientReady = msg.ready;
      state.statusMessage = msg.message ?? '';
      if (msg.ready) {
        document.querySelector('.error-banner[data-acp-start="1"]')?.remove();
      }
      renderStatus();
      updateBadge();
      break;

    case 'turnStart': {
      state.escalationHold = false;
      setStreaming(true);
      const turn = getOrCreateTurn(msg.turnId);
      turn.modelMeta = {
        modelLabel: msg.modelLabel,
        provider: msg.provider,
        routeReason: msg.routeReason,
        effort: msg.effort,
        autoMode: msg.autoMode,
      };
      renderTurnModelMeta(turn);
      break;
    }

    case 'autoEscalationHold':
      state.escalationHold = true;
      setStreaming(true);
      break;

    case 'autoEscalationReleased':
      state.escalationHold = false;
      setStreaming(false);
      drainQueue();
      break;

    case 'autoEscalationBanner':
      state.escalationHold = true;
      setStreaming(true);
      appendAutoBanner(
        msg.kind,
        msg.kind === 'effort_up'
          ? `[Effort Up] ${msg.fromModel} (${msg.fromEffort ?? '?'} → ${msg.toEffort ?? '?'}) · ${msg.reason}`
          : `[Model Up] ${msg.fromModel} → ${msg.toModel}${msg.toEffort ? ` (${msg.toEffort})` : ''} · ${msg.reason}`,
      );
      break;

    case 'autoEscalationConfirm':
      state.escalationHold = true;
      setStreaming(true);
      appendEscalationConfirm(msg);
      break;

    case 'autoSettingsUpdated':
      state.autoSettings = msg.settings;
      if (app.dataset.surface === 'control') {
        renderControl();
      }
      break;

    case 'agentChangesReady':
      if (msg.review.sessionId && msg.review.sessionId !== state.session.id) {
        break;
      }
      state.agentChanges = [
        msg.review,
        ...state.agentChanges.filter((review) => review.id !== msg.review.id && !review.provisional),
      ].slice(0, 12);
      renderChangeReview(msg.review);
      renderSessionChangeBar();
      setComposerEnabled(state.auth.phase === 'ok');
      renderQueue();
      break;

    case 'agentChangeProgress':
      if (msg.review.sessionId && msg.review.sessionId !== state.session.id) {
        break;
      }
      state.agentChanges = [
        msg.review,
        ...state.agentChanges.filter((review) => review.id !== msg.review.id),
      ];
      renderChangePreviewStack(msg.review);
      break;

    case 'agentChangeStatus': {
      const review = state.agentChanges.find((item) => item.id === msg.reviewId);
      const file = review?.files.find((item) => item.id === msg.fileId);
      if (review && file) {
        file.status = msg.status;
        // Drop fully resolved reviews from the session tally so Keep clears the bar.
        if (review.files.every((item) => item.status !== 'pending')) {
          state.agentChanges = state.agentChanges.filter((item) => item.id !== review.id);
          document.querySelector(`[data-review-id="${review.id}"]`)?.remove();
        } else {
          renderChangeReview(review);
        }
      }
      renderSessionChangeBar();
      setComposerEnabled(state.auth.phase === 'ok');
      if (!pendingSessionFiles().length) {
        drainQueue();
      }
      renderQueue();
      break;
    }

    case 'thoughtChunk': {
      const turn = getOrCreateTurn(msg.turnId);
      ensureThinking(turn);
      turn.thought += msg.text;
      if (turn.thinkingBody) {
        turn.thinkingBody.textContent = turn.thought;
      }
      scrollFeed();
      break;
    }

    case 'textChunk': {
      const turn = getOrCreateTurn(msg.turnId);
      if (turn.thinkingDetails?.open && turn.thought) {
        // leave open while streaming; collapse at end
      }
      turn.text += msg.text;
      ensureMarkdown(turn).innerHTML = renderMarkdown(turn.text);
      scrollFeed();
      break;
    }

    case 'toolCallStart': {
      const turn = getOrCreateTurn(msg.turnId);
      if (turn.tools.has(msg.toolCallId)) {
        break;
      }
      const card = el('div', 'tool-card');
      const status = el('span', 'status spin');
      const title = el('span', 'title', msg.title);
      card.append(status, title);
      if (msg.filePath) {
        const link = el('button', 'file-link', basename(msg.filePath)) as HTMLButtonElement;
        link.type = 'button';
        link.title = msg.filePath;
        link.addEventListener('click', () => post({ type: 'openFile', path: msg.filePath! }));
        card.appendChild(link);
      }
      const detail = el('div', 'tool-card-detail');
      detail.hidden = true;
      if (msg.detail) {
        detail.appendChild(el('p', undefined, msg.detail));
      }
      if (msg.command) {
        const block = el('div', 'code-block tool-command-block');
        const header = el('div', 'code-block-header');
        header.appendChild(el('span', 'lang', 'bash'));
        const copyBtn = el('button', undefined, 'Copy') as HTMLButtonElement;
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(msg.command!);
            copyBtn.textContent = 'Copied';
            setTimeout(() => {
              copyBtn.textContent = 'Copy';
            }, 1200);
          } catch {
            copyBtn.textContent = 'Failed';
          }
        });
        header.appendChild(copyBtn);
        const pre = el('pre');
        const code = el('code', 'language-bash', msg.command);
        pre.appendChild(code);
        block.append(header, pre);
        detail.appendChild(block);
        detail.hidden = false;
      }
      card.appendChild(detail);
      // Insert tools before markdown if present
      if (turn.markdownEl) {
        turn.root.insertBefore(card, turn.markdownEl);
      } else {
        turn.root.appendChild(card);
      }
      turn.tools.set(msg.toolCallId, card);
      addTaskStep(turn, msg.toolCallId, msg.title, {
        kind: msg.kind,
        filePath: msg.filePath,
        detail: msg.detail,
        command: msg.command,
        card,
      });
      scrollFeed();
      break;
    }

    case 'toolCallEnd': {
      const turn = state.turns.get(msg.turnId);
      const card = turn?.tools.get(msg.toolCallId);
      if (!card) {
        break;
      }
      finishTaskStep(turn, msg.toolCallId, msg.status, msg.summary, msg.filePath);
      const status = card.querySelector('.status');
      if (status) {
        status.classList.remove('spin');
        status.classList.add(msg.status === 'success' ? 'ok' : 'err');
        status.textContent = msg.status === 'success' ? '✓' : '✕';
      }
      if (msg.filePath && !card.querySelector('.file-link')) {
        const link = el('button', 'file-link', basename(msg.filePath)) as HTMLButtonElement;
        link.type = 'button';
        link.title = msg.filePath;
        link.addEventListener('click', () => post({ type: 'openFile', path: msg.filePath! }));
        card.appendChild(link);
      }
      break;
    }

    case 'permissionRequest': {
      const feed = ensureFeedClearEmpty();
      const card = el('div', 'permission-card');
      card.setAttribute('role', 'group');
      card.setAttribute('aria-label', `${msg.title} approval request`);
      card.append(el('div', 'permission-icon', '!'), el('div', 'permission-copy'));
      const copy = card.querySelector('.permission-copy')!;
      const detailLooksRaw = /^\s*[{\[]/.test(msg.detail.trim());
      copy.append(
        el('strong', undefined, msg.title),
        detailLooksRaw
          ? el('pre', 'permission-detail', msg.detail)
          : el('p', 'permission-detail plain', msg.detail),
      );
      const allowOnce = msg.options.find((option) => option.kind === 'allow_once');
      const allowAlways = msg.options.find((option) => option.kind === 'allow_always');
      const rejectOnce = msg.options.find((option) => option.kind === 'reject_once');
      const rejectAlways = msg.options.find((option) => option.kind === 'reject_always');
      const allowOption = allowOnce ?? allowAlways;
      const rejectOption = rejectOnce ?? rejectAlways;

      const respond = (approved: boolean, scope: 'once' | 'session' | 'workspace', optionId?: string) => {
        post({
          type: 'permissionResponse',
          requestId: msg.requestId,
          optionId,
          approved,
          scope,
          toolKey: msg.toolKey,
        });
        card.remove();
      };

      const buttons = el('div', 'permission-actions');
      if (allowOption) {
        const approveGroup = el('div', 'approve-split');
        const approve = el('button', 'primary-btn small', 'Approve') as HTMLButtonElement;
        approve.type = 'button';
        approve.title = 'Approve this request once';
        approve.addEventListener('click', () => respond(true, 'once', allowOption.optionId));
        const menuBtn = el('button', 'primary-btn small approve-caret', '▾') as HTMLButtonElement;
        menuBtn.type = 'button';
        menuBtn.title = 'Approve similar…';
        menuBtn.setAttribute('aria-haspopup', 'menu');
        menuBtn.setAttribute('aria-expanded', 'false');
        const menu = el('div', 'approve-menu');
        menu.hidden = true;
        const scopes: Array<{ scope: 'once' | 'session' | 'workspace'; label: string }> = [
          { scope: 'once', label: 'Approve once' },
          { scope: 'session', label: 'Approve similar this session' },
          { scope: 'workspace', label: 'Approve similar this workspace' },
        ];
        for (const item of scopes) {
          const choice = el('button', 'approve-menu-item', item.label) as HTMLButtonElement;
          choice.type = 'button';
          choice.addEventListener('click', () => {
            const optionId =
              item.scope === 'once'
                ? allowOption.optionId
                : (allowAlways ?? allowOption).optionId;
            respond(true, item.scope, optionId);
          });
          menu.appendChild(choice);
        }
        menuBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          const open = menu.hidden;
          menu.hidden = !open;
          menuBtn.setAttribute('aria-expanded', String(open));
          if (open) {
            window.setTimeout(() => {
              const onDoc = (click: MouseEvent) => {
                if (!approveGroup.contains(click.target as Node)) {
                  menu.hidden = true;
                  menuBtn.setAttribute('aria-expanded', 'false');
                  document.removeEventListener('mousedown', onDoc);
                }
              };
              document.addEventListener('mousedown', onDoc);
            }, 0);
          }
        });
        approveGroup.append(approve, menuBtn, menu);
        buttons.appendChild(approveGroup);
      }
      if (rejectOption) {
        const reject = el('button', 'secondary-btn small', 'Reject') as HTMLButtonElement;
        reject.type = 'button';
        reject.addEventListener('click', () => respond(false, 'once', rejectOption.optionId));
        buttons.appendChild(reject);
      }
      // Fall back to raw ACP options when neither allow nor reject is present.
      if (!allowOption && !rejectOption) {
        for (const option of msg.options) {
          const button = el(
            'button',
            option.kind.startsWith('allow') ? 'primary-btn small' : 'secondary-btn small',
            option.name,
          ) as HTMLButtonElement;
          button.type = 'button';
          button.addEventListener('click', () =>
            respond(option.kind.startsWith('allow'), 'once', option.optionId),
          );
          buttons.appendChild(button);
        }
      }
      copy.appendChild(buttons);
      feed.appendChild(card);
      scrollFeed();
      break;
    }

    case 'secretRequest': {
      const feed = ensureFeedClearEmpty();
      const card = el('div', 'secret-card');
      card.setAttribute('role', 'group');
      card.setAttribute('aria-label', msg.title);
      card.append(el('div', 'secret-icon', '⚿'), el('div', 'secret-copy'));
      const copy = card.querySelector('.secret-copy')!;
      copy.append(el('strong', undefined, msg.title));
      if (msg.detail) {
        copy.append(el('p', 'secret-detail', msg.detail));
      }

      let selectedConnectionId = '';
      const fieldInputs = new Map<string, HTMLInputElement>();

      if (msg.connections?.length) {
        const connectionHost = el('div', 'secret-connections');
        connectionHost.append(el('div', 'secret-label', 'IDE connections'));
        const list = el('div', 'secret-connection-list');
        const selectConnection = (id: string, button: HTMLButtonElement) => {
          selectedConnectionId = id;
          for (const child of Array.from(list.children)) {
            child.classList.remove('selected');
          }
          button.classList.add('selected');
          const profile = msg.connections?.find((entry) => entry.id === id);
          for (const field of msg.fields) {
            const input = fieldInputs.get(field.name);
            if (!input || field.kind === 'password' || field.kind === 'token') {
              continue;
            }
            if (!profile) {
              continue;
            }
            if (field.kind === 'host' && profile.host) {
              input.value = profile.host;
            } else if (field.kind === 'port' && profile.port) {
              input.value = profile.port;
            } else if (field.kind === 'database' && profile.database) {
              input.value = profile.database;
            } else if (field.kind === 'username' && profile.username) {
              input.value = profile.username;
            }
          }
        };
        const other = el('button', 'secret-connection selected', 'Other / enter manually') as HTMLButtonElement;
        other.type = 'button';
        other.addEventListener('click', () => selectConnection('', other));
        list.appendChild(other);
        for (const profile of msg.connections) {
          const button = el(
            'button',
            'secret-connection',
            [
              profile.label,
              [profile.host, profile.port].filter(Boolean).join(':'),
              profile.database,
              profile.username,
            ]
              .filter(Boolean)
              .join(' · '),
          ) as HTMLButtonElement;
          button.type = 'button';
          button.title = `${profile.source}: ${profile.host}`;
          button.addEventListener('click', () => selectConnection(profile.id, button));
          list.appendChild(button);
        }
        connectionHost.appendChild(list);
        copy.appendChild(connectionHost);
      }

      const form = el('div', 'secret-form');
      if (msg.mode === 'collect') {
        const keyRow = el('label', 'secret-field');
        keyRow.append(el('span', undefined, 'Key'));
        const keyInput = document.createElement('input');
        keyInput.type = 'text';
        keyInput.placeholder = 'postgres/prod';
        keyInput.value = msg.keyHint ?? '';
        keyInput.autocomplete = 'off';
        keyRow.appendChild(keyInput);
        form.appendChild(keyRow);
        fieldInputs.set('__key__', keyInput);
      }

      for (const field of msg.fields) {
        const row = el('label', 'secret-field');
        row.append(el('span', undefined, field.label + (field.required === false ? ' (optional)' : '')));
        const input = document.createElement('input');
        input.type =
          field.kind === 'password' || field.kind === 'token' ? 'password' : 'text';
        input.placeholder = field.label;
        input.value = field.value ?? '';
        input.autocomplete =
          field.kind === 'password' || field.kind === 'token' ? 'new-password' : 'off';
        input.spellcheck = false;
        row.appendChild(input);
        form.appendChild(row);
        fieldInputs.set(field.name, input);
      }
      copy.appendChild(form);

      const actions = el('div', 'secret-actions');
      const cancel = el('button', 'secondary-btn small', 'Cancel') as HTMLButtonElement;
      cancel.type = 'button';
      cancel.addEventListener('click', () => {
        post({ type: 'secretResponse', requestId: msg.requestId, cancelled: true });
        card.remove();
      });
      const save = el(
        'button',
        'primary-btn small',
        msg.mode === 'update' ? 'Update & continue' : 'Store & continue',
      ) as HTMLButtonElement;
      save.type = 'button';
      save.addEventListener('click', () => {
        const payload: Record<string, string> = {};
        for (const field of msg.fields) {
          const input = fieldInputs.get(field.name);
          const value = input?.value.trim() ?? '';
          if (field.required !== false && !value && !selectedConnectionId) {
            input?.focus();
            return;
          }
          if (
            field.required !== false &&
            !value &&
            selectedConnectionId &&
            (field.kind === 'password' || field.kind === 'token' || field.kind === 'username')
          ) {
            // Still require password / username when using a connection profile.
            if (field.kind === 'password' || field.kind === 'token') {
              input?.focus();
              return;
            }
            const profile = msg.connections?.find((entry) => entry.id === selectedConnectionId);
            if (field.kind === 'username' && !profile?.username) {
              input?.focus();
              return;
            }
          }
          if (value) {
            payload[field.name] = value;
          }
        }
        const keyInput = fieldInputs.get('__key__');
        post({
          type: 'secretResponse',
          requestId: msg.requestId,
          values: payload,
          connectionId: selectedConnectionId || undefined,
          key: keyInput?.value.trim() || msg.keyHint,
          label: keyInput?.value.trim() || msg.keyHint,
        });
        // Clear inputs so values do not linger in the DOM.
        for (const input of fieldInputs.values()) {
          input.value = '';
        }
        card.remove();
      });
      actions.append(cancel, save);
      copy.appendChild(actions);
      feed.appendChild(card);
      scrollFeed();
      const firstEmpty = msg.fields
        .map((field) => fieldInputs.get(field.name))
        .find((input) => input && !input.value);
      (firstEmpty ?? fieldInputs.get('__key__'))?.focus();
      break;
    }

    case 'secretsUpdated':
      state.secrets = msg.secrets;
      state.ideConnections = msg.ideConnections;
      break;

    case 'secretRevealed':
      state.revealedSecrets[`${msg.id}:${msg.field}`] = msg.value;
      break;

    case 'turnEnd': {
      const turn = state.turns.get(msg.turnId);
      if (turn?.thinkingDetails) {
        turn.thinkingDetails.open = false;
        const summary = turn.thinkingDetails.querySelector('summary');
        if (summary) {
          summary.textContent = 'Thought';
        }
      }
      if (turn) {
        turn.modelMeta = {
          modelLabel: msg.modelLabel,
          provider: msg.provider,
          routeReason: msg.routeReason,
          effort: msg.effort ?? turn.modelMeta?.effort,
          autoMode: msg.autoMode ?? turn.modelMeta?.autoMode,
          creditDelta: turn.modelMeta?.creditDelta,
          sessionCredits: turn.modelMeta?.sessionCredits,
          unit: turn.modelMeta?.unit,
        };
        renderTurnModelMeta(turn);
        if (turn.modelMeta.autoMode === 'auto:efficient' || turn.modelMeta.autoMode === 'auto' || turn.modelMeta.autoMode === 'auto:max') {
          ensureRetryButton(turn);
        }
      }
      if (state.escalationHold) {
        setStreaming(true);
      } else {
        setStreaming(false);
        drainQueue();
      }
      scrollFeed();
      break;
    }

    case 'turnUsageUpdated': {
      const turn = state.turns.get(msg.turnId);
      if (turn?.modelMeta) {
        turn.modelMeta.creditDelta = msg.creditDelta;
        turn.modelMeta.sessionCredits = msg.sessionCredits;
        turn.modelMeta.unit = msg.unit;
        renderTurnModelMeta(turn);
      }
      break;
    }

    case 'error': {
      if (!msg.message) {
        break;
      }
      const feed = ensureFeedClearEmpty();
      // Keep a single sticky banner for repeated ACP/start failures instead of stacking.
      const isAcpStartFailure = /Failed to start Auggie|ACP connection closed/i.test(msg.message);
      if (isAcpStartFailure) {
        let banner = feed.querySelector<HTMLDivElement>('.error-banner[data-acp-start="1"]');
        if (!banner) {
          banner = appendDismissibleBanner(feed, 'error-banner', msg.message, { acpStart: '1' });
        } else {
          setDismissibleBannerText(banner, msg.message);
        }
      } else {
        appendDismissibleBanner(feed, 'error-banner', msg.message);
      }
      if (!state.escalationHold) {
        setStreaming(false);
      }
      scrollFeed();
      break;
    }

  }
  if (app.dataset.surface === 'control') {
    if (CONTROL_STATE_MESSAGES.has(msg.type)) {
      const scroll = document.getElementById('control-scroll');
      const active = document.activeElement;
      const editing = Boolean(
        scroll &&
          active instanceof HTMLElement &&
          scroll.contains(active) &&
          (active instanceof HTMLInputElement ||
            active instanceof HTMLSelectElement ||
            active instanceof HTMLTextAreaElement ||
            active.isContentEditable),
      );
      if (!editing || CONTROL_FORCE_REMOUNT.has(msg.type)) {
        renderControl();
      }
    }
  } else if (app.dataset.surface === 'status') {
    if (!isStreamEvent(msg.type)) {
      state.statusCardOpen = true;
      renderStatusCard();
    }
  } else if (!isStreamEvent(msg.type)) {
    renderSurfaceChrome();
  }
}

function syncControlsFromState(): void {
  const effort = document.getElementById('effort') as HTMLSelectElement | null;
  if (effort) {
    effort.value = state.thinkingEffort;
  }
  renderControlsMenu();
  renderExpertSelect();
  renderModelMenu();
  updateContextMeter();
}

function updateBadge(): void {
  const label = document.querySelector('.workspace-badge .label');
  const count = document.querySelector('.workspace-badge .count');
  const dot = document.querySelector('.workspace-badge .dot');
  if (label) {
    label.textContent = workspaceLabel();
  }
  if (count) {
    count.textContent = state.extraWorkspaces.length ? `+${state.extraWorkspaces.length}` : '';
  }
  if (dot) {
    dot.classList.toggle('ready', state.clientReady && !state.streaming);
    dot.classList.toggle('busy', state.streaming);
  }
}

function closeSessionMenu(): void {
  document.getElementById('session-menu')?.classList.remove('open');
}

function addSessionMenuItem(
  menu: HTMLElement,
  label: string,
  onClick: () => void,
  options?: { danger?: boolean },
): void {
  const item = el(
    'button',
    `session-menu-item${options?.danger ? ' danger' : ''}`,
    label,
  ) as HTMLButtonElement;
  item.type = 'button';
  item.addEventListener('click', () => {
    closeSessionMenu();
    onClick();
  });
  menu.appendChild(item);
}

function openSessionMenu(event: MouseEvent, kind: 'local' | 'cosmos', id: string): void {
  event.preventDefault();
  event.stopPropagation();
  const menu = document.getElementById('session-menu');
  if (!menu) {
    return;
  }
  menu.innerHTML = '';
  const agent = kind === 'cosmos' ? state.cosmos.agents.find((item) => item.id === id) : undefined;

  addSessionMenuItem(menu, 'Open', () => {
    state.historyOpen = false;
    renderHistoryMenu();
    if (kind === 'local') {
      const saved = state.sessions.find((session) => session.id === id);
      activateLocalTab(id, saved?.title || 'Chat');
      return;
    }
    clearFeed(false);
    post({ type: 'openCosmosSession', agentId: id });
  });

  if (kind === 'local') {
    addSessionMenuItem(menu, 'Rename', () => {
      // Host shows the rename input — webview prompt/confirm is unsupported.
      post({ type: 'renameSession', sessionId: id, title: '' });
    });
    addSessionMenuItem(menu, 'Duplicate', () => {
      state.historyOpen = false;
      renderHistoryMenu();
      clearFeed(false);
      post({ type: 'duplicateSession', sessionId: id });
    });
    addSessionMenuItem(menu, 'Copy transcript', () => {
      post({ type: 'copySessionTranscript', sessionId: id });
    });
    addSessionMenuItem(menu, 'Export transcript…', () => {
      post({ type: 'exportSessionTranscript', sessionId: id });
    });
    addSessionMenuItem(menu, 'Push to Cosmos', () => {
      state.historyOpen = false;
      renderHistoryMenu();
      post({ type: 'pushChatToCosmos', sessionId: id });
    });
    menu.appendChild(el('div', 'session-menu-separator'));
    addSessionMenuItem(
      menu,
      'Delete',
      () => {
        const isCurrent = id === state.session.id;
        if (isCurrent) {
          clearFeed(false);
        }
        state.selectedLocalIds.delete(id);
        // Host confirms with a native modal — webview confirm is unsupported.
        post({ type: 'deleteSession', sessionId: id });
      },
      { danger: true },
    );
  } else {
    addSessionMenuItem(menu, 'Rename', () => {
      post({ type: 'renameCosmosSession', agentId: id, name: '' });
    });
    addSessionMenuItem(menu, agent?.pinned ? 'Unpin' : 'Pin', () => {
      post({
        type: agent?.pinned ? 'unpinCosmosSession' : 'pinCosmosSession',
        agentId: id,
      });
    });
    addSessionMenuItem(menu, agent?.archived ? 'Unarchive' : 'Archive', () => {
      post({
        type: agent?.archived ? 'unarchiveCosmosSession' : 'archiveCosmosSession',
        agentId: id,
      });
    });
    addSessionMenuItem(menu, 'Bring to local', () => {
      state.historyOpen = false;
      renderHistoryMenu();
      post({ type: 'bringChatToLocal', agentId: id });
    });
    menu.appendChild(el('div', 'session-menu-separator'));
    addSessionMenuItem(
      menu,
      'Delete',
      () => {
        state.selectedCosmosIds.delete(id);
        post({ type: 'deleteCosmosSession', agentId: id });
      },
      { danger: true },
    );
  }

  menu.classList.add('open');
  const menuWidth = 196;
  const menuHeight = kind === 'local' ? 268 : 220;
  menu.style.left = `${Math.min(event.clientX, window.innerWidth - menuWidth)}px`;
  menu.style.top = `${Math.min(event.clientY, window.innerHeight - menuHeight)}px`;
}

function relativeTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return '';
  }
  const delta = Date.now() - ms;
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (delta < 45_000) {
    return 'Just now';
  }
  if (delta < hour) {
    const mins = Math.max(1, Math.round(delta / minute));
    return `${mins}m ago`;
  }
  if (delta < day) {
    const hours = Math.max(1, Math.round(delta / hour));
    return `${hours}h ago`;
  }
  if (delta < 7 * day) {
    const days = Math.max(1, Math.round(delta / day));
    return `${days}d ago`;
  }
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function shortWorkspaceLabel(location: string): string {
  const trimmed = location.trim();
  if (!trimmed || trimmed === 'No file location') {
    return 'No folder';
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}

function createSessionLocationGroup(
  container: HTMLElement,
  location: string,
  count: number,
  open = false,
  options?: { flat?: boolean },
): HTMLElement {
  if (options?.flat) {
    const items = el('div', 'session-location-items flat');
    container.appendChild(items);
    return items;
  }
  const details = el('details', 'session-location-group') as HTMLDetailsElement;
  details.open = open;
  const summary = el('summary', 'session-location-summary');
  summary.title = location;
  summary.append(
    el('span', 'session-location-name', shortWorkspaceLabel(location)),
    el('span', 'session-location-count', String(count)),
  );
  const items = el('div', 'session-location-items');
  details.append(summary, items);
  container.appendChild(details);
  return items;
}

function sessionMatchesHistoryFilter(
  session: (typeof state.sessions)[number],
  filter: string,
): boolean {
  const needle = filter.trim().toLowerCase();
  if (!needle) {
    return true;
  }
  const haystack = [
    session.title,
    session.workspace,
    session.lastModelLabel,
    session.lastEffort,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

function appendLocalSessionGroups(container: HTMLElement, deletable = false): void {
  if (!state.sessions.length) {
    container.appendChild(el('div', 'usage-note', 'Chats show up here after you send the first message.'));
    return;
  }
  const filtered = state.sessions.filter((session) =>
    sessionMatchesHistoryFilter(session, state.historyFilter),
  );
  if (!filtered.length) {
    container.appendChild(el('div', 'usage-note', 'No chats match that search.'));
    return;
  }
  const groups = new Map<string, typeof state.sessions>();
  for (const session of filtered) {
    const location = session.workspace?.trim() || 'No file location';
    const group = groups.get(location) ?? [];
    group.push(session);
    groups.set(location, group);
  }
  const currentWorkspace = normalizeWorkspaceLocation(state.workspaceRoot ?? '');
  const orderedGroups = [...groups.entries()].sort(([left], [right]) => {
    const leftCurrent = currentWorkspace && normalizeWorkspaceLocation(left) === currentWorkspace;
    const rightCurrent = currentWorkspace && normalizeWorkspaceLocation(right) === currentWorkspace;
    if (leftCurrent !== rightCurrent) {
      return leftCurrent ? -1 : 1;
    }
    return 0;
  });
  const flatten = orderedGroups.length <= 1;
  for (const [location, sessions] of orderedGroups) {
    const isCurrentWorkspace = Boolean(
      currentWorkspace && normalizeWorkspaceLocation(location) === currentWorkspace,
    );
    const items = createSessionLocationGroup(container, location, sessions.length, isCurrentWorkspace || flatten, {
      flat: flatten,
    });
    for (const session of sessions) {
      const button = el(
        'button',
        `history-item${session.id === state.session.id ? ' selected' : ''}${
          state.selectedLocalIds.has(session.id) ? ' checked' : ''
        }`,
      );
      button.type = 'button';
      const when = session.updatedAt ? relativeTime(session.updatedAt) : '';
      const meta = el('small', 'history-item-meta');
      if (when) {
        meta.appendChild(el('span', 'history-time', when));
      }
      const routeParts = [session.lastModelLabel].filter(Boolean);
      if (routeParts.length) {
        if (when) {
          meta.appendChild(document.createTextNode(' · '));
        }
        meta.appendChild(el('span', 'history-route-badge', routeParts.join(' · ')));
      }
      const title = (session.title || 'Chat').trim() || 'Chat';
      button.title = session.updatedAt
        ? `${title}\n${new Date(session.updatedAt).toLocaleString()}`
        : title;
      button.append(el('strong', undefined, title), meta);
      button.addEventListener('click', () => {
        if (state.historySelectMode) {
          if (state.selectedLocalIds.has(session.id)) {
            state.selectedLocalIds.delete(session.id);
          } else {
            state.selectedLocalIds.add(session.id);
          }
          renderHistoryMenu();
          return;
        }
        state.historyOpen = false;
        renderHistoryMenu();
        activateLocalTab(session.id, title);
      });
      button.addEventListener('contextmenu', (event) => openSessionMenu(event, 'local', session.id));
      const row = el('div', 'session-row');
      if (state.historySelectMode) {
        const check = el('input', 'history-check') as HTMLInputElement;
        check.type = 'checkbox';
        check.checked = state.selectedLocalIds.has(session.id);
        check.setAttribute('aria-label', `Select ${title}`);
        check.addEventListener('click', (event) => event.stopPropagation());
        check.addEventListener('change', () => {
          if (check.checked) {
            state.selectedLocalIds.add(session.id);
          } else {
            state.selectedLocalIds.delete(session.id);
          }
          renderHistoryMenu();
        });
        row.appendChild(check);
      }
      row.appendChild(button);
      if (deletable && !state.historySelectMode) {
        const remove = el('button', 'text-button', 'Delete') as HTMLButtonElement;
        remove.type = 'button';
        remove.addEventListener('click', () => {
          const isCurrent = session.id === state.session.id;
          if (isCurrent) {
            clearFeed(false);
          }
          post({ type: 'deleteSession', sessionId: session.id });
        });
        row.appendChild(remove);
      }
      items.appendChild(row);
    }
  }
}

function normalizeWorkspaceLocation(location: string): string {
  return location.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function cosmosAgentMatchesFilter(
  agent: (typeof state.cosmos.agents)[number],
  filter: string,
): boolean {
  const needle = filter.trim().toLowerCase();
  if (!needle) {
    return true;
  }
  const haystack = [agent.name, agent.location, agent.pinned ? 'pinned' : '', agent.archived ? 'archived' : '']
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

function visibleCosmosAgents(): typeof state.cosmos.agents {
  return state.cosmos.agents.filter((agent) => {
    if (!state.cosmosShowArchived && agent.archived) {
      return false;
    }
    return cosmosAgentMatchesFilter(agent, state.cosmosHistoryFilter);
  });
}

function appendCosmosSessionGroups(container: HTMLElement): void {
  if (!state.cosmos.agents.length) {
    container.appendChild(el('div', 'usage-note', 'No Cosmos chats found. Refresh Cosmos to load your sessions.'));
    return;
  }
  const filtered = visibleCosmosAgents();
  if (!filtered.length) {
    container.appendChild(
      el(
        'div',
        'usage-note',
        state.cosmosShowArchived
          ? 'No Cosmos chats match that search.'
          : 'No active Cosmos chats match. Turn on Show archived if you need older ones.',
      ),
    );
    return;
  }
  const groups = new Map<string, typeof state.cosmos.agents>();
  for (const agent of filtered) {
    const location = agent.archived
      ? 'Archived'
      : agent.pinned
        ? 'Pinned'
        : agent.location?.trim() || 'No file location';
    const group = groups.get(location) ?? [];
    group.push(agent);
    groups.set(location, group);
  }
  const orderedGroups = [...groups.entries()].sort(([left], [right]) => {
    const rank = (name: string) => (name === 'Pinned' ? 0 : name === 'Archived' ? 2 : 1);
    const diff = rank(left) - rank(right);
    return diff !== 0 ? diff : left.localeCompare(right);
  });
  for (const [location, agents] of orderedGroups) {
    const items = createSessionLocationGroup(
      container,
      location,
      agents.length,
      location === 'Pinned' || location !== 'Archived',
    );
    for (const agent of agents) {
      const button = el(
        'button',
        `history-item${agent.id === state.cosmos.agentId ? ' selected' : ''}${
          state.selectedCosmosIds.has(agent.id) ? ' checked' : ''
        }${agent.archived ? ' archived' : ''}${agent.pinned ? ' pinned-session' : ''}`,
      );
      button.type = 'button';
      const updated =
        agent.updatedAt && Number.isFinite(Date.parse(agent.updatedAt))
          ? relativeTime(agent.updatedAt)
          : agent.updatedAt || 'Cosmos';
      const meta = el('small', 'history-item-meta');
      const badges: string[] = [];
      if (agent.pinned) {
        badges.push('Pinned');
      }
      if (agent.archived) {
        badges.push('Archived');
      }
      meta.appendChild(el('span', 'history-time', updated));
      if (badges.length) {
        meta.appendChild(document.createTextNode(' · '));
        meta.appendChild(el('span', 'history-route-badge', badges.join(' · ')));
      }
      button.append(el('strong', undefined, agent.name || 'Cosmos chat'), meta);
      button.addEventListener('click', () => {
        if (state.historySelectMode) {
          if (state.selectedCosmosIds.has(agent.id)) {
            state.selectedCosmosIds.delete(agent.id);
          } else {
            state.selectedCosmosIds.add(agent.id);
          }
          renderHistoryMenu();
          return;
        }
        state.historyOpen = false;
        renderHistoryMenu();
        clearFeed(false);
        post({ type: 'openCosmosSession', agentId: agent.id });
      });
      button.addEventListener('contextmenu', (event) => openSessionMenu(event, 'cosmos', agent.id));
      if (state.historySelectMode) {
        const row = el('div', 'session-row');
        const check = el('input', 'history-check') as HTMLInputElement;
        check.type = 'checkbox';
        check.checked = state.selectedCosmosIds.has(agent.id);
        check.setAttribute('aria-label', `Select ${agent.name || 'Cosmos chat'}`);
        check.addEventListener('click', (event) => event.stopPropagation());
        check.addEventListener('change', () => {
          if (check.checked) {
            state.selectedCosmosIds.add(agent.id);
          } else {
            state.selectedCosmosIds.delete(agent.id);
          }
          renderHistoryMenu();
        });
        row.append(check, button);
        items.appendChild(row);
      } else {
        items.appendChild(button);
      }
    }
  }
}

function appendHistorySelectBar(popover: HTMLElement, kind: 'local' | 'cosmos'): void {
  const bar = el('div', 'history-select-bar history-header');
  bar.appendChild(el('div', 'history-heading', kind === 'local' ? 'Chats' : 'Cosmos'));
  const actions = el('div', 'history-header-actions');
  const toggle = el(
    'button',
    `text-button${state.historySelectMode ? ' selected' : ''}`,
    state.historySelectMode ? 'Done' : 'Select',
  ) as HTMLButtonElement;
  toggle.type = 'button';
  toggle.setAttribute('aria-pressed', state.historySelectMode ? 'true' : 'false');
  toggle.addEventListener('click', () => {
    state.historySelectMode = !state.historySelectMode;
    if (!state.historySelectMode) {
      state.selectedLocalIds.clear();
      state.selectedCosmosIds.clear();
    }
    renderHistoryMenu();
  });
  actions.appendChild(toggle);

  if (state.historySelectMode) {
    const selectAll = el('button', 'text-button', 'All') as HTMLButtonElement;
    selectAll.type = 'button';
    selectAll.addEventListener('click', () => {
      if (kind === 'local') {
        for (const session of state.sessions) {
          if (sessionMatchesHistoryFilter(session, state.historyFilter)) {
            state.selectedLocalIds.add(session.id);
          }
        }
      } else {
        for (const agent of visibleCosmosAgents()) {
          state.selectedCosmosIds.add(agent.id);
        }
      }
      renderHistoryMenu();
    });
    actions.appendChild(selectAll);

    const selectedCount =
      kind === 'local' ? state.selectedLocalIds.size : state.selectedCosmosIds.size;
    const remove = el(
      'button',
      'text-button danger',
      selectedCount ? `Delete ${selectedCount}` : 'Delete',
    ) as HTMLButtonElement;
    remove.type = 'button';
    remove.disabled = selectedCount === 0;
    remove.addEventListener('click', () => {
      if (kind === 'local') {
        const ids = [...state.selectedLocalIds];
        if (!ids.length) {
          return;
        }
        if (ids.includes(state.session.id)) {
          clearFeed(false);
        }
        state.selectedLocalIds.clear();
        state.historySelectMode = false;
        post({ type: 'deleteSessions', sessionIds: ids });
        renderHistoryMenu();
        return;
      }
      const ids = [...state.selectedCosmosIds];
      if (!ids.length) {
        return;
      }
      state.selectedCosmosIds.clear();
      state.historySelectMode = false;
      post({ type: 'deleteCosmosSessions', agentIds: ids });
      renderHistoryMenu();
    });
    actions.appendChild(remove);
  }
  bar.appendChild(actions);
  popover.appendChild(bar);
}

function renderHistoryMenu(): void {
  const popover = document.getElementById('history-popover');
  if (!popover) {
    return;
  }
  popover.classList.toggle('open', state.historyOpen);
  popover.innerHTML = '';
  if (!state.historyOpen) {
    state.historySelectMode = false;
    state.selectedLocalIds.clear();
    state.selectedCosmosIds.clear();
    return;
  }
  if (state.surface === 'cosmos') {
    appendHistorySelectBar(popover, 'cosmos');
    const search = el('input', 'history-search') as HTMLInputElement;
    search.type = 'search';
    search.placeholder = 'Search Cosmos chats';
    search.value = state.cosmosHistoryFilter;
    search.setAttribute('aria-label', 'Search Cosmos chats');
    const tools = el('div', 'history-select-bar');
    const archivedToggle = el(
      'button',
      `text-button${state.cosmosShowArchived ? ' selected' : ''}`,
      state.cosmosShowArchived ? 'Hide archived' : 'Show archived',
    ) as HTMLButtonElement;
    archivedToggle.type = 'button';
    archivedToggle.addEventListener('click', () => {
      state.cosmosShowArchived = !state.cosmosShowArchived;
      renderHistoryMenu();
    });
    tools.appendChild(archivedToggle);
    const kicker = el('div', 'usage-kicker');
    const list = el('div', 'history-list');
    const refreshCosmosList = () => {
      const visible = visibleCosmosAgents().length;
      const archivedHidden = state.cosmos.agents.filter((agent) => agent.archived).length;
      kicker.textContent = state.cosmosHistoryFilter.trim() || (!state.cosmosShowArchived && archivedHidden)
        ? `Cosmos · ${visible} shown · ${state.cosmos.agents.length} total`
        : `Cosmos · ${state.cosmos.agents.length}`;
      list.innerHTML = '';
      appendCosmosSessionGroups(list);
    };
    search.addEventListener('input', () => {
      state.cosmosHistoryFilter = search.value;
      refreshCosmosList();
    });
    popover.append(
      search,
      tools,
      kicker,
      list,
      el('div', 'history-tip', 'Right-click for pin, archive, or delete'),
    );
    refreshCosmosList();
  } else {
    appendHistorySelectBar(popover, 'local');
    const search = el('input', 'history-search') as HTMLInputElement;
    search.type = 'search';
    search.placeholder = 'Search';
    search.value = state.historyFilter;
    search.setAttribute('aria-label', 'Search chats');
    const kicker = el('div', 'usage-kicker');
    const list = el('div', 'history-list');
    const tip = el('div', 'history-tip', 'Open adds a tab · Right-click for more');
    const refreshLocalList = () => {
      const matchCount = state.sessions.filter((session) =>
        sessionMatchesHistoryFilter(session, state.historyFilter),
      ).length;
      kicker.textContent = state.historyFilter.trim()
        ? `${matchCount} of ${state.sessions.length}`
        : state.sessions.length
          ? `${state.sessions.length} saved`
          : 'No saved chats yet';
      list.innerHTML = '';
      appendLocalSessionGroups(list);
    };
    search.addEventListener('input', () => {
      state.historyFilter = search.value;
      refreshLocalList();
    });
    popover.append(search, kicker, list, tip);
    refreshLocalList();
  }
}

function renderBackgroundTasks(): void {
  const actions = document.querySelector<HTMLElement>('.header-actions');
  const button = document.getElementById('background-tasks-button') as HTMLButtonElement | null;
  if (!actions || !button) return;

  const running = state.backgroundTasks.filter((task) => task.state === 'starting' || task.state === 'running').length;
  button.textContent = running ? `◌ ${running}` : '◌';
  button.title = running ? `${running} background task${running === 1 ? '' : 's'} running` : 'Background tasks';
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-expanded', state.backgroundTaskMenuOpen ? 'true' : 'false');

  document.getElementById('background-task-menu')?.remove();
  if (!state.backgroundTaskMenuOpen) return;

  const menu = el('div', 'background-task-menu');
  menu.id = 'background-task-menu';
  const titleRow = el('div', 'background-task-menu-header');
  titleRow.appendChild(el('div', 'background-task-menu-title', 'Background tasks'));
  const close = el('button', 'background-task-close', '×') as HTMLButtonElement;
  close.type = 'button';
  close.title = 'Close';
  close.setAttribute('aria-label', 'Close background tasks');
  close.addEventListener('click', (event) => {
    event.stopPropagation();
    state.backgroundTaskMenuOpen = false;
    renderBackgroundTasks();
  });
  titleRow.appendChild(close);
  menu.appendChild(titleRow);
  if (!state.backgroundTasks.length) {
    menu.appendChild(el('div', 'background-task-empty', 'No background tasks yet.'));
  }
  for (const task of [...state.backgroundTasks].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const row = el('div', 'background-task-row');
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.addEventListener('click', () => post({ type: 'openBackgroundSubtask', taskId: task.id }));
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        post({ type: 'openBackgroundSubtask', taskId: task.id });
      }
    });
    const copy = el('span', 'background-task-copy');
    copy.append(
      el('strong', undefined, task.title),
      el('small', undefined, `${task.stage || task.state} · ${task.modelLabel}`),
    );
    row.appendChild(copy);
    if (task.state === 'starting' || task.state === 'running') {
      const stop = el('button', 'background-task-stop', 'Stop') as HTMLButtonElement;
      stop.type = 'button';
      stop.addEventListener('click', (event) => {
        event.stopPropagation();
        post({ type: 'cancelBackgroundSubtask', taskId: task.id });
      });
      row.appendChild(stop);
    }
    menu.appendChild(row);
  }
  actions.appendChild(menu);
}

function showSessionSwitching(): void {
  const feed = document.getElementById('feed');
  if (!feed) {
    return;
  }
  state.turns.clear();
  feed.replaceChildren(el('div', 'session-switching', 'Opening chat…'));
}

function showSessionHistory(messages: Array<{ role: 'user' | 'assistant'; text: string }>): void {
  const feed = document.getElementById('feed');
  if (!feed) {
    return;
  }
  state.turns.clear();
  if (!messages.length) {
    clearFeed(true);
    renderSessionChangeBar();
    return;
  }

  // Batch DOM writes; defer expensive markdown for older assistant turns.
  const frag = document.createDocumentFragment();
  const pendingMarkdown: Array<{ el: HTMLElement; text: string }> = [];
  const markdownBudget = 8;
  const richAssistant = new Set<number>();
  let remaining = markdownBudget;
  for (let index = messages.length - 1; index >= 0 && remaining > 0; index -= 1) {
    if (messages[index].role === 'assistant') {
      richAssistant.add(index);
      remaining -= 1;
    }
  }

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === 'user') {
      const user = el('div', 'msg-user');
      user.appendChild(document.createTextNode(message.text));
      frag.appendChild(user);
      continue;
    }
    const turn = el('div', 'turn');
    const markdown = el('div', 'markdown');
    if (richAssistant.has(index)) {
      pendingMarkdown.push({ el: markdown, text: message.text });
      markdown.textContent = message.text.slice(0, 4000);
    } else {
      markdown.textContent = message.text;
      markdown.classList.add('plain');
    }
    turn.appendChild(markdown);
    frag.appendChild(turn);
  }

  feed.replaceChildren(frag);
  feed.scrollTop = feed.scrollHeight;

  // Upgrade recent assistant turns to full markdown after first paint.
  if (pendingMarkdown.length) {
    window.requestAnimationFrame(() => {
      for (const item of pendingMarkdown) {
        if (!item.el.isConnected) {
          continue;
        }
        item.el.innerHTML = renderMarkdown(item.text);
        item.el.classList.remove('plain');
      }
      feed.scrollTop = feed.scrollHeight;
    });
  }
}

function scrollFeed(): void {
  const feed = document.getElementById('feed');
  if (feed) {
    feed.scrollTop = feed.scrollHeight;
  }
}

window.addEventListener('message', (event: MessageEvent<ExtensionToWebviewMessage>) => {
  handleHostMessage(event.data);
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') {
    return;
  }
  if (state.controlsOpen) {
    state.controlsOpen = false;
    renderControlsMenu();
  }
  if (state.settingsOpen) {
    state.settingsOpen = false;
    renderStatus();
  }
  if (state.backgroundTaskMenuOpen) {
    state.backgroundTaskMenuOpen = false;
    renderBackgroundTasks();
  }
});

document.addEventListener('pointerdown', (event) => {
  const target = event.target as Node;
  const menu = document.getElementById('controls-popover');
  const button = document.getElementById('mode-button');
  if (
    state.controlsOpen &&
    menu &&
    button &&
    !menu.contains(target) &&
    !button.contains(target)
  ) {
    state.controlsOpen = false;
    renderControlsMenu();
  }
});

function isStreamEvent(type: string): boolean {
  return (
    type === 'thoughtChunk' ||
    type === 'textChunk' ||
    type === 'toolCallStart' ||
    type === 'toolCallUpdate' ||
    type === 'toolCallEnd' ||
    type === 'turnStart' ||
    type === 'turnEnd'
  );
}

function baseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

/** Native optgroup labels often paint white-on-white in Electron; use a disabled row instead. */
function appendSelectGroupLabel(select: HTMLSelectElement, label: string): void {
  const header = document.createElement('option');
  header.disabled = true;
  header.value = '';
  header.textContent = `— ${label} —`;
  header.className = 'select-group-label';
  select.appendChild(header);
}

function appendSelect(
  options: Array<{ id: string; label: string }>,
  selected: string,
  emptyLabel: string,
  onChange: (id: string) => void,
): HTMLSelectElement {
  const select = document.createElement('select');
  select.className = 'settings-select';
  const empty = document.createElement('option');
  empty.value = '';
  empty.textContent = emptyLabel;
  select.appendChild(empty);
  for (const option of options) {
    const item = document.createElement('option');
    item.value = option.id;
    item.textContent = option.label;
    select.appendChild(item);
  }
  select.value = options.some((option) => option.id === selected) ? selected : '';
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

function syncSelectOptions(
  select: HTMLSelectElement,
  options: Array<{ id: string; label: string }>,
  selected: string,
  emptyLabel: string,
): void {
  const signature = JSON.stringify(options);
  if (select.dataset.optionsSignature !== signature) {
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = emptyLabel;
    select.replaceChildren(empty);
    for (const option of options) {
      const item = document.createElement('option');
      item.value = option.id;
      item.textContent = option.label;
      select.appendChild(item);
    }
    select.dataset.optionsSignature = signature;
  }
  select.value = options.some((option) => option.id === selected) ? selected : '';
}

function selectWithNew(
  select: HTMLSelectElement,
  title: string,
  message: 'createCosmosEnvironment' | 'createCosmosProject',
): HTMLElement {
  const wrap = el('div', 'cosmos-create');
  const add = el('button', 'cosmos-new', '+') as HTMLButtonElement;
  add.type = 'button';
  add.title = title;
  add.setAttribute('aria-label', title);
  add.addEventListener('click', () => post({ type: message }));
  wrap.append(select, add);
  return wrap;
}

function cosmosField(label: string, control: HTMLElement): HTMLElement {
  const row = el('label', 'cosmos-field');
  row.append(el('span', 'cosmos-label', label), control);
  return row;
}

function appendCosmosOptions(parent: HTMLElement): void {
  const privacy = document.createElement('input');
  privacy.type = 'checkbox';
  privacy.checked = state.cosmos.privateSession;
  privacy.title = 'Prefer personal environments. Off includes shared team environments.';
  privacy.addEventListener('change', () => {
    state.cosmos = { ...state.cosmos, privateSession: privacy.checked };
    post({ type: 'setCosmosPrivate', enabled: privacy.checked });
  });
  parent.appendChild(cosmosField('Private', privacy));
  parent.appendChild(
    cosmosField(
      'Location',
      selectWithNew(
        appendSelect(
          (state.cosmos.projects ?? []).map((project) => ({ id: project.id, label: project.name })),
          state.cosmos.projectId ?? '',
          'Select location',
          (projectId) => post({ type: 'setCosmosProject', projectId }),
        ),
        'Create a Cosmos file location',
        'createCosmosProject',
      ),
    ),
  );
  parent.appendChild(
    cosmosField(
      'Environment',
      selectWithNew(
        appendSelect(
          state.cosmos.environments.map((environment) => ({
            id: environment.id,
            label: environment.name,
          })),
          state.cosmos.environmentId,
          'Select environment',
          (environmentId) => post({ type: 'setCosmosEnvironment', environmentId }),
        ),
        'Create a Cosmos environment',
        'createCosmosEnvironment',
      ),
    ),
  );
  parent.appendChild(
    cosmosField(
      'Expert',
      appendSelect(
        state.cosmos.experts.map((expert) => ({ id: expert.id, label: expert.name })),
        state.cosmos.expertId,
        state.cosmos.experts.length ? 'Account default' : 'No experts yet',
        (expertId) => post({ type: 'setCosmosExpert', expertId }),
      ),
    ),
  );
  if (state.cosmos.status) {
    parent.appendChild(el('div', 'cosmos-hint', state.cosmos.status));
  }
}

function renderCosmosTarget(): void {
  const row = document.getElementById('cosmos-target');
  if (!row) {
    return;
  }
  const open = state.surface === 'cosmos';
  row.classList.toggle('open', open);
  row.inert = !open;
  if (!open) {
    return;
  }
  const expert = document.getElementById('expert-select');
  if (row.dataset.initialized !== 'v4') {
    const keepExpert = expert instanceof HTMLSelectElement ? expert : null;
    row.replaceChildren();
    if (keepExpert) {
      row.appendChild(keepExpert);
    }
    const envSelect = appendSelect([], '', 'Environment', (environmentId) => {
      state.cosmos = { ...state.cosmos, environmentId };
      post({ type: 'setCosmosEnvironment', environmentId });
    });
    envSelect.classList.add('meta-select');
    row.appendChild(
      selectWithNew(envSelect, 'New environment', 'createCosmosEnvironment'),
    );
    const locSelect = appendSelect([], '', 'Location', (projectId) => {
      state.cosmos = { ...state.cosmos, projectId };
      post({ type: 'setCosmosProject', projectId });
    });
    locSelect.classList.add('meta-select');
    row.appendChild(
      selectWithNew(locSelect, 'New location', 'createCosmosProject'),
    );
    row.dataset.initialized = 'v4';
  }

  const selects = row.querySelectorAll<HTMLSelectElement>('.meta-select, .settings-select');
  const env = [...selects].find((item) => item.id !== 'expert-select');
  const loc = [...selects].filter((item) => item.id !== 'expert-select')[1];
  if (env) {
    syncSelectOptions(
      env,
      state.cosmos.environments.map((environment) => ({ id: environment.id, label: environment.name })),
      state.cosmos.environmentId,
      'Environment',
    );
  }
  if (loc) {
    syncSelectOptions(
      loc,
      (state.cosmos.projects ?? []).map((project) => ({ id: project.id, label: project.name })),
      state.cosmos.projectId ?? '',
      'Location',
    );
  }
  renderComposerPrivateToggle();
  renderExpertSelect();
}

function renderComposerPrivateToggle(): void {
  const toggle = document.getElementById('composer-private') as HTMLLabelElement | null;
  const input = toggle?.querySelector('input');
  if (!toggle || !(input instanceof HTMLInputElement)) {
    return;
  }
  const onCosmos = state.surface === 'cosmos';
  toggle.hidden = !onCosmos;
  input.checked = state.cosmos.privateSession;
}

function lastSnippet(): string {
  const users = document.querySelectorAll('.msg-user');
  const last = users[users.length - 1]?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  if (!last) {
    return 'No message in this chat yet.';
  }
  return last.length > 160 ? `${last.slice(0, 157)}…` : last;
}

function renderStatusCard(): void {
  const card = document.getElementById('status-card');
  if (!card) {
    return;
  }
  card.classList.toggle('open', state.statusCardOpen);
  card.innerHTML = '';
  if (!state.statusCardOpen) {
    return;
  }
  const where = state.surface === 'cosmos' ? 'Cosmos' : 'Local';
  card.append(
    el('div', 'usage-kicker', `Auggie · ${where}`),
    el('div', 'usage-title', 'Usage'),
  );
  const figure = el('div', 'usage-figure');
  figure.append(
    el('strong', undefined, `${Math.round(state.contextUsage.percent)}%`),
    el('span', undefined, 'context'),
  );
  card.append(figure, makeProgressBar(state.contextUsage.percent));
  const chatRow = el('div', 'usage-row');
  chatRow.append(
    el('span', undefined, 'This chat'),
    el('span', undefined, formatCredits(state.usage.sessionCredits, state.usage.sessionUnit)),
  );
  const allRow = el('div', 'usage-row');
  allRow.append(
    el('span', undefined, 'Total tracked'),
    el('span', undefined, formatCredits(state.usage.overallCredits, state.usage.overallUnit)),
  );
  card.append(chatRow, allRow);
  if (state.usage.totalEstimatedUsd != null) {
    const spendRow = el('div', 'usage-row');
    spendRow.append(
      el('span', undefined, 'Estimated spend'),
      el('span', undefined, formatUsd(state.usage.totalEstimatedUsd)),
    );
    card.appendChild(spendRow);
  }
  card.appendChild(el('div', 'usage-note', lastSnippet()));
  const action = el(
    'button',
    'choice-chip selected',
    state.surface === 'cosmos' ? 'Bring to local' : 'Push to Cosmos',
  ) as HTMLButtonElement;
  action.type = 'button';
  action.addEventListener('click', () => {
    state.statusCardOpen = false;
    renderStatusCard();
    if (state.surface === 'cosmos') {
      post({ type: 'bringChatToLocal', agentId: state.cosmos.agentId || undefined });
      return;
    }
    post({ type: 'pushChatToCosmos' });
  });
  card.appendChild(action);
}

function renderSurfaceChrome(): void {
  const switcher = document.getElementById('surface-switch');
  if (switcher) {
    if (switcher.dataset.initialized !== 'true') {
      for (const item of [
        { id: 'local' as const, label: 'Local' },
        { id: 'cosmos' as const, label: 'Cosmos' },
      ]) {
        const button = el('button', 'surface-option', item.label) as HTMLButtonElement;
        button.type = 'button';
        button.dataset.surface = item.id;
        button.addEventListener('click', () => requestSurfaceChange(item.id));
        switcher.appendChild(button);
      }
      switcher.dataset.initialized = 'true';
    }
    for (const button of switcher.querySelectorAll<HTMLButtonElement>('.surface-option')) {
      const selected = button.dataset.surface === state.surface;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
      button.disabled = state.surfaceTransitioning;
    }
  }

  // Chat uses the bottom composer targets only — no duplicate top Cosmos bar.
  renderCosmosTarget();
  renderExpertSelect();
  renderComposerPrivateToggle();
  renderControlsMenu();
  setCosmosComposerVisible(true);
  renderModelMenu();
  renderSessionTabs();
  const prompt = document.getElementById('prompt') as HTMLTextAreaElement | null;
  if (prompt && !pendingSessionFiles().length) {
    prompt.placeholder =
      state.surface === 'cosmos'
        ? 'Message this Cosmos session…'
        : 'Ask Auggie anything…';
  }
  renderSessionChangeBar();
}

function requestSurfaceChange(surface: 'local' | 'cosmos', sessionId?: string): void {
  if (surface === state.surface || state.surfaceTransitioning) {
    return;
  }
  state.surfaceTransitioning = true;
  app.classList.add('surface-changing');
  state.surface = surface;
  state.controlsOpen = false;
  state.needsSessionResync = true;
  // Don't carry the previous surface's transcript or busy flags into the other pane.
  clearFeed(true);
  state.agentChanges = [];
  resetComposerBusyState();
  renderSessionChangeBar();
  renderSurfaceChrome();
  renderChips();
  renderHistoryMenu();
  if (app.dataset.surface === 'control') {
    renderControl();
  }
  post({
    type: 'setSurface',
    surface,
    ...(sessionId?.trim() ? { sessionId: sessionId.trim() } : {}),
  });
  renderFeedGate();
  window.setTimeout(() => {
    state.surfaceTransitioning = false;
    app.classList.remove('surface-changing');
    renderSurfaceChrome();
    renderFeedGate();
  }, 180);
}

function controlCard(title: string): HTMLDetailsElement {
  const card = document.createElement('details');
  card.className = 'control-card';
  card.open = state.expandedControlCards.has(title);
  card.addEventListener('toggle', () => {
    if (card.open) {
      state.expandedControlCards.add(title);
    } else {
      state.expandedControlCards.delete(title);
    }
  });
  const summary = document.createElement('summary');
  summary.className = 'control-card-title';
  summary.textContent = title;
  const body = document.createElement('div');
  body.className = 'control-card-body';
  card.append(summary, body);
  const appendChild = card.appendChild.bind(card);
  card.appendChild = <T extends Node>(node: T): T => {
    if ((node as Node) === summary || (node as Node) === body) {
      return appendChild(node);
    }
    return body.appendChild(node);
  };
  card.append = (...nodes: Array<Node | string>) => {
    body.append(...nodes);
  };
  return card;
}

function mountStatus(): void {
  app.innerHTML = '';
  const host = el('div', 'usage-popover status-dock');
  host.id = 'status-card';
  app.appendChild(host);
  state.statusCardOpen = true;
  renderStatusCard();
  post({ type: 'ready' });
}

function captureControlFocus(scroll: HTMLElement): string | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !scroll.contains(active)) {
    return null;
  }
  if (active.id) {
    return `#${active.id}`;
  }
  const label = active.closest('label')?.querySelector('.settings-label')?.textContent?.trim();
  if (label) {
    return `label:${label}:${active.tagName}`;
  }
  const card = active.closest('.control-card')?.querySelector('summary, h2, .control-card-title')?.textContent?.trim();
  if (card && (active instanceof HTMLButtonElement || active instanceof HTMLSelectElement)) {
    return `card:${card}:${active.tagName}:${active.textContent?.trim().slice(0, 40) ?? ''}`;
  }
  return null;
}

function restoreControlFocus(scroll: HTMLElement, key: string | null): void {
  if (!key) {
    return;
  }
  if (key.startsWith('#')) {
    scroll.querySelector<HTMLElement>(key)?.focus();
    return;
  }
  if (key.startsWith('label:')) {
    const [, label, tag] = key.split(':');
    for (const field of scroll.querySelectorAll('label.settings-field')) {
      const title = field.querySelector('.settings-label')?.textContent?.trim();
      if (title !== label) {
        continue;
      }
      const target = field.querySelector(tag.toLowerCase());
      if (target instanceof HTMLElement) {
        target.focus();
        return;
      }
    }
  }
}

function renderControl(): void {
  const scroll = document.getElementById('control-scroll');
  if (!scroll) {
    return;
  }
  const top = scroll.scrollTop;
  const focusKey = captureControlFocus(scroll);
  scroll.innerHTML = '';

  const hero = el('div', 'control-hero');
  hero.append(el('h1', undefined, 'Settings'));
  const openLarge = el('button', 'control-link', 'Open full screen') as HTMLButtonElement;
  openLarge.type = 'button';
  openLarge.addEventListener('click', () => post({ type: 'openControlPanel' }));
  hero.appendChild(openLarge);
  scroll.appendChild(hero);

  const surfaceCard = controlCard('Surface');
  const switcher = el('div', 'surface-switch');
  switcher.id = 'surface-switch';
  surfaceCard.appendChild(switcher);
  if (state.surface === 'cosmos') {
    const cosmosHost = el('div', 'cosmos-bar open');
    appendCosmosOptions(cosmosHost);
    surfaceCard.appendChild(cosmosHost);
  } else {
    surfaceCard.appendChild(
      el('div', 'control-note', 'Mode and permissions apply on Local.'),
    );
  }
  scroll.appendChild(surfaceCard);
  renderSurfaceChrome();

  if (state.surface === 'local') {
    const modeCard = controlCard('Agent mode');
    const modes = el('div', 'choice-scroll wrap');
    (Object.keys(MODE_DETAILS) as AppMode[]).forEach((modeId) => {
      const mode = MODE_DETAILS[modeId];
      const button = el(
        'button',
        `choice-chip${state.appMode === modeId ? ' selected' : ''}`,
        `${mode.icon} ${mode.label}`,
      );
      button.type = 'button';
      button.title = mode.description;
      button.addEventListener('click', () => post({ type: 'setAppMode', mode: modeId }));
      modes.appendChild(button);
    });
    modeCard.appendChild(modes);
    scroll.appendChild(modeCard);

    const permissionCard = controlCard('Permissions');
    const permissions = el('div', 'choice-scroll wrap');
    (Object.keys(PERMISSION_DETAILS) as PermissionProfile[]).forEach((profileId) => {
      const profile = PERMISSION_DETAILS[profileId];
      const button = el(
        'button',
        `choice-chip${state.permissionProfile === profileId ? ' selected' : ''}`,
        profile.label,
      );
      button.type = 'button';
      button.title = profile.description;
      button.addEventListener('click', () => post({ type: 'setPermissionProfile', profile: profileId }));
      permissions.appendChild(button);
    });
    permissionCard.appendChild(permissions);
    scroll.appendChild(permissionCard);
  }

  const toggleCard = controlCard('Behavior');
  const toggles: Array<[string, boolean, (enabled: boolean) => void]> = [
    ['Sandbox terminal', state.sandboxTerminal, (enabled) => post({ type: 'setSandboxTerminal', enabled })],
    ['Shared browser', state.sharedBrowser, (enabled) => post({ type: 'setSharedBrowser', enabled })],
    ['Tool search', state.enableToolSearch, (enabled) => post({ type: 'setEnableToolSearch', enabled })],
  ];
  for (const [label, checked, onChange] of toggles) {
    const row = el('label', 'control-toggle');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.addEventListener('change', () => onChange(input.checked));
    row.append(el('span', undefined, label), input);
    toggleCard.appendChild(row);
  }
  scroll.appendChild(toggleCard);

  const secretsCard = controlCard('Secrets');
  secretsCard.appendChild(
    el(
      'p',
      'control-note',
      'Stored as key pairs in VS Code Secret Storage. Passwords stay hidden until you unveil them.',
    ),
  );

  const addForm = el('div', 'secret-panel-add');
  const addKey = document.createElement('input');
  addKey.type = 'text';
  addKey.placeholder = 'Key (e.g. postgres/prod)';
  addKey.autocomplete = 'off';
  const addLabel = document.createElement('input');
  addLabel.type = 'text';
  addLabel.placeholder = 'Label (optional)';
  addLabel.autocomplete = 'off';
  const addUser = document.createElement('input');
  addUser.type = 'text';
  addUser.placeholder = 'Username (optional)';
  addUser.autocomplete = 'off';
  const addPass = document.createElement('input');
  addPass.type = 'password';
  addPass.placeholder = 'Password / token';
  addPass.autocomplete = 'new-password';
  const addBtn = el('button', 'primary-btn small', 'Add secret') as HTMLButtonElement;
  addBtn.type = 'button';
  addBtn.addEventListener('click', () => {
    const key = addKey.value.trim();
    const password = addPass.value;
    if (!key || !password) {
      addKey.focus();
      return;
    }
    const publicFields: Record<string, string> = {};
    if (addUser.value.trim()) {
      publicFields.username = addUser.value.trim();
    }
    post({
      type: 'saveSecret',
      key,
      label: addLabel.value.trim() || key,
      kind: /postgres|pgsql|db|redis|smtp/i.test(key) ? 'connection' : 'credential',
      publicFields,
      secretFields: { password },
    });
    addKey.value = '';
    addLabel.value = '';
    addUser.value = '';
    addPass.value = '';
  });
  addForm.append(addKey, addLabel, addUser, addPass, addBtn);
  secretsCard.appendChild(addForm);

  if (state.ideConnections.length) {
    secretsCard.appendChild(
      el(
        'p',
        'control-note',
        `${state.ideConnections.length} Postgres connection${state.ideConnections.length === 1 ? '' : 's'} detected in the IDE — Auggie can offer them when you ask to connect.`,
      ),
    );
  }

  const list = el('div', 'secret-panel-list');
  if (!state.secrets.length) {
    list.appendChild(el('p', 'control-note', 'No secrets stored yet.'));
  }
  for (const entry of state.secrets) {
    const row = el('div', 'secret-panel-row');
    const head = el('div', 'secret-panel-head');
    head.append(
      el('strong', undefined, entry.key),
      el('span', 'secret-panel-meta', entry.label !== entry.key ? entry.label : entry.kind),
    );
    row.appendChild(head);

    const publicBits = Object.entries(entry.publicFields)
      .map(([name, value]) => `${name}=${value}`)
      .join(' · ');
    if (publicBits) {
      row.appendChild(el('div', 'secret-panel-public', publicBits));
    }

    for (const field of entry.secretFields) {
      const revealKey = `${entry.id}:${field}`;
      const fieldRow = el('div', 'secret-panel-secret');
      const label = el('code', undefined, field);
      const valueEl = el('span', 'secret-panel-value', '••••••••');
      const unveiled = state.revealedSecrets[revealKey];
      if (unveiled !== undefined) {
        valueEl.textContent = unveiled || '(empty)';
        valueEl.classList.add('unveiled');
      }
      const unveil = el(
        'button',
        'secondary-btn small',
        unveiled !== undefined ? 'Hide' : 'Unveil',
      ) as HTMLButtonElement;
      unveil.type = 'button';
      unveil.addEventListener('click', () => {
        if (unveiled !== undefined) {
          delete state.revealedSecrets[revealKey];
          renderControl();
          return;
        }
        post({
          type: 'revealSecret',
          id: entry.id,
          field,
          requestId: `reveal-${entry.id}-${field}-${Date.now()}`,
        });
      });
      const update = el('button', 'secondary-btn small', 'Update') as HTMLButtonElement;
      update.type = 'button';
      update.addEventListener('click', () => {
        const next = window.prompt(`New value for ${entry.key} → ${field}`, '');
        if (next === null) {
          return;
        }
        if (!next.trim()) {
          return;
        }
        post({
          type: 'saveSecret',
          id: entry.id,
          key: entry.key,
          label: entry.label,
          kind: entry.kind,
          publicFields: entry.publicFields,
          secretFields: { [field]: next },
        });
        delete state.revealedSecrets[revealKey];
      });
      fieldRow.append(label, valueEl, unveil, update);
      row.appendChild(fieldRow);
    }

    const actions = el('div', 'secret-panel-actions');
    const remove = el('button', 'secondary-btn small danger', 'Delete') as HTMLButtonElement;
    remove.type = 'button';
    remove.addEventListener('click', () => {
      if (!window.confirm(`Delete secret “${entry.key}”?`)) {
        return;
      }
      for (const field of entry.secretFields) {
        delete state.revealedSecrets[`${entry.id}:${field}`];
      }
      post({ type: 'deleteSecret', id: entry.id });
    });
    actions.appendChild(remove);
    row.appendChild(actions);
    list.appendChild(row);
  }
  secretsCard.appendChild(list);

  if (state.secrets.length) {
    const clearAll = el('button', 'secondary-btn small danger', 'Remove all secrets') as HTMLButtonElement;
    clearAll.type = 'button';
    clearAll.addEventListener('click', () => {
      if (!window.confirm(`Remove all ${state.secrets.length} stored secrets?`)) {
        return;
      }
      state.revealedSecrets = {};
      post({ type: 'deleteAllSecrets' });
    });
    secretsCard.appendChild(clearAll);
  }
  scroll.appendChild(secretsCard);

  const autoCard = controlCard('Auto routing');
  autoCard.appendChild(
    el('p', 'control-note', 'Local only. Disable models you do not want Auto to pick.'),
  );
  const eligibility = el('div', 'auto-eligibility');
  for (const model of availableModels()) {
    const row = el('label', 'control-toggle');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = state.autoSettings.enabledModels[model.id] !== false;
    input.addEventListener('change', () => {
      post({
        type: 'setAutoSettings',
        settings: {
          enabledModels: {
            ...state.autoSettings.enabledModels,
            [model.id]: input.checked,
          },
        },
      });
    });
    const copy = el('span', 'option-copy');
    copy.append(
      el('strong', undefined, model.label),
      el('small', undefined, [model.provider, ...(model.capabilities ?? []).slice(0, 3)].filter(Boolean).join(' · ')),
    );
    row.append(copy, input);
    eligibility.appendChild(row);
  }
  autoCard.appendChild(eligibility);

  const roles: Array<[ModelRole, string]> = [
    ['triage', 'Triage & Q&A'],
    ['coding', 'Workhorse Coding'],
    ['planning', 'Planning'],
    ['research', 'Research & Images'],
    ['heavy', 'Heavy Lifting / Debug'],
  ];
  for (const [role, label] of roles) {
    const row = el('label', 'control-field');
    row.appendChild(el('span', undefined, label));
    const select = document.createElement('select');
    select.className = 'settings-select';
    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = 'Auto (Best Available)';
    select.appendChild(autoOpt);
    for (const model of availableModels()) {
      const option = document.createElement('option');
      option.value = model.id;
      option.textContent = model.label;
      select.appendChild(option);
    }
    select.value = state.autoSettings.roleOverrides[role] ?? '';
    select.addEventListener('change', () => {
      const overrides = { ...state.autoSettings.roleOverrides };
      if (select.value) {
        overrides[role] = select.value;
      } else {
        delete overrides[role];
      }
      post({ type: 'setAutoSettings', settings: { roleOverrides: overrides } });
    });
    row.appendChild(select);
    autoCard.appendChild(row);
  }

  const escalationRow = el('label', 'control-field');
  escalationRow.appendChild(el('span', undefined, 'Escalation'));
  const escalationSelect = document.createElement('select');
  escalationSelect.className = 'settings-select';
  for (const [value, label] of [
    ['notify', 'Notify & Escalate'],
    ['confirm', 'Ask Before Upgrading'],
    ['off', 'Off'],
  ] as const) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    escalationSelect.appendChild(option);
  }
  escalationSelect.value = state.autoSettings.escalationPolicy;
  escalationSelect.addEventListener('change', () => {
    post({
      type: 'setAutoSettings',
      settings: { escalationPolicy: escalationSelect.value as AutoSettings['escalationPolicy'] },
    });
  });
  escalationRow.appendChild(escalationSelect);
  autoCard.appendChild(escalationRow);

  const subtaskRow = el('label', 'control-field');
  subtaskRow.appendChild(el('span', undefined, 'Subtask routing'));
  const subtaskSelect = document.createElement('select');
  subtaskSelect.className = 'settings-select';
  for (const [value, label] of [
    ['auto', 'Auto (Cost-First)'],
    ['inherit', 'Inherit Parent'],
    ['triage', 'Triage Only'],
  ] as const) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    subtaskSelect.appendChild(option);
  }
  subtaskSelect.value = state.autoSettings.subtaskPolicy;
  subtaskSelect.addEventListener('change', () => {
    post({
      type: 'setAutoSettings',
      settings: { subtaskPolicy: subtaskSelect.value as AutoSettings['subtaskPolicy'] },
    });
  });
  subtaskRow.appendChild(subtaskSelect);
  autoCard.appendChild(subtaskRow);

  for (const [label, key] of [
    ['Bump reasoning effort before switching models', 'bumpEffortFirst'],
    ['Enable Dual-File Memory (events.csv + state.md)', 'memoryEnabled'],
  ] as const) {
    const row = el('label', 'control-toggle');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = Boolean(state.autoSettings[key]);
    input.addEventListener('change', () => {
      post({ type: 'setAutoSettings', settings: { [key]: input.checked } });
    });
    row.append(el('span', undefined, label), input);
    autoCard.appendChild(row);
  }

  const resetAuto = el('button', 'choice-chip', 'Reset Auto defaults') as HTMLButtonElement;
  resetAuto.type = 'button';
  resetAuto.addEventListener('click', () => post({ type: 'resetAutoSettings' }));
  autoCard.appendChild(resetAuto);
  scroll.appendChild(autoCard);

  const browserCard = controlCard('Browser');
  browserCard.appendChild(
    el('div', 'control-note', 'Shared editor browser. Optional GitLab URL.'),
  );
  const gitlabInput = document.createElement('input');
  gitlabInput.className = 'gitlab-url';
  gitlabInput.type = 'url';
  gitlabInput.placeholder = 'https://gitlab.example.com';
  gitlabInput.value = state.gitlabUrl;
  gitlabInput.spellcheck = false;
  const openBrowser = el('button', 'choice-chip selected', 'Open in editor') as HTMLButtonElement;
  openBrowser.type = 'button';
  openBrowser.addEventListener('click', () => {
    state.gitlabUrl = gitlabInput.value.trim();
    post({ type: 'openSharedBrowser', url: state.gitlabUrl });
  });
  const comment = el('button', 'choice-chip', 'Comment on this screen') as HTMLButtonElement;
  comment.type = 'button';
  comment.addEventListener('click', () => post({ type: 'commentOnScreen' }));
  browserCard.append(gitlabInput, openBrowser, comment);
  scroll.appendChild(browserCard);

  const webCard = controlCard('Web agents');
  webCard.appendChild(
    el('div', 'control-note', 'Cosmos sessions with expert, environment, and location.'),
  );
  const integrationNames: Record<string, string> = {
    'github-app': 'GitHub app',
    'github-user': 'GitHub',
    'slack-team': 'Slack',
    'linear-app': 'Linear app',
    'linear-user': 'Linear',
    'gitlab-user': 'GitLab',
    'gitlab-app': 'GitLab app',
  };
  const shown = (state.cosmos.integrations ?? []).filter((item) => integrationNames[item.id]);
  if (!shown.length) {
    webCard.appendChild(el('div', 'cosmos-hint', 'Integration status loads when Cosmos refreshes.'));
  }
  for (const item of shown) {
    const row = el('div', 'control-toggle');
    row.append(el('span', undefined, `${integrationNames[item.id]} · ${item.status}`));
    if (/not connected|not installed/i.test(item.status)) {
      const connect = el('button', 'text-button', 'Connect') as HTMLButtonElement;
      connect.type = 'button';
      connect.addEventListener('click', () => post({ type: 'connectIntegration', integrationId: item.id }));
      row.appendChild(connect);
    }
    webCard.appendChild(row);
  }
  const setup = el('button', 'choice-chip selected', 'Set up web agent') as HTMLButtonElement;
  setup.type = 'button';
  setup.addEventListener('click', () => post({ type: 'setupWebAgent' }));
  webCard.appendChild(setup);
  scroll.appendChild(webCard);

  const filesCard = controlCard('Cosmos files');
  filesCard.appendChild(
    el('div', 'control-note', 'Browse the Cosmos VFS used by the website.'),
  );
  const pathRow = el('div', 'cosmos-row');
  const pathInput = document.createElement('input');
  pathInput.className = 'gitlab-url';
  pathInput.type = 'text';
  pathInput.placeholder = 'cosmos/path or folder';
  pathInput.value = state.cosmos.vfsPath || '';
  pathInput.setAttribute('aria-label', 'Cosmos VFS path');
  const goPath = el('button', 'text-button', 'Open') as HTMLButtonElement;
  goPath.type = 'button';
  const openPath = () => {
    const raw = pathInput.value.trim().replace(/^cosmos[/\\]/i, '').replace(/\\/g, '/');
    post({ type: 'listCosmosVfs', path: raw });
  };
  goPath.addEventListener('click', openPath);
  pathInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      openPath();
    }
  });
  pathRow.append(pathInput, goPath);
  filesCard.appendChild(pathRow);
  const fileActions = el('div', 'cosmos-row');
  const refreshFiles = el('button', 'text-button', 'Refresh') as HTMLButtonElement;
  refreshFiles.type = 'button';
  refreshFiles.addEventListener('click', () => post({ type: 'listCosmosVfs', path: state.cosmos.vfsPath }));
  const uploadFiles = el('button', 'choice-chip', 'Upload…') as HTMLButtonElement;
  uploadFiles.type = 'button';
  uploadFiles.addEventListener('click', () =>
    post({ type: 'uploadCosmosVfs', vfsDirectory: state.cosmos.vfsPath || undefined }),
  );
  const openWeb = el('button', 'text-button', 'Open on website') as HTMLButtonElement;
  openWeb.type = 'button';
  openWeb.addEventListener('click', () =>
    post({ type: 'openCosmosVfsInBrowser', path: state.cosmos.vfsPath || undefined }),
  );
  fileActions.append(refreshFiles, uploadFiles, openWeb);
  filesCard.appendChild(fileActions);
  if (state.cosmos.vfsPath) {
    const up = el('button', 'text-button', '← Parent folder') as HTMLButtonElement;
    up.type = 'button';
    up.addEventListener('click', () => {
      const parent = state.cosmos.vfsPath.replace(/\/?[^/]+\/?$/, '');
      post({ type: 'listCosmosVfs', path: parent });
    });
    filesCard.appendChild(up);
  }
  filesCard.appendChild(el('div', 'cosmos-hint', state.cosmos.vfsStatus || 'Click Refresh to load Cosmos files.'));
  const fileList = el('div', 'credit-model-list');
  const cwd = state.cosmos.vfsPath.replace(/\/+$/, '');
  const prefix = cwd ? `${cwd}/` : '';
  const folders = new Set<string>();
  const files: Array<{ path: string; fileId?: string; name: string }> = [];
  for (const entry of state.cosmos.vfsEntries ?? []) {
    if (entry.deleted) {
      continue;
    }
    if (cwd && entry.path === cwd) {
      files.push({ path: entry.path, fileId: entry.fileId, name: entry.path.split('/').pop() || entry.path });
      continue;
    }
    if (prefix && !entry.path.startsWith(prefix)) {
      continue;
    }
    const rest = prefix ? entry.path.slice(prefix.length) : entry.path;
    const slash = rest.indexOf('/');
    if (slash >= 0) {
      folders.add(rest.slice(0, slash));
    } else if (rest) {
      files.push({ path: entry.path, fileId: entry.fileId, name: rest });
    }
  }
  for (const folder of [...folders].sort()) {
    const row = el('button', 'credit-model-row') as HTMLButtonElement;
    row.type = 'button';
    row.appendChild(el('strong', undefined, `📁 ${folder}`));
    row.addEventListener('click', () => {
      const next = prefix ? `${prefix}${folder}` : folder;
      post({ type: 'listCosmosVfs', path: next });
    });
    fileList.appendChild(row);
  }
  for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
    const row = el('div', 'credit-model-row');
    const title = el('button', 'text-button') as HTMLButtonElement;
    title.type = 'button';
    title.textContent = file.name;
    title.title = file.path;
    title.addEventListener('click', () =>
      post({ type: 'downloadCosmosVfs', path: file.path, fileId: file.fileId }),
    );
    const actions = el('div', 'cosmos-row');
    const copyPath = el('button', 'text-button', 'Copy path') as HTMLButtonElement;
    copyPath.type = 'button';
    copyPath.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(file.path);
      } catch {
        // ignore
      }
    });
    const openFileWeb = el('button', 'text-button', 'Web') as HTMLButtonElement;
    openFileWeb.type = 'button';
    openFileWeb.addEventListener('click', () => post({ type: 'openCosmosVfsInBrowser', path: file.path }));
    const remove = el('button', 'text-button danger', 'Delete') as HTMLButtonElement;
    remove.type = 'button';
    remove.addEventListener('click', () => post({ type: 'deleteCosmosVfs', path: file.path }));
    actions.append(copyPath, openFileWeb, remove);
    row.append(title, actions);
    fileList.appendChild(row);
  }
  if (!folders.size && !files.length) {
    fileList.appendChild(el('div', 'cosmos-hint', 'No files in this folder yet.'));
  }
  filesCard.appendChild(fileList);
  scroll.appendChild(filesCard);

  const modelCard = controlCard('Model');
  const details = el('details', 'model-dropdown') as HTMLDetailsElement;
  details.appendChild(el('summary', undefined, selectedModelLabel()));
  const models = el('div', 'settings-model-menu');
  const appendModelOption = (model: ModelOption) => {
    const button = el(
      'button',
      `model-option${state.model === model.id ? ' selected' : ''}`,
      model.label,
    ) as HTMLButtonElement;
    button.type = 'button';
    button.title = model.bestFor ?? modelOptionTitle(model);
    button.addEventListener('click', () => {
      details.open = false;
      post({ type: 'setModel', model: model.id });
    });
    models.appendChild(button);
  };
  models.appendChild(el('div', 'usage-kicker', 'Auto routing'));
  for (const model of AUTO_MODEL_OPTIONS) {
    appendModelOption(model);
  }
  models.appendChild(el('div', 'usage-kicker', 'Fixed models'));
  for (const model of availableModels()) {
    appendModelOption(model);
  }
  details.appendChild(models);
  modelCard.appendChild(details);
  const chooseDefault = el('button', 'text-button', 'Choose default model…') as HTMLButtonElement;
  chooseDefault.type = 'button';
  chooseDefault.title = 'Open the default-model picker (includes Auto Efficient / Regular / Max)';
  chooseDefault.addEventListener('click', () => post({ type: 'chooseDefaultModel' }));
  modelCard.appendChild(chooseDefault);
  modelCard.appendChild(
    el(
      'div',
      'cosmos-hint',
      'Selecting Auto here sets your saved default for new chats and reloads.',
    ),
  );
  const efforts = el('div', 'choice-scroll');
  for (const effort of ['low', 'medium', 'high'] as ThinkingEffort[]) {
    const button = el('button', `choice-chip${state.thinkingEffort === effort ? ' selected' : ''}`, effort);
    button.type = 'button';
    button.addEventListener('click', () => post({ type: 'setThinkingEffort', effort }));
    efforts.appendChild(button);
  }
  modelCard.appendChild(efforts);
  scroll.appendChild(modelCard);

  const savedCard = controlCard('Sessions');
  const newSession = el('button', 'choice-chip selected', 'New chat') as HTMLButtonElement;
  newSession.type = 'button';
  newSession.addEventListener('click', () => post({ type: 'newChat' }));
  savedCard.appendChild(newSession);
  if (state.surface === 'cosmos') {
    const refreshSessions = el('button', 'text-button', 'Refresh Cosmos sessions') as HTMLButtonElement;
    refreshSessions.type = 'button';
    refreshSessions.addEventListener('click', () => post({ type: 'refreshCosmos' }));
    savedCard.appendChild(refreshSessions);
  }
  const appendCosmosSessions = () => {
    savedCard.appendChild(el('div', 'usage-kicker', `Cosmos · ${state.cosmos.agents.length}`));
    appendCosmosSessionGroups(savedCard);
  };
  if (state.surface === 'cosmos') {
    appendCosmosSessions();
  } else {
    savedCard.appendChild(el('div', 'usage-kicker', `Local · ${state.sessions.length}`));
    appendLocalSessionGroups(savedCard, true);
  }
  scroll.appendChild(savedCard);

  const creditCard = controlCard('Usage');
  appendCreditBreakdown(creditCard, true);
  const refreshCredits = el('button', 'quiet-btn', 'Refresh') as HTMLButtonElement;
  refreshCredits.type = 'button';
  refreshCredits.addEventListener('click', () => post({ type: 'refreshUsage' }));
  creditCard.appendChild(refreshCredits);
  scroll.appendChild(creditCard);

  const account = controlCard('Account');
  account.appendChild(el('div', 'control-note', state.auth.message || 'Account'));
  const accountRow = el('div', 'cosmos-row');
  const signIn = el('button', 'choice-chip', 'Sign in');
  signIn.type = 'button';
  signIn.addEventListener('click', () => post({ type: 'signIn' }));
  const signOut = el('button', 'choice-chip', 'Sign out');
  signOut.type = 'button';
  signOut.addEventListener('click', () => post({ type: 'signOut' }));
  accountRow.append(signIn, signOut);
  account.appendChild(accountRow);
  scroll.appendChild(account);

  scroll.scrollTop = top;
  restoreControlFocus(scroll, focusKey);
}

function mountControl(): void {
  app.innerHTML = '';
  const page = el('div', 'control-page');
  const scroll = el('div', 'control-scroll');
  scroll.id = 'control-scroll';
  page.appendChild(scroll);
  app.appendChild(page);
  renderControl();
  post({ type: 'ready' });
}

mount();
