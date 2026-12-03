# Auggie Local Chat — Handoff (where we are)

**Date:** 2026-12-03  
**Product:** VS Code extension `auggie-local-chat` (publisher `augment-local`)  
**Version on disk:** `0.7.13`  
**Git:** tag/release target `0.7.13` (Cosmos timeouts, New chat surface, lazy tabs)  
**Remote:** https://github.com/AlfieeLawrence/auggie-local-chat (private)  
**Local path:** `c:\Users\alfie\Local Documents\augment-codevscode extension`  
**VSIX:** `auggie-local-chat-0.7.13.vsix`

Use this file to bring another human/agent up to speed. Prefer this over chat history.

---

## 1. What this is

Standalone **agentic chat** for VS Code / Insiders / Cursor, powered by the local **`auggie` CLI** via `@augmentcode/auggie-sdk` (ACP over stdio). No GitHub account required for chat.

| Surface | Where | Purpose |
| --- | --- | --- |
| Chat | Secondary sidebar | Main conversation |
| Settings | Activity bar | Modes, permissions, Cosmos, Auto Routing |
| Usage | Bottom panel + status-bar sparkle | Credits / context / quick actions |

Surfaces: **Local** (ACP + Auto) and **Cosmos** (in-extension chat via CLI auth). Cosmos never uses bare `--cloud`; first send creates one session with `--space-id` + project attach, then all turns use `--cloud-agent <id>`. Auto is Local-only.

---

## 2. Git / release state

| Ref | Notes |
| --- | --- |
| `81e0eec` | 0.1.0 initial ship |
| `e6a0063` | 0.2.0 multi-machine trial |
| `7cec126` | 0.3.0 pre-Auto UI + review + background tasks |
| `d15f93b` | Audit patches (ACP text arrays, MCP gate, review capture) |
| **0.5.0** | Auto Router (Efficient / Regular / Max) + history/Cosmos polish + Node 22 / audit-clean deps |
| **0.6.0** | Brief web-access experiment |
| **0.6.1** | In-extension Cosmos again: one bound `--cloud-agent` session + location; Auto Local-only |
| **0.6.4** | Drop duplicate top Cosmos bar; expert picker (not mode/permissions); default `cosmosExpertId`; history open via `session sync` + `--cloud-agent`/`--session` |
| **0.6.5** | Copilot-style in-place change tally (Keep/Undo, no staging block); slim composer; file edits auto-allow; Approve similar session/workspace |

**Authoring rule:** Never add `Co-authored-by`, never change git config, never rewrite authorship. Commits as Alfie alone.

**Next human step:** Finish Part 2 live smoke (§10). Push/release when happy.

---

## 3. What landed in 0.4.0 → shipped as 0.5.0

### Auto modes (client-side; not Prism)

Three virtual picker ids in `auggieChat.defaultModel`:

| Id | UI label | Behaviour |
| --- | --- | --- |
| `auto:efficient` | Auto Efficient | Lowest blended cost that still clears the **role quality floor** |
| `auto` | Auto Regular | Balanced value (role fit + soft quality, frontier soft-penalized). **Saved `defaultModel: "auto"` still means Regular** — no remapping needed |
| `auto:max` | Auto Max | Strongest suitable (quality-first) |

**Hard rule:** These ids must **never** be passed to the Auggie ACP/CLI as `--model`. Only concrete catalog model ids go to ACP. (Bug that caused repeated *ACP connection closed* banners — fixed; see §6.)

### Routing stack

1. **Pin** (`auggieChat.auto.roleOverrides`)  
2. **Catalog metadata score** (`selectModelForRole` in `modelProfiles.ts`)  
3. **Name-pattern fallback** (`ROLE_FAMILY_PATTERNS`)

Cost signal uses **output-weighted blend:** `0.25 * input + 0.75 * output` (`blendedPricePerMillion`), then `costTier` if prices missing.

Role quality floors stay in force for **all** Auto modes (coding/heavy ≥ strong). Efficient must **not** drop multi-file/debug onto Luna/Haiku just because they are cheap.

Other Auto behaviour:

- Effort-then-model escalation (`notify` / `confirm` / `off`)
- Same-turn escalation hold (composer stays busy across retry / confirm)
- Permission **Deny** + **Interrupt** → never escalate (`shouldAutoEscalate`; status `denied` / `cancelled`)
- Stickiness keyed on `(sessionId, autoMode)` within 5 minutes
- Subtask `inherit` uses **active turn** route
- Plain-language `routeReason` + fallback notes
- Dual-file memory: `events.csv` + `state.md`

### Explicitly out of original polish plan (but present)

- **Auto Efficient was added** (Codex) after the polish plan said “do not add a 3rd Efficient mode.” It was kept, then hardened (quality floor + pricing + tests). Do not remove without product decision.
- Still **do not** add automatic multi-subtask decomposition.

### 0.5.0 packaging extras

