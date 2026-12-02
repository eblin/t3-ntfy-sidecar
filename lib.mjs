// Alert rules for the T3 Code → ntfy sidecar. Pure: no I/O, timers and clock are injected.
//
// Mirrors T3 Code's own push pipeline at orchestration protocol 2:
//   packages/shared/src/agentAwareness.ts          (thread → phase)
//   apps/server/src/relay/AgentAwarenessRelay.ts   (confirmation hold, settle-during-hold)
//   infra/relay/src/agentActivity/agentActivityAlerts.ts (which transitions alert, text, freshness)
// plus one rule T3 Code leaves to the phone: drop the alert when a client viewed the thread.

const TERMINAL_FRESHNESS_MS = 2 * 60 * 1_000;

const HEADLINES = {
  waiting_for_approval: "Approval needed",
  waiting_for_input: "Waiting for input",
  completed: "Agent finished",
  failed: "Agent failed",
};

const isListed = (thread) =>
  thread.lineage.relationshipToParent !== "subagent" && thread.lineage.sideChat !== true;

const holdsCompletion = (tasks) =>
  tasks.some(
    (task) => task.awaited === true || task.kind === "subagent" || task.kind === "background_task",
  );

const monitorHoldsWake = (thread) =>
  thread.latestRunBackgroundWake === true &&
  (thread.pendingBackgroundTasks ?? []).some((task) => task.kind === "monitor");

// Provider-native subagents ask on their parent, so only T3-managed children count.
function subagentAwaitsApproval(thread) {
  const kind = thread.pendingRuntimeRequest?.kind;
  return (
    kind !== undefined &&
    kind !== "auth_refresh" &&
    kind !== "user_input" &&
    thread.lineage.relationshipToParent === "subagent" &&
    thread.creationSource !== "provider" &&
    thread.activityRunStatus != null
  );
}

/**
 * The alert a top-level thread currently warrants, or null.
 * `key` identifies one occurrence: a new request or a new run completion gets a new key.
 * `at` is when it happened, compared against the thread's visit watermark.
 */
export function alertFor(thread, childRequest = null, options = {}) {
  if (!isListed(thread) || thread.archivedAt != null) return null;
  const request = thread.pendingRuntimeRequest;
  if (request?.kind === "user_input") {
    return { phase: "waiting_for_input", key: `input:${request.id}`, at: request.createdAt };
  }
  if (request != null && request.kind !== "auth_refresh") {
    return { phase: "waiting_for_approval", key: `approval:${request.id}`, at: request.createdAt };
  }
  if (childRequest !== null) {
    return {
      phase: "waiting_for_approval",
      key: `approval:${childRequest.id}`,
      at: childRequest.createdAt,
    };
  }
  const status = thread.activityRunStatus ?? thread.status;
  if (status !== "completed" && status !== "failed") return null;
  const tasks = thread.pendingBackgroundTasks ?? [];
  if (status === "completed") {
    if (holdsCompletion(tasks) || monitorHoldsWake(thread)) return null;
    if (thread.latestRunStopRequested === true) return null;
  }
  if (thread.settledOverride === "settled" && !holdsCompletion(tasks) && !options.ignoreSettled) {
    return null;
  }
  const at = thread.latestRunCompletedAt ?? thread.updatedAt;
  return { phase: status, key: `${status}:${thread.latestRunId}:${at}`, at };
}

export function ntfyRequestHeaders(token) {
  const headers = { "content-type": "application/json" };
  const trimmed = token?.trim();
  if (trimmed) headers.authorization = `Bearer ${trimmed}`;
  return headers;
}

