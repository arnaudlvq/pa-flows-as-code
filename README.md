# pa-flows-as-code

MCP server for Claude Code that keeps Power Automate flows as code. The repo holds each flow's definition; Power Automate only receives what the file says.

- `plan`: line diff between the live flow and `flows/<flow>.json`, drift warning if the flow was changed in the portal since the last apply, and a single-use preview token. Read-only.
- `apply`: sends the file with the token of the last plan. Refuses if there is no plan, if the file or the live flow changed since the plan, or if the plan expired. Reads the flow back, checks it matches, and records `lastModifiedTime` in the meta file.

Neither tool takes a definition: both read the file from disk. Calls go through FlowAgent, the MCP server of Microsoft's power-automate plugin for Claude Code. No dependencies besides Node.js 18+.

## Files in your project

- `flows/<flow>.json`: the flow definition (`properties.definition` from `get_flow`).
- `flows/<flow>.meta.json`: `flowId`, `environment`, `displayName`, `state`, `lastModifiedTime`, `connectionReferences`.

## Setup

1. Install the power-automate plugin: `/plugin marketplace add microsoft/power-platform-skills`, select `power-automate`, then run `/power-automate:setup` (Node.js, Azure CLI, `az login`).
2. Copy `server.mjs` into your project (for example `flows/mcp/server.mjs`) and declare it in `.mcp.json`:
   ```json
   "pa-flows-as-code": {
     "command": "node",
     "args": ["flows/mcp/server.mjs"],
     "env": { "PA_FLOWS_DEFAULT": "my-flow" }
   }
   ```
   - `PA_FLOWS_DIR`: folder of the flow files (default `./flows`).
   - `PA_FLOWS_DEFAULT`: flow used when a call names none (default: none, `flow` is required).
   - `FLOWAGENT_MCP`: path to FlowAgent's `mcp.mjs`, if not found in the plugin cache.
3. In `.claude/settings.local.json`, enable the server, allow `plan`, and deny the plugin's write tools so `apply` is the only way to change a flow:
   ```json
   "permissions": {
     "allow": ["mcp__pa-flows-as-code__plan"],
     "deny": [
       "mcp__plugin_power-automate_flowagent__preview_update",
       "mcp__plugin_power-automate_flowagent__update_flow",
       "mcp__plugin_power-automate_flowagent__edit_flow",
       "mcp__plugin_power-automate_flowagent__restore_backup"
     ]
   },
   "enabledMcpjsonServers": ["pa-flows-as-code"]
   ```
4. Copy `skills/pa-flows-as-code/` into `.claude/skills/` of your project: it tells Claude how to change, check and add flows.
5. Restart Claude Code.
