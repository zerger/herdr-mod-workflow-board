// Read-only Workflow Board for Herdr App:
// Summarizes the Agent Memory registry/global-task-tree.json task tree plus
// cross-machine hc terminals (labels, runtime status with attention highlighted
// first, hygiene warnings, cached git branch/HEAD/dirty status) and jumps to
// any terminal on click.
// Strictly read-only: never kills, sends, labels, or mutates tasks or git repos.

import { View, div } from "gpui-kit";
import { parseRegistryTree, todoTasks, todoTree, parseBatchPlans, filterTodoTree } from "./taskboard.js";
import { v_flex, h_flex, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import {
  agents,
  terminals,
  panes,
  spaces,
  exec,
  run,
  theme,
  props,
  closeOverlay,
  nextCommand,
  checking,
  window as appWindow,
} from "herdr";

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const RANK = { blocked: 0, error: 0, done: 1, working: 2, idle: 3, unknown: 4 };
const STATUS_LABEL = {
  blocked: "BLOCKED",
  error: "ERROR",
  done: "done",
  working: "working",
  idle: "idle",
  unknown: "shell",
};
const REVIEWER_ROLES = new Set(["reviewer", "review", "read-only", "readonly"]);
const REQUIRED_LABELS = ["project", "task", "role"];
const GIT_TTL_MS = 20000;
const GIT_TICK_MS = 10000;
const TASKBOARD_TTL_MS = 15000;
const TASKBOARD_CANDIDATES = [
  "$HERDR_WORKFLOW_TREE",
  "$HOME/Projects/agent-memory/registry/global-task-tree.json",
  "$HOME/agent-memory/registry/global-task-tree.json",
  "$HOME/文档/agent-memory/registry/global-task-tree.json",
];
const BATCH_PLANS_CANDIDATES = [
  "$HERDR_WORKFLOW_BATCH_PLANS",
  "$HOME/Projects/agent-memory/registry/batch-plans",
  "$HOME/agent-memory/registry/batch-plans",
  "$HOME/文档/agent-memory/registry/batch-plans",
];

function pathCandidates(path) {
  const out = [path];
  if (path.startsWith("/mnt/c/")) out.push("C:/" + path.slice(7));
  else if (/^[A-Za-z]:[\\/]/.test(path)) out.push("/mnt/" + path[0].toLowerCase() + "/" + path.slice(3).replace(/\\/g, "/"));
  return out;
}

function taskBoardScript(customPath) {
  const path = typeof customPath === "string" ? customPath.trim() : "";
  const candidates = path ? pathCandidates(path) : TASKBOARD_CANDIDATES;
  return `for p in ${candidates.map(shQuote).join(" ")}; do if [ -n "$p" ] && [ -f "$p" ]; then cat "$p"; exit 0; fi; done; exit 3`;
}

function batchPlansScript(customDir) {
  const dir = typeof customDir === "string" ? customDir.trim() : "";
  const candidates = dir ? pathCandidates(dir) : BATCH_PLANS_CANDIDATES;
  return `for d in ${candidates.map(shQuote).join(" ")}; do if [ -n "$d" ] && [ -d "$d" ]; then found=0; for f in "$d"/*.json; do [ -f "$f" ] || continue; printf "__BATCH_FILE__%s\\n" "$f"; cat "$f"; printf "\\n"; found=1; done; if [ "$found" = 1 ]; then exit 0; fi; fi; done; exit 3`;
}

function splitAddress(addr) {
  if (!addr) return { machine: null, label: "local", id: "" };
  const idx = addr.indexOf("/");
  if (idx < 0) return { machine: null, label: "local", id: addr };
  const m = addr.slice(0, idx);
  return { machine: m, label: m, id: addr.slice(idx + 1) };
}

function isCodexWithoutNoDaemon(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  const bin = String(argv[0] ?? "").split("/").pop().toLowerCase();
  if (bin !== "codex") return false;
  return !argv.slice(1).includes("--no-daemon");
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function parseGitProbe(stdout) {
  const txt = (stdout ?? "").trim();
  if (!txt || txt === "NOT_GIT") return { isRepo: false };
  const lines = txt.split(/\r?\n/);
  if (lines.length < 3 || lines[0] !== "GIT_OK") return { isRepo: false };
  const toplevel = lines[1].trim() || null;
  const sha = (lines[2].trim() || "").slice(0, 8) || null;
  let branch = (lines[3] ?? "").trim();
  if (!branch || branch === "HEAD") branch = "HEAD";
  const dirty = lines.slice(4).filter((l) => l.trim().length > 0).length;
  return { isRepo: true, toplevel, sha, branch, dirty };
}

export default class WorkflowBoard extends View {
  init(p, cx) {
    this.taskBoardScript = taskBoardScript(p?.taskTreePath ?? props()?.taskTreePath);
    this.batchPlansScript = batchPlansScript(p?.batchPlansDir ?? props()?.batchPlansDir);
    this.filter = "taskboard"; // "taskboard" | "tasks" | "blocked" | "all"
    this.machineFilter = "all";
    this.gitCache = new Map(); // key `${machine||""}:${cwd}` -> { at, info }
    this.probing = false;
    this.lastRefreshAt = 0;
    this.taskBoard = { loaded: false, at: 0, root: null, nodes: [], counts: {}, total: 0, stale: 0, error: null };
    this.taskBoardLoading = false;
    this.batchPlans = { loaded: false, at: 0, groups: [], batches: [], files: [], total: 0, error: null };
    this.batchPlansLoading = false;
    this.selectedTodoId = null;
    this.projectFilter = "";
    this.projectMenuOpen = false;
    this.collapsedTodos = new Set();
    this.todoScroll = VirtualListScrollHandle.new();
    this.showDone = false;
    this.expandedBatches = new Set();
    this.handle = cx.focus_handle();

    if (checking()) return;

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          this.handle.focus();
        } else if (cmd === "refresh") {
          this.refreshGit(cx, true);
          this.loadTaskBoard(cx, true);
          this.loadBatchPlans(cx, true);
        }
        cx.notify();
      }
    });

    cx.timer.every(GIT_TICK_MS, (cx) => {
      if (appWindow()?.visible === false) return;
      this.refreshGit(cx, false);
      this.loadTaskBoard(cx, false);
      this.loadBatchPlans(cx, false);
    });
    this.refreshGit(cx, true);
    this.loadTaskBoard(cx, true);
    this.loadBatchPlans(cx, true);
  }

  loadTaskBoard(cx, force) {
    if (this.taskBoardLoading || checking()) return;
    if (!force && this.taskBoard.loaded && Date.now() - this.taskBoard.at < TASKBOARD_TTL_MS) return;
    this.taskBoardLoading = true;
    cx.spawn(async (cx) => {
      let next;
      try {
        const r = await exec("sh", ["-c", this.taskBoardScript], { timeout: 5000 });
        if (r.code === 0) {
          next = { ...parseRegistryTree(r.stdout, new Date()), loaded: true, error: null };
        } else {
          next = { root: null, nodes: [], counts: {}, total: 0, stale: 0, loaded: true, error: "task tree file not found (set props.taskTreePath or HERDR_WORKFLOW_TREE)" };
        }
      } catch (e) {
        next = { root: null, nodes: [], counts: {}, total: 0, stale: 0, loaded: true, error: String(e?.message ?? e) };
      }
      next.at = Date.now();
      this.taskBoard = next;
      this.taskBoardLoading = false;
      cx.notify();
    });
  }

  loadBatchPlans(cx, force) {
    if (this.batchPlansLoading || checking()) return;
    if (!force && this.batchPlans.loaded && Date.now() - this.batchPlans.at < TASKBOARD_TTL_MS) return;
    this.batchPlansLoading = true;
    cx.spawn(async (cx) => {
      let next;
      try {
        const r = await exec("sh", ["-c", this.batchPlansScript], { timeout: 5000 });
        if (r.code === 0) {
          next = { ...parseBatchPlans(r.stdout), loaded: true, error: null };
        } else {
          next = { groups: [], batches: [], files: [], total: 0, loaded: true, error: "no batch-plan JSON files found (set props.batchPlansDir or HERDR_WORKFLOW_BATCH_PLANS)" };
        }
      } catch (e) {
        next = { groups: [], batches: [], files: [], total: 0, loaded: true, error: String(e?.message ?? e) };
      }
      next.at = Date.now();
      this.batchPlans = next;
      this.batchPlansLoading = false;
      cx.notify();
    });
  }

  async probeOne(machine, cwd) {
    const q = shQuote(cwd);
    const gitRo = "git --no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false";
    const script =
      `if ${gitRo} -C ${q} rev-parse --is-inside-work-tree >/dev/null 2>&1; then ` +
      `echo GIT_OK; ${gitRo} -C ${q} rev-parse --show-toplevel; ` +
      `${gitRo} -C ${q} rev-parse --short=8 HEAD 2>/dev/null || echo unborn; ` +
      `${gitRo} -C ${q} rev-parse --abbrev-ref HEAD 2>/dev/null || echo HEAD; ` +
      `${gitRo} -C ${q} status --porcelain 2>/dev/null; else echo NOT_GIT; fi`;
    try {
      const r = await exec("sh", ["-c", script], { on: machine, timeout: 8000 });
      if (r.code !== 0 && !r.stdout.trim()) return { isRepo: false };
      return parseGitProbe(r.stdout);
    } catch {
      return { isRepo: false };
    }
  }

  refreshGit(cx, force) {
    if (this.probing || checking()) return;
    const now = Date.now();
    const live = terminals().filter((t) => t.state === "live");
    const targets = [];
    const seen = new Set();
    for (const term of live) {
      const cwd = term.foreground?.cwd || term.cwd;
      if (!cwd) continue;
      const { machine } = splitAddress(term.address);
      const key = `${machine ?? ""}:${cwd}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cached = this.gitCache.get(key);
      if (!force && cached && now - cached.at < GIT_TTL_MS) continue;
      targets.push({ key, machine, cwd });
    }
    if (targets.length === 0) return;

    this.probing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await Promise.all(
          targets.map(async ({ key, machine, cwd }) => {
            const info = await this.probeOne(machine, cwd);
            this.gitCache.set(key, { at: Date.now(), info });
          }),
        );
        this.lastRefreshAt = Date.now();
      } finally {
        this.probing = false;
        cx.notify();
      }
    });
  }

  buildRows() {
    const allTerms = terminals().filter((t) => t.state === "live");
    const agentByAddr = new Map(agents().map((a) => [a.address, a]));
    const paneByTerm = new Map(
      panes()
        .filter((p) => p.terminal)
        .map((p) => [p.terminal, p]),
    );
    const spaceByTab = new Map();
    for (const s of spaces()) {
      for (const tb of s.tabs ?? []) spaceByTab.set(tb.id, s);
    }

    const rows = allTerms.map((term) => {
      const addr = term.address;
      const { machine, label: machineLabel } = splitAddress(addr);
      const labels = term.labels && typeof term.labels === "object" ? term.labels : {};
      const ag = agentByAddr.get(addr);
      const pane = paneByTerm.get(addr);
      const space = pane ? spaceByTab.get(pane.tab) : null;
      const rawStatus = ag?.status ?? term.status ?? "unknown";
      const status = typeof rawStatus === "string" ? rawStatus.toLowerCase() : "unknown";
      const argv = Array.isArray(term.foreground?.argv) && term.foreground.argv.length > 0
        ? term.foreground.argv
        : Array.isArray(term.argv)
          ? term.argv
          : [];
      const cwd = term.foreground?.cwd || term.cwd || "";
      const git = cwd ? this.gitCache.get(`${machine ?? ""}:${cwd}`)?.info ?? null : null;

      const project = labels.project ?? null;
      const task = labels.task ?? null;
      const attempt = labels.attempt ?? null;
      const role = labels.role ?? null;
      const branchLabel = labels.branch ?? null;
      const isSubagent = Boolean(term.parent || term.name || task || role);
      const warnings = [];

      if (status === "blocked" || status === "error") warnings.push("BLOCKED");
      if (isCodexWithoutNoDaemon(argv)) warnings.push("NO_DAEMON");
      if (isSubagent) {
        const missing = REQUIRED_LABELS.filter((k) => !labels[k]);
        if (missing.length > 0) warnings.push(`LABELS:${missing.join(",")}`);
      }
      if (branchLabel && git?.isRepo && git.branch && git.branch !== branchLabel) {
        warnings.push(`BRANCH_DRIFT`);
      }

      return {
        address: addr,
        machine,
        machineLabel,
        name: term.name || null,
        app: ag?.app || term.program?.name || term.template || null,
        parent: term.parent || null,
        status,
        cwd,
        title: term.title || "",
        project,
        task,
        attempt,
        role,
        isSubagent,
        hasPane: Boolean(pane),
        paneId: pane?.pane ?? null,
        spaceName: space?.name ?? null,
        git,
        warnings,
      };
    });

    // Cross-row duplicate task & worktree conflict checks
    const taskWriters = new Map();
    const wtWriters = new Map();
    for (const r of rows) {
      const isReviewer = REVIEWER_ROLES.has((r.role ?? "").toLowerCase());
      if (r.task && !isReviewer) {
        const tk = `${r.project ?? "*"}:${r.task}`;
        if (!taskWriters.has(tk)) taskWriters.set(tk, []);
        taskWriters.get(tk).push(r);
      }
      if (r.isSubagent && !isReviewer && r.git?.isRepo && r.git.toplevel) {
        const wk = `${r.machineLabel}:${r.git.toplevel}`;
        if (!wtWriters.has(wk)) wtWriters.set(wk, []);
        wtWriters.get(wk).push(r);
      }
    }
    let errorCount = 0;
    for (const group of taskWriters.values()) {
      if (group.length > 1) {
        errorCount += 1;
        for (const r of group) r.warnings.unshift("DUP_TASK");
      }
    }
    for (const group of wtWriters.values()) {
      if (group.length > 1) {
        errorCount += 1;
        for (const r of group) r.warnings.unshift("WT_CONFLICT");
      }
    }

    rows.sort((a, b) => {
      const ra = RANK[a.status] ?? 9;
      const rb = RANK[b.status] ?? 9;
      if (ra !== rb) return ra - rb;
      if (a.isSubagent !== b.isSubagent) return a.isSubagent ? -1 : 1;
      if (a.machineLabel !== b.machineLabel) return a.machineLabel.localeCompare(b.machineLabel);
      return a.address.localeCompare(b.address);
    });

    return { rows, errorCount };
  }

  jumpTo(row) {
    const ov = props()?.overlay;
    if (row.hasPane) {
      run("agent.focus", { terminal: row.address });
    } else {
      run("terminal.peek", { terminal: row.address });
    }
    if (ov) closeOverlay(ov);
  }

  chip(t, id, label, active, onClick) {
    return div()
      .id(id)
      .px(8)
      .py(3)
      .rounded(5)
      .text_size(11.5)
      .cursor_pointer()
      .bg(active ? t.selected : t.raised)
      .text_color(active ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(onClick)
      .child(label);
  }

  boardStatusColor(t, state) {
    if (state === "BLOCKED" || state === "ESCALATED") return t.blocked ?? t.ansi1;
    if (state === "STOPPED") return t.muted;
    if (state === "WAITING_RESOURCE" || state === "REFRAME_REQUIRED" || state === "REWORK" || state === "UNKNOWN") {
      return t.working ?? t.ansi3;
    }
    if (state === "RUNNING" || state === "EVIDENCE" || state === "REVIEW") return t.working ?? t.accent;
    if (state === "READY" || state === "ACCEPTED" || state === "MERGED") return t.done ?? t.ansi2;
    return t.muted;
  }

  todoGlyph(state) {
    if (state === "READY") return "○";
    if (state === "RUNNING" || state === "EVIDENCE" || state === "REVIEW") return "◐";
    if (state === "BLOCKED" || state === "REWORK" || state === "UNKNOWN" || state === "WAITING_RESOURCE" || state === "REFRAME_REQUIRED") return "●";
    if (state === "ACCEPTED" || state === "MERGED" || state === "STOPPED") return "✓";
    return "·";
  }

  renderTodoRow(t, node, depth = 0, selected = false) {
    const stColor = this.boardStatusColor(t, node.state);
    return h_flex()
      .id(`wf-todo-${String(node.id).replace(/[^a-zA-Z0-9_-]/g, "_")}`)
      .w_full()
      .h(24)
      .flex_none()
      .pl(6 + depth * 14)
      .pr(4)
      .gap(5)
      .items_center()
      .rounded(3)
      .when(selected, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .cursor_pointer()
      .child(div().flex_none().text_color(stColor).child(this.todoGlyph(node.state)))
      .child(div().flex_1().min_w(0).text_color(selected ? t.foreground : t.foreground).truncate().child(node.title || node.id))
      .when(Boolean(node.priority), (el) => el.child(div().flex_none().text_size(9.5).text_color(node.priority === "P0" ? (t.blocked ?? t.ansi1) : t.muted).child(node.priority)))
      .child(div().flex_none().px(4).py(1).rounded(3).bg(t.raised).text_size(9).text_color(stColor).child(node.state || "—"));
  }

  renderTodoGroupRow(t, node, depth = 0, selected = false) {
    const collapsed = this.collapsedTodos.has(node.id);
    const st = node.todoStats ?? { done: 0, total: 0, open: 0 };
    return h_flex()
      .id(`wf-todo-group-${String(node.id).replace(/[^a-zA-Z0-9_-]/g, "_")}`)
      .w_full()
      .h(24)
      .flex_none()
      .pl(6 + depth * 14)
      .pr(4)
      .gap(5)
      .items_center()
      .rounded(3)
      .when(selected, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .cursor_pointer()
      .child(div().flex_none().text_color(t.muted).child(collapsed ? "▸" : "▾"))
      .child(div().flex_1().min_w(0).font_semibold().text_size(11).text_color(t.foreground).truncate().child(node.title || node.id))
      .child(div().flex_none().text_size(10).text_color(t.dim).child(`${st.done}/${st.total}`))
      .when(Boolean(node.priority), (el) => el.child(div().flex_none().text_size(9.5).text_color(t.muted).child(node.priority)));
  }

  renderTodoDetail(t, node) {
    const stColor = this.boardStatusColor(t, node.state);
    const listText = (v) => (Array.isArray(v) ? v.filter(Boolean).join("；") : String(v ?? ""));
    const ageText = node.ageDays === null || node.ageDays === undefined ? "更新 ?" : `${node.ageDays}d`;
    const detailLine = (label, text, color, labelColor) =>
      h_flex()
        .w_full()
        .gap(6)
        .items_start()
        .text_size(10.5)
        .child(div().flex_none().text_color(labelColor ?? t.accent).child(label))
        .child(div().flex_1().min_w(0).text_color(color ?? t.muted).child(text));
    const meta = [node.owner, node.machine, node.project, node.line && node.line !== node.project ? node.line : null]
      .filter(Boolean)
      .join(" · ");
    return v_flex()
      .w_full()
      .gap(4)
      .child(
        h_flex()
          .w_full()
          .gap(5)
          .items_center()
          .child(div().flex_1().min_w(0).font_semibold().text_size(12).text_color(t.foreground).truncate().child(node.title || node.id))
          .when(Boolean(node.priority), (el) =>
            el.child(div().flex_none().px(4).py(1).rounded(4).bg(t.chrome).text_size(9.5).text_color(node.priority === "P0" ? (t.blocked ?? t.ansi1) : t.muted).child(node.priority)),
          )
          .child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(9.5).font_semibold().text_color(stColor).child(node.state || "—")),
      )
      .when(Boolean(meta), (el) => el.child(div().text_size(10).text_color(t.muted).truncate().child(meta)))
      .when(Boolean(node.next_action), (el) => el.child(div().text_size(10.5).text_color(t.muted).child(`→ ${node.next_action}`)))
      .when(Boolean(node.blocked_reason), (el) => el.child(div().text_size(10.5).text_color(t.blocked ?? t.ansi1).child(`! ${node.blocked_reason}`)))
      .when(Boolean(node.unknown_reason), (el) => el.child(div().text_size(10.5).text_color(t.working ?? t.ansi3).child(`? ${node.unknown_reason}`)))
      .child(detailLine("ID", node.id, t.dim, t.accent))
      .when(node.todoStats, (el) => el.child(detailLine("统计", `open ${node.todoStats.open} · done ${node.todoStats.done} · total ${node.todoStats.total}`)))
      .when(Boolean(listText(node.scope)), (el) => el.child(detailLine("范围", listText(node.scope))))
      .when(Boolean(listText(node.acceptance)), (el) => el.child(detailLine("验收", listText(node.acceptance))))
      .when(Boolean(listText(node.evidence)), (el) => el.child(detailLine("证据", listText(node.evidence))))
      .when(Array.isArray(node.depends_on) && node.depends_on.length > 0, (el) => el.child(detailLine("依赖", node.depends_on.join(" · "))))
      .child(detailLine("更新", `${ageText}${node.updated_at ? ` · ${node.updated_at}` : ""}`));
  }

  renderTaskBoard(t, cx) {
    const tb = filterTodoTree(this.taskBoard, this.projectFilter);
    if (!tb.loaded) return div().p(16).text_color(t.dim).child("Loading registry/global-task-tree.json…");
    if (tb.error) return div().p(16).text_color(t.blocked ?? t.ansi1).child(`Cannot read registry/global-task-tree.json: ${tb.error}`);
    if (!tb.root || tb.total === 0) return div().p(16).text_color(t.dim).child("No nodes in registry/global-task-tree.json.");
    const todo = todoTasks(tb);
    const root = todoTree(tb, this.showDone);
    const rows = [];
    const walk = (node, depth) => {
      const hasChildren = node.todoChildren.length > 0;
      rows.push({ node, depth, hasChildren });
      if (hasChildren && !this.collapsedTodos.has(node.id)) {
        node.todoChildren.forEach((ch) => walk(ch, depth + 1));
      }
    };
    if (root) root.todoChildren.forEach((ch) => walk(ch, 1));
    const selectedId = rows.some((r) => r.node.id === this.selectedTodoId)
      ? this.selectedTodoId
      : (rows.find((r) => !r.hasChildren)?.node.id ?? rows[0]?.node.id ?? null);
    const selectedNode = selectedId ? rows.find((r) => r.node.id === selectedId)?.node : null;
    return v_flex()
      .w_full()
      .flex_1()
      .min_h(0)
      .gap(6)
      .child(
        h_flex()
          .w_full()
          .px(4)
          .py(3)
          .gap(6)
          .items_center()
          .child(div().flex_none().text_color(t.accent).child("●"))
          .child(div().flex_none().font_semibold().text_size(11).text_color(t.foreground).child(`Todos (${todo.done.length}/${todo.total})`))
          .child(div().flex_1())
          .child(div().flex_none().text_size(10).text_color(t.dim).child(`open ${todo.open.length}`)),
      )
      .child(
        v_flex()
          .id("wf-todo-tree")
          .flex_1()
          .min_h(0)
          .w_full()
          .relative()
          .when(!root, (el) => el.child(div().p(12).text_color(t.dim).child("没有待办任务")))
          .when(Boolean(root), (el) =>
            el.child(
              v_virtual_list(
                "wf-todo-list",
                rows.length,
                24,
                (i) => rows[i].node.id,
                (range) => {
                  const out = [];
                  for (let i = range.start; i < range.end; i++) {
                    const r = rows[i];
                    const selected = r.node.id === selectedId;
                    out.push(
                      r.hasChildren
                        ? this.renderTodoGroupRow(t, r.node, r.depth, selected)
                        : this.renderTodoRow(t, r.node, r.depth, selected),
                    );
                  }
                  return out;
                },
              )
                .track_scroll(this.todoScroll)
                .size_full()
                .on_item_click((key, cx) => {
                  const r = rows.find((x) => x.node.id === key);
                  if (!r) return;
                  if (r.hasChildren) {
                    if (this.collapsedTodos.has(key)) this.collapsedTodos.delete(key);
                    else this.collapsedTodos.add(key);
                  }
                  this.selectedTodoId = key;
                  cx.notify();
                }),
            ),
          )
          .when(rows.length > 0, (el) =>
            el.child(Scrollbar.vertical("wf-todo-list").viewport_from_layout().absolute().inset_0()),
          ),
      )
      .child(
        v_flex()
          .id("wf-todo-detail")
          .w_full()
          .h(210)
          .flex_none()
          .p(9)
          .gap(3)
          .rounded(6)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .overflow_y_scrollbar()
          .when(Boolean(selectedNode), (el) => el.child(this.renderTodoDetail(t, selectedNode)))
          .when(!selectedNode, (el) => el.child(div().p(8).text_color(t.dim).child("选择一个任务查看详情"))),
      );
  }

  filterBatchPlans(bp, project) {
    if (!project || !bp.groups) return bp;
    const groups = bp.groups
      .map((g) => ({
        ...g,
        batchGroups: g.batchGroups
          .map((bg) => ({ ...bg, batches: bg.batches.filter((b) => b.project === project) }))
          .filter((bg) => bg.batches.length > 0),
      }))
      .filter((g) => g.batchGroups.length > 0);
    const batches = groups.flatMap((g) => g.batchGroups.flatMap((bg) => bg.batches));
    return { ...bp, groups, batches, total: batches.length };
  }

  batchStateColor(t, state) {
    const s = String(state ?? "").toUpperCase();
    if (s.includes("BLOCKED") || s.includes("FROZEN") || s.includes("FAIL")) return t.blocked ?? t.ansi1;
    if (s.includes("DONE") || s.includes("ACCEPTED") || s.includes("MERGED")) return t.done ?? t.ansi2;
    if (s.includes("WIP") || s.includes("REVIEW") || s.includes("CANDIDATE") || s.includes("READY")) return t.working ?? t.ansi3;
    return t.muted;
  }

  renderBatchRow(t, cx, b) {
    const expanded = this.expandedBatches.has(b.id);
    const stColor = this.batchStateColor(t, b.state);
    const glyph = stColor === (t.done ?? t.ansi2) ? "✓" : stColor === (t.blocked ?? t.ansi1) ? "●" : "○";
    const toggle = () => {
      if (expanded) this.expandedBatches.delete(b.id);
      else this.expandedBatches.add(b.id);
      cx.notify();
    };
    const detailLine = (label, text, color, labelColor) =>
      h_flex()
        .w_full()
        .gap(6)
        .items_center()
        .text_size(10.5)
        .child(div().flex_none().text_color(labelColor ?? t.accent).child(label))
        .child(div().flex_1().min_w(0).text_color(color ?? t.muted).truncate().child(text));
    const unitLines = Array.isArray(b.unitItems) && b.unitItems.length
      ? b.unitItems.map((u) => {
          if (typeof u === "string") return u;
          const id = u.id ?? "";
          const title = u.title ? ` ${u.title}` : "";
          const meta = [u.state, u.priority, u.difficulty].filter((x) => x !== undefined && x !== null && x !== "").join(" · ");
          return `${id}${title}${meta ? ` [${meta}]` : ""}`;
        })
      : [];
    return v_flex()
      .id(`wf-batch-${String(b.id).replace(/[^a-zA-Z0-9_-]/g, "_")}`)
      .w_full()
      .px(8)
      .py(4)
      .gap(2)
      .rounded(3)
      .hover((s) => s.bg(t.hover))
      .cursor_pointer()
      .on_click(toggle)
      .child(
        h_flex()
          .w_full()
          .gap(6)
          .items_center()
          .child(div().flex_none().text_color(stColor).child(glyph))
          .child(div().flex_none().font_semibold().text_color(t.foreground).child(b.id || "—"))
          .child(div().flex_1().min_w(0).text_color(t.muted).truncate().child(b.title || ""))
          .child(div().flex_none().px(4).py(1).rounded(3).bg(t.chrome).text_size(9.5).text_color(t.muted).child(`${b.units} units`))
          .child(div().flex_none().px(5).py(1).rounded(3).bg(t.raised).text_size(9.5).font_semibold().text_color(stColor).child(b.state || "—")),
      )
      .child(
        h_flex()
          .w_full()
          .gap(5)
          .items_center()
          .text_size(10)
          .text_color(t.muted)
          .when(Boolean(b.owner), (el) => el.child(div().flex_none().child(b.owner)))
          .when(Boolean(b.project), (el) => el.child(div().flex_none().px(4).rounded(3).bg(t.surface).child(b.project)))
          .child(div().flex_1())
          .child(div().flex_none().text_color(t.dim).child(expanded ? "▾" : "▸")),
      )
      .when(Boolean(b.nextAction), (el) =>
        el.child(div().text_size(10.5).text_color(t.muted).truncate().child(`→ ${b.nextAction}`)),
      )
      .when(b.dependencies.length > 0, (el) =>
        el.child(div().text_size(10.5).text_color(t.dim).truncate().child(`↳ ${b.dependencies.join(" · ")}`)),
      )
      .when(expanded, (el) =>
        el.child(
          v_flex()
            .w_full()
            .gap(2)
            .pt(3)
            .child(detailLine("ID", b.id, t.dim, t.accent))
            .when(Boolean(b.typeLabel || b.batchGroup), (x) =>
              x.child(detailLine("分组", [b.typeLabel, b.batchGroup].filter(Boolean).join(" / "))),
            )
            .when(Boolean(b.owner), (x) => x.child(detailLine("Owner", b.owner)))
            .when(Boolean(b.project), (x) => x.child(detailLine("项目", b.project)))
            .when(b.dependencies.length > 0, (x) => x.child(detailLine("依赖", b.dependencies.join(" · "))))
            .when(Boolean(b.evidence), (x) => x.child(detailLine("证据", b.evidence)))
            .when(unitLines.length > 0, (x) => x.child(detailLine("Units", unitLines.join(" | ")))),
        ),
      );
  }

  renderBatchPlans(t, cx) {
    const bp = this.filterBatchPlans(this.batchPlans, this.projectFilter);
    if (!bp.loaded) return div().p(16).text_color(t.dim).child("Loading registry/batch-plans/*.json…");
    if (bp.error) return div().p(16).text_color(t.blocked ?? t.ansi1).child(`Cannot read registry/batch-plans/*.json: ${bp.error}`);
    if (!bp.groups.length) return div().p(16).text_color(t.dim).child("No batch plans in registry/batch-plans/*.json.");
    return v_flex()
      .w_full()
      .gap(6)
      .children(
        bp.groups.map((g) => {
          const count = g.batchGroups.reduce((n, bg) => n + bg.batches.length, 0);
          return v_flex()
            .w_full()
            .gap(3)
            .child(
              h_flex()
                .w_full()
                .px(4)
                .py(2)
                .items_center()
                .gap(6)
                .child(div().font_semibold().text_size(11.5).text_color(t.accent).child(g.label))
                .child(div().flex_1())
                .child(div().text_size(10.5).text_color(t.dim).child(`${count} batches`)),
            )
            .children(
              g.batchGroups.map((bg) =>
                v_flex()
                  .w_full()
                  .gap(3)
                  .when(g.batchGroups.length > 1 || bg.key !== g.key, (el) =>
                    el.child(
                      h_flex()
                        .w_full()
                        .px(4)
                        .items_center()
                        .gap(6)
                        .child(div().text_size(10.5).text_color(t.muted).child(bg.label))
                        .child(div().flex_1())
                        .child(div().text_size(10).text_color(t.dim).child(`${bg.batches.length}`)),
                    ),
                  )
                  .children(bg.batches.map((b) => this.renderBatchRow(t, cx, b))),
              ),
            );
        }),
      );
  }

  statusColor(t, status) {
    if (status === "blocked" || status === "error") return t.blocked ?? t.ansi1;
    if (status === "done") return t.done ?? t.ansi2;
    if (status === "working") return t.working ?? t.accent;
    if (status === "idle") return t.idle ?? t.muted;
    return t.dim;
  }

  renderRow(t, r) {
    const stColor = this.statusColor(t, r.status);
    const isBlocked = r.status === "blocked" || r.status === "error";
    const glyph = r.status === "working" ? SPIN[0] : r.status === "idle" ? "○" : isBlocked ? "●" : r.status === "done" ? "✓" : "·";
    const taskBadge = r.project || r.task
      ? `${r.project ?? "?"}/${r.task ?? "?"}${r.attempt ? `#${r.attempt}` : ""}`
      : r.spaceName || "unlabeled";
    const gitText = r.git?.isRepo
      ? `${r.git.branch}@${r.git.sha ?? "?"}${r.git.dirty ? ` *${r.git.dirty}` : ""}`
      : "";

    return v_flex()
      .id(`wf-row-${r.address}`)
      .w_full()
      .px(8)
      .py(5)
      .gap(3)
      .rounded(4)
      .when(isBlocked, (el) => el.bg(t.raised))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.jumpTo(r))
      .child(
        h_flex()
          .w_full()
          .gap(8)
          .items_center()
          .child(
            div()
              .w(12)
              .flex_none()
              .text_color(stColor)
              .when(r.status === "working", (el) => el.frames(SPIN, 90))
              .child(glyph),
          )
          .child(
            div()
              .flex_none()
              .px(5)
              .py(1)
              .rounded(4)
              .bg(t.chrome)
              .text_size(11)
              .text_color(t.muted)
              .child(r.address),
          )
          .child(
            div()
              .font_semibold()
              .text_color(t.foreground)
              .truncate()
              .child(taskBadge),
          )
          .when(Boolean(r.role), (el) =>
            el.child(
              div()
                .flex_none()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.raised)
                .text_size(10.5)
                .text_color(t.accent)
                .child(r.role),
            ),
          )
          .child(div().flex_1())
          .child(
            div()
              .flex_none()
              .text_size(11)
              .font_semibold()
              .text_color(stColor)
              .child(STATUS_LABEL[r.status] ?? r.status),
          )
          .child(
            div()
              .flex_none()
              .text_size(11)
              .text_color(t.dim)
              .child(r.hasPane ? "↗ focus" : "↗ peek"),
          ),
      )
      .child(
        h_flex()
          .w_full()
          .gap(8)
          .items_center()
          .text_size(11.5)
          .child(
            div()
              .text_color(t.muted)
              .truncate()
              .child(`${r.name || r.app || "shell"}${r.parent ? ` ← ${r.parent}` : ""}`),
          )
          .when(Boolean(gitText), (el) =>
            el.child(
              div()
                .flex_none()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.chrome)
                .text_color(r.git?.dirty ? (t.working ?? t.ansi3) : t.dim)
                .child(gitText),
            ),
          )
          .when(!gitText && Boolean(r.cwd), (el) =>
            el.child(
              div()
                .text_color(t.dim)
                .truncate()
                .child(r.cwd.split("/").slice(-2).join("/")),
            ),
          )
          .child(div().flex_1())
          .when(r.warnings.length > 0, (el) =>
            el.child(
              div()
                .flex_none()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.chrome)
                .text_color(
                  r.warnings.some((w) => w === "BLOCKED" || w === "DUP_TASK" || w === "WT_CONFLICT")
                    ? (t.blocked ?? t.ansi1)
                    : (t.working ?? t.ansi3),
                )
                .child(r.warnings.join(" · ")),
            ),
          ),
      );
  }

  render(cx) {
    const t = theme();
    const onBoard = this.filter === "taskboard";
    const onBatches = this.filter === "batches";
    const onTaskView = onBoard || onBatches;
    const { rows, errorCount } = onTaskView ? { rows: [], errorCount: 0 } : this.buildRows();
    const tbRaw = this.taskBoard;
    const bpRaw = this.batchPlans;
    const tb = filterTodoTree(tbRaw, this.projectFilter);
    const bp = this.filterBatchPlans(bpRaw, this.projectFilter);
    const todo = todoTasks(tb);
    const projectOptions = Array.from(new Set([
      ...todoTasks(tbRaw).open.concat(todoTasks(tbRaw).done).map((n) => n.project || n.line),
      ...(bpRaw.batches || []).map((b) => b.project),
      ...rows.map((r) => r.project),
    ].filter(Boolean))).sort();
    const todoBlocked = todo.open.filter((n) =>
      ["BLOCKED", "REWORK", "UNKNOWN", "WAITING_RESOURCE", "REFRAME_REQUIRED"].includes(n.state),
    ).length;
    const todoActive = todo.open.filter((n) => ["RUNNING", "EVIDENCE", "REVIEW"].includes(n.state)).length;
    const todoStale = todo.open.filter((n) => n.stale).length;
    const machines = ["all", ...Array.from(new Set(rows.map((r) => r.machineLabel))).sort()];
    const blockedCount = rows.filter((r) => r.status === "blocked" || r.status === "error").length;
    const taskCount = rows.filter((r) => r.isSubagent).length;
    const workingCount = rows.filter((r) => r.status === "working").length;
    const ov = props()?.overlay;
    const docked = !ov;
    const boardSummary = tb.error
      ? "unavailable"
      : !tb.loaded
        ? "loading…"
        : `todo ${todo.open.length} · blocked ${todoBlocked} · active ${todoActive} · stale ${todoStale}`;
    const batchSummary = bp.error
      ? "unavailable"
      : !bp.loaded
        ? "loading…"
        : `batches ${bp.total} · groups ${bp.groups.length} · files ${bp.files.length}`;
    const summary = onBoard
      ? boardSummary
      : onBatches
        ? batchSummary
        : `live ${rows.length} · agents ${taskCount} · working ${workingCount} · blocked ${blockedCount}${errorCount > 0 ? ` · conflicts ${errorCount}` : ""}`;
    const summaryHot = onBoard
      ? Boolean(tb.error) || todoBlocked > 0
      : onBatches
        ? Boolean(bp.error)
        : blockedCount > 0;
    const todoChipCount = !tbRaw.loaded ? "…" : tbRaw.error ? "!" : todo.open.length;
    const batchChipCount = !bpRaw.loaded ? "…" : bpRaw.error ? "!" : bp.total;

    const visible = rows.filter((r) => {
      if (onTaskView) return false;
      if (this.projectFilter && r.project !== this.projectFilter) return false;
      if (this.machineFilter !== "all" && r.machineLabel !== this.machineFilter) return false;
      if (this.filter === "tasks") return r.isSubagent;
      if (this.filter === "blocked") return r.status === "blocked" || r.status === "error" || r.warnings.length > 0;
      return true;
    });

    return v_flex()
      .id("workflow-board-root")
      .size_full()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12.5)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "r") {
          this.refreshGit(cx, true);
          this.loadTaskBoard(cx, true);
          this.loadBatchPlans(cx, true);
        }
        if (e.key === "1") { this.filter = "taskboard"; this.loadTaskBoard(cx, true); cx.notify(); }
        if (e.key === "2") { this.filter = "tasks"; cx.notify(); }
        if (e.key === "3") { this.filter = "blocked"; cx.notify(); }
        if (e.key === "4") { this.filter = "all"; cx.notify(); }
        if (e.key === "5") { this.filter = "batches"; this.loadBatchPlans(cx, true); cx.notify(); }
        if (e.key === "d" && onBoard) { this.showDone = !this.showDone; cx.notify(); }
        if (e.key === "p") { this.projectMenuOpen = !this.projectMenuOpen; cx.notify(); }
        if (e.key === "escape") {
          if (this.projectMenuOpen) { this.projectMenuOpen = false; cx.notify(); }
          else if (ov) closeOverlay(ov);
        }
      })
      .child(
        // Header bar
        h_flex()
          .w_full()
          .px(12)
          .py(9)
          .gap(10)
          .items_center()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(div().flex_none().font_semibold().text_size(13.5).child(docked ? "Workflow" : "Workflow Board"))
          .child(div().flex_none().child(
            this.chip(t, "wf-project", `${this.projectFilter || "全部项目"} ▾`, Boolean(this.projectFilter) || this.projectMenuOpen, (_e, cx) => {
              this.projectMenuOpen = !this.projectMenuOpen;
              cx.notify();
            }),
          ))
          .child(div().flex_1().min_w(0).text_size(11.5).truncate().text_color(summaryHot ? (t.blocked ?? t.ansi1) : t.muted).child(summary))
          .child(div().flex_none().child(
            this.chip(t, "wf-refresh", this.probing ? "…" : docked ? "Refresh" : "Refresh git (r)", false, (_e, cx) => {
              this.refreshGit(cx, true);
              this.loadTaskBoard(cx, true);
              this.loadBatchPlans(cx, true);
            }),
          ))
          .when(Boolean(ov), (el) =>
            el.child(div().flex_none().child(this.chip(t, "wf-close", "✕", false, () => closeOverlay(ov)))),
          ),
      )
      .when(this.projectMenuOpen, (el) =>
        el.child(
          h_flex()
            .w_full()
            .px(12)
            .py(5)
            .gap(4)
            .items_center()
            .flex_wrap()
            .bg(t.surface)
            .border_b(1)
            .border_color(t.border)
            .child(this.chip(t, "p-all", "全部项目", !this.projectFilter, (_e, cx) => {
              this.projectFilter = "";
              this.projectMenuOpen = false;
              cx.notify();
            }))
            .children(projectOptions.map((p) =>
              this.chip(t, `p-${p}`, p, this.projectFilter === p, (_e, cx) => {
                this.projectFilter = p;
                this.projectMenuOpen = false;
                cx.notify();
              }),
            )),
        ),
      )
      .child(
        // Filter bar
        h_flex()
          .w_full()
          .px(12)
          .py(7)
          .gap(6)
          .items_center()
          .bg(t.surface)
          .border_b(1)
          .border_color(t.border)
          .child(this.chip(t, "f-taskboard", `Todo ${todoChipCount}`, onBoard, (_e, cx) => { this.filter = "taskboard"; this.loadTaskBoard(cx, true); cx.notify(); }))
          .child(this.chip(t, "f-batches", `Batches ${batchChipCount}`, onBatches, (_e, cx) => { this.filter = "batches"; this.loadBatchPlans(cx, true); cx.notify(); }))
          .child(this.chip(t, "f-tasks", `Live ${taskCount}`, this.filter === "tasks", (_e, cx) => { this.filter = "tasks"; cx.notify(); }))
          .child(this.chip(t, "f-blocked", `Warn`, this.filter === "blocked", (_e, cx) => { this.filter = "blocked"; cx.notify(); }))
          .child(this.chip(t, "f-all", `All ${rows.length}`, this.filter === "all", (_e, cx) => { this.filter = "all"; cx.notify(); }))
          .when(!onTaskView, (el) =>
            el.child(div().w(8)).children(
              machines.map((m) =>
                this.chip(t, `m-${m}`, m === "all" ? "All hosts" : m, this.machineFilter === m, (_e, cx) => {
                  this.machineFilter = m;
                  cx.notify();
                }),
              ),
            ),
          ),
      )
      .child(
        // Scrollable list (task tree owns its own scroll areas)
        v_flex()
          .id("wf-list")
          .flex_1()
          .min_h(0)
          .w_full()
          .p(10)
          .gap(6)
          .when(!onBoard, (el) => el.overflow_y_scrollbar())
          .when(onBoard, (el) => el.child(this.renderTaskBoard(t, cx)))
          .when(onBatches, (el) => el.child(this.renderBatchPlans(t, cx)))
          .when(!onTaskView && visible.length === 0, (el) =>
            el.child(
              div()
                .p(16)
                .text_color(t.dim)
                .child(
                  this.filter === "tasks"
                    ? "No labeled/subagent live terminals match. Switch to All to inspect every terminal."
                    : "No matching terminals.",
                ),
            ),
          )
          .when(!onTaskView, (el) => el.children(visible.map((r) => this.renderRow(t, r)))),
      )
      .child(
        // Footer
        h_flex()
          .w_full()
          .px(12)
          .py(6)
          .bg(t.chrome)
          .border_t(1)
          .border_color(t.border)
          .text_size(11)
          .text_color(t.dim)
          .child(
            docked
              ? "Read-only · 1 Todo · 2 Live · 3 Warn · 4 All · 5 Batches · p Project · d Done · r Refresh"
              : "Read-only · 1 Todo, 2 Live, 3 Warn, 4 All, 5 Batches · p Project · d Done · r Refresh · Esc Close",
          ),
      );
  }
}
