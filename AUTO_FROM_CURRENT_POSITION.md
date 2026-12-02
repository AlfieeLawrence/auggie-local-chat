# Auggie Local Chat — Current Position Handoff (for Auto)

**Date:** 2026-03-02  
**Repo:** `AlfieeLawrence/auggie-local-chat` (private GitHub)  
**Local path:** `c:\Users\alfie\Local Documents\augment-codevscode extension`  
**Shipped version:** `0.3.0` (`7cec126` — *Release 0.3.0 pre-Auto UI and review improvements*)  
**Working tree:** uncommitted audit fixes on top of 0.3.0 (`auggieManager.ts`, `chatViewProvider.ts`, `mcpStatus.ts`)

Use this file with the original design specs (`auggie_local_chat_vs_code_extension_design_*.md`) to decide **how to start Auto** from the real product, not from a greenfield scaffold.

---

## 1. What “Auto” means here (do not confuse terms)

There are three different “auto” ideas in play. Treat them separately:

| Term | Meaning in this project | Status |
| --- | --- | --- |
| **Auto (model)** | Per-turn model routing: pick a model from the account catalog for each reply (design docs call this **Prism (Auto)**). UI copy already mentions Auto; host still routes as a **fixed** selected model. | **Next big feature — not done** |
| **Autopilot (mode)** | One of five app modes: `interactive` / `ask` / `plan` / `debug` / `autopilot`. Autopilot = more autonomous agent behaviour, still subject to permission prompts. | **Shipped** |
| **Allow all (permissions)** | Permission profile `allow_all` (plus `manual` / `assisted`). Design docs used `permissionMode: auto \| ask`; product replaced that. | **Shipped** (different naming) |

**Starting Auto = implement real per-turn model routing**, wired through the existing `TurnModelRoute` / picker / reply labels, without ripping out Cosmos, review, or background tasks.

---

## 2. Design docs vs reality

Uploaded design docs (`design_1`, `design_2`) describe a **minimal Copilot-style Activity Bar chat**:

- Single activity-bar webview
- Models: hard-coded `prism` / sonnet / opus / haiku / gpt5
- `permissionMode`: `auto` | `ask`
- No Cosmos, no secondary sidebar, no review Keep/Undo, no shared browser, no background subtasks

**Do not rebuild from those docs.** They are a historical baseline / product north star for “Copilot feel,” not the current architecture. The live extension is a large intentional superset.

### Design checklist that is already true

- Standalone VS Code chat, no GitHub account for the chat itself
- Local `auggie` CLI + `@augmentcode/auggie-sdk` (ACP over stdio)
- Workspace binding + multi-root + `--add-workspace` external folders
- Streaming thinking accordion, tool cards, markdown, Copy / Insert
- VS Code tools for active editor, tabs, diagnostics, open file
- CSP nonce, `retainContextWhenHidden`, esbuild → `dist/extension.js` + `dist/webview.js`

### Where the product intentionally diverged

- Chat lives in the **secondary sidebar**; Settings on the **activity bar**; Usage in the **bottom panel** / status-bar quick pick
- Permissions: `manual` | `assisted` | `allow_all` (+ terminal sandbox guard)
- Modes: Interactive, Ask, Plan, Debug, Autopilot
- Local **and Cosmos** surfaces (Cosmos can run **without** a local folder)
- Account-driven model catalog (not a hard-coded enum); **Prism filtered out of the picker for now**
- Per-file edit review (Keep / Undo / turn restore), background local subtasks, shared browser (CDP in-editor tab), MCP merge, usage ledger, sessions, push/bring

---

## 3. What has been built so far

### Releases

| Version | Commit | Notes |
| --- | --- | --- |
| 0.1.0 | `81e0eec` | Initial ship: local + Cosmos sidebar |
| 0.2.0 | `e6a0063` | Trial package for another machine (Mac paths, etc.) |
| 0.3.0 | `7cec126` | Pre-Auto UI + review improvements, model profiles, background tasks, richer chat UX |

Distribute via private GitHub Releases as `.vsix` (`npm run package`). Install with `code` / `code-insiders --install-extension … --force`.

### Major feature inventory (shipped)

**Chat & agent**

- Streaming ACP: thoughts, text, tools, permissions
- Prompt queue + interrupt while streaming
- `@` context menu (file, folder, diff, terminal, past session)
- `/explain`, `/fix`, `/test`, `/doc`
- Pasted screenshots
- AGENTS.md / `.github/copilot-instructions.md` loaded into prompts
- Clickable `file:line` references + compact per-turn activity list
- Git identity hard rule: never Co-authored-by / Signed-off-by / rewrite authorship / change git config

