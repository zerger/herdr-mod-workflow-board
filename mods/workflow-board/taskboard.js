// Read-only parser for Agent Memory registry/global-task-tree.json.
// Keeps no state: the registry tree stays the single source of truth.

const TYPE_LABEL = {
  goal: "总树",
  phase: "阶段",
  workstream: "工作流",
  task: "任务",
  card: "卡片",
  review: "评审",
  verify: "验证",
};
const DONE_STATES = new Set(["ACCEPTED", "MERGED"]);
const ACTIVE_STATES = new Set(["RUNNING", "EVIDENCE", "REVIEW"]);
const STALE_DAYS = 7;

function emptyCounts() {
  return { total: 0, attention: 0, active: 0, ready: 0, done: 0, stale: 0 };
}

function bucketOf(state) {
  if (state === "READY") return "ready";
  if (DONE_STATES.has(state)) return "done";
  if (ACTIVE_STATES.has(state)) return "active";
  return "attention";
}

const TODO_CLOSED = new Set(["ACCEPTED", "MERGED", "STOPPED"]);
const TODO_PRIORITY = { P0: 0, P1: 1, P2: 2, P3: 3 };
const TODO_STATUS_RANK = {
  BLOCKED: 0,
  REWORK: 0,
  UNKNOWN: 0,
  WAITING_RESOURCE: 0,
  REFRAME_REQUIRED: 0,
  RUNNING: 1,
  EVIDENCE: 1,
  REVIEW: 1,
  READY: 2,
};

function compareTodo(a, b) {
  const pa = TODO_PRIORITY[a.priority] ?? 9;
  const pb = TODO_PRIORITY[b.priority] ?? 9;
  if (pa !== pb) return pa - pb;
  const ra = TODO_STATUS_RANK[a.state] ?? 3;
  const rb = TODO_STATUS_RANK[b.state] ?? 3;
  if (ra !== rb) return ra - rb;
  if (a.stale !== b.stale) return a.stale ? -1 : 1;
  return String(a.title ?? "").localeCompare(String(b.title ?? ""));
}

// Flat todo list: leaf work items only, open and closed separated and sorted.
export function todoTasks(tree) {
  const items = tree.nodes.filter(
    (n) => n.children.length === 0 && n.node_type !== "goal" && n.node_type !== "phase",
  );
  return {
    open: items.filter((n) => !TODO_CLOSED.has(n.state)).sort(compareTodo),
    done: items.filter((n) => TODO_CLOSED.has(n.state)).sort(compareTodo),
    total: items.length,
  };
}

function ageDaysFrom(updatedAt, today) {
  const t = Date.parse(updatedAt);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((today.getTime() - t) / 86400000));
}

function addCounts(dst, src) {
  for (const k of ["total", "attention", "active", "ready", "done", "stale"]) dst[k] += src[k];
}

