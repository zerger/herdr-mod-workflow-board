import test from "node:test";
import assert from "node:assert/strict";
import { parseRegistryTree, todoTasks, parseBatchPlans, todoTree, filterTodoTree, filterBatchPlans } from "../mods/workflow-board/taskboard.js";

const NOW = new Date("2026-12-19T12:00:00+08:00");
const FIXTURE = {
  schema_version: "task-tree/v1",
  registry_id: "task-tree-demo",
  generated_at: "2026-12-19T11:00:00+08:00",
  nodes: [
    {
      id: "GLOBAL-GOAL", parent_id: null, node_type: "goal", title: "总树",
      owner_role: "dispatcher", owner: "local/lead", owner_terminal: "r1", machine: "local",
      state: "RUNNING", priority: "P0", depends_on: [], next_action: "排期",
      updated_at: "2026-12-19T11:00:00+08:00",
    },
    {
      id: "PH-A", parent_id: "GLOBAL-GOAL", node_type: "phase", title: "Q3D 交付",
      owner_role: "dispatcher", owner: "local/lead", owner_terminal: "r1", machine: "local",
      state: "RUNNING", priority: "P0", depends_on: [], next_action: "推进",
      updated_at: "2026-12-19T11:00:00+08:00", project: "demo-project", line: "demo-project",
    },
    {
      id: "WS-A", parent_id: "PH-A", node_type: "workstream", title: "CI 门禁",
      owner_role: "sub_root", owner: "remote-a/r3", owner_terminal: "r3", machine: "remote-a",
      state: "READY", priority: "P0", depends_on: [], next_action: "等卡",
      updated_at: "2026-12-19T11:00:00+08:00", project: "demo-project",
    },
    {
      id: "T-1", parent_id: "WS-A", node_type: "task", title: "崩溃工具",
      owner_role: "sub_root", owner: "remote-a/r3", owner_terminal: "r3", machine: "remote-a",
      state: "BLOCKED", priority: "P0", depends_on: ["T-0"], next_action: "等授权",
      blocked_reason: "需管理员授权", updated_at: "2026-12-19T11:00:00+08:00",
    },
    {
      id: "T-0", parent_id: "WS-A", node_type: "task", title: "旧基线",
      owner_role: "sub_root", owner: "dev/r2", owner_terminal: "r2", machine: "dev-a",
      state: "ACCEPTED", priority: "P1", depends_on: [], next_action: "无",
      evidence: ["ev:old"], updated_at: "2026-12-10T12:00:00+08:00",
    },
    {
      id: "T-2", parent_id: "WS-A", node_type: "task", title: "评审返工",
      owner_role: "sub_root", owner: "dev/r2", owner_terminal: "r2", machine: "dev-a",
      state: "REWORK", priority: "P1", depends_on: [], next_action: "修 B2a",
      updated_at: "2026-12-18T12:00:00+08:00",
    },
    {
      id: "PH-B", parent_id: "GLOBAL-GOAL", node_type: "phase", title: "历史线",
      owner_role: "dispatcher", owner: "local/lead", owner_terminal: "r1", machine: "local",
      state: "STOPPED", priority: "P2", depends_on: [], next_action: "暂停",
      updated_at: "2026-12-19T11:00:00+08:00",
    },
    {
      id: "WS-B", parent_id: "PH-B", node_type: "workstream", title: "待确认",
      owner_role: "sub_root", owner: "local/lead2", owner_terminal: "r4", machine: "local",
      state: "UNKNOWN", priority: "P2", depends_on: [], next_action: "核实",
      unknown_reason: "证据未回", updated_at: "2026-12-19T11:00:00+08:00",
    },
  ],
};

