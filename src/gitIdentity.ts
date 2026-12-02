/**
 * Loaded on every Auggie launch and repeated in each prompt.
 * Git operations must stay under the user's own identity.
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
