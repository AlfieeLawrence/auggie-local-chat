import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveAuggiePath } from './auggiePath';

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function auggieNoWorkspaceDirectory(): string {
  const directory = path.join(os.tmpdir(), 'auggie-cli-no-workspace');
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

/**
 * Run the auggie CLI with args. Uses the same Windows-safe path resolution
 * as the ACP client (`node …/auggie-v2.mjs …`).
 */
export function runAuggie(
  args: string[],
  options?: { cwd?: string; timeoutMs?: number; auggiePath?: string },
): Promise<RunResult> {
  const resolved = resolveAuggiePath(options?.auggiePath ?? 'auggie');
  const parts = resolved.trim().split(/\s+/);
  const command = parts[0];
  const commandArgs = [...parts.slice(1), ...args];

  return new Promise((resolvePromise) => {
    const child = spawn(command, commandArgs, {
      cwd: options?.cwd?.trim() || auggieNoWorkspaceDirectory(),
      env: { ...process.env },
      windowsHide: true,
      shell: false,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer =
      options?.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              child.kill();
              settled = true;
              resolvePromise({ code: null, stdout, stderr: stderr + '\n[timeout]' });
            }
          }, options.timeoutMs)
        : undefined;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      resolvePromise({ code: 1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      resolvePromise({ code, stdout, stderr });
    });
  });
}

export function runNpm(
  args: string[],
  options?: { timeoutMs?: number },
): Promise<RunResult> {
  const isWin = process.platform === 'win32';
  const command = isWin ? 'npm.cmd' : 'npm';
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      env: { ...process.env },
      windowsHide: true,
      shell: isWin,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer =
      options?.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              child.kill();
              settled = true;
              resolvePromise({ code: null, stdout, stderr: stderr + '\n[timeout]' });
            }
          }, options.timeoutMs)
        : undefined;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      resolvePromise({ code: 1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      resolvePromise({ code, stdout, stderr });
    });
  });
}
