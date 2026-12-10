#!/usr/bin/env node
// Forwards T3 Code agent alerts to an ntfy topic. Connects to a running T3 Code
// server as a read-only client and listens to its shell stream; see lib.mjs for
// the alert rules. Requires Node 22+ (global WebSocket). No dependencies.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  checkEnvironmentDescriptor,
  createAlertTracker,
  ntfyRequestHeaders,
  threadClickUrl,
} from "./lib.mjs";

const SUPPORTED_PROTOCOL = 2;
// systemd is told not to restart on this code: the cause needs a person.
const EXIT_NEEDS_ATTENTION = 78;
const PING_INTERVAL_MS = 10_000;
const SILENCE_LIMIT_MS = 35_000;
const HEARTBEAT_WRITE_INTERVAL_MS = 5_000;

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined) {
    console.error(`missing ${name}`);
    process.exit(EXIT_NEEDS_ATTENTION);
  }
  return value;
};
const t3Url = env("T3_URL").replace(/\/$/, "");
const ntfyUrl = env("NTFY_URL").replace(/\/$/, "");
const ntfyTopic = env("NTFY_TOPIC");
const ntfyTokenEnv = process.env.NTFY_TOKEN?.trim() || undefined;
const ntfyTokenFile = process.env.NTFY_TOKEN_FILE?.trim() || undefined;
const tokenFile = env("T3_TOKEN_FILE");
const clickBaseUrl = env("CLICK_BASE_URL", t3Url);
// A viewing client reports its visit at most every 10 s, so the hold must exceed that.
const holdMs = Number(env("HOLD_MS", "12000"));
const heartbeatFile =
  process.env.HEARTBEAT_FILE?.trim() ||
  (process.env.XDG_RUNTIME_DIR ? join(process.env.XDG_RUNTIME_DIR, "t3-ntfy-sidecar.heartbeat") : undefined);

let lastHeartbeatWriteAt = 0;
function touchHeartbeat(force = false) {
  if (!heartbeatFile) return;
  const now = Date.now();
  if (!force && now - lastHeartbeatWriteAt < HEARTBEAT_WRITE_INTERVAL_MS) return;
  try {
    writeFileSync(heartbeatFile, `${new Date(now).toISOString()}\n`);
    lastHeartbeatWriteAt = now;
  } catch (error) {
    log("heartbeat write failed", { error: String(error) });
  }
}

const readNtfyToken = () =>
  ntfyTokenFile ? readFileSync(ntfyTokenFile, "utf8").trim() : ntfyTokenEnv;

if (ntfyTokenFile) {
  let initial;
  try {
    initial = readNtfyToken();
  } catch (error) {
    console.error(`cannot read NTFY_TOKEN_FILE (${ntfyTokenFile}): ${error.message}`);
    process.exit(EXIT_NEEDS_ATTENTION);
  }
  if (!initial) {
    console.error(`NTFY_TOKEN_FILE is empty (${ntfyTokenFile})`);
    process.exit(EXIT_NEEDS_ATTENTION);
  }
}