- `engines.vscode` `^1.100.0`, `engines.node` `>=22`, esbuild target `node22`
- `@types/node` ^24, `zod` ^4.6.7, npm overrides for `undici` / `zod` → **`npm audit`: 0**
- Production minify VSIX ~878KB

---

## 4. Tech / build

- TypeScript → esbuild → `dist/extension.js` + `dist/webview.js`
- Scripts: `npm run build` · `npm run test:auto-router` · `npm run package`
- Prefer esbuild; don’t hang on full-project `tsc` against the SDK
- Windows: resolve `auggie` via `node …/auggie-v2.mjs` / `auggie.cmd`

```bash
npm install
npm run build
npm run test:auto-router
npm run package
# Install:
# code-insiders --install-extension auggie-local-chat-0.5.0.vsix --force
# cursor --install-extension auggie-local-chat-0.5.0.vsix --force
# Then: Developer: Reload Window
```

Needs Node ≥ 22, VS Code/Cursor ≥ 1.100, signed-in `auggie`, Chrome/Edge for shared browser.

---

## 5. Source map (Auto-critical)

| File | Role |
| --- | --- |
| `src/autoRouter.ts` | Turn routing, stickiness, escalation |
| `src/modelProfiles.ts` | Eligible catalog, role pick scorers, cost blend |
| `src/autoMemory.ts` | `events.csv` + rolling `state.md` |
| `src/models.ts` | Default model picker (includes Auto trio) |
| `src/auggieManager.ts` | ACP client; never seed virtual Auto ids |
| `src/chatViewProvider.ts` | Webview bridge, Auto settings, credit bind, Secure Store prompts |
| `src/secretsManager.ts` | VS Code SecretStorage key-pair index + values |
| `src/postgresConnections.ts` | Read IDE `pgsql.connections` profiles (no passwords) |
| `src/sessionJournal.ts` | Local session meta/transcript |
| `src/cosmosCatalog.ts` | Cosmos list/rename/archive/pin/delete |
| `src/webview/main.ts` + `media/webview.css` | Chat + settings UI |

---

## 6. ACP Auto id bug (fixed)

Feeding `auto` / `auto:efficient` / `auto:max` into ACP `--model` closes the session immediately and stacked “ACP connection closed” banners. Client routes to a concrete catalog id first; only that id reaches ACP.

---

## 7. Settings keys (Auto)

Under `auggieChat.auto.*`: eligibility, role overrides, escalation policy, subtask policy, memory. Defaults in `DEFAULT_AUTO_SETTINGS` (`src/types.ts`).

---

## 8. On-disk paths

- Local sessions under the extension global storage journal dirs
- Auto memory: `auto-memory/.../events.csv` + `state.md`
- `session-handoff.json`
- Shared browser profile: `~/.augment/auggie-shared-browser`

---

## 9. Automated verification (Part 1) — GREEN

Last full run this session: **all PASS**, then VSIX packaged + installed (pre-release hardening included).

| Suite | Coverage | Status |
| --- | --- | --- |
| `modelProfiles.test.ts` | T1.1–T1.7 (strict blocked Auto when all disabled) | PASS |
| `autoRouter.test.ts` | T0, T2–T5, T6.1–T6.8 (Efficient≠Regular≠Max, manual retry under `off`, scoped deny flags) | PASS |
| `autoMemory.test.ts` | T6.1–T6.8 (rolling `state.md` ≤18 entries / ~4KB) | PASS |
| build + package | `auggie-local-chat-0.5.0.vsix` (production **minify** on) | PASS |
| security review | Path containment + Cosmos UUID checks; no open medium+ | PASS |
| full audit fixes | Continuity restarts, effort persist, journal flush, Auto settings picker, history sticky/select, control focus, credit bind | PASS |

**Pre-release hardening landed:**
1. Efficient / Regular / Max genuinely distinct scorers  
2. All-disabled Auto → blocked route (no Prism / no exclusion bypass)  
3. Manual “Retry with heavier model” works when escalation policy is `off`  
4. Permission Deny scoped to the live turn / subtask turn only  
5. Effort unsupported on model swap → downgrade/omit (no hard ACP kill)  
6. Escalation hold released in `try/finally`  
7. Dispose cancels background subtasks + main ACP client  
8. Empty catalog at bootstrap → auth/offline message, no restart loop  
9. Session history polish: rename / duplicate / copy / export; search; model·effort badge; Select mode bulk delete; Cosmos delete via `auggie cloud session delete --force`  
10. Production esbuild `minify`; session path containment for delete/open/duplicate/rename/transcript  
11. Settings MODEL picker includes Auto Efficient / Regular / Max + Choose default model…  
12. Node 22 engines/target + audit-clean dependency overrides  

---

## 9b. Session list UX (recent)