**Models (pre-Auto)**

- Refresh allowed models from the signed-in Augment account on launch
- First-run: install CLI → sign in → choose default model
- `modelProfiles.ts`: normalize catalog rows, infer provider / cost / quality / capabilities
- Per-reply model + provider labels via `TurnModelRoute`
- `routeForFixedModel()` only — **no automatic picker yet**
- Prism / Auto router IDs are **stripped from the UI list** on purpose until Auto routing exists

**Edit review**

- Snapshot before/after per changed file for a turn
- Stage pending edits for Keep / Undo / undo whole turn
- Side-by-side diff via `vscode.diff`
- Up to 12 recent review turns under `globalStorageUri/agent-changes/`

**Background subtasks (Local only)**

- `vscode_spawn_subtask` / `vscode_get_subtask_status`
- Separate `AuggieManager` sessions, max 3 running
- Own panel + review cards; approvals surface in main chat

**Local / Cosmos**

- Surface switcher; Cosmos without requiring a local folder
- Environments, projects (“file locations”), experts, agents, integrations
- Create env / project from UI; VFS upload on pin / drop / explicit share only
- Push chat to Cosmos / Bring Cosmos chat to Local (transcript handoff, not full workspace upload)

**Shared browser**

- Headless Chrome/Edge CDP + VS Code webview screencast tab
- Laser / markup → highlight prompt to agent
- Tools: `vscode_browser_read|go|click|type|scroll|press_key`
- Not Simple Browser; not Playwright MCP

**MCP**

- Merge Augment + Cursor/VS Code `mcp.json` into `merged-mcp.json` when `importIdeMcp` is true
- Cosmos connectors via web URL
- Assisted profile asks before MCP / risky tools

**Auth / packaging**

- First-launch CLI install + login prompts
- Windows: resolve `auggie` via `node …/auggie-v2.mjs` / `auggie.cmd` (PowerShell often blocks `.ps1`)
- Mac: Homebrew paths included
- Production VSIX: `node esbuild.js --production`, `--no-dependencies`

### Source map (current tree)

```text
src/
  extension.ts            # activate; register chat/control/status + commands
  chatViewProvider.ts     # main host: messaging, Cosmos, review, subtasks, status
  controlViewProvider.ts  # activity-bar Settings + bottom Usage webviews
  auggieManager.ts        # SDK client, CLI args, ACP → webview messages, prompts
  vscodeTools.ts          # editor/browser/git/move/subtask tools
  types.ts                # shared message contracts
  modelProfiles.ts        # catalog normalization + fixed route helper
  models.ts               # account model refresh / default validation
  sharedBrowser.ts        # CDP browser panel
  cosmosCatalog.ts        # Cosmos CLI wrappers
  mcpStatus.ts            # discover + write MCP configs
  sessionJournal.ts       # per-session transcript / context usage
  sessionHandoff.ts       # cross-folder continuity
  usageLedger.ts          # local credit totals from session stats
  auth.ts / cliRunner.ts / auggiePath.ts
  gitIdentity.ts / gitInfo.ts
  sdkPermissionBridge.ts
  webview/main.ts         # chat UI
media/webview.css
```

### Hard product constraints (still in force)

- Do **not** invent plan quota / reset dates; credits come from Auggie session stats + local ledger
- Do **not** invent co-authors or change git config; commits as Alfie alone
- Cosmos must not force a local folder picker on surface switch
- Status bar Auggie item opens usage actions — does **not** steal focus to chat
- Prefer `npm run build` / `npm run package` (esbuild); do not hang on full `tsc` of the SDK bundle

---

## 4. Uncommitted work (on top of 0.3.0)

Audit pass after re-reading the design baseline. **Not committed / not released yet.**

1. **ACP text chunks** — `extractTextContent` now flattens array / nested content (array payloads were previously dropped).
2. **MCP + shared browser** — shared browser no longer forces writing a full IDE MCP merge; browser is CDP + `vscode_browser_*` only.
3. **Edit review reliability** — create/delete FS watchers during active turns; if a tool event arrives after the write, fall back to `git show HEAD:path` for Undo baseline.
4. **Background tool logs** — end-of-tool log used missing `title`; now uses `summary`.

Build verified with `node esbuild.js` after those edits.

---

## 5. Auto — current scaffolding vs gap

### Already in place (reuse these)