test("parses Registry tree, preserves hierarchy and computes view buckets", () => {
  const tree = parseRegistryTree(JSON.stringify(FIXTURE), NOW);
  assert.equal(tree.total, 8);
  assert.equal(tree.registryId, "task-tree-demo");
  assert.equal(tree.generatedAt, "2026-12-19T11:00:00+08:00");
  assert.deepEqual(tree.counts, { total: 8, attention: 4, active: 2, ready: 1, done: 1, stale: 1 });
  assert.equal(tree.stale, 1);
  assert.equal(tree.root.id, "GLOBAL-GOAL");
  assert.deepEqual(tree.root.children.map((n) => n.id), ["PH-A", "PH-B"]);

  const phaseA = tree.root.children[0];
  assert.equal(phaseA.typeLabel, "阶段");
  assert.deepEqual(phaseA.counts, { total: 5, attention: 2, active: 1, ready: 1, done: 1, stale: 1 });
  const wsA = phaseA.children[0];
  assert.equal(wsA.typeLabel, "工作流");
  assert.deepEqual(wsA.children.map((n) => n.id), ["T-1", "T-0", "T-2"]);
  assert.equal(wsA.children[0].blocked_reason, "需管理员授权");
  assert.deepEqual(wsA.children[0].depends_on, ["T-0"]);
  assert.equal(wsA.children[1].ageDays, 9);
  assert.equal(wsA.children[1].stale, true);
  assert.equal(wsA.children[2].ageDays, 1);
  assert.equal(wsA.children[2].stale, false);

  const phaseB = tree.root.children[1];
  assert.equal(phaseB.state, "STOPPED");
  assert.equal(phaseB.counts.attention, 2);
  assert.equal(phaseB.children[0].unknown_reason, "证据未回");
});

test("rejects malformed registry trees with clear errors", () => {
  assert.throws(() => parseRegistryTree("{}", NOW), /missing nodes/);
  assert.throws(() => parseRegistryTree({ nodes: [{ title: "no id" }] }, NOW), /node without id/);
  assert.throws(
    () => parseRegistryTree({ nodes: [FIXTURE.nodes[0], FIXTURE.nodes[0]] }, NOW),
    /duplicate id/,
  );
  assert.throws(
    () => parseRegistryTree({ nodes: [FIXTURE.nodes[0], { ...FIXTURE.nodes[1], parent_id: "NOPE" }] }, NOW),
    /orphan parent_id/,
  );
  assert.throws(
    () => parseRegistryTree({ nodes: [{ ...FIXTURE.nodes[0], parent_id: null }, { ...FIXTURE.nodes[1], parent_id: "T-2" }, { ...FIXTURE.nodes[5], parent_id: "PH-A" }] }, NOW),
    /expected 1 root|cycle|orphan/,
  );
  assert.throws(
    () => parseRegistryTree({
      nodes: [
        FIXTURE.nodes[0],
        { ...FIXTURE.nodes[1], parent_id: "T-2" },
        { ...FIXTURE.nodes[5], parent_id: "PH-A" },
      ],
    }, NOW),
    /cycle or unreachable/,
  );
});

test("empty tree throws and unknown updated_at is marked stale", () => {
  assert.throws(() => parseRegistryTree({ nodes: [] }, NOW), /expected 1 root/);
  const bad = parseRegistryTree({
      nodes: [{ ...FIXTURE.nodes[0], state: "MYSTERY", updated_at: "not-a-date" }],
    }, NOW);
  assert.equal(bad.nodes[0].stale, true);
  assert.equal(bad.nodes[0].ageDays, null);
  assert.equal(bad.counts.attention, 1);
});

test("todoTasks flattens leaf work items, hides containers, sorts open before closed", () => {
  const tree = parseRegistryTree(FIXTURE, NOW);
  const todo = todoTasks(tree);
  // leaves: T-1 (BLOCKED P0), T-0 (ACCEPTED P1), T-2 (REWORK P1), WS-B (UNKNOWN P2)
  // PH-A/PH-B/WS-A are containers and must not appear as todo items.
  assert.deepEqual(todo.open.map((n) => n.id), ["T-1", "T-2", "WS-B"]);
  assert.deepEqual(todo.done.map((n) => n.id), ["T-0"]);
  assert.equal(todo.total, 4);
});

