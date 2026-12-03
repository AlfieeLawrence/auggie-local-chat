# Auggie Local Chat

Agentic VS Code sidebar chat powered by Augment Code’s local `auggie` CLI (`@augmentcode/auggie-sdk`).

The chat sits in the secondary sidebar. Settings sit on the activity bar. Local mode uses the open folder. Cosmos mode can run without one, and a file is uploaded to the Cosmos workspace only when you pin it, drop it, or ask Auggie to share that file.

## Install on this machine or another

1. Build the install file: `npm install`, then `npm run package`.
2. Download `auggie-local-chat-0.6.1.vsix` from the GitHub release, or build it with `npm run package`.
3. In VS Code or VS Code Insiders, open the Extensions view, choose **Install from VSIX...**, and pick that file.

From a terminal:

```bash
code --install-extension auggie-local-chat-0.6.1.vsix --force
```

On Insiders, use `code-insiders` instead of `code`. Reload the window after it installs. The other machine needs Node.js and a signed-in `auggie` CLI. The extension prompts for both on first launch. The shared browser tab needs Google Chrome or Microsoft Edge.

## Features

- Streaming chat with thinking, tool calls, and Markdown
- Account-available model picker with **Auto Efficient** / **Auto Regular** / **Auto Max** routing and per-reply model labels
- Auto Routing settings: model eligibility, role pins, escalation policy, subtask policy, dual-file memory
- Per-file edit review with side-by-side diffs, Keep, Undo, and turn restore
- `@` context menu for files, folders, Git diffs, terminal output, and saved chats
- `/explain`, `/fix`, `/test`, and `/doc` commands, plus pasted screenshots
- Shared browser with screenshot inspection, page clicks/scroll/type, and circle, underline, or arrow markup
- Repository guidance loaded from `AGENTS.md` or `.github/copilot-instructions.md`
- Clickable file and line references in replies, with a compact activity list per turn
- Ask, Plan, Debug, Autopilot, and Interactive modes
- Manual, assisted, and allow-all permissions, plus a terminal approval guard
- Saved sessions you can reopen, and a queue while a reply is running
- Tracked background tasks that can run in their own session while the main chat continues
- Local and Cosmos session history grouped by file location; Cosmos loads up to the CLI's 500-session limit, including archived chats
- Local MCP servers plus Cosmos connectors
- Local ACP chat with Auto; Cosmos chat in the sidebar (CLI auth, no Auto) bound to **one** cloud session in the selected location
- Attachments on Cosmos upload into the cloud workspace like the website; Push from Local creates one session then continues in the extension
- Credit totals from Auggie sessions saved on this computer
- Status bar usage opens a quick dialog instead of focusing the bottom panel

## Prerequisites

Node.js ≥ 22, VS Code / Cursor ≥ 1.100.

On first open the sidebar will:
1. Offer to **install** `@augmentcode/auggie` if missing
2. Prompt you to **sign in** (`auggie auth login`)
3. Ask you to pick a **default model** from models allowed for your account
4. Refresh that model list on every launch

## Develop

```bash
npm install
npm run build
```

Press **F5** (`Run Auggie Local Chat Extension`) to launch the Extension Development Host.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `auggieChat.defaultModel` | `auto` | Default model: `auto` / `auto:efficient` / `auto:max`, or a fixed account model ID |
| `auggieChat.thinkingEffort` | `medium` | Default thinking effort for that model |
| `auggieChat.appMode` | `interactive` | Ask, plan, debug, autopilot, or interactive |
| `auggieChat.permissionProfile` | `assisted` | `manual`, `assisted`, or `allow_all` |
| `auggieChat.cloudMode` | `false` | Stream the chat to Cosmos |
| `auggieChat.enableToolSearch` | `false` | On-demand MCP tools |
| `auggieChat.importIdeMcp` | `true` | Merge Cursor/VS Code/`mcp.json` servers into the session |
| `auggieChat.cosmosBaseUrl` | `https://cosmos.augmentcode.com` | Cosmos web host |
| `auggieChat.auggiePath` | `auggie` | CLI executable |

## Git

Auggie is instructed never to add a co-author, change git config, or rewrite authorship when it commits, pushes, or merges. Those operations use the git identity already on the machine.

## MCP (local + team)

With `importIdeMcp` enabled, each session gets a merged `--mcp-config` from:

- `~/.augment/settings.json` and workspace `.augment/` settings
- `~/.cursor/mcp.json` and workspace `.cursor/mcp.json`
- workspace `.vscode/mcp.json`
- IDE user `mcp.json` / `mcp.servers` settings

That covers local tools such as Postgres, Neo4j/Bolt, Memgraph, and other extension MCPs. Team-shared connectors are available at `https://cosmos.augmentcode.com/connector`.

The default `assisted` permission profile asks before each MCP tool call. The approval card uses the CLI's one-time and always options when they are offered. Selecting **Allow all** opts out of MCP prompts.

Imported server definitions, including any literal `env` values or HTTP headers, are copied into the extension's `globalStorageUri/merged-mcp.json` for the CLI to read. That file is plain JSON; the extension does not encrypt MCP secrets or move them into VS Code Secret Storage. OAuth sign-in handled by an MCP server is managed by that server. The shared GitLab/browser sign-in uses its separate Chrome/Edge profile under `~/.augment/auggie-shared-browser`.

## Local checkpoints and Cosmos transfers

Agent review checkpoints are kept on this computer in the extension's `globalStorageUri/agent-changes/` folder. They store the full before-and-after file contents so Undo can restore the turn, and retain up to 12 recent review turns. Old checkpoint folders are removed as newer reviews replace them.

**Push this chat to Cosmos** sends the recent conversation transcript (up to 8,000 characters) to create or continue the Cosmos chat. It does not upload local file-change snapshots, workspace files, or the bytes of pasted screenshots. A screenshot or file is uploaded only when you explicitly attach/share it while using the Cosmos surface.
