# Auggie Local Chat

Copilot-style VS Code sidebar chat powered by Augment Code’s local `auggie` CLI (`@augmentcode/auggie-sdk`).

The chat sits in the secondary sidebar. Settings sit on the activity bar. Local mode uses the open folder. Cosmos mode can run without one, and a file is uploaded to the Cosmos workspace only when you pin it, drop it, or ask Auggie to share that file.

## Install on this machine or another

1. Build the install file: `npm install`, then `npm run package`.
2. Download `auggie-local-chat-0.2.0.vsix` from the GitHub release, or build it with `npm run package`.
3. In VS Code or VS Code Insiders, open the Extensions view, choose **Install from VSIX...**, and pick that file.

From a terminal:

```bash
code --install-extension auggie-local-chat-0.2.0.vsix --force
```

On Insiders, use `code-insiders` instead of `code`. Reload the window after it installs. The other machine needs Node.js and a signed-in `auggie` CLI. The extension prompts for both on first launch. The shared browser tab needs Google Chrome or Microsoft Edge.

## Features

- Streaming chat with thinking, tool calls, and Markdown
- Ask, Plan, Debug, Autopilot, and Interactive modes
- Manual, assisted, and allow-all permissions, plus a terminal approval guard
- Saved sessions you can reopen, and a queue while a reply is running
- Local MCP servers plus Cosmos connectors
- Local and Cosmos surfaces, with push and bring on the Auggie status item
- Credit totals from Auggie sessions saved on this computer

## Prerequisites

Node.js ≥ 20, VS Code ≥ 1.90.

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
| `auggieChat.defaultModel` | `prism` | Model / auto router |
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

That covers local tools such as Postgres, Neo4j/Bolt, Memgraph, and other extension MCPs. Team-shared connectors remain in Cosmos → **Settings → Connectors**.