- Account model list with profiles (`AvailableModel`, cost/quality/capabilities, provider)
- UI strings and settings catalog text that assume Auto will prefer profiled models
- `TurnModelRoute { modelId, modelLabel, provider, routeReason? }` on `turnStart` / `turnEnd`
- Reply chrome shows model meta + `routeReason`
- `AuggieManager.setModelForNextTurn(modelId)` + `sendPrompt(..., route?)`
- Background subtasks already pick a route via `routeForSubtask()` (still fixed today)
- Prism intentionally excluded from selectable lists in `models.ts` / webview until routing lands

### Not done (this is the Auto work)

```ts
// chatViewProvider.ts today — fixed only
private routeForTurn(): TurnModelRoute {
  const model = this.models.find((c) => c.id === this.model);
  this.runtimeModel = this.model;
  return routeForFixedModel(model, this.model);
}
```

Missing pieces typically needed for Auto:

1. **Selection semantics** — e.g. picker values like `auto` / `auto:low|medium|high` vs a fixed model id; persist in `auggieChat.defaultModel` or a dedicated setting.
2. **Router implementation** — given prompt + attachments + effort + profiles, choose one account-available model; set `routeReason` for the UI.
3. **Wire `routeForTurn(prompt, attachments)`** (and subtask routing policy: same Auto? cheaper model? fixed?).
4. **Clarify Prism** — call Augment’s `prism` CLI/model if that *is* the official router, **or** keep client-side routing and never send `prism` as the runtime model (current code leans client-side by filtering Prism out).
5. **Default after sign-in** — design wants Prism/Auto default; product currently prefers a non-Prism account default (`sonnet4.5` setting default).
6. **UI** — model `<select>` aria-label already says “Auto effort level or fixed model,” but options are still fixed models only; add Auto entries without breaking Cosmos / settings popovers.
7. **Credits honesty** — after Auto replies, keep showing measured session credit deltas; do not invent router pricing.

### Design-doc Auto/Ask permissions

Do **not** reintroduce `permissionMode: auto|ask` as a breaking rename. Map conceptually:

- Design `auto` ≈ product `allow_all` (with optional sandbox terminal still asking for bash)
- Design `ask` ≈ product `manual` or `assisted`

---

## 6. Suggested evaluation / start plan for the other AI

### Evaluate first

1. Does Augment expose a real **`prism`** (or equivalent) model id that routes server-side for this account? If yes, Auto may be “select prism + show resolved model from session updates.” If no, implement client-side routing on `modelProfiles`.
2. What should the **user-visible** Auto control be: one Auto item, or Auto + effort tiers?
3. Should Autopilot mode force Auto routing, or stay orthogonal?
4. Should background subtasks use Auto, a cheaper fixed model, or inherit the parent route?

### Recommended implementation order

1. Decide Prism-vs-client-router (single decision; don’t half-do both).
2. Extend types/settings for Auto selection without breaking saved `defaultModel` for fixed ids.
3. Implement `routeForTurn(prompt, attachments)` + tests/fixtures against a sample catalog.
4. Update webview model menu + settings catalog copy to match behaviour.
5. Show `routeReason` clearly on each reply; keep fixed-model path unchanged.
6. Package `0.3.1` or `0.4.0` VSIX; verify on Windows + Mac (Node + signed-in auggie).

### Out of scope for “start Auto”

- Rewriting the extension to match design_2’s activity-bar-only layout
- Removing Cosmos / review / browser
- Replacing permission profiles with design’s two-mode toggle
- Adding Co-authored-by or fake usage quotas

---

## 7. How to run / package

```bash
npm install
npm run build          # esbuild extension + webview
npm run package        # production VSIX
# F5 → "Run Auggie Local Chat Extension"
```

Publisher: `augment-local`  
Name: `auggie-local-chat`  
Main: `./dist/extension.js`

---

## 8. One-paragraph brief for the other model

We already have a production-shaped VS Code extension (0.3.0) that is far past the original Copilot-sidebar design: secondary-sidebar chat, Cosmos, MCP, edit review, background subtasks, shared browser, account model catalog, and fixed-model `TurnModelRoute` plumbing. “Auto” still means **per-turn model routing**; UI/profile scaffolding exists, but `routeForTurn()` only returns the fixed selected model and Prism is filtered out. Start from this codebase: implement routing (or official Prism), wire selection + `routeReason`, leave the rest of the product intact. Uncommitted audit fixes improve ACP array text, MCP gating, and review capture—commit/package those with or before the Auto release.
