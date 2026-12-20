# Herdr Workflow Board

A read-only [Herdr App](https://herdr.dev) mod for viewing a task tree, batch plans, and live agents in one panel:

- **Todo** (default) — reads a local JSON task tree and renders a folder-style two-pane view: a compact, flat `Goal → Phase → Workstream → Task` tree control on top and a fixed detail pane below for the selected node (status, owner, next action, blocked/unknown reason, scope, acceptance, evidence, dependencies, updated time). Completed/stopped leaves are hidden by default; press `d` to show the full tree. Use the header project selector (`p`) to filter Todo, Batches and Live views by `project`/`line`.
- **Batches** — optional read-only projection of `batch-plans/*.json` files, grouped by type / batch group, showing units, owner, state, dependencies, and next action.
- **Live Agents** — compact flat rows sorted by urgency (`blocked/error` → `done` → `working` → `idle`), with labels, read-only git branch/HEAD/dirty status, hygiene warnings, and click-to-focus/peek.

It never writes task state, sends input to agents, kills terminals, or changes repos. The views are just viewers for JSON files you manage separately.

![Workflow Board](preview.png)

## Install

1. Copy `mods/workflow-board/` to your Herdr config:

   ```text
   ~/.config/herdr-app/mods/workflow-board/
   ```

   On Windows (Git Bash path):

   ```powershell
   Copy-Item -Recurse mods\workflow-board "$env:USERPROFILE\.config\herdr-app\mods\workflow-board"
   ```

2. Validate it:

   ```bash
   herdr-app check ~/.config/herdr-app/mods/workflow-board
   # Windows
   herdr-app check C:\Users\<you>\.config\herdr-app\mods\workflow-board
   ```

3. Open it from the Command Palette (**Workflow Board: Open**) or:

   ```bash
   herdr-app do mod.open '{"name":"workflow-board"}'
   ```

To dock it in a layout panel, add it as a block in your layout, optionally with custom file paths:

```json
{
  "id": "tasks",
  "type": "block",
  "content": {
    "mod": "workflow-board",
    "props": {
      "taskTreePath": "/absolute/path/to/task-tree.json",
      "batchPlansDir": "/absolute/path/to/batch-plans"
    }
  }
}
```

The optional **Tasks** tab next to Files/Changes used in the screenshot is a personal clone of Herdr's shipped `sheet-tabs` mod that adds a button for `workflow-board`; it is not included here. The mod itself works as an overlay or as a plain docked block.

## Task Tree input

The mod looks for a JSON file in this order:

1. `props.taskTreePath` passed to the mod
2. `$HERDR_WORKFLOW_TREE`
3. `$HOME/Projects/agent-memory/registry/global-task-tree.json`
4. `$HOME/agent-memory/registry/global-task-tree.json`
5. `$HOME/文档/agent-memory/registry/global-task-tree.json`

The file is read with a local `sh` call (`exec("sh", ...)`), so a POSIX shell is required in the Herdr exec environment (WSL on Windows). This repository includes [`examples/minimal-task-tree.json`](examples/minimal-task-tree.json) to use as a starting point:

```bash
export HERDR_WORKFLOW_TREE="$PWD/examples/minimal-task-tree.json"
herdr-app do mod.open '{"name":"workflow-board"}'
```

Expected shape:

```json
{
  "schema_version": "task-tree/v1",
  "registry_id": "demo",
  "generated_at": "2026-12-19T12:00:00+08:00",
  "nodes": [
    {
      "id": "GOAL",
      "parent_id": null,
      "node_type": "goal",
      "title": "Delivery goal",
      "owner_role": "dispatcher",
      "owner": "dev/local",
      "owner_terminal": null,
      "machine": "local",
      "state": "RUNNING",
      "priority": "P0",
      "depends_on": [],
      "next_action": "Start the first phase",
      "updated_at": "2026-12-19T12:00:00+08:00",
      "project": "demo",
      "line": "demo"
    }
  ]
}
```

One root (`parent_id: null`) is required; every other `parent_id` must resolve to a node, and IDs must be unique.

- `node_type`: `goal`, `phase`, `workstream`, `task`, `card`, `review`, `verify`
- `state` (13): `READY`, `RUNNING`, `WAITING_RESOURCE`, `REFRAME_REQUIRED`, `EVIDENCE`, `REVIEW`, `REWORK`, `ACCEPTED`, `MERGED`, `BLOCKED`, `UNKNOWN`, `ESCALATED`, `STOPPED`
- Todo leaf items are nodes without children (containers such as goal/phase/workstream are groups in the tree view).
- `blocked_reason` / `unknown_reason` are shown when present.
- A node is marked stale when `updated_at` is missing/unparseable or older than 7 days.
- `priority`, `project` and `line` are optional display fields; `priority` defaults to `unset` if omitted in your generator.

## Batch plans input

The optional **Batches** view looks for a directory of `*.json` files in this order:

1. `props.batchPlansDir`
2. `$HERDR_WORKFLOW_BATCH_PLANS`
3. `$HOME/Projects/agent-memory/registry/batch-plans`
4. `$HOME/agent-memory/registry/batch-plans`
5. `$HOME/文档/agent-memory/registry/batch-plans`

Both a `workflow-batch-plan-v1` document with a top-level `batches[]` array and an inventory document with `types[].batches[]` are accepted. If no directory exists, the Batches view simply reports that no files were found; the Todo and Live views still work.

The Task Tree and Batches views expect the shapes above; they do not read Agent Memory tools or a Registry validator. The optional Live Agents view uses Herdr's own terminal/label APIs and read-only `git` probes.

## Keys and interaction

| Key / action | Result |
|---|---|
| `1` | Todo view |
| `2` | Live Agents view |
| `3` | Blocked/Warn view |
| `4` | All terminals |
| `5` | Batches view |
| `d` | Toggle completed/stopped leaves in Todo |
| `p` | Toggle the project filter menu |
| `r` | Refresh git probes and reload task tree + batch plans |
| click a Todo row | Select a node and show it in the detail pane below |
| click a Todo group | Expand/collapse its children and select it |
| click a terminal row | `agent.focus` or `terminal.peek`; also closes the overlay if open |
| `Esc` | Close the overlay |

Data is cached for ~15 seconds (tree/batches) / ~20 seconds (git probes) and refreshed by the timer while the window is visible.

## Validate and test

```bash
node --test tests/test_taskboard.mjs
node --check mods/workflow-board/main.js
herdr-app check /path/to/mods/workflow-board
```

Built and tested against Herdr App 0.1.21. It uses only the Herdr Mod API (`gpui-kit`, `gpui-base`, `herdr`) and no third-party packages.

## Files

```text
mods/workflow-board/main.js       mod UI, Todo/Batches/Live renderers
mods/workflow-board/taskboard.js  dependency-free tree/todo/batch parser
mods/workflow-board/mod.json      Herdr mod manifest
examples/minimal-task-tree.json   copyable sample tree
tests/test_taskboard.mjs          parser tests
RECIPE.md                         build-from-scratch brief for Herdr's gallery
preview.png                       screenshot
```

## License

MIT — see [LICENSE](LICENSE). Community mod; not affiliated with or endorsed by Herdr.
