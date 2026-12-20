# Workflow Board

A read-only Herdr App mod that renders a local JSON task tree as a folder-style tree with a detail pane, an optional batch-plans view, and a live terminal view sorted by urgency. It reads local files and git state only; it never writes task or git state.

![Workflow Board](preview.png)

## What you see

- A full-size panel with `text_size(12.5)`, background `theme().background` and foreground `theme().foreground`.
- Header bar: `theme().chrome`, bottom border `1px theme().border`, horizontal padding 12, vertical padding 9, gap 10. Left title is `Workflow` when docked and `Workflow Board` in an overlay, 13.5 semibold. The middle summary is 11.5 and truncates; it turns `theme().blocked` when there is an error or attention count > 0. A refresh chip (`…` while probing) and, in overlays, an `✕` close chip sit at the right.
- Filter bar: `theme().surface`, bottom border, 12/7 padding, gap 6. Rounded chips at 11.5px: `Todo (N)`, `Batches (N)`, `Live (N)`, `Warn`, `All (N)`. Active chip uses `theme().selected`; active text is `foreground`, otherwise `muted`. In Live/Warn/All a second group of per-host pills starts with `All hosts`.
- Todo content (default):
  - Header row `● Todos (done/total)` with an `open N` count on the right.
  - Upper tree control in a virtual list (`v_virtual_list`, 26px rows) inside a flex-1 scroll area: indented `▾`/`▸` group rows for goals/phases/workstreams, leaf rows with a status glyph, title, priority, and state badge. Group rows show `done/total`; leaf rows show the 13-state badge.
  - Lower fixed detail pane (210px, `theme().surface`, 1px `theme().border`, radius 6, own scroll): selected node title, priority/state, owner/machine/project/line, `next_action`, blocked/unknown reason, ID, aggregate stats, scope, acceptance, evidence, dependencies, updated time.
  - Completed/stopped leaves (`ACCEPTED`, `MERGED`, `STOPPED`) are pruned by default; `d` toggles the full tree.
- Batches content: grouped read-only projection of `batch-plans/*.json`; each batch row shows units, owner, state, dependencies, next action; click to expand unit details.
- Live Agents content: vertical list of bordered cards (radius 7, 10/7 padding, gap 4). Blocked/error rows use `theme().raised` and a blocked-colored border; normal rows use `theme().surface` and `theme().border`. Each row has a status glyph/spinner, address pill, bold task/project badge, optional role pill, right-aligned status label, and `↗ focus`/`↗ peek`. Second line shows program/name, git text (`branch@sha *dirty`) or the last two cwd segments, and warning pills. Blocked rows are sorted first, then done, working, idle, unknown; subagents sort before other terminals and rows sort by host/address.

## How it behaves

- Starts in **Todo** (key `1`) and loads the JSON tree asynchronously through `exec("sh", ...)`, with loading/error states. Errors include invalid JSON, duplicate/missing IDs, missing/cyclic parents, more than one root, and missing required `nodes[]`.
- `init(props, cx)` stores `taskTreePath` and `batchPlansDir` props if supplied. Otherwise the shell checks `$HERDR_WORKFLOW_TREE` / `$HERDR_WORKFLOW_BATCH_PLANS` and default `$HOME` paths; if none exist the UI shows the read error or empty batch list.
- Todo tree: clicking a group row toggles its children and selects it; clicking a leaf selects it; selection updates the detail pane. Branch/leaf state is local and not persisted. Virtual list rows have no per-row event handlers; one `on_item_click` handler handles the visible list.
- Clicking a terminal row calls `run("agent.focus", { terminal })` when it has a pane, otherwise `run("terminal.peek", { terminal })`; in an overlay it also closes the overlay.
- Keys: `1` Todo, `2` Live, `3` Warn, `4` All, `5` Batches, `d` toggle done leaves, `r` refresh git probes and reload tree/batches, `Esc` closes an overlay. Filter state is local and not persisted. Nothing is written to task files, terminals, or repos.
- Git probes run `git --no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false` with read-only commands (`rev-parse`, `status --porcelain`) for each visible terminal cwd; results are cached for 20s. Tree/batches are cached for 15s. A 10s timer refreshes while the window is visible (skipped when `checking()`). Todo/Batches views skip rebuilding live terminal rows.
- Live Agents sorts by urgency (`blocked/error` → `done` → `working` → `idle` → `unknown`), detects duplicate task writers and git worktree conflicts among terminals, and marks `DUP_TASK`/`WT_CONFLICT`/`BLOCKED`/`NO_DAEMON`/`LABELS:...`/`BRANCH_DRIFT` warnings.
- Header summaries: Todo shows `todo N · blocked N · active N · stale N`; Batches shows `batches N · groups N · files N`; Live shows `live N · agents N · working N · blocked N` plus conflicts when present.

