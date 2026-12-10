import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkEnvironmentDescriptor,
  createAlertTracker,
  evaluateWatchdogState,
  ntfyRequestHeaders,
  threadClickUrl,
} from "./lib.mjs";

const HOLD = 12_000;
const T0 = Date.parse("2026-11-12T10:00:00.000Z");
const iso = (offsetMs) => new Date(T0 + offsetMs).toISOString();

function thread(overrides = {}) {
  return {
    id: "t1",
    projectId: "p1",
    title: "Fix the bug",
    creationSource: "web",
    lineage: { parentThreadId: null, relationshipToParent: null },
    status: "running",
    activityRunStatus: "running",
    latestRunId: "r1",
    latestRunCompletedAt: null,
    latestRunStopRequested: false,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    settledOverride: null,
    archivedAt: null,
    lastVisitedAt: null,
    updatedAt: iso(0),
    ...overrides,
  };
}

const completed = (at, overrides = {}) =>
  thread({
    status: "completed",
    activityRunStatus: null,
    latestRunCompletedAt: iso(at),
    updatedAt: iso(at),
    ...overrides,
  });

function setup(initialThreads = [thread()]) {
  let nowMs = T0;
  const timers = new Map();
  let nextTimer = 1;
  const sent = [];
  const tracker = createAlertTracker({
    holdMs: HOLD,
    notify: (alert) => sent.push(alert),
    now: () => nowMs,
    setTimer: (fn, ms) => {
      timers.set(nextTimer, { fn, at: nowMs + ms });
      return nextTimer++;
    },
    clearTimer: (id) => timers.delete(id),
  });
  const snapshot = (threads) => ({ threads, projects: [{ id: "p1", title: "t3code" }] });
  tracker.applySnapshot(snapshot(initialThreads));
  return {
    tracker,
    sent,
    snapshot,
    update: (next) => tracker.applyItem({ kind: "thread.updated", location: "active", thread: next }),
    advance(ms) {
      nowMs += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= nowMs && timers.delete(id)) timer.fn();
      }
    },
  };
}

test("a finished run alerts once after the hold, with T3 Code's text", () => {
  const h = setup();
  h.update(completed(1_000));
  h.advance(HOLD - 1);
  assert.equal(h.sent.length, 0);
  h.advance(1);
  assert.deepEqual(h.sent, [
    { threadId: "t1", phase: "completed", title: "Fix the bug", body: "Agent finished: t3code" },
  ]);
  h.update(completed(1_000, { title: "Renamed" }));
  h.advance(HOLD);
  assert.equal(h.sent.length, 1);
});

test("threads already finished at startup do not alert", () => {
  const h = setup([completed(-1_000)]);
  h.advance(HOLD);
  assert.equal(h.sent.length, 0);
});

test("a run that continues during the hold does not alert until it really ends", () => {
  const h = setup();
  h.update(completed(1_000));
  h.advance(3_000);
  h.update(thread({ latestRunId: "r2", updatedAt: iso(4_000) }));
  h.advance(HOLD);
  assert.equal(h.sent.length, 0);
  h.update(completed(20_000, { latestRunId: "r2" }));
  h.advance(HOLD);
  assert.equal(h.sent.length, 1);
});

test("a thread viewed since it finished stays quiet", () => {
  const h = setup();
  h.update(completed(1_000));
  h.update(completed(1_000, { lastVisitedAt: iso(1_000) }));
  h.advance(HOLD);
  assert.equal(h.sent.length, 0);
});

test("an older visit does not silence a newer completion", () => {
  const h = setup();
  h.update(completed(1_000, { lastVisitedAt: iso(-5_000) }));
  h.advance(HOLD);
  assert.equal(h.sent.length, 1);
});

test("each new approval or input request alerts; an answered one is dropped", () => {
  const h = setup();
  const ask = (id, kind, at) =>
    thread({ pendingRuntimeRequest: { id, kind, createdAt: iso(at) }, updatedAt: iso(at) });
  h.update(ask("q1", "command_approval", 1_000));
  h.advance(HOLD);
  h.update(thread({ updatedAt: iso(20_000) }));
  h.update(ask("q2", "user_input", 21_000));
  h.advance(HOLD);
  h.update(ask("q3", "command_approval", 40_000));
  h.update(thread({ updatedAt: iso(41_000) }));
  h.advance(HOLD);
  assert.deepEqual(
    h.sent.map((alert) => alert.body),
    ["Approval needed: t3code", "Waiting for input: t3code"],
  );
});