const log = (message, fields = {}) => console.log(`${message} ${JSON.stringify(fields)}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const NTFY_STYLE = {
  waiting_for_approval: { priority: 4, tags: ["raised_hand"] },
  waiting_for_input: { priority: 4, tags: ["speech_balloon"] },
  completed: { priority: 3, tags: ["white_check_mark"] },
  failed: { priority: 4, tags: ["x"] },
};

async function publish(message) {
  for (const delayMs of [0, 2_000, 8_000]) {
    await sleep(delayMs);
    try {
      const response = await fetch(ntfyUrl, {
        method: "POST",
        headers: ntfyRequestHeaders(readNtfyToken()),
        body: JSON.stringify({ topic: ntfyTopic, ...message }),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return true;
      log("ntfy rejected the message", { status: response.status });
      if (response.status === 401 || response.status === 403) return false;
    } catch (error) {
      log("ntfy unreachable", { error: String(error) });
    }
  }
  return false;
}

async function needsAttention(reason) {
  log("stopping; needs attention", { reason });
  await publish({
    title: "T3 ntfy sidecar stopped",
    message: reason,
    priority: 4,
    tags: ["warning"],
  });
  process.exit(EXIT_NEEDS_ATTENTION);
}

let environmentId;

const tracker = createAlertTracker({
  holdMs,
  log,
  notify: (alert) => {
    log("alert", { threadId: alert.threadId, phase: alert.phase });
    void publish({
      title: alert.title,
      message: alert.body,
      click: threadClickUrl(clickBaseUrl, environmentId, alert.threadId),
      ...NTFY_STYLE[alert.phase],
    });
  },
});

async function openSocket() {
  const descriptorResponse = await fetch(`${t3Url}/.well-known/t3/environment`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!descriptorResponse.ok) {
    throw new Error(`environment descriptor request failed: HTTP ${descriptorResponse.status}`);
  }
  const descriptor = await descriptorResponse.json();
  const checked = checkEnvironmentDescriptor(descriptor, SUPPORTED_PROTOCOL);
  if (checked.status === "unsupported") {
    await needsAttention(checked.reason);
  }
  if (checked.status !== "ok") {
    throw new Error(checked.error);
  }
  environmentId = checked.environmentId;

  const token = readFileSync(tokenFile, "utf8").trim();
  const ticketResponse = await fetch(`${t3Url}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (ticketResponse.status === 401 || ticketResponse.status === 403) {
    await needsAttention(
      `T3 Code rejected the session token (HTTP ${ticketResponse.status}). It expired or was revoked; issue a new one (see README).`,
    );
  }
  if (!ticketResponse.ok) throw new Error(`ticket request failed: HTTP ${ticketResponse.status}`);
  const { ticket } = await ticketResponse.json();

  const url = new URL(`${t3Url.replace(/^http/, "ws")}/ws`);
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", String(SUPPORTED_PROTOCOL));
  return new WebSocket(url);
}

/** Runs one connection until it closes. Resolves true if it ever synchronized. */
async function runConnection() {
  const socket = await openSocket();
  return new Promise((resolve) => {
    let synchronized = false;
    let lastMessageAt = Date.now();
    const send = (message) => socket.send(JSON.stringify(message));
    const heartbeat = setInterval(() => {
      if (Date.now() - lastMessageAt > SILENCE_LIMIT_MS) {
        log("server went silent; reconnecting");
        socket.close();
        return;
      }
      if (socket.readyState === WebSocket.OPEN) send({ _tag: "Ping" });
    }, PING_INTERVAL_MS);

    socket.addEventListener("open", () => {
      send({
        _tag: "Request",
        id: "1",
        tag: "orchestration.subscribeShell",
        payload: { omitIdleSubagents: true, omitOlderSettled: true, requestCompletionMarker: true },
        headers: [],
      });
    });
    socket.addEventListener("message", (event) => {
      lastMessageAt = Date.now();
      if (synchronized) touchHeartbeat();
      const decoded = JSON.parse(event.data);
      for (const message of Array.isArray(decoded) ? decoded : [decoded]) {
        if (message._tag === "Chunk") {
          for (const item of message.values) {
            if (item.kind === "snapshot") {
              // A snapshot carrying resolved identity roots only refreshes projects.
              if (item.resolvedRepositoryIdentityRoots === undefined) {
                tracker.applySnapshot(item.snapshot);
                log("snapshot", { threads: item.snapshot.threads.length });
              } else {
                tracker.mergeProjects(item.snapshot.projects);
              }
            } else if (item.kind === "synchronized") {
              synchronized = true;
              touchHeartbeat(true);
              log("listening");
            } else {
              tracker.applyItem(item);
            }
          }
          send({ _tag: "Ack", requestId: message.requestId });
        } else if (message._tag === "Exit" || message._tag === "Defect") {
          log("subscription ended", { message: JSON.stringify(message).slice(0, 300) });
          socket.close();
        }
      }
    });
    socket.addEventListener("error", (event) => {
      log("socket error", { error: String(event.message ?? event.type) });
    });
    socket.addEventListener("close", (event) => {
      clearInterval(heartbeat);
      log("disconnected", { code: event.code });
      resolve(synchronized);
    });
  });
}

log("starting", {
  t3Url,
  clickBaseUrl,
  ntfyUrl,
  ntfyTopic,
  ntfyAuth: Boolean(ntfyTokenFile || ntfyTokenEnv),
  holdMs,
});
let backoffMs = 1_000;
while (true) {
  let synchronized = false;
  try {
    synchronized = await runConnection();
  } catch (error) {
    log("connection failed", { error: String(error) });
  }
  backoffMs = synchronized ? 1_000 : Math.min(backoffMs * 2, 30_000);
  await sleep(backoffMs);
}