test("parseBatchPlans normalizes both batch-plan projections and groups by type/batch_group", () => {
  const text = [
    "__BATCH_FILE__a.json",
    JSON.stringify({
      schema: "workflow-batch-plan-v1",
      project: "demo-bim",
      owner_role: "dev/r2",
      type_labels: { UI: "UI 基础" },
      batches: [
        { id: "B1", type: "UI", batch_group: "G1", title: "S1", units: 3, owner: "dev/r2", dependencies: ["B0"], state: "PLANNED", next_action: "go" },
        { id: "B2", type: "UI", batch_group: "G2", title: "S2", units: 1, owner: "dev/r2", dependencies: [], state: "DONE", next_action: "" },
      ],
    }),
    "__BATCH_FILE__b.json",
    JSON.stringify({
      project: "demo-project",
      types: [{ id: "TV", name: "测试验证", batches: [{ batch_id: "TV-B01", min_units: 10, executor: 1, units: [{ id: "TV-01", state: "planned" }, { id: "TV-02", state: "candidate_verified" }] }] }],
    }),
  ].join("\n");
  const plans = parseBatchPlans(text);
  assert.equal(plans.total, 3);
  assert.equal(plans.files.length, 2);
  assert.deepEqual(plans.groups.map((g) => g.label), ["UI 基础", "TV 测试验证"]);
  assert.deepEqual(plans.groups[0].batchGroups.map((g) => g.key), ["G1", "G2"]);
  assert.equal(plans.groups[1].batchGroups[0].batches[0].units, 2);
  assert.match(plans.groups[1].batchGroups[0].batches[0].state, /planned 1 · candidate_verified 1/);
});

test("todoTree prunes closed leaves by default and keeps ancestor stats", () => {
  const tree = parseRegistryTree(FIXTURE, NOW);
  const openTree = todoTree(tree, false);
  assert.equal(openTree.id, "GLOBAL-GOAL");
  assert.deepEqual(openTree.todoChildren.map((n) => n.id), ["PH-A", "PH-B"]);
  const wsA = openTree.todoChildren[0].todoChildren[0];
  assert.deepEqual(wsA.todoChildren.map((n) => n.id), ["T-1", "T-2"]);
  assert.deepEqual(wsA.todoStats, { open: 2, done: 1, total: 3 });
  assert.deepEqual(openTree.todoStats, { open: 3, done: 1, total: 4 });
  const fullTree = todoTree(tree, true);
  const wsAfull = fullTree.todoChildren[0].todoChildren[0];
  assert.deepEqual(wsAfull.todoChildren.map((n) => n.id), ["T-1", "T-0", "T-2"]);
});


test("todoTasks orders by priority, status, stale flag, then title", () => {
  const tree = parseRegistryTree({
    nodes: [
      { id: "R", parent_id: null, node_type: "goal", title: "Root", state: "RUNNING" },
      { id: "A", parent_id: "R", node_type: "task", title: "zeta", state: "BLOCKED", priority: "P1", updated_at: "2026-12-19T00:00:00+08:00" },
      { id: "B", parent_id: "R", node_type: "task", title: "alpha", state: "BLOCKED", priority: "P1", updated_at: "2026-12-19T00:00:00+08:00" },
      { id: "C", parent_id: "R", node_type: "task", title: "stale", state: "RUNNING", priority: "P1", updated_at: "2026-12-01T00:00:00+08:00" },
      { id: "D", parent_id: "R", node_type: "task", title: "p0", state: "READY", priority: "P0", updated_at: "2026-12-19T00:00:00+08:00" },
      { id: "E", parent_id: "R", node_type: "task", title: "mystery", state: "UNKNOWN", priority: "PX", updated_at: "2026-12-19T00:00:00+08:00" },
    ],
  }, NOW);
  const todo = todoTasks(tree);
  assert.deepEqual(todo.open.map((n) => n.id), ["D", "B", "A", "C", "E"]);
  assert.equal(todo.total, 5);
});