test("an open thread does not silence a request that is still unanswered", () => {
  const h = setup();
  h.update(
    thread({
      pendingRuntimeRequest: { id: "q1", kind: "command_approval", createdAt: iso(1_000) },
      updatedAt: iso(1_000),
      lastVisitedAt: iso(1_000),
    }),
  );
  h.advance(HOLD);
  assert.equal(h.sent[0]?.body, "Approval needed: t3code");
});

test("auth refresh requests never alert", () => {
  const h = setup();
  h.update(thread({ pendingRuntimeRequest: { id: "a", kind: "auth_refresh", createdAt: iso(1) } }));
  h.advance(HOLD);
  assert.equal(h.sent.length, 0);
});

test("a subagent's approval alerts on its top-level thread", () => {
  const h = setup();
  h.update(
    thread({
      id: "child",
      title: "child",
      lineage: { parentThreadId: "t1", relationshipToParent: "subagent" },
      pendingRuntimeRequest: { id: "c1", kind: "command_approval", createdAt: iso(1_000) },
      updatedAt: iso(1_000),
    }),
  );
  h.advance(HOLD);
  assert.deepEqual(h.sent, [
    { threadId: "t1", phase: "waiting_for_approval", title: "Fix the bug", body: "Approval needed: t3code" },
  ]);
});

test("a subagent's user-only secret/link card alerts as waiting_for_input, but ordinary child input stays quiet", () => {
  const h = setup();
  h.update(
    thread({
      id: "child",
      title: "child",
      lineage: { parentThreadId: "t1", relationshipToParent: "subagent" },
      pendingRuntimeRequest: { id: "q-coord", kind: "user_input", createdAt: iso(1_000) },
      updatedAt: iso(1_000),
    }),
  );
  h.advance(HOLD);
  assert.equal(h.sent.length, 0);

  h.update(
    thread({
      id: "child",
      title: "child",
      lineage: { parentThreadId: "t1", relationshipToParent: "subagent" },
      pendingRuntimeRequest: {
        id: "secret-1",
        kind: "user_input",
        userOnly: true,
        createdAt: iso(2_000),
      },
      updatedAt: iso(2_000),
    }),
  );
  h.advance(HOLD);
  assert.deepEqual(h.sent, [
    { threadId: "t1", phase: "waiting_for_input", title: "Fix the bug", body: "Waiting for input: t3code" },
  ]);
});

test("background tasks marked needsUserAction alert on top-level threads and side chats", () => {
  const h = setup();
  h.update(
    thread({
      pendingBackgroundTasks: [
        { taskId: "bg-1", kind: "background_task", needsUserAction: true, needsUserActionAt: iso(1_000) },
      ],
      updatedAt: iso(1_000),
    }),
  );
  h.advance(HOLD);
  assert.deepEqual(h.sent, [
    { threadId: "t1", phase: "waiting_for_input", title: "Fix the bug", body: "Waiting for input: t3code" },
  ]);

  h.update(thread({ pendingBackgroundTasks: [], updatedAt: iso(20_000) }));
  h.update(
    thread({
      id: "side",
      title: "side",
      lineage: { parentThreadId: "t1", relationshipToParent: null, sideChat: true },
      activityRunStatus: null,
      status: "completed",
      pendingBackgroundTasks: [
        { taskId: "bg-2", kind: "background_task", needsUserAction: true, needsUserActionAt: iso(21_000) },
      ],
      updatedAt: iso(21_000),
    }),
  );
  h.advance(HOLD);
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1]?.phase, "waiting_for_input");
});

test("delegated threads suppress terminal completion alerts", () => {
  const h = setup();
  h.update(completed(1_000, { delegatedFrom: { environmentId: "env-remote", threadId: "remote-1" } }));
  h.advance(HOLD);
  assert.equal(h.sent.length, 0);
});

