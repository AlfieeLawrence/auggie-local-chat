import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveAuggiePath } from './auggiePath';
import { runAuggie, runNpm } from './cliRunner';

export type SetupPhase = 'checking' | 'ok' | 'cli_missing' | 'not_signed_in';

export interface AuthSnapshot {
  phase: SetupPhase;
  cliInstalled: boolean;
  cliVersion?: string;
  signedIn: boolean;
  accountLabel?: string;
  message: string;
}

function sessionPath(): string {
  return path.join(os.homedir(), '.augment', 'session.json');
}

let cliProbeCache:
  | { at: number; path: string; value: { installed: boolean; version?: string } }
  | undefined;

export function isCliInstalled(auggiePath = 'auggie'): boolean {
  const resolved = resolveAuggiePath(auggiePath);
  if (resolved.startsWith('node ')) {
    const mjs = resolved.slice('node '.length).trim();
    return fs.existsSync(mjs);
  }
  return false;
}

export async function probeCli(
  auggiePath = 'auggie',
): Promise<{ installed: boolean; version?: string }> {
  if (
    cliProbeCache &&
    cliProbeCache.path === auggiePath &&
    Date.now() - cliProbeCache.at < 60_000
  ) {
    return cliProbeCache.value;
  }

  if (isCliInstalled(auggiePath)) {
    const result = await runAuggie(['--version'], { auggiePath, timeoutMs: 15000 });
    const text = `${result.stdout}\n${result.stderr}`;
    const match = text.match(/(\d+\.\d+\.\d+)/);
    const value = { installed: true, version: match?.[1] };
    cliProbeCache = { at: Date.now(), path: auggiePath, value };
    return value;
  }

  const result = await runAuggie(['--version'], { auggiePath, timeoutMs: 15000 });
  const text = `${result.stdout}\n${result.stderr}`;
  const match = text.match(/(\d+\.\d+\.\d+)/);
  if (result.code === 0 || match) {
    const value = { installed: true, version: match?.[1] };
    cliProbeCache = { at: Date.now(), path: auggiePath, value };
    return value;
  }
  if (/ENOENT|not recognized|Cannot find|not found/i.test(text)) {
    const value = { installed: false };
    cliProbeCache = { at: Date.now(), path: auggiePath, value };
    return value;
  }
  const value = { installed: false };
  cliProbeCache = { at: Date.now(), path: auggiePath, value };
  return value;
}

export async function isSignedIn(): Promise<boolean> {
  try {
    const { resolveAugmentCredentials } = await import('@augmentcode/auggie-sdk');
    await resolveAugmentCredentials();
    return true;
  } catch {
    // fall through
  }
  try {
    const raw = fs.readFileSync(sessionPath(), 'utf8');
    const json = JSON.parse(raw) as { accessToken?: string; apiKey?: string; token?: string };
    return Boolean(json.accessToken || json.apiKey || json.token);
  } catch {
    return false;
  }
}

export async function getAuthSnapshot(auggiePath = 'auggie'): Promise<AuthSnapshot> {
  const cli = await probeCli(auggiePath);
  if (!cli.installed) {
    return {
      phase: 'cli_missing',
      cliInstalled: false,
      signedIn: false,
      message:
        'Auggie CLI is not installed. Install it to use chat, models, and MCP with your Augment account.',
    };
  }

  const signedIn = await isSignedIn();
  if (!signedIn) {
    return {
      phase: 'not_signed_in',
      cliInstalled: true,
      cliVersion: cli.version,
      signedIn: false,
      message: 'Sign in with your Augment account to load allowed models and team MCP connectors.',
    };
  }

  let accountLabel: string | undefined;
  try {
    const raw = fs.readFileSync(sessionPath(), 'utf8');
    const json = JSON.parse(raw) as { email?: string; user?: { email?: string }; tenant?: string };
    accountLabel = json.email || json.user?.email || json.tenant;
  } catch {
    // ignore
  }

  return {
    phase: 'ok',
    cliInstalled: true,
    cliVersion: cli.version,
    signedIn: true,
    accountLabel,
    message: accountLabel ? `Signed in as ${accountLabel}` : 'Signed in to Augment',
  };
}

export async function installCli(): Promise<{ ok: boolean; detail: string }> {
  const result = await runNpm(['install', '-g', '@augmentcode/auggie'], {
    timeoutMs: 5 * 60_000,
  });
  const detail = (result.stdout || result.stderr || '').trim();
  if (result.code === 0) {
    return { ok: true, detail: detail || 'Auggie CLI installed.' };
  }
  return {
    ok: false,
    detail: detail || 'Install failed. Run manually: npm install -g @augmentcode/auggie',
  };
}

/** Windows-safe shell command that avoids PowerShell blocking *.ps1 shims. */
export function windowsSafeAuggieCommand(args: string[], auggiePath = 'auggie'): string {
  const resolved = resolveAuggiePath(auggiePath);
  if (resolved.startsWith('node ')) {
    const mjs = resolved.slice('node '.length).trim();
    const quoted = mjs.includes(' ') ? `"${mjs}"` : mjs;
    return `node ${quoted} ${args.join(' ')}`.trim();
  }
  if (process.platform === 'win32') {
    // Prefer .cmd over .ps1 so PowerShell execution policy does not block.
    return `auggie.cmd ${args.join(' ')}`.trim();
  }
  return `auggie ${args.join(' ')}`.trim();
}

export async function startInteractiveLogin(auggiePath = 'auggie'): Promise<void> {
  const command = windowsSafeAuggieCommand(['auth', 'login'], auggiePath);
  const options: vscode.TerminalOptions = { name: 'Auggie Login' };
  if (process.platform === 'win32') {
    // Force cmd.exe — VS Code/Insiders often default to PowerShell, which
    // refuses to load npm's auggie.ps1 under Restricted execution policy.
    options.shellPath = 'cmd.exe';
    options.shellArgs = ['/d', '/k'];
  }
  const existing = vscode.window.terminals.find((t) => t.name === 'Auggie Login');
  const terminal = existing ?? vscode.window.createTerminal(options);
  terminal.show(true);
  terminal.sendText(command);
}

export async function logout(): Promise<{ ok: boolean; detail: string }> {
  const result = await runAuggie(['auth', 'logout'], { timeoutMs: 30_000 });
  if (result.code === 0) {
    return { ok: true, detail: 'Signed out of Augment on this machine.' };
  }
  try {
    const p = sessionPath();
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
      return { ok: true, detail: 'Local Augment session removed.' };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: message };
  }
  return {
    ok: false,
    detail: (result.stderr || result.stdout || 'Logout failed').trim(),
  };
}

export async function openAuthSettings(): Promise<void> {
  await vscode.commands.executeCommand(
    'workbench.action.openSettings',
    '@ext:augment-local.auggie-local-chat',
  );
}