test("parseRegistryTree normalizes missing optional fields and lowercase state", () => {
  const tree = parseRegistryTree({
    registry_id: "r",
    nodes: [
      { id: "R", parent_id: null, node_type: "goal", title: "Root", state: "running", depends_on: "bad" },
      { id: "T", parent_id: "R", node_type: "custom", title: "Task", state: "accepted" },
    ],
  }, NOW);
  assert.equal(tree.nodes[1].state, "ACCEPTED");
  assert.equal(tree.nodes[1].typeLabel, "custom");
  assert.equal(tree.nodes[0].priority, "");
  assert.deepEqual(tree.nodes[0].depends_on, []);
  assert.equal(tree.counts.done, 1);
  assert.equal(tree.generatedAt, null);
  assert.equal(tree.registryId, "r");
});

test("parseBatchPlans tolerates invalid, empty, and duplicate input", () => {
  const text = [
    "not json",
    "__BATCH_FILE__empty.json",
    JSON.stringify({ project: "demo" }),
    "__BATCH_FILE__batch.json",
    JSON.stringify({
      batches: [
        null,
        { id: "B1", title: "one", units: ["u1", "u2"], dependencies: ["B0"], state: "READY", next_action: "go", candidate_or_evidence: "ev" },
        { id: "B1", title: "duplicate" },
        { id: "B2", units: 3 },
      ],
      types: [
        null,
        { id: "T", name: "Type", batches: [null, { batch_id: "T1", units: [{ state: "planned" }, {}] }] },
      ],
    }),
  ].join("\n");
  const plans = parseBatchPlans(text);
  assert.equal(plans.total, 3);
  assert.equal(plans.files.length, 2);
  const b1 = plans.groups[0].batchGroups[0].batches[0];
  assert.equal(b1.units, 2);
  assert.deepEqual(b1.dependencies, ["B0"]);
  assert.equal(b1.evidence, "ev");
  assert.equal(plans.groups[0].batchGroups[0].batches[1].units, 3);
  const t1 = plans.groups[1].batchGroups[0].batches[0];
  assert.equal(t1.state, "planned 2");
  assert.match(t1.nextAction, /min_units 2 · executor 1/);
  assert.deepEqual(parseBatchPlans(""), { groups: [], batches: [], files: [], total: 0 });
});

test("todoTree returns null for an empty or fully closed tree", () => {
  assert.equal(todoTree({ root: null }, false), null);
  const closed = parseRegistryTree({
    nodes: [
      { id: "R", parent_id: null, node_type: "goal", title: "Root", state: "STOPPED", updated_at: "2026-12-19T00:00:00+08:00" },
      { id: "T", parent_id: "R", node_type: "task", title: "Done", state: "ACCEPTED", updated_at: "2026-12-19T00:00:00+08:00" },
    ],
  }, NOW);
  assert.equal(todoTree(closed, false), null);
  const full = todoTree(closed, true);
  assert.equal(full.todoStats.done, 1);
});

test("filterTodoTree keeps matching project subtrees and drops others", () => {
  const tree = parseRegistryTree(FIXTURE, NOW);
  const demo = filterTodoTree(tree, "demo-project");
  assert.equal(demo.root.id, "GLOBAL-GOAL");
  assert.deepEqual(demo.root.children.map((n) => n.id), ["PH-A"]);
  assert.deepEqual(todoTasks(demo).open.map((n) => n.id), ["T-1", "T-2"]);
  assert.equal(filterTodoTree(tree, "other-project").root, null);
  assert.equal(filterTodoTree(tree, ""), tree);
});

test("filterBatchPlans filters groups and totals by project", () => {
  const plans = parseBatchPlans([
    "__BATCH_FILE__a.json",
    JSON.stringify({ project: "proj-a", batches: [{ id: "A1", title: "one" }, { id: "A2", title: "two" }] }),
    "__BATCH_FILE__b.json",
    JSON.stringify({ project: "proj-b", batches: [{ id: "B1", title: "three" }] }),
  ].join("\n"));
  const a = filterBatchPlans(plans, "proj-a");
  assert.equal(a.total, 2);
  assert.equal(a.groups.length, 1);
  assert.deepEqual(a.groups[0].batchGroups[0].batches.map((b) => b.id), ["A1", "A2"]);
  const none = filterBatchPlans(plans, "missing");
  assert.equal(none.total, 0);
  assert.deepEqual(none.groups, []);
  assert.equal(filterBatchPlans(plans, ""), plans);
});
