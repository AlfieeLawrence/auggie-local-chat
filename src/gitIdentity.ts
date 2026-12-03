/**
 * Loaded on every Auggie launch via `--rule`.
 * Do not also prepend this into chat prompts — Cosmos titles/transcripts
 * would become "Git identity" and reopen as that text.
 */
export const GIT_IDENTITY_RULE = `# Git identity

When you commit, push, merge, rebase, cherry-pick, tag, or open a pull request:

- Use only the git identity already configured for the user. Never change git config.
- Never add Co-authored-by, Signed-off-by, Helped-by, or any other trailer that names an assistant, model, bot, tool, or IDE.
- Never pass --author, --trailer, or a message that credits anyone except the user.
- Never amend, rebase, squash, or merge in a way that adds a second author.
- If a hook or template inserts a co-author trailer, remove it before the command finishes.
- Push and merge the user's commits as they are. Do not rewrite authorship.
`;

const SECTION_HEADER = /^\[[^\]]+\]/;

/** True when a Cosmos/local title was derived from the git-identity rule text. */
export function isGitIdentityTitle(title: string): boolean {
  const trimmed = title.replace(/\s+/g, ' ').trim();
  return /^#?\s*git identity\b/i.test(trimmed);
}

/**
 * Recover the real user request from an assembled prompt that was stored in
 * Cosmos (legacy turns put the git-identity / mode preamble first).
 */
export function extractVisibleUserText(text: string): string {
  const source = text.trim();
  if (!source) {
    return '';
  }

  const marked = /\n\[User request\]\n([\s\S]*)$/i.exec(source);
  if (marked?.[1]?.trim()) {
    return marked[1].trim();
  }

  const looksLikePreamble =
    /^#\s*Git identity\b/i.test(source) ||
    /^\[Repository\]/i.test(source) ||
    /^\[Operating Mode/i.test(source) ||
    /^\[Cosmos\]/i.test(source) ||
    /^\[File Change Review\]/i.test(source) ||
    /^\[Mode switching\]/i.test(source);

  if (!looksLikePreamble) {
    return source;
  }

  const parts = source.split(/\n\n+/);
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]?.trim() ?? '';
    if (!part) {
      continue;
    }
    if (/^#\s*Git identity\b/i.test(part)) {
      continue;
    }
    if (SECTION_HEADER.test(part)) {
      continue;
    }
    return part;
  }

  return source;
}

/** Display title for Cosmos history when the cloud name is the leaked preamble. */
export function sanitizeCosmosDisplayName(name: string, fallbackId = ''): string {
  const trimmed = name.replace(/\s+/g, ' ').trim();
  if (!trimmed || isGitIdentityTitle(trimmed) || /^\[(Repository|Operating Mode|Cosmos)\b/i.test(trimmed)) {
    const short = fallbackId.trim().slice(0, 8);
    return short ? `Cosmos chat ${short}` : 'Cosmos chat';
  }
  return trimmed.slice(0, 120);
}