test("checkEnvironmentDescriptor distinguishes transient invalid payloads from unsupported protocols", () => {
  assert.deepEqual(
    checkEnvironmentDescriptor(
      { environmentId: "env-1", serverVersion: "0.1.16", orchestrationProtocolVersion: 2 },
      2,
    ),
    { status: "ok", environmentId: "env-1" },
  );
  assert.equal(checkEnvironmentDescriptor({ error: "starting" }, 2).status, "invalid");
  assert.equal(checkEnvironmentDescriptor(null, 2).status, "invalid");
  assert.equal(
    checkEnvironmentDescriptor(
      { environmentId: "", serverVersion: "0.1.16", orchestrationProtocolVersion: 2 },
      2,
    ).status,
    "invalid",
  );
  const unsupported = checkEnvironmentDescriptor(
    { environmentId: "env-1", serverVersion: "0.2.0", orchestrationProtocolVersion: 3 },
    2,
  );
  assert.equal(unsupported.status, "unsupported");
  assert.match(unsupported.reason, /protocol 3/);
});

test("evaluateWatchdogState alerts on failure/stale heartbeat, repeats every repeatMs, and reports recovery", () => {
  const REPEAT = 4 * 60 * 60 * 1_000;
  // Healthy active service with fresh heartbeat
  const ok = evaluateWatchdogState({
    serviceState: "active",
    heartbeatAgeMs: 10_000,
    nowMs: T0,
    repeatMs: REPEAT,
  });
  assert.equal(ok.healthy, true);
  assert.equal(ok.action, "none");

  // Failed service alerts immediately
  const failed = evaluateWatchdogState({
    serviceState: "failed",
    exitStatus: 78,
    heartbeatAgeMs: 5_000,
    nowMs: T0 + 60_000,
    repeatMs: REPEAT,
  });
  assert.equal(failed.healthy, false);
  assert.equal(failed.action, "alert");
  assert.match(failed.reason, /failed \(exit 78\)/);

  // Within repeat window -> no duplicate alert
  const suppressed = evaluateWatchdogState({
    serviceState: "failed",
    exitStatus: 78,
    heartbeatAgeMs: 600_000,
    nowMs: T0 + 60_000 + REPEAT - 1,
    repeatMs: REPEAT,
    state: failed.nextState,
  });
  assert.equal(suppressed.action, "none");

  // After repeat window -> re-alerts
  const repeated = evaluateWatchdogState({
    serviceState: "failed",
    exitStatus: 78,
    heartbeatAgeMs: REPEAT,
    nowMs: T0 + 60_000 + REPEAT,
    repeatMs: REPEAT,
    state: suppressed.nextState,
  });
  assert.equal(repeated.action, "alert");

  // Recovery -> single recovered notice and cleared state
  const recovered = evaluateWatchdogState({
    serviceState: "active",
    heartbeatAgeMs: 5_000,
    nowMs: T0 + 120_000 + REPEAT,
    repeatMs: REPEAT,
    state: repeated.nextState,
  });
  assert.equal(recovered.healthy, true);
  assert.equal(recovered.action, "recovered");
  assert.equal(recovered.nextState, null);

  // Active service with stale heartbeat alerts
  const stale = evaluateWatchdogState({
    serviceState: "active",
    heartbeatAgeMs: 300_000,
    nowMs: T0,
    repeatMs: REPEAT,
  });
  assert.equal(stale.healthy, false);
  assert.equal(stale.action, "alert");
  assert.match(stale.reason, /disconnected/);

  // Freshly started active service with no heartbeat yet stays quiet during grace window
  const starting = evaluateWatchdogState({
    serviceState: "active",
    serviceActiveMs: 10_000,
    heartbeatAgeMs: null,
    nowMs: T0,
    repeatMs: REPEAT,
  });
  assert.equal(starting.healthy, true);
  assert.equal(starting.action, "none");
});

test("a failed run alerts", () => {
  const h = setup();
  h.update(completed(1_000, { status: "failed" }));
  h.advance(HOLD);
  assert.equal(h.sent[0]?.body, "Agent failed: t3code");
});

