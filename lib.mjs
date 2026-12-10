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
// The newest mark wins, ties by task id, so roster order never changes the wait.
function newestBackgroundUserWait(tasks) {
  let best = null;
  for (const candidate of tasks ?? []) {
    if (candidate.needsUserAction !== true) continue;
    const at = candidate.needsUserActionAt ?? "";
    if (best === null || at > best.at || (at === best.at && candidate.taskId > best.taskId)) {
      best = { taskId: candidate.taskId, at };
    }
  }
  if (best === null) return null;
  return {
    id: best.at === "" ? `background:${best.taskId}` : `background:${best.taskId}@${best.at}`,
    at: best.at,
  };
}

// Mirrors subagentUserWait in packages/shared/src/agentAwareness.ts.
// Coordinator answers ordinary child questions, but user-only cards (secret/link requests)
// and background waits marked needsUserAction require the user.
function subagentUserWait(thread) {
  const subagent =
    thread.lineage.relationshipToParent === "subagent" && thread.creationSource !== "provider";
  if (!subagent && thread.lineage.sideChat !== true) return null;
  const request = thread.pendingRuntimeRequest;
  if (
    subagent &&
    request != null &&
    request.kind !== "auth_refresh" &&
    (request.kind !== "user_input" || request.userOnly === true) &&
    thread.activityRunStatus != null
  ) {
    return {
      id: request.id,
      phase: request.kind === "user_input" ? "waiting_for_input" : "waiting_for_approval",
      at: request.createdAt,
    };
  }
  const bgWait = newestBackgroundUserWait(thread.pendingBackgroundTasks);
  if (bgWait !== null) {
    return {
      id: bgWait.id,
      phase: "waiting_for_input",
      at: bgWait.at || thread.updatedAt,
    };
  }
  return null;
}

/**
 * The alert a top-level thread currently warrants, or null.
 * `key` identifies one occurrence: a new request or a new run completion gets a new key.
 * `at` is when it happened, compared against the thread's visit watermark.
 */
export function alertFor(thread, childWait = null, options = {}) {
  if (!isListed(thread) || thread.archivedAt != null) return null;
  const request = thread.pendingRuntimeRequest;
  if (request?.kind === "user_input") {
    return { phase: "waiting_for_input", key: `input:${request.id}`, at: request.createdAt };
  }
  if (request != null && request.kind !== "auth_refresh") {
    return { phase: "waiting_for_approval", key: `approval:${request.id}`, at: request.createdAt };
  }
  const bgWait = newestBackgroundUserWait(thread.pendingBackgroundTasks);
  if (bgWait !== null) {
    return {
      phase: "waiting_for_input",
      key: `input:${bgWait.id}`,
      at: bgWait.at || thread.updatedAt,
    };
  }
  if (childWait !== null) {
    const prefix = childWait.phase === "waiting_for_input" ? "input" : "approval";
    return {
      phase: childWait.phase,
      key: `${prefix}:${childWait.id}`,
      at: childWait.at,
    };
  }
  const status = thread.activityRunStatus ?? thread.status;
  if (status !== "completed" && status !== "failed") return null;
  if (thread.delegatedFrom != null) return null;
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

/**
 * Classifies a `/.well-known/t3/environment` JSON body.
 * Distinguishes a genuine protocol mismatch (needs human attention) from a
 * malformed or transient non-descriptor payload (retryable).
 */
export function checkEnvironmentDescriptor(descriptor, supportedProtocol) {
  if (descriptor == null || typeof descriptor !== "object") {
    return { status: "invalid", error: "environment descriptor is not an object" };
  }
  const protocol = descriptor.orchestrationProtocolVersion;
  if (typeof protocol !== "number") {
    return {
      status: "invalid",
      error: `environment descriptor missing numeric orchestrationProtocolVersion (got ${protocol})`,
    };
  }
  if (protocol !== supportedProtocol) {
    return {
      status: "unsupported",
      reason: `T3 Code ${descriptor.serverVersion} speaks orchestration protocol ${protocol}; this sidecar supports ${supportedProtocol}. Update the sidecar.`,
    };
  }
  if (typeof descriptor.environmentId !== "string" || !descriptor.environmentId) {
    return { status: "invalid", error: "environment descriptor missing environmentId" };
  }
  return { status: "ok", environmentId: descriptor.environmentId };
}

/**
 * Pure health & alert-throttling decision for the independent watchdog.
 * Alerts immediately on failure/staleness, repeats every `repeatMs` while still down,
 * and emits a single recovery notice once healthy again.
 */
export function evaluateWatchdogState({
  serviceState,
  exitStatus = 0,
  serviceActiveMs = Infinity,
  heartbeatAgeMs,
  maxStaleMs = 120_000,
  repeatMs = 4 * 60 * 60 * 1_000,
  nowMs,
  state = null,
}) {
  let reason = null;
  if (serviceState === "failed") {
    reason = `t3-ntfy-sidecar.service is failed (exit ${exitStatus})`;
  } else if (serviceState === "activating") {
    if (heartbeatAgeMs !== null && heartbeatAgeMs > maxStaleMs) {
      reason = `t3-ntfy-sidecar.service stuck activating (heartbeat ${Math.round(heartbeatAgeMs / 60_000)}m stale)`;
    }
  } else if (serviceState !== "active") {
    reason = `t3-ntfy-sidecar.service is ${serviceState}`;
  } else if (heartbeatAgeMs === null) {
    if (serviceActiveMs > maxStaleMs) {
      reason = "sidecar is running but has never synchronized with T3 Code";
    }
  } else if (heartbeatAgeMs > maxStaleMs) {
    reason = `sidecar disconnected from T3 Code (last heartbeat ${Math.max(1, Math.round(heartbeatAgeMs / 60_000))}m ago)`;
  }

  if (reason === null) {
    return {
      healthy: true,
      action: state?.lastAlertAt != null ? "recovered" : "none",
      reason: null,
      nextState: null,
    };
  }

  const failingSince = state?.failingSince ?? nowMs;
  const shouldAlert = state?.lastAlertAt == null || nowMs - state.lastAlertAt >= repeatMs;
  if (shouldAlert) {
    return {
      healthy: false,
      action: "alert",
      reason,
      nextState: { failingSince, lastAlertAt: nowMs, lastReason: reason },
    };
  }
  return {
    healthy: false,
    action: "none",
    reason,
    nextState: { ...state, failingSince, lastReason: reason },
  };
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

  // The newest user wait (approval, user-only input card, or background user wait)
  // a live subagent or side chat below this thread is waiting on.
  const childWaitFor = (topLevelId) => {
    let newest = null;
    for (const child of threads.values()) {
      if (child.archivedAt != null) continue;
      const wait = subagentUserWait(child);
      if (wait === null) continue;
      if (topLevelOf(child)?.id !== topLevelId) continue;
      if (newest === null || Date.parse(child.updatedAt) > Date.parse(newest.updatedAt)) {
        newest = { wait, updatedAt: child.updatedAt };
      }
    }
    return newest?.wait ?? null;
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
    const current = alertFor(thread, childWaitFor(threadId), {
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
    const next = alertFor(thread, childWaitFor(threadId));
    const nextKey = next?.key ?? null;
    if (seenKeys.get(threadId) === nextKey) return;
    seenKeys.set(threadId, nextKey);
    if (next === null) {
      const held = pending.get(threadId);
      const settledDuringHold =
        held !== undefined &&
        alertFor(thread, childWaitFor(threadId), { ignoreSettled: true })?.key === held.key;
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
