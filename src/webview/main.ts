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
  AppMode,
  AuthStateView,
  ChatSessionInfo,
  ContextAttachment,
  ContextUsage,
  CreditSummary,
  ExtensionToWebviewMessage,
  McpServerStatus,
  ModelId,
  ModelOption,
  PermissionProfile,
  ThinkingEffort,
  WebviewToExtensionMessage,
} from '../types';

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
}

const state = {
  workspaceRoot: null as string | null,
  extraWorkspaces: [] as string[],
  activeFile: null as ActiveFileInfo | null,
  includeActiveFile: true,
  model: 'prism' as ModelId,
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
    agents: [] as Array<{ id: string; name: string; updatedAt: string }>,
    projects: [] as Array<{ id: string; name: string }>,
    integrations: [] as Array<{ id: string; status: string }>,
    status: '',
    pending: false,
  },
  enableToolSearch: false,
  mcpServers: [] as McpServerStatus[],
  cosmosBaseUrl: 'https://cosmos.augmentcode.com',
  clientReady: false,
  statusMessage: '',
  attachments: [] as ContextAttachment[],
  streaming: false,
  queue: [] as Array<{ id: string; prompt: string }>,
  interruptPrompt: null as string | null,
  statusCardOpen: false,
  turns: new Map<string, TurnState>(),
  mcpOpen: false,
  settingsOpen: false,
  controlsOpen: false,
  modelOpen: false,
  usageOpen: false,
  historyOpen: false,
  settingsModelOpen: false,
  sessions: [] as Array<{
    id: string;
    title: string;
    startedAt: string;
    updatedAt: string;
    workspace: string;
    storagePath: string;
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
  } as CreditSummary,
  auth: {
    phase: 'checking',
    cliInstalled: false,
    signedIn: false,
    message: 'Checking Auggie setup…',
  } as AuthStateView,
};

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
  return enhanceCodeBlocks(clean);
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

  // Header
  const header = el('div', 'header');
  const identity = el('div', 'identity');
  const brandMark = el('span', 'brand-mark');
  const logo = document.createElement('img');
  logo.src = app.dataset.logoUri ?? '';
  logo.alt = 'Augment';
  brandMark.appendChild(logo);
  const identityText = el('div', 'identity-text');
  identityText.append(el('span', 'product-name', 'Auggie'));
  identity.append(brandMark, identityText);

  const switcher = el('div', 'surface-switch');
  switcher.id = 'surface-switch';

  const badge = el('button', 'workspace-badge');
  badge.type = 'button';
  badge.title = 'Workspace and MCP connections';
  const dot = el('span', `dot${state.clientReady ? ' ready' : ''}${state.streaming ? ' busy' : ''}`);
  const label = el('span', 'label', workspaceLabel());
  const count = el(
    'span',
    'count',
    state.extraWorkspaces.length ? `+${state.extraWorkspaces.length}` : '',
  );
  badge.append(dot, label, count);
  badge.addEventListener('click', () => {
    state.settingsOpen = true;
    state.mcpOpen = !state.mcpOpen;
    renderStatus();
  });

  const actions = el('div', 'header-actions');
  const historyBtn = iconButton('☰', 'Saved sessions', () => {
    state.historyOpen = !state.historyOpen;
    state.usageOpen = false;
    renderHistoryMenu();
    renderUsagePopover();
  });
  historyBtn.id = 'history-button';
  const newBtn = iconButton('＋', 'New chat', () => {
    clearFeed(true);
    state.historyOpen = false;
    post({ type: 'newChat' });
  });
  const settingsBtn = iconButton('⚙', 'Chat settings', () => {
    state.settingsOpen = !state.settingsOpen;
    renderStatus();
    if (state.settingsOpen) {
      post({ type: 'refreshUsage' });
    }
  });
  settingsBtn.id = 'settings-button';

  actions.append(historyBtn, newBtn, settingsBtn);
  header.append(identity, switcher, badge, actions);

  const cosmosBar = el('div', 'cosmos-bar');
  cosmosBar.id = 'cosmos-bar';

  // Status strip
  const statusStrip = el('div', 'status-strip');
  statusStrip.id = 'status-strip';

  // Feed
  const feed = el('div', 'feed');
  feed.id = 'feed';

  // Composer
  const composer = el('div', 'composer');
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
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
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
  });

  const controls = el('div', 'controls');

  const modelButton = el('button', 'model-button') as HTMLButtonElement;
  modelButton.id = 'model';
  modelButton.type = 'button';
  modelButton.title = 'Models allowed for your Augment account';
  modelButton.addEventListener('click', () => {
    state.modelOpen = !state.modelOpen;
    state.controlsOpen = false;
    renderModelMenu();
    renderControlsMenu();
  });

  const modeButton = el('button', 'mode-button') as HTMLButtonElement;
  modeButton.id = 'mode-button';
  modeButton.type = 'button';
  modeButton.addEventListener('click', () => {
    state.controlsOpen = !state.controlsOpen;
    renderControlsMenu();
  });

  const sendBtn = el('button', 'send-btn', '↑') as HTMLButtonElement;
  sendBtn.id = 'send';
  sendBtn.type = 'button';
  sendBtn.title = 'Send message (Enter)';
  sendBtn.setAttribute('aria-label', 'Send message');
  sendBtn.addEventListener('click', () => {
    if (state.streaming) {
      post({ type: 'cancelPrompt' });
    } else {
      void submit();
    }
  });

  const contextMeter = el('button', 'context-meter') as HTMLButtonElement;
  contextMeter.id = 'context-meter';
  contextMeter.type = 'button';
  contextMeter.title = 'Usage';
  contextMeter.addEventListener('click', (event) => {
    event.stopPropagation();
    state.usageOpen = !state.usageOpen;
    state.modelOpen = false;
    state.controlsOpen = false;
    renderUsagePopover();
    renderModelMenu();
    renderControlsMenu();
    post({ type: 'refreshUsage' });
  });

  controls.append(modeButton, modelButton, contextMeter, sendBtn);
  const queue = el('div', 'queue');
  queue.id = 'queue';
  const cosmosTarget = el('div', 'cosmos-target');
  cosmosTarget.id = 'cosmos-target';
  inputShell.append(queue, textarea, controls, cosmosTarget);
  composer.append(chips, inputShell);

  const controlsMenu = el('div', 'controls-popover');
  controlsMenu.id = 'controls-popover';
  const modelMenu = el('div', 'model-popover');
  modelMenu.id = 'model-popover';
  const usagePopover = el('div', 'usage-popover');
  usagePopover.id = 'usage-popover';
  const statusCard = el('div', 'usage-popover status-card');
  statusCard.id = 'status-card';
  const historyPopover = el('div', 'history-popover');
  historyPopover.id = 'history-popover';
  composer.append(controlsMenu, modelMenu, usagePopover, statusCard);
  header.appendChild(historyPopover);
  const sessionMenu = el('div', 'session-menu');
  sessionMenu.id = 'session-menu';

  app.append(header, cosmosBar, statusStrip, feed, composer, sessionMenu);

  renderStatus();
  renderChips();
  renderControlsMenu();
  renderModelMenu();
  updateContextMeter();
  renderFeedGate();
  renderSurfaceChrome();
  document.addEventListener('click', (event) => {
    const target = event.target as Node;
    if (!document.getElementById('model')?.contains(target) && !document.getElementById('model-popover')?.contains(target)) {
      if (state.modelOpen) {
        state.modelOpen = false;
        renderModelMenu();
      }
    }
    if (!document.getElementById('context-meter')?.contains(target) && !document.getElementById('usage-popover')?.contains(target)) {
      if (state.usageOpen) {
        state.usageOpen = false;
        renderUsagePopover();
      }
    }
    if (!document.getElementById('history-button')?.contains(target) && !document.getElementById('history-popover')?.contains(target)) {
      if (state.historyOpen) {
        state.historyOpen = false;
        renderHistoryMenu();
      }
    }
    if (!document.getElementById('session-menu')?.contains(target)) {
      closeSessionMenu();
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

function availableModels(): Array<{ id: string; label: string }> {
  const models =
    state.models.length > 0
      ? state.models
      : [
          { id: 'prism', label: 'Prism (Auto)' },
          { id: 'sonnet4.5', label: 'Sonnet 4.5' },
          { id: 'opus4.1', label: 'Opus 4.1' },
          { id: 'haiku4.5', label: 'Haiku 4.5' },
          { id: 'gpt5', label: 'GPT-5' },
        ];
  if (!models.some((m) => m.id === state.model) && state.model) {
    return [{ id: state.model, label: state.model }, ...models];
  }
  return models;
}

function renderModelMenu(): void {
  const button = document.getElementById('model');
  const menu = document.getElementById('model-popover');
  if (!button || !menu) {
    return;
  }
  const current = availableModels().find((m) => m.id === state.model);
  button.textContent = current?.label ?? state.model;
  menu.classList.toggle('open', state.modelOpen);
  menu.innerHTML = '';
  if (!state.modelOpen) {
    return;
  }
  menu.appendChild(el('div', 'popover-section-label', 'MODEL'));
  for (const model of availableModels()) {
    const item = el(
      'button',
      `option-row compact${model.id === state.model ? ' selected' : ''}`,
    ) as HTMLButtonElement;
    item.type = 'button';
    item.append(
      el('span', 'option-copy'),
      el('span', 'option-check', model.id === state.model ? '✓' : ''),
    );
    item.querySelector('.option-copy')!.append(el('strong', undefined, model.label));
    item.addEventListener('click', () => {
      state.model = model.id;
      state.modelOpen = false;
      post({ type: 'setModel', model: model.id });
      renderModelMenu();
    });
    menu.appendChild(item);
  }
}

function iconButton(glyph: string, title: string, onClick: () => void): HTMLButtonElement {
  const btn = el('button', 'icon-btn', glyph) as HTMLButtonElement;
  btn.type = 'button';
  btn.title = title;
  btn.addEventListener('click', onClick);
  return btn;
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
    description: 'Cursor/Copilot-style conversational agent',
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
    description: 'Asks when approval settings don’t apply',
  },
  assisted: {
    label: 'Assisted permissions',
    icon: '✧',
    description: 'Evaluates risk before running tools',
    recommended: true,
  },
  allow_all: {
    label: 'Allow all',
    icon: '△',
    description: 'Runs tool calls without asking',
  },
};

function renderControlsMenu(): void {
  const menu = document.getElementById('controls-popover');
  const modeButton = document.getElementById('mode-button');
  if (!menu || !modeButton) {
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
  meter.title = `Context: ${compactNumber(state.contextUsage.used)} / ${compactNumber(state.contextUsage.size)} tokens${
    state.contextUsage.checkpointed ? ' · continuity checkpoint saved' : ''
  }`;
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
  panelHeader.append(
    el('div', 'settings-title', 'Chat settings'),
    el('div', 'settings-subtitle', 'Session and tool controls'),
  );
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
  accountSection.appendChild(el('div', 'settings-label', 'ACCOUNT'));
  const authRow = el('div', 'settings-value-row');
  authRow.append(
    el('span', `account-dot${state.auth.signedIn ? ' online' : ''}`),
    el(
      'span',
      'grow truncate',
      state.auth.accountLabel ??
        (state.auth.signedIn ? 'Augment connected' : 'Not signed in'),
    ),
  );
  const signOut = el('button', 'quiet-btn', 'Sign out') as HTMLButtonElement;
  signOut.type = 'button';
  signOut.addEventListener('click', () => post({ type: 'signOut' }));
  if (state.auth.signedIn) {
    authRow.appendChild(signOut);
  }
  accountSection.appendChild(authRow);
  strip.appendChild(accountSection);

  const modelSection = el('section', 'settings-section two-column');
  const modelGroup = el('label', 'settings-field');
  modelGroup.appendChild(el('span', 'settings-label', 'DEFAULT MODEL'));
  const modelSelect = el('select', 'settings-select') as HTMLSelectElement;
  for (const model of availableModels()) {
    const option = el('option', undefined, model.label) as HTMLOptionElement;
    option.value = model.id;
    modelSelect.appendChild(option);
  }
  modelSelect.value = state.model;
  modelSelect.addEventListener('change', () =>
    post({ type: 'setModel', model: modelSelect.value }),
  );
  modelGroup.appendChild(modelSelect);
  const effortGroup = el('label', 'settings-field');
  effortGroup.appendChild(el('span', 'settings-label', 'DEFAULT THINKING'));
  const effort = el('select', 'settings-select') as HTMLSelectElement;
  for (const value of ['low', 'medium', 'high'] as const) {
    const option = el('option', undefined, value[0].toUpperCase() + value.slice(1)) as HTMLOptionElement;
    option.value = value;
    effort.appendChild(option);
  }
  effort.value = state.thinkingEffort;
  effort.addEventListener('change', () =>
    post({ type: 'setThinkingEffort', effort: effort.value as ThinkingEffort }),
  );
  effortGroup.appendChild(effort);
  modelSection.append(modelGroup, effortGroup);
  strip.appendChild(modelSection);

  const sessionSection = el('section', 'settings-section');
  sessionSection.appendChild(el('div', 'settings-label', 'SESSION'));
  const usageRow = el('div', 'settings-value-row');
  usageRow.append(
    el('span', 'grow', `Context usage · ${state.contextUsage.percent.toFixed(1)}%`),
    el(
      'span',
      'muted',
      `${compactNumber(state.contextUsage.used)} / ${compactNumber(state.contextUsage.size)}`,
    ),
  );
  sessionSection.append(usageRow, makeProgressBar(state.contextUsage.percent));
  const sessionPath = el(
    'div',
    'session-path',
    state.contextUsage.checkpointed
      ? `Continuity checkpoint saved · ${state.session.id}`
      : `Session · ${state.session.id}`,
  );
  sessionPath.title = state.session.storagePath;
  sessionSection.appendChild(sessionPath);
  strip.appendChild(sessionSection);

  const creditSection = el('section', 'settings-section');
  creditSection.appendChild(el('div', 'settings-label', 'CREDITS'));
  const thisChat = el('div', 'settings-value-row');
  thisChat.append(
    el('span', 'grow', 'This chat'),
    el('span', undefined, formatCredits(state.usage.sessionCredits, state.usage.sessionUnit)),
  );
  const overall = el('div', 'settings-value-row');
  overall.append(
    el('span', 'grow', 'All tracked chats'),
    el('span', undefined, formatCredits(state.usage.overallCredits, state.usage.overallUnit)),
  );
  const creditMeta = el(
    'div',
    'credit-note',
    `${state.usage.trackedSessions} session${state.usage.trackedSessions === 1 ? '' : 's'} · ${state.usage.note}`,
  );
  const refreshCredits = el('button', 'text-button', 'Refresh usage');
  refreshCredits.type = 'button';
  refreshCredits.addEventListener('click', () => post({ type: 'refreshUsage' }));
  creditSection.append(thisChat, overall, creditMeta, refreshCredits);
  strip.appendChild(creditSection);

  const integrations = el('section', 'settings-section');
  integrations.appendChild(el('div', 'settings-label', 'INTEGRATIONS'));
  const integrationRow = el('div', 'settings-value-row wrap');
  const refresh = el('button', 'secondary-btn', `Refresh MCP (${state.mcpServers.length})`) as HTMLButtonElement;
  refresh.type = 'button';
  refresh.addEventListener('click', () => post({ type: 'refreshMcp' }));
  const connectors = el('button', 'secondary-btn', 'Team connectors') as HTMLButtonElement;
  connectors.type = 'button';
  connectors.addEventListener('click', () => post({ type: 'openCosmosConnectors' }));
  const cosmos = el('button', 'secondary-btn', 'Open Cosmos') as HTMLButtonElement;
  cosmos.type = 'button';
  cosmos.addEventListener('click', () => post({ type: 'openCosmos' }));
  integrationRow.append(refresh, connectors, cosmos);
  integrations.appendChild(integrationRow);
  strip.appendChild(integrations);

  const advanced = el('section', 'settings-section');
  advanced.appendChild(el('div', 'settings-label', 'ADVANCED'));
  const toggles = el('div', 'settings-value-row wrap');
  toggles.append(
    makeToggle('Show in Cosmos', state.cloudMode, (enabled) =>
      post({ type: 'setCloudMode', enabled }),
    ),
    makeToggle('MCP tool search', state.enableToolSearch, (enabled) =>
      post({ type: 'setEnableToolSearch', enabled }),
    ),
  );
  const extensionSettings = el('button', 'secondary-btn', 'VS Code settings') as HTMLButtonElement;
  extensionSettings.type = 'button';
  extensionSettings.addEventListener('click', () => post({ type: 'openSettings' }));
  const restart = el('button', 'secondary-btn', 'Restart client') as HTMLButtonElement;
  restart.type = 'button';
  restart.addEventListener('click', () => post({ type: 'restartClient' }));
  toggles.append(extensionSettings, restart);
  advanced.appendChild(toggles);
  strip.appendChild(advanced);

  const mcp = el('div', `mcp-panel${state.mcpOpen ? ' open' : ''}`);
  mcp.id = 'mcp-panel';
  if (!state.mcpServers.length) {
    const empty = el(
      'div',
      'mcp-empty',
      'No local MCP servers in ~/.augment/settings.json yet. Team-shared connectors live in Cosmos → Settings → Connectors.',
    );
    mcp.appendChild(empty);
  } else {
    for (const s of state.mcpServers) {
      const item = el('div', 'mcp-item');
      item.appendChild(el('div', 'mcp-name', s.name));
      item.appendChild(el('div', 'mcp-source', `${s.source} · ${s.transport}`));
      item.appendChild(el('div', 'mcp-meta', s.detail));
      mcp.appendChild(item);
    }
  }
  strip.appendChild(mcp);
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

  if (state.activeFile && state.includeActiveFile) {
    const chip = el('span', 'chip active-file');
    chip.appendChild(document.createTextNode(`Active: ${state.activeFile.label}`));
    const pin = el('button', 'chip-pin', '⌖') as HTMLButtonElement;
    pin.type = 'button';
    pin.title = 'Pin this file for the session';
    pin.addEventListener('click', () => post({ type: 'pinActiveFile' }));
    const x = el('button', undefined, '×') as HTMLButtonElement;
    x.type = 'button';
    x.title = 'Skip active file for next prompt';
    x.addEventListener('click', () => {
      state.includeActiveFile = false;
      renderChips();
    });
    chip.append(pin, x);
    chips.appendChild(chip);
  }

  for (const a of state.attachments) {
    const chip = el('span', `chip${a.pinned ? ' pinned' : ''}`);
    const prefix = a.type === 'folder' ? '@' : a.type === 'selection' ? 'SEL' : '#';
    chip.appendChild(document.createTextNode(`${a.pinned ? '⌖ ' : ''}${prefix}${a.label}`));
    if (a.remotePath) {
      chip.title = `Uploaded to ${a.remotePath}`;
    }
    const x = el('button', undefined, '×') as HTMLButtonElement;
    x.type = 'button';
    x.addEventListener('click', () => {
      state.attachments = state.attachments.filter((x) => x !== a);
      if (a.type === 'folder') {
        post({ type: 'removeExternalFolder', path: a.path });
      }
      renderChips();
    });
    chip.appendChild(x);
    chips.appendChild(chip);
  }

  const addFile = el('button', 'chip-add', '+ File') as HTMLButtonElement;
  addFile.type = 'button';
  addFile.addEventListener('click', () => post({ type: 'pickFile' }));

  const addFolder = el('button', 'chip-add', '+ Folder') as HTMLButtonElement;
  addFolder.type = 'button';
  addFolder.addEventListener('click', () => post({ type: 'pickExternalFolder' }));

  const pinOpen = el('button', 'chip-add', '⌖ Open tab') as HTMLButtonElement;
  pinOpen.type = 'button';
  pinOpen.title = 'Pin a currently open file';
  pinOpen.addEventListener('click', () => post({ type: 'pickOpenFile' }));

  chips.append(addFile, pinOpen, addFolder);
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
  const heroLogo = document.createElement('img');
  heroLogo.className = 'hero-mark';
  heroLogo.src = app.dataset.logoUri ?? '';
  heroLogo.alt = 'Augment';
  empty.appendChild(heroLogo);
  const onCosmos = state.surface === 'cosmos';
  empty.appendChild(el('div', 'eyebrow', onCosmos ? 'AUGMENT · COSMOS' : 'AUGMENT · LOCAL'));
  empty.appendChild(el('h2', undefined, `Ready in ${workspaceLabel()}`));
  empty.appendChild(
    el(
      'p',
      undefined,
      onCosmos
        ? 'This chat runs in Cosmos. A local folder is optional. Drag in or pin a file when Cosmos should receive that one file.'
        : 'Explore, understand, and change your code with an agent that knows your workspace.',
    ),
  );
  const actions = el('div', 'empty-actions');
  const suggestions: Array<[string, string]> = onCosmos
    ? [
        ['What is selected?', 'Which Cosmos environment and file location are selected, and which files are already there?'],
        ['Help me build', 'Help me plan the next change in the selected Cosmos file location.'],
      ]
    : [
        ['Explain this workspace', 'Give me a concise overview of this workspace and its architecture.'],
        ['Find problems', 'Inspect the current workspace for likely bugs or diagnostics and suggest fixes.'],
        ['Help me build', 'Help me plan and implement the next useful improvement in this project.'],
      ];
  for (const [label, prompt] of suggestions) {
    const suggestion = el('button', 'suggestion-card') as HTMLButtonElement;
    suggestion.type = 'button';
    suggestion.append(el('span', 'suggestion-icon', '↗'), document.createTextNode(label));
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
    send.disabled = !enabled;
  }
  composer?.classList.toggle('disabled', !enabled);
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
  state.includeActiveFile = true;
  renderChips();
  setStreaming(true);
  post({ type: 'sendPrompt', prompt, attachments });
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
  host.innerHTML = '';
  const draft = (document.getElementById('prompt') as HTMLTextAreaElement | null)?.value.trim() ?? '';
  const visible = state.streaming || state.queue.length > 0 || Boolean(state.interruptPrompt);
  host.classList.toggle('open', visible);
  if (!visible) {
    return;
  }
  if (state.interruptPrompt) {
    host.appendChild(el('div', 'queue-hint', 'Stopping the current reply, then sending.'));
  } else if (state.streaming) {
    host.appendChild(
      el('div', 'queue-hint', 'Enter queues the message. Send now stops the current reply and sends it.'),
    );
  }
  for (const item of state.queue) {
    const row = el('div', 'queue-item');
    const text = el('span', 'queue-text', item.prompt);
    const now = el('button', 'text-button', 'Send now') as HTMLButtonElement;
    now.type = 'button';
    now.addEventListener('click', () => {
      state.queue = state.queue.filter((queued) => queued.id !== item.id);
      interruptWith(item.prompt);
    });
    const remove = el('button', 'text-button', 'Remove') as HTMLButtonElement;
    remove.type = 'button';
    remove.addEventListener('click', () => {
      state.queue = state.queue.filter((queued) => queued.id !== item.id);
      renderQueue();
    });
    row.append(text, now, remove);
    host.appendChild(row);
  }
  if (state.streaming && draft && !state.interruptPrompt) {
    const actions = el('div', 'queue-actions');
    const queueBtn = el('button', 'text-button', 'Queue') as HTMLButtonElement;
    queueBtn.type = 'button';
    queueBtn.addEventListener('click', () => {
      void submit();
    });
    const now = el('button', 'text-button', 'Send now') as HTMLButtonElement;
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
    host.appendChild(actions);
  }
}

function drainQueue(): void {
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
    turn.root.appendChild(turn.markdownEl);
  }
  return turn.markdownEl;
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
        state.cosmos = msg.cosmos;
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
        state.usage = msg.usage;
      }
      if (msg.sessions) {
        state.sessions = msg.sessions;
      }
      syncControlsFromState();
      renderStatus();
      renderChips();
      updateBadge();
      renderFeedGate();
      renderControlsMenu();
      updateContextMeter();
      renderUsagePopover();
      renderHistoryMenu();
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

    case 'contextUsage':
      state.contextUsage = msg.usage;
      updateContextMeter();
      if (state.settingsOpen) {
        renderStatus();
      }
      break;

    case 'usageUpdated':
      state.usage = msg.usage;
      renderUsagePopover();
      if (state.settingsOpen) {
        renderStatus();
      }
      break;

    case 'sessionsUpdated':
      state.sessions = msg.sessions;
      renderHistoryMenu();
      break;

    case 'sessionHistory':
      showSessionHistory(msg.messages);
      break;

    case 'cosmosUpdated':
      state.cosmos = msg.cosmos;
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
        feed.appendChild(el('div', 'notice-banner', msg.message));
        scrollFeed();
      }
      break;

    case 'sessionUpdated':
      state.session = msg.session;
      state.contextUsage = {
        used: 0,
        size: 0,
        percent: 0,
        checkpointed: false,
      };
      updateContextMeter();
      break;

    case 'activeFileChanged':
      state.activeFile = msg.activeFile;
      state.includeActiveFile = true;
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
      renderStatus();
      updateBadge();
      break;

    case 'turnStart': {
      setStreaming(true);
      getOrCreateTurn(msg.turnId);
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
      // Insert tools before markdown if present
      if (turn.markdownEl) {
        turn.root.insertBefore(card, turn.markdownEl);
      } else {
        turn.root.appendChild(card);
      }
      turn.tools.set(msg.toolCallId, card);
      scrollFeed();
      break;
    }

    case 'toolCallEnd': {
      const turn = state.turns.get(msg.turnId);
      const card = turn?.tools.get(msg.toolCallId);
      if (!card) {
        break;
      }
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
      card.append(
        el('div', 'permission-icon', '!'),
        el('div', 'permission-copy'),
      );
      const copy = card.querySelector('.permission-copy')!;
      copy.append(
        el('strong', undefined, msg.title),
        el('pre', 'permission-detail', msg.detail),
      );
      const buttons = el('div', 'permission-actions');
      const sorted = [...msg.options].sort((a, b) => {
        const order = ['reject_once', 'reject_always', 'allow_once', 'allow_always'];
        return order.indexOf(a.kind) - order.indexOf(b.kind);
      });
      for (const option of sorted) {
        const button = el(
          'button',
          option.kind.startsWith('allow') ? 'primary-btn small' : 'secondary-btn',
          option.name,
        ) as HTMLButtonElement;
        button.type = 'button';
        button.addEventListener('click', () => {
          post({
            type: 'permissionResponse',
            requestId: msg.requestId,
            optionId: option.optionId,
            approved: option.kind.startsWith('allow'),
          });
          card.remove();
        });
        buttons.appendChild(button);
      }
      copy.appendChild(buttons);
      feed.appendChild(card);
      scrollFeed();
      break;
    }

    case 'turnEnd': {
      const turn = state.turns.get(msg.turnId);
      if (turn?.thinkingDetails) {
        turn.thinkingDetails.open = false;
        const summary = turn.thinkingDetails.querySelector('summary');
        if (summary) {
          summary.textContent = 'Thought';
        }
      }
      setStreaming(false);
      scrollFeed();
      drainQueue();
      break;
    }

    case 'error': {
      if (!msg.message) {
        break;
      }
      const feed = ensureFeedClearEmpty();
      feed.appendChild(el('div', 'error-banner', msg.message));
      setStreaming(false);
      scrollFeed();
      break;
    }
  }
  if (app.dataset.surface === 'control') {
    if (!isStreamEvent(msg.type)) {
      renderControl();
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

function renderUsagePopover(): void {
  const popover = document.getElementById('usage-popover');
  if (!popover) {
    return;
  }
  popover.classList.toggle('open', state.usageOpen);
  popover.innerHTML = '';
  if (!state.usageOpen) {
    return;
  }
  popover.append(
    el('div', 'usage-kicker', 'Usage'),
    el('div', 'usage-title', 'Context'),
  );
  const percent = Math.max(0, Math.min(100, state.contextUsage.percent));
  const figure = el('div', 'usage-figure');
  figure.append(el('strong', undefined, `${Math.round(percent)}%`), el('span', undefined, 'used'));
  popover.append(figure, makeProgressBar(percent));
  const contextRow = el('div', 'usage-row');
  contextRow.append(
    el('span', undefined, 'Context window'),
    el('span', undefined, `${compactNumber(state.contextUsage.used)} / ${compactNumber(state.contextUsage.size)}`),
  );
  const chatRow = el('div', 'usage-row');
  chatRow.append(
    el('span', undefined, 'This chat'),
    el('span', undefined, formatCredits(state.usage.sessionCredits, state.usage.sessionUnit)),
  );
  const allRow = el('div', 'usage-row');
  allRow.append(
    el('span', undefined, 'All tracked chats'),
    el('span', undefined, formatCredits(state.usage.overallCredits, state.usage.overallUnit)),
  );
  popover.append(contextRow, chatRow, allRow, el('div', 'usage-note', state.usage.note));
}

function closeSessionMenu(): void {
  document.getElementById('session-menu')?.classList.remove('open');
}

function openSessionMenu(event: MouseEvent, kind: 'local' | 'cosmos', id: string): void {
  event.preventDefault();
  event.stopPropagation();
  const menu = document.getElementById('session-menu');
  if (!menu) {
    return;
  }
  menu.innerHTML = '';
  const action = el(
    'button',
    'session-menu-item',
    kind === 'local' ? 'Push to Cosmos' : 'Bring to local',
  ) as HTMLButtonElement;
  action.type = 'button';
  action.addEventListener('click', () => {
    closeSessionMenu();
    state.historyOpen = false;
    renderHistoryMenu();
    if (kind === 'local') {
      post({ type: 'pushChatToCosmos', sessionId: id });
      return;
    }
    post({ type: 'bringChatToLocal', agentId: id });
  });
  menu.appendChild(action);
  menu.classList.add('open');
  menu.style.left = `${Math.min(event.clientX, window.innerWidth - 168)}px`;
  menu.style.top = `${Math.min(event.clientY, window.innerHeight - 40)}px`;
}

function renderHistoryMenu(): void {
  const popover = document.getElementById('history-popover');
  if (!popover) {
    return;
  }
  popover.classList.toggle('open', state.historyOpen);
  popover.innerHTML = '';
  if (!state.historyOpen) {
    return;
  }
  popover.appendChild(el('div', 'usage-kicker', 'Local'));
  if (!state.sessions.length) {
    popover.appendChild(el('div', 'usage-note', 'Saved chats appear here after the first message.'));
  }
  for (const session of state.sessions) {
    const button = el('button', `history-item${session.id === state.session.id ? ' selected' : ''}`);
    button.type = 'button';
    const when = session.updatedAt ? new Date(session.updatedAt).toLocaleString() : '';
    button.append(el('strong', undefined, session.title || 'New chat'), el('small', undefined, when));
    button.addEventListener('click', () => {
      state.historyOpen = false;
      renderHistoryMenu();
      clearFeed(false);
      post({ type: 'openSession', sessionId: session.id });
    });
    button.addEventListener('contextmenu', (event) => openSessionMenu(event, 'local', session.id));
    popover.appendChild(button);
  }
  popover.appendChild(el('div', 'usage-kicker', 'Cosmos'));
  if (!state.cosmos.agents.length) {
    popover.appendChild(el('div', 'usage-note', 'Cosmos chats show up here after one is created.'));
  }
  for (const agent of state.cosmos.agents) {
    const button = el('button', `history-item${agent.id === state.cosmos.agentId ? ' selected' : ''}`);
    button.type = 'button';
    button.append(el('strong', undefined, agent.name || 'Cosmos chat'), el('small', undefined, agent.updatedAt || 'Cosmos'));
    button.addEventListener('click', () => {
      state.historyOpen = false;
      renderHistoryMenu();
      post({ type: 'openCosmosSession', agentId: agent.id });
    });
    button.addEventListener('contextmenu', (event) => openSessionMenu(event, 'cosmos', agent.id));
    popover.appendChild(button);
  }
  popover.appendChild(el('div', 'usage-note', 'Right-click a chat to push it to Cosmos or bring it local.'));
}

function showSessionHistory(messages: Array<{ role: 'user' | 'assistant'; text: string }>): void {
  clearFeed(messages.length === 0);
  const feed = document.getElementById('feed');
  if (!feed) {
    return;
  }
  for (const message of messages) {
    if (message.role === 'user') {
      const user = el('div', 'msg-user');
      user.appendChild(document.createTextNode(message.text));
      feed.appendChild(user);
      continue;
    }
    const turn = el('div', 'turn');
    const markdown = el('div', 'markdown');
    markdown.innerHTML = renderMarkdown(message.text);
    turn.appendChild(markdown);
    feed.appendChild(turn);
  }
  feed.scrollTop = feed.scrollHeight;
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

function selectWithNew(
  select: HTMLSelectElement,
  title: string,
  message: 'createCosmosEnvironment' | 'createCosmosProject',
): HTMLElement {
  const wrap = el('div', 'cosmos-create');
  const add = el('button', 'cosmos-new', 'New') as HTMLButtonElement;
  add.type = 'button';
  add.title = title;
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
  row.innerHTML = '';
  const open = state.surface === 'cosmos';
  row.classList.toggle('open', open);
  if (!open) {
    return;
  }
  row.appendChild(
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
  );
  row.appendChild(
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
  );
  const privacy = el('label', 'cosmos-private');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = state.cosmos.privateSession;
  input.title = 'Private session';
  input.addEventListener('change', () => {
    state.cosmos = { ...state.cosmos, privateSession: input.checked };
    post({ type: 'setCosmosPrivate', enabled: input.checked });
  });
  privacy.append(document.createTextNode('Private'), input);
  row.appendChild(privacy);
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
    el('span', undefined, 'All tracked chats'),
    el('span', undefined, formatCredits(state.usage.overallCredits, state.usage.overallUnit)),
  );
  card.append(chatRow, allRow, el('div', 'usage-note', lastSnippet()));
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
    switcher.innerHTML = '';
    for (const item of [
      { id: 'local' as const, label: 'Local' },
      { id: 'cosmos' as const, label: 'Cosmos' },
    ]) {
      const selected = item.id === state.surface;
      const button = el('button', `surface-option${selected ? ' selected' : ''}`, item.label);
      button.type = 'button';
      button.addEventListener('click', () => {
        if (selected) {
          return;
        }
        state.surface = item.id;
        renderSurfaceChrome();
        post({ type: 'setSurface', surface: item.id });
      });
      switcher.appendChild(button);
    }
  }

  const bar = document.getElementById('cosmos-bar');
  if (bar) {
    bar.innerHTML = '';
    bar.classList.remove('open');
  }
  renderCosmosTarget();
}

function controlCard(title: string): HTMLDetailsElement {
  const card = document.createElement('details');
  card.className = 'control-card';
  card.open = true;
  const summary = document.createElement('summary');
  summary.className = 'settings-label';
  summary.textContent = title;
  const body = document.createElement('div');
  body.className = 'control-card-body';
  card.append(summary, body);
  const appendChild = card.appendChild.bind(card);
  card.appendChild = <T extends Node>(node: T): T => {
    if (node === summary || node === body) {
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

function renderControl(): void {
  const scroll = document.getElementById('control-scroll');
  if (!scroll) {
    return;
  }
  const top = scroll.scrollTop;
  scroll.innerHTML = '';

  const hero = el('div', 'control-hero');
  hero.append(
    el('h1', undefined, 'Auggie'),
    el('p', undefined, 'Local and Cosmos controls, agent mode, and account settings.'),
  );
  const openLarge = el('button', 'choice-chip selected', 'Open full screen');
  openLarge.type = 'button';
  openLarge.addEventListener('click', () => post({ type: 'openControlPanel' }));
  hero.appendChild(openLarge);
  scroll.appendChild(hero);

  const surfaceCard = controlCard('SURFACE');
  const switcher = el('div', 'surface-switch');
  switcher.id = 'surface-switch';
  surfaceCard.appendChild(switcher);
  const cosmosHost = el('div', 'cosmos-bar open');
  appendCosmosOptions(cosmosHost);
  surfaceCard.appendChild(cosmosHost);
  scroll.appendChild(surfaceCard);
  renderSurfaceChrome();

  const modeCard = controlCard('AGENT MODE');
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

  const permissionCard = controlCard('PERMISSIONS');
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

  const toggleCard = controlCard('BEHAVIOR');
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

  const browserCard = controlCard('BROWSER');
  browserCard.appendChild(
    el(
      'div',
      'cosmos-hint',
      'Opens a shared browser tab in this window. Leave the address empty for a blank page, or enter a self-hosted GitLab URL and sign in there. Turn on Laser in that tab to circle what Auggie should click.',
    ),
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

  const webCard = controlCard('WEB AGENTS');
  webCard.appendChild(
    el(
      'div',
      'cosmos-hint',
      'A web agent is a Cosmos session: an expert, a cloud environment, and a file location. Connect a tool, then let Cosmos Advisor create the environment.',
    ),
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

  const modelCard = controlCard('MODEL');
  const details = el('details', 'model-dropdown') as HTMLDetailsElement;
  const currentModel = availableModels().find((model) => model.id === state.model);
  details.appendChild(el('summary', undefined, currentModel?.label ?? state.model));
  const models = el('div', 'settings-model-menu');
  for (const model of availableModels()) {
    const button = el(
      'button',
      `model-option${state.model === model.id ? ' selected' : ''}`,
      model.label,
    ) as HTMLButtonElement;
    button.type = 'button';
    button.addEventListener('click', () => {
      details.open = false;
      post({ type: 'setModel', model: model.id });
    });
    models.appendChild(button);
  }
  details.appendChild(models);
  modelCard.appendChild(details);
  const efforts = el('div', 'choice-scroll');
  for (const effort of ['low', 'medium', 'high'] as ThinkingEffort[]) {
    const button = el('button', `choice-chip${state.thinkingEffort === effort ? ' selected' : ''}`, effort);
    button.type = 'button';
    button.addEventListener('click', () => post({ type: 'setThinkingEffort', effort }));
    efforts.appendChild(button);
  }
  modelCard.appendChild(efforts);
  scroll.appendChild(modelCard);

  const savedCard = controlCard('SESSIONS');
  const newSession = el('button', 'choice-chip selected', 'New chat') as HTMLButtonElement;
  newSession.type = 'button';
  newSession.addEventListener('click', () => post({ type: 'newChat' }));
  savedCard.appendChild(newSession);
  if (!state.sessions.length) {
    savedCard.appendChild(el('div', 'cosmos-hint', 'Saved chats appear here after the first message.'));
  } else {
    for (const session of state.sessions.slice(0, 20)) {
      const button = el('button', 'history-item');
      button.type = 'button';
      button.append(
        el('strong', undefined, session.title || 'New chat'),
        el('small', undefined, session.updatedAt ? new Date(session.updatedAt).toLocaleString() : ''),
      );
      button.addEventListener('click', () => post({ type: 'openSession', sessionId: session.id }));
      button.addEventListener('contextmenu', (event) => openSessionMenu(event, 'local', session.id));
      const row = el('div', 'session-row');
      const remove = el('button', 'text-button', 'Delete') as HTMLButtonElement;
      remove.type = 'button';
      remove.addEventListener('click', () => post({ type: 'deleteSession', sessionId: session.id }));
      row.append(button, remove);
      savedCard.appendChild(row);
    }
  }
  for (const agent of state.cosmos.agents.slice(0, 20)) {
    const button = el('button', 'history-item');
    button.type = 'button';
    button.append(el('strong', undefined, agent.name || 'Cosmos chat'), el('small', undefined, 'Cosmos'));
    button.addEventListener('click', () => post({ type: 'openCosmosSession', agentId: agent.id }));
    button.addEventListener('contextmenu', (event) => openSessionMenu(event, 'cosmos', agent.id));
    savedCard.appendChild(button);
  }
  savedCard.appendChild(el('div', 'cosmos-hint', 'Right-click a local chat to push it to Cosmos, or a Cosmos chat to bring it local.'));
  scroll.appendChild(savedCard);

  const creditCard = controlCard('CREDITS');
  creditCard.appendChild(
    el(
      'div',
      'cosmos-hint',
      `This chat ${formatCredits(state.usage.sessionCredits, state.usage.sessionUnit)} · All tracked chats ${formatCredits(state.usage.overallCredits, state.usage.overallUnit)}`,
    ),
  );
  const refreshCredits = el('button', 'text-button', 'Refresh usage');
  refreshCredits.type = 'button';
  refreshCredits.addEventListener('click', () => post({ type: 'refreshUsage' }));
  creditCard.append(refreshCredits, el('div', 'cosmos-hint', state.usage.note));
  scroll.appendChild(creditCard);

  const account = controlCard('ACCOUNT');
  account.appendChild(el('div', 'cosmos-hint', state.auth.message || 'Account'));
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