Local right-click: **Open · Rename · Duplicate · Copy transcript · Export transcript… · Push to Cosmos · Delete**.  
History popover: search, last model·effort badge, **Select** mode (Select all / Delete N) for local + Cosmos.  
Cosmos right-click: **Open · Rename · Pin/Unpin · Archive/Unarchive · Bring to local · Delete**.  
Cosmos history: search, Show/Hide archived, pinned grouping via `list-pinned` + session CLI.  
Settings → Saved chats still has an inline Delete button for local sessions.

**Possible follow-ups (not built):** bulk archive/pin; Cosmos Space filters in the sidebar.

---

## 10. Part 2 — Live smoke (still manual)

Run after Reload with signed-in `auggie` (F5 or installed VSIX).

### UI
- [ ] Model select shows **Auto Efficient**, **Auto Regular**, **Auto Max**; Prism absent
- [ ] Auto turn: live pill on `turnStart`; footer keeps model/provider/effort/reason/credits
- [ ] No stacking “ACP connection closed” banners when changing permissions/mode with Auto selected

### Routing / ACP
- [ ] `/explain` → triage; `plan` refactor → planning **without wiping context**
- [ ] Short follow-up within 5 min → cache-sticky; switching Efficient↔Regular↔Max breaks stickiness

### Escalation
- [ ] Escalation **confirm** → Approve / Pick / Cancel; composer stays busy until resolved
- [ ] Interrupt → cancelled, no escalate; Deny on terminal/MCP → denied, no escalate
- [ ] **Retry with heavier model** climbs ladder

### Settings / memory / Cosmos
- [ ] Disable model in Auto eligibility → never picked; role pin works; Reset restores defaults
- [ ] After edits: `auto-memory/.../events.csv` + `state.md`; “why” Q&A uses triage + state.md
- [ ] Cosmos with no local folder + Auto: no forced folder picker; memory still writes

### Regression
- [ ] Status bar → usage actions (not chat focus)
- [ ] Agent git still no Co-authored-by / no git config edits

---

## 11. Release contents (0.5.0)

**New:**  
`src/autoRouter.ts`, `src/autoRouter.test.ts`, `src/autoMemory.ts`, `src/autoMemory.test.ts`, `src/modelProfiles.test.ts`, `scripts/run-auto-tests.js`, `REPO_HANDOFF.md`

**Changed:**  
`package.json` (0.5.0 + auto settings + engines/overrides + test script), `types.ts`, `modelProfiles.ts`, `models.ts`, `auggieManager.ts`, `chatViewProvider.ts`, `sessionHandoff.ts`, `webview/main.ts`, `media/webview.css`, `README.md`, `.vscodeignore`, esbuild target

**Deleted:** `AUTO_FROM_CURRENT_POSITION.md` (replaced by this handoff)

---

## 11b. 0.7.0 Secure Store

- In-chat **Secure store** card (`secretRequest`) for username/password without typing into the prompt
- Pulls IDE Postgres profiles from `pgsql.connections` and asks which connection + only missing fields
- Values in VS Code **SecretStorage**; Settings → **Secrets** lists key pairs with Unveil / Update / Delete / Remove all
- Agent tools: `vscode_list_ide_connections`, `vscode_list_secrets`, `vscode_get_secret`, `vscode_request_credentials`, `vscode_update_secret`
- Password-change / MCP auth failure → `vscode_update_secret` pops the same secure form

Smoke: ask “connect to my postgres” with ≥1 `pgsql.connections` entry → picker + password only; Settings Unveil/Hide; Update; Delete one; Remove all.

---

## 11c. 0.7.7–0.7.9 Review dock + session switch fixes

- Agent change reviews carry `sessionId`; new chats no longer show another chat’s pending files
- Composer dock stacks **Queued Messages** + **Files** like Cursor (shared card, equal visual weight)
- Bar lists **pending only** — Keep (all or per-file via review) drops files off the bar; empty → dock hides
- Steps clickable; terminal Copy snippets; plain-English permissions; workspace file mutations auto-allow
- **0.7.9–0.7.11:** Local↔Cosmos replays the journal; tab switches no longer short-circuit; `cancelRequested` no longer blocks ACP restart; streaming/queue reset on surface change; last-tab close no longer resurrects the closed chat; Cosmos bind/model failures unlock the composer via `promptRejected`

---

## 12. Hard constraints (do not violate)

- No fake quotas / reset dates / invented pricing UI beyond catalog rates  
- No `Co-authored-by` / git config edits  
- Prism filtered from picker + Auto eligibility  
- Cosmos must not force a folder picker on surface switch  
- Status bar opens usage actions, not chat focus  
- Virtual Auto ids never passed to ACP as model  

---

## 13. One-paragraph brief

Mature VS Code/Cursor sidebar agentic chat around Augment’s local `auggie` ACP client (Local/Cosmos, MCP, Keep/Undo, background subtasks, CDP browser, account catalogs). **0.7.0** adds Secure Store (in-chat credential form, IDE Postgres connection picker, Secrets panel with unveil/update/delete, agent credential tools). Virtual Auto ids never reach ACP. Never invent quotas or co-authors.
