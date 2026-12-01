---
name: pa-flows-as-code
description: Change, deploy, check or add a Power Automate flow kept as code in the project's flows/ folder, through the pa-flows-as-code MCP server (plan, apply). Use whenever a flow's behaviour must change, a flow drifted from the repo, or an existing flow must be brought into the repo. Not for reading run history or debugging a failed run (use the power-automate plugin's read tools).
---

# Power Automate flows as code

The repo holds the wanted state of each flow. Power Automate only receives what the repo file says, through two tools: `mcp__pa-flows-as-code__plan` and `mcp__pa-flows-as-code__apply`.

If the project has a flows doc (for example `docs/FLOWS.md`), read it first: it lists the flows and their project-specific constraints.

## Files

- `flows/<flow>.json`: the flow definition, the source of truth.
- `flows/<flow>.meta.json`: `flowId`, `environment`, `displayName`, `state`, `lastModifiedTime` of the last apply, `connectionReferences`.

Both tools take one input, `flow` (the file name without `.json`). Without it they use `PA_FLOWS_DEFAULT`, if set.

## Rules

- Never change a flow in the portal or with the plugin's write tools (`update_flow`, `edit_flow`, `preview_update`, `restore_backup`). Only `apply` writes.
- Never change a connection reference in the meta file unless the user asks for it. Never invent connection names: copy them from `get_flow`.
- `apply` changes a live flow: run it only after the user has seen the plan and said yes.
- Commit only when the user asks.

## Change a flow

1. Edit `flows/<flow>.json`. Show the user the `git diff` of the file.
2. Run `plan`. Report its summary in a few lines: what changes, any `DRIFT` or `WARNING` line.
3. On the user's yes, run `apply`. It refuses if there is no plan, if the plan was for another flow, if the file changed since the plan, or if the plan expired: run `plan` again.
4. `apply` reads the flow back and writes `lastModifiedTime` and `state` to the meta file. Report whether it says *Verified*. The definition and the meta file go in the same commit.

## Drift (the flow was changed in the portal)

`plan` reports `DRIFT` and shows what `apply` would overwrite. Ask the user which way:

- keep the portal change: copy `properties.definition` from the plugin's `get_flow` into `flows/<flow>.json`, then `plan` again (it should report no changes);
- overwrite it: `apply` the plan.

## Add an existing flow to the repo

1. Find the flow with the plugin's read tools (`list_flows`, `get_flow`).
2. Write `flows/<name>.json` with `properties.definition`, and `flows/<name>.meta.json` with `flowId`, `environment`, `displayName`, `state`, `lastModifiedTime` and `connectionReferences`, all copied from `get_flow`. The name is lowercase letters, digits and hyphens.
3. Run `plan`: it must report no changes. Add the flow to the project's flows doc.

The server cannot create a flow. A new flow is created once in Power Automate (with the user's go), then added to the repo as above.

## Restore an older version

FlowAgent keeps the last 10 versions before each write. Restoring needs `restore_backup`, which is denied in projects using this server: the user removes the deny rule themselves, then puts it back. Then bring the restored definition into the repo (drift, first option).
