const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const SOURCE_PATH = require("node:path").join(__dirname, "adaptive.html");
const source = fs
  .readFileSync(SOURCE_PATH, "utf8")
  .split("// Begin adaptive navigation")[1]
  .split("// End adaptive navigation")[0];
const sandbox = {};
vm.runInNewContext(source, sandbox, { filename: SOURCE_PATH });
const { transition } = sandbox;

function assertState(actual, expected) {
  assert.deepEqual({ ...actual }, expected);
}

function baseState(overrides = {}) {
  return {
    phase: "idle",
    page: "Chat",
    follow: true,
    pending: "",
    step: 0,
    run: 1,
    tab: "Runs",
    ...overrides,
  };
}

test("immutability and preservation of unrelated keys", () => {
  const extra = { customFlag: true, draft: "hello", nested: { a: 1 } };
  const s0 = Object.freeze(baseState(extra));

  const s1 = transition(s0, "start");
  assert.notEqual(s1, s0);
  assert.equal(s1.customFlag, true);
  assert.equal(s1.draft, "hello");
  assert.deepEqual(s1.nested, { a: 1 });

  const sNoop = transition(s0, "pause");
  assert.notEqual(sNoop, s0);
  assertState(sNoop, s0);
});

test("start transitions only from idle", () => {
  const started = transition(baseState({ tab: "Diff" }), "start");
  assertState(
    started,
    baseState({
      phase: "running",
      page: "Monitor",
      pending: "",
      step: 1,
      run: 3,
      tab: "Runs",
    }),
  );

  for (const phase of ["running", "paused", "failed", "complete"]) {
    const s = baseState({
      phase,
      step: 7,
      run: 2,
      tab: "Metrics",
      page: "Chat",
    });
    assertState(transition(s, "start"), s);
  }
});

test("tick increments only while running and completes at step 20", () => {
  const s1 = baseState({ phase: "running", page: "Monitor", step: 1, run: 3 });
  const s2 = transition(s1, "tick");
  assertState(s2, { ...s1, step: 2 });

  const s19 = baseState({
    phase: "running",
    page: "Monitor",
    step: 19,
    run: 3,
  });
  const s20 = transition(s19, "tick");
  assertState(s20, {
    ...s19,
    phase: "complete",
    step: 20,
    page: "Review",
    pending: "",
  });

  for (const phase of ["idle", "paused", "failed", "complete"]) {
    const s = baseState({ phase, step: 5 });
    assertState(transition(s, "tick"), s);
  }
});

test("finish transitions only from running to complete step 20 target Review", () => {
  const running = baseState({
    phase: "running",
    page: "Monitor",
    step: 4,
    run: 3,
  });
  assertState(transition(running, "finish"), {
    ...running,
    phase: "complete",
    step: 20,
    page: "Review",
    pending: "",
  });

  for (const phase of ["idle", "paused", "failed", "complete"]) {
    const s = baseState({ phase, step: 4, page: "Monitor" });
    assertState(transition(s, "finish"), s);
  }
});

test("pause and resume toggle only between running and paused", () => {
  const running = baseState({
    phase: "running",
    page: "Monitor",
    step: 8,
    run: 3,
  });
  const paused = transition(running, "pause");
  assertState(paused, { ...running, phase: "paused" });
  assertState(transition(paused, "resume"), running);

  for (const phase of ["idle", "paused", "failed", "complete"]) {
    const s = baseState({ phase, step: 8 });
    assertState(transition(s, "pause"), s);
  }
  for (const phase of ["idle", "running", "failed", "complete"]) {
    const s = baseState({ phase, step: 8 });
    assertState(transition(s, "resume"), s);
  }
});

test("fail from running and retry from failed target Monitor", () => {
  const running = baseState({
    phase: "running",
    page: "Chat",
    step: 9,
    run: 3,
  });
  const failed = transition(running, "fail");
  assertState(failed, {
    ...running,
    phase: "failed",
    page: "Monitor",
    pending: "",
  });

  const retried = transition({ ...failed, page: "Chat" }, "retry");
  assertState(retried, {
    ...failed,
    phase: "running",
    step: 1,
    page: "Monitor",
    pending: "",
  });

  for (const phase of ["idle", "paused", "failed", "complete"]) {
    const s = baseState({ phase, step: 9 });
    assertState(transition(s, "fail"), s);
  }
  for (const phase of ["idle", "running", "paused", "complete"]) {
    const s = baseState({ phase, step: 9 });
    assertState(transition(s, "retry"), s);
  }
});

