#!/usr/bin/env node
// Independent watchdog for t3-ntfy-sidecar. Checks that the systemd user unit is
// active and its heartbeat file is fresh, alerting via ntfy if notifications go
// down (repeating every WATCHDOG_REPEAT_MS until recovered) and once when back.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { evaluateWatchdogState, ntfyRequestHeaders } from "./lib.mjs";

const ntfyUrl = process.env.NTFY_URL?.replace(/\/$/, "");
const ntfyTopic = process.env.NTFY_TOPIC;
const ntfyTokenEnv = process.env.NTFY_TOKEN?.trim() || undefined;
const ntfyTokenFile = process.env.NTFY_TOKEN_FILE?.trim() || undefined;
const serviceName = process.env.WATCHDOG_SERVICE || "t3-ntfy-sidecar.service";
const maxStaleMs = Number(process.env.WATCHDOG_MAX_STALE_MS ?? 120_000);
const repeatMs = Number(process.env.WATCHDOG_REPEAT_MS ?? 4 * 60 * 60 * 1_000);
const runtimeDir = process.env.XDG_RUNTIME_DIR || "/tmp";
const heartbeatFile =
  process.env.HEARTBEAT_FILE?.trim() || join(runtimeDir, "t3-ntfy-sidecar.heartbeat");
const stateFile =
  process.env.WATCHDOG_STATE_FILE?.trim() || join(runtimeDir, "t3-ntfy-sidecar-watchdog.json");

if (!ntfyUrl || !ntfyTopic) {
  console.error("missing NTFY_URL or NTFY_TOPIC");
  process.exit(1);
}

const readNtfyToken = () =>
  ntfyTokenFile ? readFileSync(ntfyTokenFile, "utf8").trim() : ntfyTokenEnv;

function readServiceInfo() {
  const out = execFileSync(
    "systemctl",
    [
      "--user",
      "show",
      "-p",
      "ActiveState,ExecMainStatus,ActiveEnterTimestamp",
      serviceName,
    ],
    { encoding: "utf8" },
  );
  const props = Object.fromEntries(
    out
      .trim()
      .split("\n")
      .map((line) => {
        const idx = line.indexOf("=");
        return idx === -1 ? [line, ""] : [line.slice(0, idx), line.slice(idx + 1)];
      }),
  );
  const enterMs = Date.parse(props.ActiveEnterTimestamp || "");
  return {
    serviceState: props.ActiveState || "unknown",
    exitStatus: Number(props.ExecMainStatus || 0),
    serviceActiveMs: Number.isFinite(enterMs) ? Math.max(0, Date.now() - enterMs) : Infinity,
  };
}

function readHeartbeatAgeMs(nowMs) {
  try {
    return Math.max(0, nowMs - statSync(heartbeatFile).mtimeMs);
  } catch {
    return null;
  }
}

function readState() {
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
}

function writeState(nextState) {
  if (nextState === null) {
    try {
      rmSync(stateFile, { force: true });
    } catch {}
    return;
  }
  writeFileSync(stateFile, `${JSON.stringify(nextState)}\n`);
}

async function publish(message) {
  const response = await fetch(ntfyUrl, {
    method: "POST",
    headers: ntfyRequestHeaders(readNtfyToken()),
    body: JSON.stringify({ topic: ntfyTopic, ...message }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`ntfy returned HTTP ${response.status}`);
  }
}

const nowMs = Date.now();
const { serviceState, exitStatus, serviceActiveMs } = readServiceInfo();
const heartbeatAgeMs = readHeartbeatAgeMs(nowMs);
const decision = evaluateWatchdogState({
  serviceState,
  exitStatus,
  serviceActiveMs,
  heartbeatAgeMs,
  maxStaleMs,
  repeatMs,
  nowMs,
  state: readState(),
});

if (decision.action === "alert") {
  const downMinutes = Math.round((nowMs - decision.nextState.failingSince) / 60_000);
  const suffix = downMinutes >= 2 ? ` (down for ${downMinutes}m)` : "";
  await publish({
    title: "T3 notifications are DOWN",
    message: `${decision.reason}${suffix}. Run: systemctl --user status ${serviceName}`,
    priority: 5,
    tags: ["rotating_light"],
  });
  console.log(`watchdog alerted: ${decision.reason}`);
} else if (decision.action === "recovered") {
  await publish({
    title: "T3 notifications recovered",
    message: `${serviceName} is active and synchronized with T3 Code.`,
    priority: 3,
    tags: ["white_check_mark"],
  });
  console.log("watchdog recovered");
}

writeState(decision.nextState);