## Built from

- `mod.json`: `place: "none"`, title `Workflow Board`, focusable, overlay 780×540, palette command `Workflow Board: Open` → `mod.open { name: "workflow-board" }`, group `Workflow`.
- `main.js`: default `WorkflowBoard extends View`, imports `View, div` from `gpui-kit`, `v_flex, h_flex, Scrollbar, VirtualListScrollHandle, v_virtual_list` from `gpui-base`, and `agents, terminals, panes, spaces, exec, run, theme, props, closeOverlay, nextCommand, checking, window` from `herdr`. Uses `nextCommand` loop for `focus`/`refresh`, `cx.timer.every(10000, ...)`, `cx.spawn(async ...)`, `cx.focus_handle()`, and `checking()`.
- `taskboard.js`: pure parser functions with no imports:
  - `parseRegistryTree(input, today)` → `{ root, nodes, total, counts, stale, generatedAt, registryId }`; validates one root, unique IDs, parents, cycles; computes buckets, 7-day stale threshold, aggregate counts.
  - `todoTasks(tree)` → flat leaf projection (`open`/`done`/`total`) for counts.
  - `todoTree(tree, includeClosed)` → pruned hierarchy with `todoChildren` and `todoStats {open,done,total}`.
  - `parseBatchPlans(text)` → normalized groups/batches from both batch-plan schemas.
- Shell work: `exec("sh", ["-c", script])` for reading tree/batch JSON (`cat`), and `exec("sh", ["-c", gitScript], { on: machine })` for read-only git probes; shell paths are single-quoted with an inline quote helper.
- No layout node tree is shipped; the screenshot shows the author's optional docked layout with a personal `sheet-tabs` clone adding a Tasks tab. The mod itself draws all panels with flex/div primitives and uses theme colors exclusively (no custom art/fonts/assets; only the screenshot preview).
- Built/tested against Herdr App 0.1.21. Tests use only Node's built-in `node:test`; no dependencies.

## Watch out

- The JSON reader uses a POSIX `sh` (`exec("sh", ...)`); a host without `sh` will show a read error. Windows uses the WSL shell in this setup.
- UI labels mix Chinese (e.g. `统计`, `范围`, `验收`, `证据`, `依赖`, `更新`) with English state names; keep that in mind when translating or screenshotting.
- Stale threshold is fixed at 7 days; nodes without `updated_at` count stale. The parser requires exactly one root and rejects unknown parent IDs/cycles. Nodes are displayed in input order, not sorted by priority or state.
- Task tree and batch-plan files are local to the machine running the mod; `HERDR_WORKFLOW_TREE` / `HERDR_WORKFLOW_BATCH_PLANS` are read from the mod process environment. There is no file picker; use `props.taskTreePath` / `props.batchPlansDir` or the env variables.
- Clicking a terminal row with no pane calls `terminal.peek`; if the terminal disappears between render and click the command may fail silently.
- Live Agents requires terminal labels (`project`, `task`, `role`) for full badges; unlabeled terminals still appear under `All` but may show `unlabeled`. Git probes skip non-repos (`NOT_GIT`) and cache results for 20s, so branch/HEAD changes can lag.
- `checking()` skips timers and loads in the Herdr checker; the overlay `✕` calls `closeOverlay(props().overlay)`. The personal `sheet-tabs-tasks` clone and the Test screenshot's exact layout are not part of this repo.
- No keyboard shortcut is bound to open the panel beyond the palette command `mod.open`; `1`–`5`, `d`, `r`, and `Esc` only work while the mod has focus.

## Done when

- `herdr-app check <path-to-mods/workflow-board>` passes.
- `node --test tests/test_taskboard.mjs` passes all parser tests.
- `node --check mods/workflow-board/main.js` passes.
- Opening via `herdr-app do mod.open '{"name":"workflow-board"}'` shows the header/filter bar; with `HERDR_WORKFLOW_TREE` pointing at `examples/minimal-task-tree.json` it shows `Todos (1/4)` with the folder-style tree and detail pane.
- Clicking a phase/workstream group toggles its children and updates the detail pane; `5` switches to Batches; `2` switches to Live Agents with per-host pills; `4` shows all terminals; `r` reloads without errors.