test("!follow or blocked never changes page and stores target in pending", () => {
  const cases = [
    { follow: false, blocked: false },
    { follow: true, blocked: true },
    { follow: false, blocked: true },
  ];

  for (const { follow, blocked } of cases) {
    const started = transition(
      baseState({ follow, page: "Chat" }),
      "start",
      blocked,
    );
    assert.equal(started.phase, "running");
    assert.equal(started.page, "Chat");
    assert.equal(started.pending, "Monitor");

    const reached20 = transition(
      baseState({ phase: "running", follow, page: "Chat", step: 19, run: 3 }),
      "tick",
      blocked,
    );
    assert.equal(reached20.phase, "complete");
    assert.equal(reached20.step, 20);
    assert.equal(reached20.page, "Chat");
    assert.equal(reached20.pending, "Review");

    const finished = transition(
      baseState({ phase: "running", follow, page: "Chat", step: 5, run: 3 }),
      "finish",
      blocked,
    );
    assert.equal(finished.phase, "complete");
    assert.equal(finished.page, "Chat");
    assert.equal(finished.pending, "Review");

    const failed = transition(
      baseState({ phase: "running", follow, page: "Chat", step: 5, run: 3 }),
      "fail",
      blocked,
    );
    assert.equal(failed.phase, "failed");
    assert.equal(failed.page, "Chat");
    assert.equal(failed.pending, "Monitor");

    const retried = transition(
      baseState({ phase: "failed", follow, page: "Review", step: 5, run: 3 }),
      "retry",
      blocked,
    );
    assert.equal(retried.phase, "running");
    assert.equal(retried.step, 1);
    assert.equal(retried.page, "Review");
    assert.equal(retried.pending, "Monitor");
  }
});

test("jump visits pending and clears pending; no-op when pending is empty", () => {
  const s = baseState({
    phase: "complete",
    page: "Chat",
    follow: false,
    pending: "Review",
    step: 20,
  });
  assertState(transition(s, "jump", true), {
    ...s,
    page: "Review",
    pending: "",
  });

  const empty = baseState({ page: "Chat", pending: "" });
  assertState(transition(empty, "jump"), empty);
});

test("Chat, Monitor, Review explicitly visit and clear pending regardless of follow/blocked", () => {
  for (const target of ["Chat", "Monitor", "Review"]) {
    const s = baseState({
      phase: "running",
      page: "Chat",
      follow: false,
      pending: "Monitor",
      step: 3,
    });
    assertState(transition(s, target, true), {
      ...s,
      page: target,
      pending: "",
    });
  }
});

test("auto-navigation clears stale pending when follow is enabled and unblocked", () => {
  const s = baseState({
    phase: "running",
    page: "Chat",
    follow: true,
    pending: "Monitor",
    step: 19,
    run: 3,
  });
  assertState(transition(s, "tick", false), {
    ...s,
    phase: "complete",
    step: 20,
    page: "Review",
    pending: "",
  });
});

test("unknown or unsupported events make no changes", () => {
  const s = baseState({ phase: "running", page: "Monitor", step: 5, run: 3 });
  for (const badEvent of [
    "",
    "reset",
    "stop",
    "toggleFollow",
    "unknown",
    null,
    undefined,
    42,
  ]) {
    const out = transition(s, badEvent);
    assert.notEqual(out, s);
    assertState(out, s);
  }
});

test("end-to-end lifecycle flow", () => {
  let s = baseState({ note: "keep-me" });
  s = transition(s, "start", true); // blocked on Chat
  assert.equal(s.phase, "running");
  assert.equal(s.page, "Chat");
  assert.equal(s.pending, "Monitor");

  s = transition(s, "jump");
  assert.equal(s.page, "Monitor");
  assert.equal(s.pending, "");

  s = transition(s, "pause");
  assert.equal(s.phase, "paused");
  s = transition(s, "tick"); // ignored while paused
  assert.equal(s.step, 1);

  s = transition(s, "resume");
  s = transition(s, "tick");
  assert.equal(s.step, 2);

  s = transition(s, "Chat");
  s = transition(s, "fail");
  assert.equal(s.phase, "failed");
  assert.equal(s.page, "Monitor");

  s = transition({ ...s, follow: false }, "retry");
  assert.equal(s.phase, "running");
  assert.equal(s.step, 1);
  assert.equal(s.pending, "Monitor");

  for (let i = 1; i < 20; i += 1) s = transition(s, "tick");
  assert.equal(s.phase, "complete");
  assert.equal(s.step, 20);
  assert.equal(s.page, "Monitor");
  assert.equal(s.pending, "Review");

  s = transition(s, "jump");
  assert.equal(s.page, "Review");
  assert.equal(s.pending, "");
  assert.equal(s.note, "keep-me");
});