// Returns { root, nodes, total, counts, stale, generatedAt, registryId }.
export function parseRegistryTree(input, today = new Date()) {
  let data = input;
  if (typeof data === "string") data = JSON.parse(data);
  if (!data || !Array.isArray(data.nodes)) throw new Error("invalid registry tree: missing nodes[]");

  const nodes = [];
  const byId = new Map();
  for (const raw of data.nodes) {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) {
      throw new Error("invalid registry tree: node without id");
    }
    if (byId.has(raw.id)) throw new Error(`invalid registry tree: duplicate id ${raw.id}`);
    const state = String(raw.state ?? "").toUpperCase();
    const ageDays = ageDaysFrom(raw.updated_at, today);
    const node = {
      ...raw,
      state,
      priority: raw.priority ?? "",
      typeLabel: TYPE_LABEL[raw.node_type] ?? raw.node_type ?? "节点",
      depends_on: Array.isArray(raw.depends_on) ? raw.depends_on : [],
      ageDays,
      stale: ageDays === null || ageDays > STALE_DAYS,
      children: [],
      counts: emptyCounts(),
    };
    nodes.push(node);
    byId.set(node.id, node);
  }

  const roots = [];
  for (const node of nodes) {
    if (node.parent_id === null || node.parent_id === undefined) {
      roots.push(node);
      continue;
    }
    const parent = byId.get(node.parent_id);
    if (!parent) throw new Error(`invalid registry tree: orphan parent_id ${node.parent_id} on ${node.id}`);
    parent.children.push(node);
  }
  if (roots.length !== 1) throw new Error(`invalid registry tree: expected 1 root, found ${roots.length}`);
  const root = roots[0];

  const visiting = new Set();
  const aggregate = (node) => {
    if (visiting.has(node.id)) throw new Error(`invalid registry tree: cycle at ${node.id}`);
    visiting.add(node.id);
    const counts = emptyCounts();
    counts.total = 1;
    counts[bucketOf(node.state)] = 1;
    if (node.stale) counts.stale = 1;
    for (const child of node.children) addCounts(counts, aggregate(child));
    visiting.delete(node.id);
    node.counts = counts;
    return counts;
  };
  const counts = aggregate(root);

  const flatten = [];
  const walk = (node) => {
    flatten.push(node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  if (flatten.length !== nodes.length) throw new Error("invalid registry tree: cycle or unreachable node");

  return {
    root,
    nodes: flatten,
    total: counts.total,
    counts,
    stale: counts.stale,
    generatedAt: data.generated_at ?? null,
    registryId: data.registry_id ?? null,
  };
}

// Parse registry/batch-plans/*.json: two read-only projections are accepted.
// Concatenated input uses a "__BATCH_FILE__<path>" marker line per JSON file.
export function parseBatchPlans(text) {
  const chunks = String(text ?? "").split(/^__BATCH_FILE__.*$/m).map((c) => c.trim()).filter(Boolean);
  const groups = [];
  const groupMap = new Map();
  const files = [];
  const batchMap = new Map();

  const addBatch = (typeKey, typeLabel, groupKey, groupLabel, b) => {
    if (!typeKey) typeKey = "OTHER";
    if (!typeLabel) typeLabel = typeKey;
    if (!groupKey) groupKey = typeKey;
    if (!groupLabel) groupLabel = groupKey;
    let g = groupMap.get(typeKey);
    if (!g) {
      g = { key: typeKey, label: typeLabel, batchGroups: [] };
      groupMap.set(typeKey, g);
      groups.push(g);
    }
    let bg = g.batchGroups.find((x) => x.key === groupKey);
    if (!bg) {
      bg = { key: groupKey, label: groupLabel, batches: [] };
      g.batchGroups.push(bg);
    }
    if (batchMap.has(b.id)) return;
    batchMap.set(b.id, b);
    bg.batches.push(b);
  };

  for (const chunk of chunks) {
    let d;
    try { d = JSON.parse(chunk); } catch { continue; }
    if (!d || typeof d !== "object") continue;
    files.push(d);
    const labels = d.type_labels && typeof d.type_labels === "object" ? d.type_labels : {};
    if (Array.isArray(d.batches)) {
      for (const raw of d.batches) {
        if (!raw || typeof raw !== "object") continue;
        const type = String(raw.type ?? "OTHER");
        const batchGroup = String(raw.batch_group ?? type);
        addBatch(type, String(labels[type] ?? type), batchGroup, batchGroup, {
          id: String(raw.id ?? ""),
          title: String(raw.title ?? raw.id ?? ""),
          type,
          typeLabel: String(labels[type] ?? type),
          batchGroup,
          units: typeof raw.units === "number" ? raw.units : Array.isArray(raw.units) ? raw.units.length : 0,
          unitItems: Array.isArray(raw.units) ? raw.units : [],
          owner: String(raw.owner ?? d.owner_role ?? d.project ?? "—"),
          state: String(raw.state ?? "—"),
          dependencies: Array.isArray(raw.dependencies) ? raw.dependencies.map(String) : [],
          nextAction: String(raw.next_action ?? ""),
          evidence: String(raw.candidate_or_evidence ?? ""),
          project: String(d.project ?? ""),
        });
      }
    }
    if (Array.isArray(d.types)) {
      for (const t of d.types) {
        if (!t || !Array.isArray(t.batches)) continue;
        const type = String(t.id ?? "OTHER");
        const typeLabel = t.name ? `${type} ${t.name}` : type;
        for (const raw of t.batches) {
          if (!raw || typeof raw !== "object") continue;
          const units = Array.isArray(raw.units) ? raw.units : [];
          const counts = {};
          for (const u of units) {
            const st = String(u?.state ?? "planned");
            counts[st] = (counts[st] ?? 0) + 1;
          }
          const stateText = Object.keys(counts).length
            ? Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(" · ")
            : "—";
          const id = String(raw.batch_id ?? raw.id ?? "");
          addBatch(type, typeLabel, type, typeLabel, {
            id,
            title: String(raw.title ?? id),
            type,
            typeLabel,
            batchGroup: type,
            units: units.length,
            unitItems: units,
            owner: String(raw.owner ?? d.project ?? d.owner_role ?? "—"),
            state: String(raw.state ?? stateText),
            dependencies: Array.isArray(raw.dependencies) ? raw.dependencies.map(String) : [],
            nextAction: String(raw.next_action ?? `min_units ${raw.min_units ?? units.length} · executor ${raw.executor ?? 1}`),
            evidence: String(raw.candidate_or_evidence ?? ""),
            project: String(d.project ?? ""),
          });
        }
      }
    }
  }
  const batches = Array.from(batchMap.values());
  return { groups, batches, files, total: batches.length };
}

// Todo-tree projection: prune closed leaves unless includeClosed, keep ancestors,
// and attach open/done/total leaf stats to every kept node.
export function todoTree(tree, includeClosed = false) {
  const statsOf = (n) => {
    const leaf = n.children.length === 0 && n.node_type !== "goal" && n.node_type !== "phase";
    if (leaf) {
      const closed = TODO_CLOSED.has(n.state);
      return { open: closed ? 0 : 1, done: closed ? 1 : 0, total: 1 };
    }
    const st = { open: 0, done: 0, total: 0 };
    for (const c of n.children) {
      const s = statsOf(c);
      st.open += s.open;
      st.done += s.done;
      st.total += s.total;
    }
    return st;
  };
  const visit = (n) => {
    const leaf = n.children.length === 0 && n.node_type !== "goal" && n.node_type !== "phase";
    if (leaf) {
      if (!includeClosed && TODO_CLOSED.has(n.state)) return null;
      return { ...n, todoChildren: [], todoStats: statsOf(n) };
    }
    const kids = n.children.map(visit).filter(Boolean);
    if (kids.length === 0) return null;
    return { ...n, todoChildren: kids, todoStats: statsOf(n) };
  };
  return tree.root ? visit(tree.root) : null;
}

// Project filter: keep matching leaves and all ancestors; a matching ancestor
// keeps its whole subtree (tasks often inherit project/line from the phase).
export function filterTodoTree(tree, project) {
  if (!tree || !tree.root || !project) return tree;
  const visit = (n, inherited) => {
    const matches = inherited || n.project === project || n.line === project;
    const leaf = n.children.length === 0 && n.node_type !== "goal" && n.node_type !== "phase";
    if (leaf) return matches ? n : null;
    const kids = n.children.map((c) => visit(c, matches)).filter(Boolean);
    if (kids.length === 0) return null;
    return { ...n, children: kids };
  };
  const root = visit(tree.root, false);
  if (!root) return { ...tree, root: null, nodes: [], total: 0 };
  const nodes = [];
  const walk = (n) => { nodes.push(n); n.children.forEach(walk); };
  walk(root);
  return { ...tree, root, nodes, total: nodes.length };
}

// Project filter for parsed batch plans; keeps matching batches and groups.
export function filterBatchPlans(bp, project) {
  if (!project || !bp || !bp.groups) return bp;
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
