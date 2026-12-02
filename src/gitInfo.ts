import { execFile } from 'child_process';

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: 20000 }, (error, stdout, stderr) => {
      const text = `${stdout ?? ''}${stderr ?? ''}`.trim();
      resolve(text || (error instanceof Error ? error.message : 'Git command failed.'));
    });
  });
}

export async function readGitOverview(cwd: string | null): Promise<string> {
  if (!cwd) {
    return 'No folder is open, so there is no git worktree to inspect.';
  }
  const [status, branches, worktrees] = await Promise.all([
    git(cwd, ['status', '-sb']),
    git(cwd, ['branch', '-vv']),
    git(cwd, ['worktree', 'list']),
  ]);
  return [`Status:\n${status}`, `Branches:\n${branches}`, `Worktrees:\n${worktrees}`].join('\n\n');
}

export async function checkoutGitBranch(cwd: string, branch: string): Promise<string> {
  if (!/^[\w./-]+$/.test(branch)) {
    return 'That branch name was not accepted.';
  }
  return git(cwd, ['checkout', branch]);
}