export function threadClickUrl(baseUrl, environmentId, threadId) {
  const path = `threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
  const trimmed = baseUrl.trim();
  const schemeOnly = trimmed.match(/^([a-z][a-z0-9+.-]*:\/\/)\/*$/i);
  if (schemeOnly) return `${schemeOnly[1]}${path}`;
  return `${trimmed.replace(/\/+$/, "")}/${path}`;
}

export function createAlertTracker({
  holdMs,
  notify,
  log = () => {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const threads = new Map();
  const projects = new Map();
  // The alert key last seen per top-level thread, alerted or not.
  const seenKeys = new Map();
  const pending = new Map();
  let baselined = false;

  const topLevelOf = (thread) => {
    const visited = new Set([thread.id]);
    let current = thread;
    while (current && !isListed(current)) {
      const parentId = current.lineage.parentThreadId;
      if (parentId == null || visited.has(parentId)) return null;
      visited.add(parentId);
      current = threads.get(parentId);
    }
    return current ?? null;
  };

  // The newest approval a live subagent below this thread is waiting on.
  const childRequestFor = (topLevelId) => {
    let newest = null;
    for (const child of threads.values()) {
      if (!subagentAwaitsApproval(child) || child.archivedAt != null) continue;
      if (topLevelOf(child)?.id !== topLevelId) continue;
      if (newest === null || Date.parse(child.updatedAt) > Date.parse(newest.updatedAt)) {
        newest = child;
      }
    }
    return newest?.pendingRuntimeRequest ?? null;
  };

  const cancel = (threadId) => {
    const entry = pending.get(threadId);
    if (entry === undefined) return;
    clearTimer(entry.timer);
    pending.delete(threadId);
  };

  const fire = (threadId) => {
    const entry = pending.get(threadId);
    pending.delete(threadId);
    const thread = threads.get(threadId);
    if (entry === undefined || thread === undefined) return;
    // A thread settled during the hold still alerts, as the server's relay does.
    const current = alertFor(thread, childRequestFor(threadId), {
      ignoreSettled: entry.phase === "completed" || entry.phase === "failed",
    });
    if (current?.key !== entry.key) return;
    // Clients report a thread as viewed while it is merely open, focused or not. That is good
    // enough to skip a "finished" alert, but a request blocks the agent: one still unanswered
    // after the hold always alerts.
    const terminal = entry.phase === "completed" || entry.phase === "failed";
    const visitedAt = thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : NaN;
    if (terminal && visitedAt >= Date.parse(entry.at)) {
      log("suppressed: thread was viewed", { threadId, phase: entry.phase });
      return;
    }
    notify({
      threadId,
      phase: entry.phase,
      title: thread.title || "Untitled thread",
      body: `${HEADLINES[entry.phase]}: ${projects.get(thread.projectId) ?? "Unknown project"}`,
    });
  };

  const evaluate = (threadId, { schedule }) => {
    const thread = threads.get(threadId);
    if (thread === undefined || !isListed(thread)) return;
    const next = alertFor(thread, childRequestFor(threadId));
    const nextKey = next?.key ?? null;
    if (seenKeys.get(threadId) === nextKey) return;
    seenKeys.set(threadId, nextKey);
    if (next === null) {
      const held = pending.get(threadId);
      const settledDuringHold =
        held !== undefined &&
        alertFor(thread, childRequestFor(threadId), { ignoreSettled: true })?.key === held.key;
      if (!settledDuringHold) cancel(threadId);
      return;
    }
    cancel(threadId);
    if (!schedule) return;
    const terminal = next.phase === "completed" || next.phase === "failed";
    if (terminal && now() - Date.parse(next.at) > TERMINAL_FRESHNESS_MS) return;
    pending.set(threadId, {
      ...next,
      timer: setTimer(() => fire(threadId), holdMs),
    });
  };

  const upsert = (thread) => {
    threads.set(thread.id, thread);
    const topLevel = topLevelOf(thread);
    if (topLevel !== null) evaluate(topLevel.id, { schedule: baselined });
  };

  const remove = (threadId) => {
    const thread = threads.get(threadId);
    if (thread === undefined) return;
    const topLevel = topLevelOf(thread);
    threads.delete(threadId);
    seenKeys.delete(threadId);
    cancel(threadId);
    // A removed child no longer holds its parent in an approval wait.
    if (topLevel !== null && topLevel.id !== threadId) evaluate(topLevel.id, { schedule: baselined });
  };

  const setProjects = (list) => {
    for (const project of list) projects.set(project.id, project.title);
  };

  return {
    /** A full snapshot. The first is a baseline; later ones (reconnects) alert on what changed. */
    applySnapshot(snapshot) {
      setProjects(snapshot.projects);
      const incoming = new Set(snapshot.threads.map((thread) => thread.id));
      for (const threadId of [...threads.keys()]) {
        if (!incoming.has(threadId)) remove(threadId);
      }
      for (const thread of snapshot.threads) threads.set(thread.id, thread);
      for (const thread of snapshot.threads) {
        if (isListed(thread)) evaluate(thread.id, { schedule: baselined });
      }
      baselined = true;
    },
    mergeProjects: setProjects,
    applyItem(item) {
      switch (item.kind) {
        case "thread.updated":
          if (item.location === "active") upsert(item.thread);
          else remove(item.thread.id);
          return;
        case "thread.removed":
          if (item.location === "active") remove(item.threadId);
          return;
        case "project.updated":
          projects.set(item.project.id, item.project.title);
          return;
        case "project.removed":
          projects.delete(item.projectId);
          return;
      }
    },
    pendingCount: () => pending.size,
  };
}