test("stopped, settled, archived and background-held completions stay quiet", () => {
  for (const overrides of [
    { latestRunStopRequested: true },
    { settledOverride: "settled" },
    { archivedAt: iso(1_000) },
    { pendingBackgroundTasks: [{ taskId: "b", kind: "subagent" }] },
  ]) {
    const h = setup();
    h.update(completed(1_000, overrides));
    h.advance(HOLD);
    assert.equal(h.sent.length, 0, JSON.stringify(overrides));
  }
});

test("a completion settled during the hold still alerts", () => {
  const h = setup();
  h.update(completed(1_000));
  h.advance(2_000);
  h.update(completed(1_000, { settledOverride: "settled" }));
  h.advance(HOLD);
  assert.equal(h.sent.length, 1);
});

test("a reconnect snapshot alerts fresh changes and skips stale completions", () => {
  const h = setup([thread(), thread({ id: "t2", title: "Other" })]);
  h.advance(10 * 60_000);
  h.tracker.applySnapshot(
    h.snapshot([completed(1_000), completed(10 * 60_000 - 5_000, { id: "t2", title: "Other" })]),
  );
  h.advance(HOLD);
  assert.deepEqual(
    h.sent.map((alert) => alert.threadId),
    ["t2"],
  );
});

test("threadClickUrl builds native custom-scheme deep links", () => {
  assert.equal(threadClickUrl("t3code://", "env-1", "t-1"), "t3code://threads/env-1/t-1");
  assert.equal(threadClickUrl("t3code:///", "env-1", "t-1"), "t3code://threads/env-1/t-1");
  assert.equal(
    threadClickUrl("t3code-preview://", "env-1", "t-1"),
    "t3code-preview://threads/env-1/t-1",
  );
  assert.equal(threadClickUrl("t3code-dev://", "env-1", "t-1"), "t3code-dev://threads/env-1/t-1");
});

test("threadClickUrl builds http(s) web URLs with and without trailing slashes", () => {
  assert.equal(
    threadClickUrl("http://127.0.0.1:3773", "env-1", "t-1"),
    "http://127.0.0.1:3773/threads/env-1/t-1",
  );
  assert.equal(
    threadClickUrl("http://127.0.0.1:3773/", "env-1", "t-1"),
    "http://127.0.0.1:3773/threads/env-1/t-1",
  );
  assert.equal(
    threadClickUrl("https://t3.example.com", "env-1", "t-1"),
    "https://t3.example.com/threads/env-1/t-1",
  );
  assert.equal(
    threadClickUrl("https://t3.example.com///", "env-1", "t-1"),
    "https://t3.example.com/threads/env-1/t-1",
  );
  assert.equal(
    threadClickUrl("https://t3.example.com/app/", "env-1", "t-1"),
    "https://t3.example.com/app/threads/env-1/t-1",
  );
});

test("threadClickUrl URL-encodes environment and thread IDs", () => {
  assert.equal(
    threadClickUrl("t3code://", "env:local/1", "mcp:github/thread 42"),
    "t3code://threads/env%3Alocal%2F1/mcp%3Agithub%2Fthread%2042",
  );
  assert.equal(
    threadClickUrl("https://t3.example.com/", "env:local", "mcp:abc:def"),
    "https://t3.example.com/threads/env%3Alocal/mcp%3Aabc%3Adef",
  );
});

test("ntfyRequestHeaders omits Authorization when no token is provided", () => {
  assert.deepEqual(ntfyRequestHeaders(undefined), { "content-type": "application/json" });
  assert.deepEqual(ntfyRequestHeaders(""), { "content-type": "application/json" });
  assert.deepEqual(ntfyRequestHeaders("   \n"), { "content-type": "application/json" });
});

test("ntfyRequestHeaders attaches trimmed Bearer token when provided", () => {
  assert.deepEqual(ntfyRequestHeaders("tk_secret123"), {
    "content-type": "application/json",
    authorization: "Bearer tk_secret123",
  });
  assert.deepEqual(ntfyRequestHeaders("  tk_secret123\n"), {
    "content-type": "application/json",
    authorization: "Bearer tk_secret123",
  });
});
