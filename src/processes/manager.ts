import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { queryOne, query, run, insert } from "../database";
import { serverDir as serverDirFor } from "../shared/config";
import { ApiException } from "../shared/http";
import { bus, serverTopic } from "../events/bus";
import { notify } from "../services/notifications";
import { recordActivity } from "../services/audit";
import { writeFileAtomic } from "../services/download";
import { installServerSoftware, softwareDefinition } from "../minecraft/providers";
import { ensureRuntime, resolveExecutable, runtimeInfo, runtimeIsUsable } from "../java/manager";
import { applyLimits, attachProcess, detectCgroups, killCgroup, readUsage, removeCgroup, resolveMemoryUsage } from "../resources/cgroups";
import {
  containerNameFor, containerStatsAsync, dockerInvocation, imagePresent, inspectContainer, killContainer,
  probeDocker, pullImage, removeContainer,
} from "../runtime/docker";
import { appImageFor, imageForMajor, yolksAllTags } from "../runtime/images";
import { APP_FAMILIES, appDisplayName, isAppSoftware, type AppFamily } from "../apps/catalog";
import { ensureInterpreter, installAppScaffold, interpreterExecutable, interpreterDirectory } from "../apps/interpreters";
import { appCommand, appContainerBinary, appEnvironment, appLaunchSummary, normaliseEntryFile } from "../apps/launch";
import { panelCanSwitchUser, ensureServiceAccount, handOverDirectory, serviceAccountState, serviceSpawnIdentity } from "../runtime/nonroot";
import { sampleProcess, peekProcess } from "../resources/process-stats";
import { directorySizeSync } from "../resources/host";
import { cpuBudget, type CpuBudget } from "../resources/cpu-budget";
import { freemem } from "node:os";
import { scrubSecrets } from "../security/redact";
import { normalizeBindIp, isTcpPortFree, isValidPort } from "../services/net";
import type { ConsoleLine, ServerMetrics, ServerStatus } from "../shared/types";
import type { RuntimeState } from "./types";
import {
  checkProcessIdentity, findJavaProcessForDirectory, invalidateForeignProcessCache, isProcessAlive, processStartMark,
} from "./orphans";
import {
  attachRelay, cleanRelayFiles, isRelayAlive, readRelayState, startRelay, type RelayConnection,
} from "./relay-client";
import { playerJoinName, playerLeaveName } from "./console-detect";
import { heapMbFor, initialHeapMbFor } from "../minecraft/jvm-presets";
import { explainCrash } from "./crash-cause";

const CONSOLE_LIMIT = 6000;
/*
 * Crash recovery policy. The old code restarted a crashed server every ten seconds with no ceiling and
 * no backoff, so a server that could never start produced an endless start→crash loop.
 */
const CRASH_BACKOFF_MS = [10_000, 30_000, 60_000, 120_000];
const MAX_CRASH_RECOVERIES = 4;
/** How long a run must last before it counts as healthy and resets the crash streak. */
const STABLE_RUN_MS = 2 * 60_000;
// Live usage on the dashboard/overview: one sample per second.
const METRIC_INTERVAL_MS = 1_000;
const METRIC_PERSIST_MS = 15_000;
const DISK_SAMPLE_MS = 60_000;

/**
 * The manager does not care whether a server runs directly under the panel or through the relay:
 * both expose a pid, a stdin-like writer and a kill. Keeping this surface tiny is what allows
 * "Restart RSLMC" to be a non-event for running servers.
 */
export interface ProcessHandle {
  pid: number | null;
  stdin: { write(chunk: string): number | void; flush(): void } | null;
  kill(signal?: string | number): void;
}

interface ManagedProcess {
  state: RuntimeState;
  process: ProcessHandle | null;
  /** Present when the server is owned by a relay (normal case since 2026.10.29). */
  relay?: RelayConnection | null;
  stdoutReader?: ReadableStreamDefaultReader<Uint8Array>;
  stderrReader?: ReadableStreamDefaultReader<Uint8Array>;
  metricTimer?: ReturnType<typeof setInterval>;
  stopTimer?: ReturnType<typeof setTimeout>;
  diskBytes: number;
  lastDiskSample: number;
  lastPersist: number;
  stoppingRequested: boolean;
  restarting: boolean;
  pendingLines: ConsoleLine[];
  flushTimer?: ReturnType<typeof setTimeout>;
  lastCpu: number;
  /** Container readings, cached between `docker stats` spawns (see currentMetrics). */
  lastDockerRead?: number;
  lastDockerMem?: number;
  lastDockerRunning?: boolean;
  /*
   * Crash recovery used to be an unbounded loop: every unexpected exit scheduled a restart ten
   * seconds later, forever. A server that cannot start — a corrupt world, a missing dependency, an
   * out-of-memory kill at boot — restarted, crashed, restarted, and filled the console and the
   * notifications with the same two lines several hundred times an hour while the operator watched.
   * Now: consecutive crashes are counted, the delay backs off, and the loop stops.
   */
  crashStreak: number;
  crashTimer?: ReturnType<typeof setTimeout>;
}

const managed = new Map<number, ManagedProcess>();

/* ------------------------------------------------------------------ */
/* Persistence helpers                                                 */
/* ------------------------------------------------------------------ */

interface ServerRow {
  /** `standalone` (panel-started JVM) or `docker` (container). */
  runtime?: "standalone" | "docker" | null;
  docker_image?: string | null;
  docker_disk_quota?: number | null;
  id: number;
  uuid: string;
  name: string;
  software: string;
  software_version: string;
  mc_version: string;
  status: string;
  memory_mb: number;
  cpu_percent: number;
  disk_mb: number;
  bind_ip: string;
  port: number;
  java_runtime_id: number | null;
  java_major: number;
  startup_command: string;
  jvm_args: string;
  server_args: string;
  crash_recovery: number;
  auto_start: number;
  rcon_password: string | null;
  node_id: number;
  install_log: string | null;
  eula_accepted?: number;
  /** Python/Node: the file the interpreter starts, relative to the server directory. */
  entry_file?: string | null;
  /** The account the process was last started as, when isolation was really applied. */
  service_user?: string | null;
}

export function getServerRow(serverId: number): ServerRow {
  const row = queryOne<ServerRow>("SELECT * FROM servers WHERE id = ?", [serverId]);
  if (!row) throw new ApiException(404, "server_not_found", "Server not found");
  return row;
}

export function setStatus(serverId: number, status: ServerStatus): void {
  run("UPDATE servers SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", [status, serverId]);
  const state = managed.get(serverId);
  if (state) state.state.status = status;
  bus.publish(serverTopic(serverId), {
    type: "status",
    serverId,
    status,
    uptimeSeconds: uptimeSeconds(serverId),
  });
}

export function uptimeSeconds(serverId: number): number {
  const entry = managed.get(serverId);
  if (!entry?.state.startedAt) return 0;
  return Math.floor((Date.now() - entry.state.startedAt) / 1000);
}

/* ------------------------------------------------------------------ */
/* Console plumbing                                                    */
/* ------------------------------------------------------------------ */

function ensureEntry(serverId: number): ManagedProcess {
  let entry = managed.get(serverId);
  if (!entry) {
    entry = {
      state: {
        serverId, status: "offline", pid: null, pidMark: null, startedAt: null, stoppingAt: null, exitCode: null,
        lastError: null, console: [], players: new Map(), ready: false, stopKind: null,
        cgroupAttached: false, enforcementMessage: null, foreign: false,
      },
      process: null, diskBytes: 0, lastDiskSample: 0, lastPersist: 0,
      stoppingRequested: false, restarting: false, pendingLines: [], lastCpu: 0,
      crashStreak: 0,
    };
    managed.set(serverId, entry);
  }
  return entry;
}

export function consoleHistory(serverId: number): ConsoleLine[] {
  return ensureEntry(serverId).state.console.slice();
}

/**
 * The rcon password is only used to redact it from output. Reading it from SQLite for every
 * single console line made a chatty server (Paper emits dozens of lines per second) do a
 * query per line — that is what made the console feel late. Cache it instead.
 */
const rconCache = new Map<number, string | null>();

export function invalidateServerCaches(serverId?: number): void {
  if (serverId === undefined) rconCache.clear();
  else rconCache.delete(serverId);
}

function rconPasswordFor(serverId: number): string | null {
  if (rconCache.has(serverId)) return rconCache.get(serverId) ?? null;
  const row = queryOne<{ rcon_password: string | null }>("SELECT rcon_password FROM servers WHERE id = ?", [serverId]);
  const value = row?.rcon_password ?? null;
  rconCache.set(serverId, value);
  return value;
}

const FLUSH_INTERVAL_MS = 40;

function pushLine(serverId: number, line: ConsoleLine): void {
  const entry = ensureEntry(serverId);
  const safeText = scrubSecrets(line.text, [rconPasswordFor(serverId)]);
  const safeLine: ConsoleLine = { ts: line.ts, stream: line.stream, text: safeText };
  entry.state.console.push(safeLine);
  if (entry.state.console.length > CONSOLE_LIMIT) {
    entry.state.console.splice(0, entry.state.console.length - CONSOLE_LIMIT);
  }
  entry.pendingLines.push(safeLine);
  if (!entry.flushTimer) {
    entry.flushTimer = setTimeout(() => {
      const entryNow = managed.get(serverId);
      if (!entryNow) return;
      const batch = entryNow.pendingLines.splice(0, entryNow.pendingLines.length);
      entryNow.flushTimer = undefined;
      if (batch.length > 0) {
        // Real line timestamps + per-line streams: batching must not rewrite either.
        bus.publish(serverTopic(serverId), { type: "console", serverId, lines: batch });
      }
    }, FLUSH_INTERVAL_MS);
  }
  handleConsoleTriggers(serverId, safeText);
}

/** Appends a panel-generated line to a server's console buffer (visible to every client). */
export function systemLine(serverId: number, text: string): void {
  pushLine(serverId, { ts: Date.now(), stream: "system", text });
}

/* ------------------------------------------------------------------ */
/* Console parsing: readiness, players, crashes                        */
/* ------------------------------------------------------------------ */

const READY_PATTERNS = [
  /Done \([0-9.,]+s\)!/,
  /Done \([0-9.,]+s\)! For help, type "help"/,
  /Listening on \/[0-9.]+:[0-9]+/,
];

function handleConsoleTriggers(serverId: number, text: string): void {
  const entry = ensureEntry(serverId);
  if (!entry.state.ready && READY_PATTERNS.some((pattern) => pattern.test(text))) {
    entry.state.ready = true;
    setStatus(serverId, "online");
    run("UPDATE servers SET last_started_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", [serverId]);
    recordActivity({
      type: "server.started", serverId, target: getServerRow(serverId).name,
      metadata: { pid: entry.state.pid },
    });
  }
  const joined = playerJoinName(text);
  if (joined) markPlayerOnline(serverId, joined);
  const left = playerLeaveName(text);
  if (left) markPlayerOffline(serverId, left);
}

function uuidForPlayer(serverId: number, username: string): string {
  const existing = queryOne<{ uuid: string }>("SELECT uuid FROM players WHERE server_id = ? AND lower(username) = lower(?)", [serverId, username]);
  if (existing) return existing.uuid;
  // Offline-mode fallback; online-mode UUIDs are reconciled from usercache.json when available.
  const offline = queryOne<{ uuid: string }>("SELECT uuid FROM players WHERE server_id = ? AND lower(username) = lower(?)", [serverId, username]);
  return offline?.uuid ?? `offline:${username.toLowerCase()}`;
}

/**
 * Reconciles a name captured from the console against the server's own `usercache.json`.
 * Minecraft writes the authoritative name/UUID there on login, so a mangled capture
 * ("85mSUNNYGAMINGPE") is healed instead of being stored as a new player.
 */
function canonicalIdentity(serverId: number, captured: string): { name: string; uuid: string | null } {
  const server = queryOne<{ uuid: string }>("SELECT uuid FROM servers WHERE id = ?", [serverId]);
  if (!server) return { name: captured, uuid: null };
  try {
    const entries = JSON.parse(readFileSync(join(serverDirFor(server.uuid), "usercache.json"), "utf8")) as
      { name?: string; uuid?: string }[];
    if (!Array.isArray(entries)) return { name: captured, uuid: null };
    const needle = captured.toLowerCase();
    const exact = entries.find((entry) => entry.name?.toLowerCase() === needle);
    if (exact?.name) return { name: exact.name, uuid: exact.uuid ?? null };
    const suffix = entries.find((entry) => entry.name && needle.endsWith(entry.name.toLowerCase()));
    if (suffix?.name) return { name: suffix.name, uuid: suffix.uuid ?? null };
    const prefix = entries.find((entry) => entry.name && needle.startsWith(entry.name.toLowerCase()));
    if (prefix?.name) return { name: prefix.name, uuid: prefix.uuid ?? null };
  } catch { /* no usercache yet — first join of a brand-new server */ }
  return { name: captured, uuid: null };
}

export function markPlayerOnline(serverId: number, capturedName: string): void {
  const identity = canonicalIdentity(serverId, capturedName);
  const username = identity.name;
  const uuid = identity.uuid ?? uuidForPlayer(serverId, username);

  // A previously mis-detected record (e.g. "85mSUNNYGAMINGPE") is folded into the real player
  // instead of lingering in the list forever.
  if (username.toLowerCase() !== capturedName.toLowerCase()) {
    const stale = queryOne<{ id: number; uuid: string }>(
      "SELECT id, uuid FROM players WHERE server_id = ? AND lower(username) = lower(?)", [serverId, capturedName],
    );
    if (stale && stale.uuid !== uuid) {
      run("DELETE FROM player_sessions WHERE server_id = ? AND player_uuid = ?", [serverId, stale.uuid]);
      run("DELETE FROM players WHERE id = ?", [stale.id]);
      systemLine(serverId, `Merged a mis-detected player record "${capturedName}" into "${username}".`);
    }
  }
  const now = new Date().toISOString();
  const existing = queryOne<{ id: number; online: number; session_start_at: string | null }>(
    "SELECT id, online, session_start_at FROM players WHERE server_id = ? AND uuid = ?", [serverId, uuid],
  );
  if (existing) {
    run(
      `UPDATE players SET online = 1, session_start_at = ?, last_join_at = ?, last_seen_at = ?,
       first_seen_at = COALESCE(first_seen_at, ?) WHERE id = ?`,
      [now, now, now, now, existing.id],
    );
  } else {
    insert(
      "INSERT INTO players (server_id, uuid, username, online, session_start_at, last_join_at, last_seen_at) VALUES (?, ?, ?, 1, ?, ?, ?)",
      [serverId, uuid, username, now, now, now],
    );
  }
  insert("INSERT INTO player_sessions (server_id, player_uuid, username, joined_at) VALUES (?, ?, ?, ?)", [serverId, uuid, username, now]);
  const entry = ensureEntry(serverId);
  entry.state.players.set(uuid, { name: username, uuid, joinedAt: Date.now() });
  publishPlayers(serverId);
  recordActivity({ type: "player.joined", serverId, target: username, metadata: { uuid } });
}

export function markPlayerOffline(serverId: number, capturedName: string): void {
  const identity = canonicalIdentity(serverId, capturedName);
  const username = identity.name;
  const uuid = identity.uuid ?? uuidForPlayer(serverId, username);
  const now = new Date().toISOString();
  const row = queryOne<{ id: number; session_start_at: string | null; playtime_seconds: number }>(
    "SELECT id, session_start_at, playtime_seconds FROM players WHERE server_id = ? AND uuid = ?", [serverId, uuid],
  );
  if (row) {
    const start = row.session_start_at ? new Date(row.session_start_at).getTime() : Date.now();
    const elapsed = Math.max(0, Math.floor((Date.now() - start) / 1000));
    run("UPDATE players SET online = 0, session_start_at = NULL, last_seen_at = ?, playtime_seconds = ? WHERE id = ?", [
      now, row.playtime_seconds + elapsed, row.id,
    ]);
    const session = queryOne<{ id: number }>(
      "SELECT id FROM player_sessions WHERE server_id = ? AND player_uuid = ? AND left_at IS NULL ORDER BY id DESC LIMIT 1",
      [serverId, uuid],
    );
    if (session) run("UPDATE player_sessions SET left_at = ?, duration_seconds = ? WHERE id = ?", [now, elapsed, session.id]);
  }
  ensureEntry(serverId).state.players.delete(uuid);
  publishPlayers(serverId);
  recordActivity({ type: "player.left", serverId, target: username, metadata: { uuid } });
}

export function publishPlayers(serverId: number): void {
  const entry = ensureEntry(serverId);
  bus.publish(serverTopic(serverId), {
    type: "players",
    serverId,
    players: [...entry.state.players.values()].map((player) => ({
      name: player.name,
      uuid: player.uuid,
      joinedAt: player.joinedAt,
      sessionSeconds: Math.floor((Date.now() - player.joinedAt) / 1000),
      operator: Boolean(queryOne("SELECT 1 AS ok FROM operators WHERE server_id = ? AND name = ?", [serverId, player.name])),
      whitelisted: Boolean(queryOne("SELECT 1 AS ok FROM whitelist WHERE server_id = ? AND name = ?", [serverId, player.name])),
    })),
  });
}

/* ------------------------------------------------------------------ */
/* Launch command construction                                         */
/* ------------------------------------------------------------------ */

export interface LaunchPlan {
  command: string[];
  cwd: string;
  shellScript: string | null;
  preview: string;
  /** Set when the plan runs inside Docker: the container name and the image it is built from. */
  docker?: {
    container: string; image: string; network: string;
    /** What the allocation asked for, and what the machine can actually grant. */
    cpu: CpuBudget;
  } | null;
}

/**
 * The jar (or Forge/NeoForge launcher script) this server is supposed to run. Returns null when the
 * directory has no server software — a start must then fail loudly instead of launching
 * `java -Xms… -Xmx… nogui`, which used to surface as "Could not find or load main class nogui".
 */
export function findLaunchTarget(server: ServerRow): { jar: string | null; script: string | null } {
  const directory = serverDirFor(server.uuid);
  if (!existsSync(directory)) return { jar: null, script: null };
  const entries = readdirSync(directory);
  if (server.software === "forge" || server.software === "neoforge") {
    const scriptName = process.platform === "win32" ? "run.bat" : "run.sh";
    if (entries.includes(scriptName)) return { jar: null, script: scriptName };
  }
  const jar = entries.find((entry) => entry === "server.jar")
    ?? entries.find((entry) => /^fabric-server.*\.jar$/.test(entry))
    ?? entries.find((entry) => /^quilt-server.*\.jar$/.test(entry))
    ?? entries.find((entry) => /\.jar$/.test(entry) && !/installer/i.test(entry))
    ?? null;
  return { jar, script: null };
}

export function buildLaunchPlan(server: ServerRow): LaunchPlan {
  /*
   * Python and Node.js take a completely different road: there is no jar, no heap flag and no JVM.
   * Dispatching here — rather than at every call site — keeps one place that knows what a server of
   * each software family is started by.
   */
  if (isAppSoftware(server.software)) {
    return buildAppLaunchPlan(server);
  }
  const javaRuntime = server.java_runtime_id ? runtimeInfo(server.java_runtime_id) : null;
  const javaExe = resolveExecutable(javaRuntime) ?? "java";
  const directory = serverDirFor(server.uuid);

  const memoryMb = heapMbFor(server.memory_mb);
  const initialMemoryMb = initialHeapMbFor(server.memory_mb);
  const jvmArgs = server.jvm_args?.trim() ? server.jvm_args.trim().split(/\s+/) : [];
  const serverArgs = server.server_args?.trim() ? server.server_args.trim().split(/\s+/) : [];

  let jar: string | null = null;
  const software = server.software;
  if (existsSync(directory)) {
    const entries = readdirSync(directory);
    if (software === "forge" || software === "neoforge") {
      const script = entries.find((entry) => entry === (process.platform === "win32" ? "run.bat" : "run.sh"));
      if (script) {
        return {
          command: process.platform === "win32" ? ["cmd.exe", "/c", script] : ["sh", script],
          cwd: directory,
          shellScript: script,
          preview: `${script} (Forge/NeoForge generated launcher, memory from user_jvm_args.txt)`,
        };
      }
    }
    const preferred = entries.find((entry) => entry === "server.jar")
      ?? entries.find((entry) => /^fabric-server.*\.jar$/.test(entry))
      ?? entries.find((entry) => /^quilt-server.*\.jar$/.test(entry))
      ?? entries.find((entry) => /\.jar$/.test(entry) && !/installer/i.test(entry));
    jar = preferred ?? null;
  }

  const heapFlags = [`-Xms${initialMemoryMb}M`, `-Xmx${memoryMb}M`];
  const command = [
    javaExe,
    ...heapFlags,
    ...jvmArgs,
    // Absolute path: on Windows the command line is the only way to map a JVM back to a server.
    ...(jar ? ["-jar", join(directory, jar)] : []),
    ...serverArgs,
  ];

  if (server.runtime === "docker") {
    return buildDockerPlan({
      server, directory, jar, jvmArgs, serverArgs, heapFlags,
    });
  }

  return {
    command,
    cwd: directory,
    shellScript: null,
    preview: command.join(" "),
  };
}

/**
 * The container launch plan.
 *
 * The shape is deliberate: `docker run` stays in the foreground with `-i`, so from the manager's point
 * of view a container server is exactly like a JVM — a child process with stdout, stdin and an exit
 * code. Console capture, `stop` over stdin, the relay that survives a panel restart and the crash-cause
 * reader all keep working without a second implementation.
 *
 * What is *not* shared is the path translation: the server directory is bind-mounted at `/data`, so
 * only `/data`-relative paths can appear inside the JVM command line.
 *
 * Limits are the reason to offer Docker at all: `--memory` and `--cpus` are enforced by the container's
 * own cgroup, with no privileged helper and no dependency on the host's cgroup layout. `--storage-opt
 * size=` is added only when the daemon accepts it (see `probeDocker().diskQuota`), and the panel says
 * plainly when it does not.
 */
function buildDockerPlan(input: {
  server: ServerRow;
  directory: string;
  jar: string | null;
  jvmArgs: string[];
  serverArgs: string[];
  heapFlags: string[];
}): LaunchPlan {
  const { server, directory, jar, jvmArgs, serverArgs, heapFlags } = input;
  const container = containerNameFor(server.uuid);
  const image = server.docker_image?.trim() || imageForMajor(server.java_major, new Set()).reference;
  const network = process.env.RSLMC_DOCKER_NETWORK?.trim() || "bridge";

  /*
   * The base JDK brings its own user; the server files on the host belong to whoever runs the panel.
   * Without this the JVM cannot write `logs/` or even read the jar on a hardened host. It is the same
   * uid mapping Pterodactyl calls "container user", expressed the way plain `docker run` needs it.
   */
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const gid = typeof process.getgid === "function" ? process.getgid() : null;

  // Prefix from the runtime, so `RSLMC_DOCKER_SUDO` / `RSLMC_DOCKER_HOST` reach the launch too.
  const args: string[] = dockerInvocation(["run", "--rm", "-i", "--init", "--name", container]);

  // Real, kernel-enforced limits.
  const memoryMb = heapMbFor(server.memory_mb);
  args.push("--memory", `${server.memory_mb}m`);
  // Give the JVM headroom for metaspace/stacks inside the same budget: the container limit is the
  // allocation, the heap is what the JVM is told to use.
  args.push("--memory-swap", `${server.memory_mb}m`);
  /*
   * CPU is the one limit Docker will not quietly accept: `--cpus 4` on a two-core box is an error
   * (exit 125, "range of CPUs is from 0.01 to 2.00") and the server never starts. The allocation stays
   * what the operator asked for; the grant is clamped to the daemon's own core count and the
   * difference is reported in the preview, in the console at start, and on the server's resource note.
   */
  const cpu = cpuBudget(server.cpu_percent, probeDocker().cpuCount);
  args.push("--cpus", cpu.grantedCores.toFixed(2));
  const quotaMb = server.disk_mb ?? 0;
  if (quotaMb > 0 && server.docker_disk_quota) {
    args.push("--storage-opt", `size=${quotaMb}m`);
  }

  if (uid !== null && gid !== null) args.push("--user", `${uid}:${gid}`);
  args.push("--label", "rslmc.server=1");
  args.push("-v", `${directory}:/data`);
  args.push("-w", "/data");
  if (network === "host") {
    // Host networking is the reliable choice for Minecraft's UDP traffic and for a daemon whose
    // bridge is disabled; the port is then reached exactly as on a standalone server.
    args.push("--network", "host");
  } else {
    args.push("-p", `${server.port}:${server.port}/tcp`, "-p", `${server.port}:${server.port}/udp`);
  }
  if (server.rcon_password) args.push("-e", `RSLMC_RCON_PASSWORD=${server.rcon_password}`);
  args.push("-e", `RSLMC_SERVER_ID=${server.id}`);
  args.push("-e", "TERM=xterm-256color");
  args.push("--entrypoint", "java", image);

  const inner: string[] = [...heapFlags, ...jvmArgs];
  if (jar) inner.push("-jar", `/data/${jar}`);
  inner.push(...serverArgs);

  const command = [...args, ...inner];
  const cpuLabel = cpu.clamped
    ? `cpus ${cpu.grantedCores.toFixed(2)} (of ${cpu.requestedCores.toFixed(2)} requested — host has ${cpu.hostCores.toFixed(2)})`
    : `cpus ${cpu.grantedCores.toFixed(2)}`;
  const preview = `docker run ${container} → ${image} | memory ${server.memory_mb} MB · ${cpuLabel} | ${inner.join(" ")}`;
  void memoryMb;
  return { command, cwd: directory, shellScript: null, preview, docker: { container, image, network, cpu } };
}

/**
 * The launch plan for a Python/Node server.
 *
 * The interpreter is the one RSLMC installed for this exact version, not whatever `python3` happens to
 * be on PATH — that is what makes "Python 3.11.9" on the server page a fact rather than a wish.
 */
function buildAppLaunchPlan(server: ServerRow): LaunchPlan {
  const family = server.software as AppFamily;
  const definition = APP_FAMILIES[family];
  const version = server.mc_version;
  const directory = serverDirFor(server.uuid);
  const entryFile = normaliseEntryFile(server.entry_file ?? "", family);
  const serverArgs = server.server_args?.trim() ? server.server_args.trim().split(/\s+/) : [];
  const executable = interpreterExecutable(family, version) ?? join(interpreterDirectory(family, version), "bin", definition.binary);

  if (server.runtime === "docker") {
    return buildAppDockerPlan({ server, directory, entryFile, serverArgs, family });
  }
  const command = appCommand({ family, executable, entryFile, args: serverArgs });
  return {
    command,
    cwd: directory,
    shellScript: null,
    preview: `${appLaunchSummary(family, version, entryFile)} (${executable})`,
  };
}

/**
 * The container variant. Same limits and same mount as a Java container, but the entrypoint is the
 * interpreter the image ships and the console line says which image was chosen (yolks when the tag
 * exists, the official image otherwise).
 */
function buildAppDockerPlan(input: {
  server: ServerRow; directory: string; entryFile: string; serverArgs: string[]; family: AppFamily;
}): LaunchPlan {
  const { server, directory, entryFile, serverArgs, family } = input;
  const container = containerNameFor(server.uuid);
  const image = server.docker_image?.trim() || appImageFor(family, server.mc_version, new Set()).reference;
  const network = process.env.RSLMC_DOCKER_NETWORK?.trim() || "bridge";
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const gid = typeof process.getgid === "function" ? process.getgid() : null;

  const args: string[] = dockerInvocation(["run", "--rm", "-i", "--init", "--name", container]);
  args.push("--memory", `${server.memory_mb}m`, "--memory-swap", `${server.memory_mb}m`);
  const cpu = cpuBudget(server.cpu_percent, probeDocker().cpuCount);
  args.push("--cpus", cpu.grantedCores.toFixed(2));
  const quotaMb = server.disk_mb ?? 0;
  if (quotaMb > 0 && server.docker_disk_quota) args.push("--storage-opt", `size=${quotaMb}m`);
  /*
   * The container runs as the panel's uid so it can write the bind-mounted directory — the same rule
   * as a Java container. Inside the container that is an unprivileged user either way, which is the
   * isolation Docker itself provides.
   */
  if (uid !== null && gid !== null) args.push("--user", `${uid}:${gid}`);
  args.push("--label", "rslmc.server=1", "-v", `${directory}:/data`, "-w", "/data");
  if (network === "host") args.push("--network", "host");
  else args.push("-p", `${server.port}:${server.port}/tcp`);
  // Unbuffered stdout so the console is live, exactly as in the standalone plan.
  if (family === "python") args.push("-e", "PYTHONUNBUFFERED=1", "-e", "PYTHONNOUSERSITE=1");
  else args.push("-e", "NODE_ENV=production", "-e", `NODE_OPTIONS=--max-old-space-size=${Math.max(64, Math.round(server.memory_mb * 0.75))}`);
  args.push("-e", `RSLMC_SERVER_ID=${server.id}`, "-e", "TERM=xterm-256color");
  args.push("--entrypoint", appContainerBinary(family), image);

  const inner = [entryFile, ...serverArgs];
  const cpuLabel = cpu.clamped
    ? `cpus ${cpu.grantedCores.toFixed(2)} (of ${cpu.requestedCores.toFixed(2)} requested — host has ${cpu.hostCores.toFixed(2)})`
    : `cpus ${cpu.grantedCores.toFixed(2)}`;
  return {
    command: [...args, ...inner],
    cwd: directory,
    shellScript: null,
    preview: `docker run ${container} → ${image} | memory ${server.memory_mb} MB · ${cpuLabel} | ${inner.join(" ")}`,
    docker: { container, image, network, cpu },
  };
}

function prepareJvmArgsFile(server: ServerRow, directory: string): void {
  const file = join(directory, "user_jvm_args.txt");
  if (!existsSync(file)) return;
  const heap = heapMbFor(server.memory_mb);
  const memory = `-Xms${initialHeapMbFor(server.memory_mb)}M -Xmx${heap}M`;
  const extras = server.jvm_args?.trim() ?? "";
  writeFileSync(file, `# Written by RSLMC — memory limits follow the server allocation\n${memory}\n${extras}\n`);
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

const transitions = new Map<number, Promise<unknown>>();

/** How long the panel waits before warning that a server never reported readiness. */
const STARTUP_TIMEOUT_MS = Math.max(60, Number(process.env.RSLMC_STARTUP_TIMEOUT_SEC ?? 300)) * 1000;

/** Serialises lifecycle operations per server so conflicting actions cannot interleave. */
function withLock<T>(serverId: number, fn: () => Promise<T>): Promise<T> {
  const previous = transitions.get(serverId) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  transitions.set(serverId, next.catch(() => undefined));
  return next;
}

export async function startServer(serverId: number, actor = "system"): Promise<void> {
  return withLock(serverId, () => startServerUnlocked(serverId, actor));
}

/** The body of `startServer`, without the lock — for callers that already hold it (restart). */
async function startServerUnlocked(serverId: number, actor: string): Promise<void> {
  {
    const entry = ensureEntry(serverId);
    /*
     * A person pressing Start is the end of any automatic recovery: cancel a pending crash restart and
     * reset the streak, so the server gets a full set of attempts again. Only a crash-recovery start
     * keeps the streak (that is what bounds the loop).
     */
    if (actor !== "crash-recovery") {
      if (entry.crashTimer) { clearTimeout(entry.crashTimer); entry.crashTimer = undefined; }
      entry.crashStreak = 0;
    }
    const server = getServerRow(serverId);
    if (["starting", "online", "stopping", "restarting"].includes(entry.state.status)) {
      throw new ApiException(409, "invalid_state", `Server is already ${entry.state.status}`);
    }
    if (entry.state.foreign && entry.state.pid && isProcessAlive(entry.state.pid)) {
      throw new ApiException(
        409, "foreign_process",
        `A Java process that RSLMC did not start (pid ${entry.state.pid}) is already running this server's directory. Force-kill it before starting the server from the panel, otherwise two servers would bind the same port.`,
      );
    }
    const directory = serverDirFor(server.uuid);
    if (!existsSync(directory)) throw new ApiException(400, "not_installed", "Server directory is missing — install the server first");

    /*
     * Python and Node.js have no EULA and no jar: their start path diverges here rather than later,
     * because none of the Minecraft preconditions below (eula.txt, a server jar) can exist for them.
     */
    const isApp = isAppSoftware(server.software);

    // The EULA is accepted once, at creation (or through the EULA prompt). If the file went
    // missing — failed install, restored backup, wiped directory — restore it instead of
    // dead-ending the Start action with a confusing power error.
    const eula = join(directory, "eula.txt");
    const eulaOk = isApp || (existsSync(eula) && /eula\s*=\s*true/i.test(await Bun.file(eula).text()));
    if (!isApp && !eulaOk) {
      if (server.eula_accepted === 1) {
        writeFileAtomic(eula, "# Restored by RSLMC: the EULA was accepted for this server.\neula=true\n");
        systemLine(serverId, "eula.txt was missing — restored from the acceptance recorded when this server was created.");
      } else {
        throw new ApiException(400, "eula_required", "The Minecraft EULA has not been accepted for this server");
      }
    }

    const bindIp = normalizeBindIp(server.bind_ip);
    if (!isValidPort(server.port)) throw new ApiException(400, "invalid_port", "Server port is invalid");
    const free = await isTcpPortFree(bindIp, server.port);
    if (!free) throw new ApiException(409, "port_in_use", `Port ${server.port} is already in use on ${bindIp}`);

    /*
     * App servers: make sure the interpreter for this exact version is unpacked, and work out which
     * account the process will run as. Both answers go into the console before the process exists, so
     * an operator never has to guess why isolation was or was not applied.
     */
    let spawnIdentity: { uid: number; gid: number; user: string } | null = null;
    if (isApp) {
      const family = server.software as AppFamily;
      const definition = APP_FAMILIES[family];
      /*
       * A container server never uses the host interpreter — the image brings its own. Downloading a
       * standalone CPython for it would be wasted bandwidth on every fresh machine.
       */
      if (server.runtime !== "docker" && !interpreterExecutable(family, server.mc_version)) {
        systemLine(serverId, `${appDisplayName(family, server.mc_version)} is not installed on this machine — installing it now…`);
        await ensureInterpreter(family, server.mc_version, (stage, received, total) => {
          if (total > 0) systemLine(serverId, `${stage} (${Math.round((received / total) * 100)}%)`);
          else systemLine(serverId, stage);
        });
      }
      if (panelCanSwitchUser()) {
        const ensured = ensureServiceAccount();
        const identity = serviceSpawnIdentity(ensured.state);
        if (identity) {
          spawnIdentity = identity;
          const handed = handOverDirectory(directory, ensured.state);
          if (handed.changed > 0) systemLine(serverId, `Directory ownership prepared for ${identity.user} (${handed.changed} paths).`);
          systemLine(serverId, `Isolation: this process runs as ${identity.user} (uid ${identity.uid}), a password-protected account with no sudo.`);
        } else {
          systemLine(serverId, `Isolation unavailable: ${ensured.state.reason ?? "the service account could not be prepared"}. The process will run as the panel's account.`);
        }
      } else {
        systemLine(serverId, "Isolation unavailable: the panel is not running as root, so it cannot switch to the service account. "
          + "The process will run as the panel's account. Start the panel as root (as on a normal VPS) to get real isolation.");
      }
    }

    // Java runtime: resolve or install the exact major version this server requires.
    let runtimeId = server.java_runtime_id;
    const runtime = isApp ? null : (runtimeId ? runtimeInfo(runtimeId) : null);
    // resolveExecutable() only proves the file exists — a runtime left truncated by an interrupted
    // extraction still fails at exec time with "libjli.so: cannot open shared object file".
    if (!isApp && (!runtime || !runtimeIsUsable(runtime))) {
      systemLine(serverId, `Java ${server.java_major} runtime is missing — installing Eclipse Temurin ${server.java_major}…`);
      const installed = await ensureRuntime(server.java_major, server.node_id);
      runtimeId = installed.id;
      run("UPDATE servers SET java_runtime_id = ? WHERE id = ?", [runtimeId, serverId]);
      server.java_runtime_id = runtimeId;
    }

    const target = isApp ? { jar: null, script: null } : findLaunchTarget(server);
    if (!isApp && !target.jar && !target.script) {
      throw new ApiException(
        409, "not_installed",
        "This server's directory has no server jar, so there is nothing to launch. Run "
        + "\"Retry installation\" (or reinstall) to download the software again, then start it.",
      );
    }

    setStatus(serverId, "starting");
    entry.state.foreign = false; // this process is ours: output and stdin are both piped
    entry.state.startedAt = Date.now();
    entry.state.exitCode = null;
    entry.state.ready = false;
    entry.stoppingRequested = false;
    entry.state.stopKind = null;
    entry.state.lastError = null;
    entry.state.players.clear();
    entry.diskBytes = directorySizeSync(directory);
    entry.lastDiskSample = Date.now();

    /*
     * Docker servers need their image on the machine before `docker run` can work, and a first start
     * is exactly when it is missing. Pull it here, with progress in the console, instead of starting a
     * container that fails instantly with "Unable to find image … locally".
     */
    if (server.runtime === "docker") {
      const docker = probeDocker();
      if (!docker.available) {
        throw new ApiException(409, "docker_unavailable",
          `This server runs in Docker, but Docker is not usable right now: ${docker.reason ?? "the daemon is not answering"}.`);
      }
      const image = server.docker_image?.trim()
        || (isApp
          ? appImageFor(server.software as AppFamily, server.mc_version, await yolksAllTags()).reference
          : imageForMajor(server.java_major, new Set()).reference);
      if (!imagePresent(image)) {
        systemLine(serverId, `Pulling ${image} — this only happens once per machine.`);
        const pulled = await pullImage(image, (line: string) => systemLine(serverId, `pull: ${line}`));
        if (!pulled.ok) {
          setStatus(serverId, "error");
          const message = `Could not pull ${image}: ${pulled.message}`;
          entry.state.lastError = message;
          systemLine(serverId, message);
          throw new ApiException(502, "image_pull_failed", message);
        }
        systemLine(serverId, `${image} is ready.`);
      }
      // A container with this name from an earlier crash would block `docker run`: clear it first.
      const stale = inspectContainer(containerNameFor(server.uuid));
      if (stale.exists && !stale.running) removeContainer(containerNameFor(server.uuid));
    }

    const plan = buildLaunchPlan(server);
    if (!isApp) prepareJvmArgsFile(server, directory);
    if (isApp) {
      const family = server.software as AppFamily;
      systemLine(serverId, `Starting ${appLaunchSummary(family, server.mc_version, server.entry_file ?? APP_FAMILIES[family].entryFile)} on ${server.bind_ip}:${server.port}`);
    } else {
      systemLine(serverId, `Starting ${softwareDefinition(server.software as any).name} ${server.mc_version} on ${server.bind_ip}:${server.port}`);
    }
    systemLine(serverId, `Launch: ${plan.preview}`);

    /*
     * Host memory sanity check. The allocation is the server's budget and the panel never silently
     * shrinks it, but a budget larger than what the machine actually has free is the usual reason a
     * start ends in an OOM kill. Say so up front instead of leaving "exited unexpectedly" in the log.
     */
    const hostFreeMb = Math.round(freemem() / 1024 ** 2);
    const committedMb = Math.round(
      query<{ total: number }>(
        "SELECT COALESCE(SUM(memory_mb), 0) AS total FROM servers WHERE status IN ('starting','online','stopping')",
      )[0]?.total ?? 0,
    );
    if (server.memory_mb > hostFreeMb - 256) {
      systemLine(serverId,
        `Memory warning: ${server.memory_mb} MB requested, only ${hostFreeMb} MB free on the host`
        + `${committedMb > server.memory_mb ? ` (${committedMb} MB already allocated to running servers)` : ""}.`
        + " The kernel may kill the JVM (SIGKILL) if the box runs out.",
      );
    }

    /*
     * Kernel-level limits. A container carries its own cgroup, so `--memory` / `--cpus` are enforced by
     * the kernel without the host helper — that is the whole point of the Docker runtime, and it is
     * reported as such rather than borrowing the standalone wording.
     */
    const capabilities = detectCgroups();
    let enforcementMessage: string | null = null;
    if (plan.docker) {
      const quota = server.docker_disk_quota ? "disk quota enforced by the storage driver" : "disk usage is reported but not capped (this storage driver cannot enforce it)";
      const cpuLabel = plan.docker.cpu.clamped
        ? `${plan.docker.cpu.grantedCores.toFixed(2)} of ${plan.docker.cpu.requestedCores.toFixed(2)} cores`
        : `${plan.docker.cpu.grantedCores.toFixed(2)} cores`;
      enforcementMessage = `Docker container limits: memory ${server.memory_mb} MB, CPU ${cpuLabel} — kernel-enforced; ${quota}.`;
      systemLine(serverId, enforcementMessage);
      if (plan.docker.cpu.note) systemLine(serverId, plan.docker.cpu.note);
    } else if (capabilities.privileged) {
      const limits = applyLimits({
        serverId,
        memoryBytes: server.memory_mb * 1024 * 1024,
        cpuPercent: server.cpu_percent,
      });
      enforcementMessage = limits.ok ? "Kernel limits applied (cgroup v2)" : `Kernel limits unavailable: ${limits.message}`;
      if (!limits.ok) systemLine(serverId, enforcementMessage);
    } else {
      enforcementMessage = capabilities.reason;
    }
    entry.state.enforcementMessage = enforcementMessage;

    const spawnEnv: Record<string, string> = {
      RSLMC_SERVER_ID: String(serverId),
      ...(server.rcon_password ? { RSLMC_RCON_PASSWORD: server.rcon_password } : {}),
    };
    if (isApp) {
      const family = server.software as AppFamily;
      const executable = interpreterExecutable(family, server.mc_version);
      const account = serviceAccountState();
      Object.assign(spawnEnv, appEnvironment({
        family,
        binDirectory: executable ? join(executable, "..") : null,
        home: spawnIdentity ? (account.home ?? `/home/${account.user}`) : (process.env.HOME ?? directory),
        memoryMb: server.memory_mb,
        base: process.env as Record<string, string>,
      }));
    }

    /*
     * Start through the relay when possible. The relay is a detached process that owns the JVM, so
     * the server keeps running — with a working console — while the panel restarts itself for an
     * update. If the relay cannot be brought up, fall back to the classic in-process spawn rather
     * than refusing to start the server.
     */
    let proc: ProcessHandle | null = null;
    entry.relay = null;
    if (process.env.RSLMC_SERVER_RELAY !== "0") {
      const relay = await startRelay({
        serverId,
        uuid: server.uuid,
        command: plan.command as string[],
        cwd: plan.cwd,
        env: spawnEnv,
        identity: spawnIdentity,
        onLine: (line) => pushLine(serverId, {
          ts: line.ts,
          stream: line.stream === "system" ? "stdout" : line.stream,
          text: line.text,
        }),
        onExit: (code, signal) => handleExit(serverId, code, signal),
        onNotice: (message) => systemLine(serverId, `Relay: ${message}`),
      });
      if (relay) {
        entry.relay = relay;
        proc = relay;
        entry.state.relayed = true;
        systemLine(serverId, "Started through the RSLMC relay — this server keeps running if the panel restarts.");
      } else {
        systemLine(serverId, "The server relay could not be started; falling back to a direct process. A panel restart will leave this server running but without a console.");
      }
    }

    if (!proc) {
      try {
        const direct = Bun.spawn(plan.command, {
          cwd: plan.cwd,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, ...spawnEnv },
          /*
           * The kernel, not a promise: `uid`/`gid` make this child run as the service account. If the
           * panel is not root this is absent, and the console has already said so.
           */
          ...(spawnIdentity ? { uid: spawnIdentity.uid, gid: spawnIdentity.gid } : {}),
          onExit(_proc, exitCode, signalCode) {
            handleExit(serverId, exitCode, signalCode);
          },
        });
        proc = direct as unknown as ProcessHandle;
      } catch (err) {
        setStatus(serverId, "error");
        const message = err instanceof Error ? err.message : String(err);
        entry.state.lastError = message;
        systemLine(serverId, `Failed to spawn process: ${message}`);
        /*
         * EACCES here is almost always the service account being unable to *reach* the interpreter: every
         * directory on the path needs execute permission for it. Name the cause instead of leaving a bare
         * "permission denied" that reads like a bug in the panel.
         */
        if (spawnIdentity && /EACCES|permission denied/i.test(message)) {
          systemLine(serverId,
            `The service account ${spawnIdentity.user} cannot reach the interpreter or the server directory. `
            + "Every directory on the path needs execute permission for other users; the panel widens them when it "
            + "runs as root. Check the interpreter path above and the data directory's parent permissions.");
        }
        throw new ApiException(500, "spawn_failed", `Could not start the server process: ${message}`);
      }
    }

    entry.process = proc;
    entry.state.pid = proc.pid ?? null;
    /*
     * Record *which* process this pid is. Adoption and relay re-attach used to be the only paths that
     * did this, so a server started by the panel had no fingerprint at all and every later
     * "is this still our JVM?" question fell back to liveness — exactly the case a recycled pid slips
     * through.
     */
    entry.state.pidMark = proc.pid ? processStartMark(proc.pid) : null;

    if (proc.pid && capabilities.privileged) {
      const attach = attachProcess(serverId, proc.pid);
      entry.state.cgroupAttached = attach.ok;
      if (!attach.ok) systemLine(serverId, `Could not attach process to cgroup: ${attach.message}`);
    }

    const direct = proc as unknown as ReturnType<typeof Bun.spawn>;
    if (!entry.relay) {
      readStream(serverId, direct.stdout as ReadableStream<Uint8Array> | undefined, "stdout", entry);
      readStream(serverId, direct.stderr as ReadableStream<Uint8Array> | undefined, "stderr", entry);
    }
    startMetrics(serverId, entry);

    /*
     * Readiness. Minecraft announces itself with `Done (…)!`; a Python script or a Node bot has no such
     * protocol, so the honest definition for them is "the process is alive". Waiting for a line that will
     * never come would leave the badge on STARTING forever and trip the startup warning for a healthy app.
     */
    if (isApp) {
      entry.state.ready = true;
      setStatus(serverId, "online");
      run("UPDATE servers SET last_started_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", [serverId]);
      recordActivity({
        type: "server.started", serverId, target: server.name,
        metadata: { pid: entry.state.pid, runtime: server.software, version: server.mc_version },
      });
      systemLine(serverId, "Running. App servers are reported online once the process is alive — there is no Minecraft-style ready line.");
    }

    /*
     * Startup watchdog. This only *warns* — a slow host (first Paper boot remaps the server jar,
     * which alone can take a minute on shared CPU) must not be killed for being slow. Operators
     * can raise the window with RSLMC_STARTUP_TIMEOUT_SEC.
     */
    setTimeout(() => {
      const current = managed.get(serverId);
      if (current && current.state.status === "starting" && !current.state.ready) {
        const seconds = Math.round(STARTUP_TIMEOUT_MS / 1000);
        systemLine(serverId, `Startup warning: no readiness message after ${seconds} seconds — still starting (not killed). Check the console if this persists.`);
        notify({
          title: `${server.name} is taking longer than usual to start`,
          body: `No readiness message after ${seconds} seconds. The process is still running; check the console for errors.`,
          severity: "warning", kind: "server_startup", link: `/servers/${serverId}/console`,
        });
      }
    }, STARTUP_TIMEOUT_MS);

    recordActivity({
      type: "server.start", serverId, target: server.name, actorName: actor,
      metadata: { java: server.java_major, memoryMb: server.memory_mb, cpuPercent: server.cpu_percent },
    });
  }
}

function readStream(
  serverId: number,
  stream: ReadableStream<Uint8Array> | undefined,
  kind: "stdout" | "stderr",
  entry: ManagedProcess,
): void {
  if (!stream) return;
  (async () => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let partial = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        partial += decoder.decode(value, { stream: true });
        const lines = partial.split(/\r?\n/);
        partial = lines.pop() ?? "";
        for (const line of lines) {
          if (line.length > 0) pushLine(serverId, { ts: Date.now(), stream: kind, text: line });
        }
      }
      if (partial.trim().length > 0) pushLine(serverId, { ts: Date.now(), stream: kind, text: partial });
    } catch (err) {
      if (managed.has(serverId)) {
        systemLine(serverId, `Console stream closed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  })();
}

function handleExit(serverId: number, exitCode: number | null, signalCode: string | number | null): void {
  const entry = managed.get(serverId);
  if (!entry) return;
  const server = queryOne<ServerRow>("SELECT * FROM servers WHERE id = ?", [serverId]);
  const wasStopping = entry.stoppingRequested;
  const wasRestarting = entry.restarting;
  // Captured before the timestamp is cleared: crash recovery needs to know how long the run lasted.
  const ranForMs = entry.state.startedAt ? Date.now() - entry.state.startedAt : 0;
  entry.state.exitCode = exitCode;
  entry.process = null;
  entry.state.pid = null;
  entry.state.ready = false;
  entry.state.startedAt = null;
  entry.lastCpu = 0; // CPU history for a dead process must not stay at the last live value.
  entry.state.foreign = false;
  stopMetrics(serverId);

  // Everyone still shown as online leaves when the process dies.
  for (const player of [...entry.state.players.values()]) markPlayerOffline(serverId, player.name);

  removeCgroup(serverId);
  entry.state.cgroupAttached = false;
  entry.state.relayed = false;
  entry.relay = null;
  // The relay removes its own state file, but a killed relay cannot: clear ours either way.
  setTimeout(() => cleanRelayFiles(serverId), 1200);

  if (wasRestarting) {
    systemLine(serverId, "Server stopped for restart.");
    setStatus(serverId, "restarting");
    return;
  }

  if (wasStopping || shuttingDown) {
    const graceful = exitCode === 0 || exitCode === 143 || signalCode === "SIGTERM";
    entry.state.stopKind = graceful ? "graceful" : "forced";
    setStatus(serverId, "offline");
    systemLine(serverId, graceful
      ? `Server stopped gracefully (exit code ${exitCode ?? 0}).`
      : `Server process terminated (exit code ${exitCode ?? "signal"}).`);
    recordActivity({
      type: graceful ? "server.stopped" : "server.killed",
      serverId, target: server?.name ?? `#${serverId}`,
      metadata: { exitCode, signal: signalCode, mode: graceful ? "graceful" : "forced" },
    });
    entry.stoppingRequested = false;
    return;
  }

  // Unexpected exit → crashed. Name the cause when the console makes it obvious, instead of leaving
  // a bare exit code that sends the operator looking in the wrong place.
  setStatus(serverId, "crashed");
  const cause = explainCrash({
    lines: entry.state.console.slice(-250),
    exitCode: exitCode ?? null,
    signalCode: signalCode == null ? null : String(signalCode),
    memoryMb: server?.memory_mb,
  });
  entry.state.lastError = cause.message;
  systemLine(serverId, `Server process exited unexpectedly (code ${exitCode ?? "signal " + signalCode}).`);
  systemLine(serverId, cause.message);
  if (server && cause.kind === "out_of_memory") {
    systemLine(
      serverId,
      `Current allocation: ${server.memory_mb} MB (heap ${heapMbFor(server.memory_mb)} MB). ` +
        "Edit the server's memory on the Settings page; a vanilla 1.21 server needs at least 1024 MB to start.",
    );
  }
  recordActivity({
    type: "server.crashed", serverId, target: server?.name ?? `#${serverId}`, result: "failure",
    metadata: { exitCode, signal: signalCode, cause: cause.kind },
  });
  if (server) {
    notify({
      title: `${server.name} crashed`,
      body: cause.message,
      severity: "error", kind: "server_crash", link: `/servers/${serverId}/console`,
      dedupeKey: `crash:${serverId}`,
    });
    /*
     * Bounded crash recovery.
     *
     * A server that dies instantly on every start is not "recovering" — it is broken, and restarting
     * it is noise. Three rules keep the loop honest:
     *   1. Consecutive crashes are counted, and the wait backs off (10s, 30s, 60s, 120s).
     *   2. After MAX_CRASH_RECOVERIES consecutive crashes the panel stops trying, says why in the
     *      console, and leaves the server in "crashed" for a human to look at.
     *   3. A server that stays up for STABLE_RUN_MS clears the streak, so a long-lived server that
     *      crashes once months later still gets its automatic restart.
     */
    if (server.crash_recovery === 1) {
      if (ranForMs >= STABLE_RUN_MS) entry.crashStreak = 0;
      entry.crashStreak += 1;

      if (entry.crashStreak > MAX_CRASH_RECOVERIES) {
        systemLine(
          serverId,
          `Crash recovery stopped after ${MAX_CRASH_RECOVERIES} consecutive crashes. ` +
            "The server is left stopped so it can be inspected; fix the cause, then press Start.",
        );
        notify({
          title: `${server.name}: crash recovery stopped`,
          body: `Crashed ${MAX_CRASH_RECOVERIES} times in a row. Automatic restarts are paused until the server is started manually.`,
          severity: "error", kind: "server_crash", link: `/servers/${serverId}/console`,
          dedupeKey: `crash-loop:${serverId}`,
        });
        entry.crashStreak = 0;
      } else {
        const delayMs = CRASH_BACKOFF_MS[Math.min(entry.crashStreak - 1, CRASH_BACKOFF_MS.length - 1)]!;
        setStatus(serverId, "recovering");
        systemLine(
          serverId,
          `Crash recovery: attempt ${entry.crashStreak} of ${MAX_CRASH_RECOVERIES}, restarting in ${Math.round(delayMs / 1000)}s.`,
        );
        if (entry.crashTimer) clearTimeout(entry.crashTimer);
        entry.crashTimer = setTimeout(() => {
          entry.crashTimer = undefined;
          startServer(serverId, "crash-recovery").catch((err) => {
            systemLine(serverId, `Crash recovery restart failed: ${err instanceof Error ? err.message : String(err)}`);
            setStatus(serverId, "error");
          });
        }, delayMs);
      }
    }
  }
}

/**
 * Sends one signal to a pid, reporting whether it worked.
 *
 * Kept tiny and explicit so the stop path never has to guess: `process.kill` throws for a pid that is
 * already gone, and a `false` here is information (the process ended on its own, or it is not ours).
 */
function sendSignalToProcess(pid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Asks a running server to stop, in the way that software understands.
 *
 * This exists because "stop the server" is not one message: a Minecraft server reads the `stop` command
 * on its console, while an app server has no such protocol and may never read stdin at all. Restart and
 * panel shutdown used to write `stop` to every server, which an app simply echoed and ignored — the
 * server then only died on the timeout, so a "graceful" restart was really a crash.
 */
async function requestGracefulStop(serverId: number, entry: ManagedProcess, server: { software: string }): Promise<boolean> {
  if (!isAppSoftware(server.software)) {
    if (entry.process) sendCommandRaw(serverId, "stop");
    return true;
  }
  const pid = entry.state.pid;
  const signalled = pid ? sendSignalToProcess(pid, "SIGTERM") : false;
  if (!signalled) {
    try {
      if (entry.relay) { entry.relay.kill("SIGTERM"); return true; }
    } catch { /* the caller's timeout still applies */ }
  }
  return signalled;
}

export async function stopServer(serverId: number, actor = "system", opts: { timeoutMs?: number } = {}): Promise<void> {
  return withLock(serverId, async () => {
    const entry = ensureEntry(serverId);
    const server = getServerRow(serverId);
    if (entry.crashTimer) { clearTimeout(entry.crashTimer); entry.crashTimer = undefined; }
    if (actor !== "crash-recovery") entry.crashStreak = 0;
    if (!entry.process || !entry.state.pid) throw new ApiException(409, "invalid_state", "Server is not running");
    if (entry.state.foreign) {
      // No stdin pipe exists for a process we did not spawn, so a graceful stop is impossible.
      throw new ApiException(
        409, "foreign_process",
        `RSLMC did not start this server's process (pid ${entry.state.pid}), so it cannot send it a stop command. Use Force kill, then start the server from the panel.`,
      );
    }
    if (entry.state.status === "stopping") return;

    /*
     * How a server is asked to stop depends on what it is.
     *
     * A Minecraft server reads the `stop` command from its console and shuts itself down cleanly. A
     * Python or Node program has no such protocol — and pip/npm-installed apps rarely read stdin at all,
     * so writing "stop" left them in `stopping` until the timeout killed them. For those, SIGTERM on the
     * process is the real "please finish" signal: it can be caught for a clean shutdown, and if it is
     * ignored the existing escalation still ends the process.
     */
    const isApp = isAppSoftware(server.software);
    const timeoutMs = opts.timeoutMs ?? (isApp ? 15_000 : 45_000);
    entry.stoppingRequested = true;
    entry.state.stoppingAt = Date.now();
    setStatus(serverId, "stopping");
    if (isApp) {
      systemLine(serverId, "Sending SIGTERM to the process — app servers stop on the signal, not on a console command.");
      // A relay-owned child is also reachable through the relay, which the helper falls back to.
      await requestGracefulStop(serverId, entry, server);
    } else {
      systemLine(serverId, "Sending graceful stop command to the server console…");
      sendCommandRaw(serverId, "stop");
    }

    entry.stopTimer = setTimeout(() => {
      const current = managed.get(serverId);
      if (current?.state.status === "stopping") {
        systemLine(serverId, `Server did not stop within ${Math.round(timeoutMs / 1000)}s — terminating the process tree.`);
        notify({
          title: `${server.name} did not stop gracefully`,
          body: "RSLMC terminated the process after the shutdown timeout expired.",
          severity: "warning", kind: "server_stop", link: `/servers/${serverId}/console`,
        });
        void forceKill(serverId, "shutdown-timeout");
      }
    }, timeoutMs);
    recordActivity({ type: "server.stop", serverId, target: server.name, actorName: actor });
  });
}

export async function killServer(serverId: number, actor = "system"): Promise<void> {
  return withLock(serverId, async () => {
    const entry = ensureEntry(serverId);
    if (!entry.process && !entry.state.pid) throw new ApiException(409, "invalid_state", "Server is not running");
    entry.stoppingRequested = true;
    systemLine(serverId, "Force-kill requested by administrator.");
    recordActivity({ type: "server.kill", serverId, target: getServerRow(serverId).name, actorName: actor, result: "info" });
    await forceKill(serverId, actor);
  });
}

async function forceKill(serverId: number, actor: string): Promise<void> {
  const entry = managed.get(serverId);
  if (!entry) return;
  if (entry.stopTimer) { clearTimeout(entry.stopTimer); entry.stopTimer = undefined; }

  /*
   * A container is killed through the daemon, not by signalling the CLI's pid.
   *
   * The JVM inside a container is not a child of `docker run`: its parent is containerd's shim, so a
   * pid-tree walk finds the CLI and stops there while the server keeps running. `docker kill` is the
   * only thing that reliably ends it, and `docker rm -f` guarantees the name is free for the next
   * start.
   */
  const dockerRow = queryOne<{ runtime?: string | null; uuid: string; name: string }>(
    "SELECT runtime, uuid, name FROM servers WHERE id = ?", [serverId],
  );
  if (dockerRow?.runtime === "docker") {
    const container = containerNameFor(dockerRow.uuid);
    const result = killContainer(container);
    entry.state.pid = null;
    entry.state.pidMark = null;
    entry.state.foreign = false;
    entry.state.relayed = false;
    entry.process = null;
    entry.relay = null;
    stopMetrics(serverId);
    if (!result.ok) {
      systemLine(serverId, `docker kill failed: ${result.message}`);
      setStatus(serverId, "error");
      entry.state.lastError = result.message;
      return;
    }
    systemLine(serverId, `Container ${container} killed and removed.`);
    entry.state.stopKind = "forced";
    entry.state.exitCode = 137;
    setStatus(serverId, "offline");
    recordActivity({ type: "server.kill", serverId, target: dockerRow.name, actorName: actor, result: "info" });
    return;
  }

  // cgroup.kill is a supplement, never a substitute: an adopted JVM was never placed in the
  // server's cgroup, so issuing cgroup.kill "succeeded" while the process kept running. Kill the
  // tracked pid tree as well, then verify.
  if (killCgroup(serverId)) {
    systemLine(serverId, "cgroup.kill issued for the server's cgroup.");
  }
  const rootPid = entry.state.pid;
  const rootMark = entry.state.pidMark;
  /*
   * Refuse to signal a pid that is no longer the process we recorded. Adoption reads the pid from a
   * directory-substring match, and a pid can be recycled between then and the kill — SIGKILL on the
   * wrong process is unrecoverable.
   */
  const identity = rootPid ? checkProcessIdentity(rootPid, rootMark) : "dead";
  if (rootPid && identity === "mismatch") {
    systemLine(serverId, `Pid ${rootPid} now belongs to a different process — not signalling it.`);
    entry.state.pid = null;
    entry.state.pidMark = null;
    entry.state.foreign = false;
    setStatus(serverId, "offline");
    return;
  }
  if (rootPid && identity === "unmarked") {
    // No fingerprint was ever recorded, so identity cannot be proven. Say so before signalling.
    systemLine(
      serverId,
      `No start-time fingerprint was recorded for pid ${rootPid}, so RSLMC cannot prove it is still this server. `
      + "Signalling on liveness alone.",
    );
  }
  if (rootPid) {
    try {
      if (process.platform === "win32") {
        Bun.spawnSync(["taskkill", "/PID", String(rootPid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
      } else {
        // Kill the whole tree: children first, then the parent.
        const pids = collectTree(rootPid).filter((pidValue) => pidValue > 1);
        for (const childPid of [...pids].reverse()) {
          try { process.kill(childPid, "SIGTERM"); } catch { /* ignore */ }
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
        for (const childPid of [...pids].reverse()) {
          try { process.kill(childPid, "SIGKILL"); } catch { /* ignore */ }
        }
        if (rootPid > 1) { try { process.kill(rootPid, "SIGKILL"); } catch { /* ignore */ } }
      }
    } catch (err) {
      systemLine(serverId, `Kill failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Never report a kill that did not happen.
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && isProcessAlive(rootPid)) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (isProcessAlive(rootPid)) {
      systemLine(
        serverId,
        `The process (pid ${rootPid}) is still alive after SIGKILL — it may belong to another user or be stuck in uninterruptible I/O. `
        + "Check the node's process list; the panel will keep reporting it as running.",
      );
      recordActivity({
        type: "server.kill_failed", serverId, target: getServerRow(serverId).name, actorName: actor,
        result: "failure", metadata: { pid: rootPid },
      });
      return;
    }
    systemLine(serverId, `Process ${rootPid} terminated.`);
  }

  entry.stoppingRequested = true;
  entry.state.stopKind = "forced";
  /*
   * An adopted JVM produces no exit event, so the entry has to be settled by hand. The old timer did
   * that unconditionally 1500 ms later — after the per-server lock had been released — so a Start in
   * that window was overwritten while the new JVM was already running. Only clear the state if the
   * entry still describes the process this kill was about.
   */
  setTimeout(() => {
    const current = managed.get(serverId);
    if (!current) return;
    if (current.process || current.state.pid !== rootPid) return;      // a new process took over
    if (current.state.status === "offline") return;
    current.process = null;
    current.state.pid = null;
    current.state.pidMark = null;
    current.state.startedAt = null;
    // Killing an adopted JVM produces no exit event, so the "not ours" flag has to be cleared here.
    current.state.foreign = false;
    setStatus(serverId, "offline");
  }, 1500);
  recordActivity({ type: "server.killed", serverId, target: `server #${serverId}`, actorName: actor, result: "info" });
}

function collectTree(pid: number): number[] {
  const out: number[] = [pid];
  try {
    const result = Bun.spawnSync(["sh", "-c", `ps -o pid= --ppid ${Number(pid)} 2>/dev/null`], { stdout: "pipe", stderr: "ignore" });
    // Blank lines from `ps` become Number("") === 0, and `process.kill(0, …)` targets the whole
    // process group — i.e. the panel itself. Only accept real pids (> 1).
    const children = result.stdout.toString().split("\n")
      .map((line) => line.trim())
      .filter((line) => /^\d+$/.test(line))
      .map(Number)
      .filter((pidValue) => Number.isInteger(pidValue) && pidValue > 1);
    for (const child of children) out.push(...collectTree(child));
  } catch { /* ignore */ }
  return out;
}

/**
 * Restart = stop + start, as one indivisible step.
 *
 * This used to be the only lifecycle action *not* wrapped in `withLock`, so a Stop or a Start that
 * arrived mid-restart interleaved with it. It now holds the per-server lock for the whole sequence
 * and calls the unlocked internals directly — calling `startServer` from inside the lock would wait
 * for a lock it already holds and deadlock.
 */
export async function restartServer(serverId: number, actor = "system", opts: { force?: boolean } = {}): Promise<void> {
  return withLock(serverId, async () => {
    const entry = ensureEntry(serverId);
    const server = getServerRow(serverId);
    if (!entry.process && !entry.state.pid) {
      await startServerUnlocked(serverId, actor);
      return;
    }
    entry.restarting = true;
    setStatus(serverId, "stopping");
    recordActivity({ type: "server.restart", serverId, target: server.name, actorName: actor });
    systemLine(serverId, "Restart requested — stopping the server first.");

    await new Promise<void>((resolve) => {
      const startedAt = Date.now();
      entry.stoppingRequested = true;
      entry.restarting = true;
      void requestGracefulStop(serverId, entry, server);
      const poll = setInterval(() => {
        const current = managed.get(serverId);
        if (!current?.process) {
          clearInterval(poll);
          resolve();
          return;
        }
        // `force` skips the graceful window entirely — that is what the button says it does.
        const patience = opts.force ? 3_000 : 45_000;
        if (Date.now() - startedAt > patience) {
          clearInterval(poll);
          void forceKill(serverId, opts.force ? "restart-forced" : "restart-timeout");
          setTimeout(resolve, opts.force ? 500 : 2000);
        }
      }, 500);
    });

    entry.restarting = false;
    entry.stoppingRequested = false;
    setStatus(serverId, "offline");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await startServerUnlocked(serverId, actor);
  });
}

/* ------------------------------------------------------------------ */
/* Console input                                                       */
/* ------------------------------------------------------------------ */

function sendCommandRaw(serverId: number, command: string): void {
  const entry = managed.get(serverId);
  if (!entry?.process?.stdin) throw new ApiException(409, "not_running", "Server console is not available");
  const sink = entry.process.stdin;
  sink.write(`${command}\n`);
  sink.flush();
}

export function sendCommand(serverId: number, command: string, actor = "system"): void {
  const entry = ensureEntry(serverId);
  if (!entry.process) throw new ApiException(409, "not_running", "Server is not running");
  const trimmed = command.replace(/[\r\n]/g, " ").slice(0, 1000).trim();
  if (!trimmed) throw new ApiException(400, "empty_command", "Command is empty");
  sendCommandRaw(serverId, trimmed);
  pushLine(serverId, { ts: Date.now(), stream: "input", text: `> ${trimmed}` });
  recordActivity({
    type: "console.command", serverId, target: trimmed.slice(0, 120), actorName: actor,
    metadata: { command: trimmed.slice(0, 400) },
  });
}

/* ------------------------------------------------------------------ */
/* Metrics                                                             */
/* ------------------------------------------------------------------ */

/**
 * When the host hands out a cgroup that does not charge the server's pages, the panel reports the
 * process RSS instead — and says so once per start, in the console and in the server's enforcement
 * note, so nobody reads "kernel limits applied" and expects a number that came from the kernel.
 */
const cgroupAccountingWarned = new Set<number>();

function noteCgroupAccounting(
  serverId: number,
  memory: { source: "cgroup" | "/proc" | "none"; cgroupTrusted: boolean },
  cgroupBytes: number | null,
): void {
  if (memory.source !== "/proc" || cgroupBytes === null) {
    cgroupAccountingWarned.delete(serverId);
    return;
  }
  if (cgroupAccountingWarned.has(serverId)) return;
  cgroupAccountingWarned.add(serverId);
  const entry = managed.get(serverId);
  if (entry) {
    entry.state.enforcementMessage =
      "Memory/CPU limits are cgroup settings, but this host's cgroup is not charging the server's "
      + "memory — usage is read from the process instead.";
    systemLine(serverId,
      "This host's cgroup reports far less memory than the process really holds (a partially delegated "
      + "memory controller in a container). Memory usage is read from /proc instead; the limits "
      + "themselves are still configured.",
    );
  }
}

function startMetrics(serverId: number, entry: ManagedProcess): void {
  stopMetrics(serverId);
  entry.state.console.push({ ts: Date.now(), stream: "system", text: `Metric sampling started (${METRIC_INTERVAL_MS / 1000}s interval).` });
  entry.metricTimer = setInterval(() => void sampleMetrics(serverId, entry), METRIC_INTERVAL_MS);
}

function stopMetrics(serverId: number): void {
  const entry = managed.get(serverId);
  if (entry?.metricTimer) {
    clearInterval(entry.metricTimer);
    entry.metricTimer = undefined;
  }
}

async function sampleMetrics(serverId: number, entry: ManagedProcess): Promise<void> {
  const server = queryOne<ServerRow>("SELECT * FROM servers WHERE id = ?", [serverId]);
  if (!server) return;

  /*
   * Container servers are measured by the daemon.
   *
   * `/proc/<pid>` cannot answer for a container: the JVM's parent is containerd's shim, so the panel's
   * process-tree walker sees the CLI and nothing else, and the RSS it reports is the CLI's own few
   * megabytes. `docker stats` reports the container's cgroup usage — the same number the memory limit
   * is enforced against.
   */
  if (server.runtime === "docker") {
    await sampleDockerMetrics(serverId, entry, server);
    return;
  }
  if (!entry.state.pid) return;

  const snapshot = sampleProcess(entry.state.pid, null);
  const cgroup = process.platform === "linux" ? readUsage(serverId) : null;
  // cgroup when it is genuinely accounting for the process, /proc otherwise — never a number the
  // host cannot back up (see resolveMemoryUsage).
  const memory = resolveMemoryUsage(cgroup?.memoryBytes, snapshot.rssBytes);
  const memBytes = memory.bytes;
  noteCgroupAccounting(serverId, memory, cgroup?.memoryBytes ?? null);
  const cpuPercent = snapshot.cpuPercent ?? 0;
  entry.lastCpu = cpuPercent;

  const now = Date.now();
  if (now - entry.lastDiskSample > DISK_SAMPLE_MS) {
    entry.diskBytes = directorySizeSync(serverDirFor(server.uuid));
    entry.lastDiskSample = now;
  }

  const players = entry.state.players.size;
  const metrics: ServerMetrics = {
    ts: now,
    cpuPercent: Number(cpuPercent.toFixed(2)),
    cpuSource: snapshot.source,
    memBytes,
    memCacheBytes: cgroup?.memoryCacheBytes ?? 0,
    diskBytes: entry.diskBytes,
    players,
    netRxBytes: 0,
    netTxBytes: 0,
    uptimeSeconds: uptimeSeconds(serverId),
    tps: null,
  };

  bus.publish(serverTopic(serverId), { type: "metrics", serverId, metrics });

  if (now - entry.lastPersist > METRIC_PERSIST_MS) {
    entry.lastPersist = now;
    insert(
      `INSERT INTO server_metrics (server_id, ts, cpu_percent, mem_bytes, disk_bytes, players)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [serverId, now, metrics.cpuPercent, metrics.memBytes, metrics.diskBytes, metrics.players],
    );
  }
}

/**
 * One container sample, from the daemon.
 *
 * The disk figure stays a real directory scan: the server directory is bind-mounted at `/data`, so the
 * files are on the host and their size is knowable regardless of what the storage driver is doing.
 */
async function sampleDockerMetrics(serverId: number, entry: ManagedProcess, server: ServerRow): Promise<void> {
  const container = containerNameFor(server.uuid);
  const stats = await containerStatsAsync(container);
  const now = Date.now();

  if (now - entry.lastDiskSample > DISK_SAMPLE_MS) {
    entry.diskBytes = directorySizeSync(serverDirFor(server.uuid));
    entry.lastDiskSample = now;
  }

  /*
   * `docker stats` returns nulls for a stopped container. Falling back to the last known values would
   * draw a CPU line for a server that is not running, so the sample is simply not published — the
   * status badge already explains why.
   */
  if (stats.cpuPercent === null && stats.memoryBytes === null) return;

  const metrics: ServerMetrics = {
    ts: now,
    cpuPercent: Number((stats.cpuPercent ?? 0).toFixed(2)),
    cpuSource: "docker",
    memBytes: stats.memoryBytes ?? 0,
    memCacheBytes: 0,
    diskBytes: entry.diskBytes,
    players: entry.state.players.size,
    netRxBytes: 0,
    netTxBytes: 0,
    uptimeSeconds: uptimeSeconds(serverId),
    tps: null,
  };
  entry.lastCpu = metrics.cpuPercent;
  // The cache `currentMetrics` reads. Writing it here is what makes a page load a lookup instead of a
  // two-second `docker stats` call.
  entry.lastDockerMem = metrics.memBytes;
  entry.lastDockerRunning = true;
  entry.lastDockerRead = now;
  bus.publish(serverTopic(serverId), { type: "metrics", serverId, metrics });

  if (now - entry.lastPersist > METRIC_PERSIST_MS) {
    entry.lastPersist = now;
    insert(
      `INSERT INTO server_metrics (server_id, ts, cpu_percent, mem_bytes, disk_bytes, players)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [serverId, now, metrics.cpuPercent, metrics.memBytes, metrics.diskBytes, metrics.players],
    );
  }
}

export function currentMetrics(serverId: number): ServerMetrics {
  const entry = ensureEntry(serverId);
  const server = getServerRow(serverId);
  /*
   * Docker servers: a fresh `docker stats` read. It is a process spawn, so it is rate-limited — the
   * ticker already warms `entry.lastCpu` every few seconds and a dashboard that re-renders in a loop
   * must not fork a CLI per request.
   */
  if (server.runtime === "docker") {
    /*
     * Cache only. `docker stats` takes about two seconds and this function is called on every page
     * load — spawning it here froze the panel (the ping measured 2 s because the event loop was
     * blocked, not because the network was slow). The sampler fills these values every few seconds;
     * a request just reads them.
     */
    const now = Date.now();
    const running = entry.lastDockerRunning ?? false;
    return {
      ts: now,
      cpuPercent: running ? Number(entry.lastCpu.toFixed(2)) : 0,
      cpuSource: running ? "docker" : "stopped",
      memBytes: running ? (entry.lastDockerMem ?? 0) : 0,
      memCacheBytes: 0,
      diskBytes: entry.diskBytes || directorySizeSync(serverDirFor(server.uuid)),
      players: entry.state.players.size,
      netRxBytes: 0,
      netTxBytes: 0,
      uptimeSeconds: uptimeSeconds(serverId),
      tps: null,
    };
  }
  // peekProcess, not sampleProcess: reading state must not shorten the ticker's CPU window.
  const peek = entry.state.pid ? peekProcess(entry.state.pid) : null;
  const cgroup = entry.state.pid && process.platform === "linux" ? readUsage(serverId) : null;
  return {
    ts: Date.now(),
    // A stopped server has no CPU usage; keeping the last sample would show a dead process at 99%.
    cpuPercent: entry.state.pid ? Number(entry.lastCpu.toFixed(2)) : 0,
    cpuSource: peek ? peek.source : "stopped",
    memBytes: entry.state.pid ? resolveMemoryUsage(cgroup?.memoryBytes, peek?.rssBytes).bytes : 0,
    memCacheBytes: entry.state.pid && resolveMemoryUsage(cgroup?.memoryBytes, peek?.rssBytes).cgroupTrusted
      ? (cgroup?.memoryCacheBytes ?? 0)
      : 0,
    diskBytes: entry.diskBytes || directorySizeSync(serverDirFor(server.uuid)),
    players: entry.state.players.size,
    netRxBytes: 0,
    netTxBytes: 0,
    uptimeSeconds: uptimeSeconds(serverId),
    tps: null,
  };
}

export function runtimeState(serverId: number): RuntimeState {
  const entry = ensureEntry(serverId);
  const server = queryOne<{ status: string }>("SELECT status FROM servers WHERE id = ?", [serverId]);
  if (server && !entry.process) {
    // Keep the database as the source of truth for non-running servers.
    const valid: ServerStatus[] = ["offline", "crashed", "error", "installing", "stopping"];
    if (valid.includes(server.status as ServerStatus) && entry.state.status !== server.status) {
      entry.state.status = server.status as ServerStatus;
    }
  }
  return entry.state;
}

export function isRunning(serverId: number): boolean {
  return Boolean(managed.get(serverId)?.process);
}

/* ------------------------------------------------------------------ */
/* Orphan reconciliation                                               */
/* ------------------------------------------------------------------ */

/**
 * Adopts (or buries) JVMs that run a server directory without being in the process table.
 *
 * Without this, a panel restart left the UI showing whatever status was persisted last — typically
 * `error` from a failed reinstall — while the orphaned server kept running and eating CPU, so the
 * page claimed "Installation failed" next to live metrics. Adopted processes are reported as
 * `recovering` with an explicit explanation, and can be force-killed (no stdin pipe exists).
 */
/**
 * Containers that survived a panel restart.
 *
 * A container is not a process the panel can re-adopt by scanning `/proc`: the JVM inside it belongs to
 * containerd, and the `docker run` CLI that used to own the console is gone with the panel. The daemon
 * still knows about it, so the state is read from `docker inspect` and the console is taken back with
 * `docker attach` — the same "recovering" state a standalone server gets when its JVM outlives the panel.
 */
export function reconcileContainers(): { running: number; cleared: number } {
  let running = 0;
  let cleared = 0;
  const rows = query<{ id: number; uuid: string; name: string; runtime: string | null; status: string }>(
    "SELECT id, uuid, name, runtime, status FROM servers WHERE runtime = 'docker'",
  );
  for (const row of rows) {
    const container = containerNameFor(row.uuid);
    const state = inspectContainer(container);
    const entry = ensureEntry(row.id);
    if (entry.process) continue;                       // already tracked by this panel
    if (state.running) {
      running += 1;
      // Our stdin pipe died with the old CLI, so this console is read-only until a restart.
      entry.state.foreign = false;
      entry.state.relayed = false;
      entry.state.pid = state.pid;
      entry.state.pidMark = state.pid ? processStartMark(state.pid) : null;
      entry.state.startedAt = state.startedAt ? Date.parse(state.startedAt) : Date.now();
      entry.state.ready = true;
      setStatus(row.id, "recovering");
      systemLine(
        row.id,
        `Container ${container} is still running from a previous panel session. The console it was started with is gone, `
        + "so output cannot be followed until this server is restarted from the panel.",
      );
      recordActivity({
        type: "server.container_adopted", serverId: row.id, target: row.name,
        metadata: { container, pid: state.pid },
      });
    } else if (state.exists) {
      // Exited and left behind: remove it so the next start can reuse the name.
      const removed = removeContainer(container);
      if (removed.ok) cleared += 1;
      if (entry.state.status !== "installing") {
        entry.state.pid = null;
        if (["starting", "online", "recovering"].includes(entry.state.status)) {
          setStatus(row.id, "offline");
          systemLine(row.id, `Removed the leftover container ${container} (it was not running).`);
        }
      }
    } else if (["starting", "online", "recovering"].includes(row.status)) {
      // The row claims to be up but no container exists: say so instead of showing a live badge.
      setStatus(row.id, "offline");
      systemLine(row.id, `No container named ${container} exists for this server — it is not running.`);
    }
  }
  return { running, cleared };
}

export function reconcileForeignProcesses(): { adopted: number; released: number } {
  let adopted = 0;
  let released = 0;
  const rows = query<{ id: number; uuid: string; name: string }>("SELECT id, uuid, name FROM servers");
  const seen = new Set<number>();
  for (const row of rows) {
    seen.add(row.id);
    const entry = managed.get(row.id);
    if (entry?.process) continue;                       // tracked, nothing to do
    if (entry?.state.status === "installing") continue; // installer owns the directory

    if (entry?.state.foreign && entry.state.pid) {
      const identity = checkProcessIdentity(entry.state.pid, entry.state.pidMark);
      if (identity === "dead" || identity === "mismatch") {
        entry.state.pid = null;
        entry.state.startedAt = null;
        entry.state.foreign = false;
        systemLine(
          row.id,
          identity === "dead"
            ? "The adopted Java process has exited."
            : "The adopted Java process was replaced by an unrelated process (recycled pid) — releasing it.",
        );
        setStatus(row.id, "offline");
        released += 1;
      }
      continue;
    }

    const found = findJavaProcessForDirectory(serverDirFor(row.uuid));
    if (!found) continue;
    const target = ensureEntry(row.id);
    target.state.pid = found.pid;
    // Remember *which* process this pid was, so a recycled pid is never signalled later.
    target.state.pidMark = processStartMark(found.pid);
    target.state.startedAt = found.startedAt;
    target.state.foreign = true;
    target.state.ready = false;
    setStatus(row.id, "recovering");
    systemLine(
      row.id,
      `Adopted an existing Java process (pid ${found.pid}) that is running this server's directory but was not started by RSLMC. `
      + "Its console output cannot be captured; use Force kill and then Start to hand control back to the panel.",
    );
    recordActivity({ type: "server.orphan_adopted", serverId: row.id, target: row.name, metadata: { pid: found.pid } });
    adopted += 1;
  }
  // Forget entries for servers that no longer exist.
  for (const key of [...managed.keys()]) if (!seen.has(key)) managed.delete(key);
  invalidateForeignProcessCache();
  return { adopted, released };
}

/* ------------------------------------------------------------------ */
/* Installation                                                        */
/* ------------------------------------------------------------------ */

export interface CreateServerOptions {
  uuid: string;
  software: string;
  mcVersion: string;
  memoryMb: number;
  cpuPercent: number;
  directory: string;
  javaMajor: number;
  serverId: number;
  onProgress?: (stage: string, received: number, total: number) => void;
}

export async function installServer(opts: CreateServerOptions): Promise<{ jarFile: string; version: string; build: string | null; sha256: string | null; source: string; javaMajor: number }> {
  /*
   * Python/Node: "install" means the interpreter plus a starter entry file. No Java runtime is touched
   * — installing a JDK for a Node bot would be a 200 MB download nobody asked for.
   */
  if (isAppSoftware(opts.software)) {
    const family = opts.software as AppFamily;
    const server = queryOne<{ entry_file: string | null }>("SELECT entry_file FROM servers WHERE id = ?", [opts.serverId]);
    const entryFile = normaliseEntryFile(server?.entry_file ?? "", family);
    await ensureInterpreter(family, opts.mcVersion, (stage, received, total) => opts.onProgress?.(stage, received, total));
    await installAppScaffold(family, opts.mcVersion, opts.directory);
    return {
      jarFile: entryFile, version: opts.mcVersion, build: null, sha256: null,
      source: APP_FAMILIES[family].source, javaMajor: 0,
    };
  }
  const runtime = await ensureRuntime(opts.javaMajor);
  const executable = resolveExecutable(runtime);
  if (!executable) throw new ApiException(500, "java_missing", "Java runtime could not be installed");
  const result = await installServerSoftware({
    software: opts.software as any,
    version: opts.mcVersion,
    directory: opts.directory,
    javaExecutable: executable,
    serverId: opts.serverId,
    onProgress: opts.onProgress,
  });
  insert(
    `INSERT INTO installed_software (server_id, kind, name, version, build, source, sha256, file_name)
     VALUES (?, 'server', ?, ?, ?, ?, ?, ?)`,
    [opts.serverId, opts.software, result.version, result.build, result.source, result.sha256, result.jarFile],
  );
  return {
    jarFile: result.jarFile, version: result.version, build: result.build,
    sha256: result.sha256, source: result.source, javaMajor: result.javaMinimum,
  };
}

/** Set while the panel itself is going down: exits are not crashes in that case. */
let shuttingDown = false;

/**
 * Stops every managed server. The panel asks each server to `stop` first and only escalates to
 * a kernel kill after the grace period, so a panel restart does not look like a crash in the
 * audit log or spam crash notifications.
 */
/**
 * Reconnects to servers that are still running under their relay from a *previous* panel process.
 *
 * This is the other half of "Restart RSLMC does not stop a single server": the old panel detaches,
 * the new panel calls this during boot, and every server is back in the process table with its live
 * console, its pid and its metrics — never having been stopped.
 */
export async function adoptRelays(): Promise<{ adopted: number; failed: number }> {
  let adopted = 0;
  let failed = 0;
  const rows = query<{ id: number; uuid: string; name: string }>("SELECT id, uuid, name FROM servers");
  for (const row of rows) {
    const existing = managed.get(row.id);
    if (existing?.process) continue;
    if (existing?.state.status === "installing") continue;
    const state = readRelayState(row.id);
    if (!state) continue;
    if (!isRelayAlive(state)) {
      cleanRelayFiles(row.id);
      continue;
    }
    const connection = await attachRelay(row.id, row.uuid, {
      onLine: (line) => pushLine(row.id, {
        ts: line.ts,
        stream: line.stream === "system" ? "stdout" : line.stream,
        text: line.text,
      }),
      onExit: (code, signal) => handleExit(row.id, code, signal),
      onNotice: (message) => systemLine(row.id, `Relay: ${message}`),
    });
    if (!connection) {
      failed += 1;
      continue;
    }
    const entry = ensureEntry(row.id);
    entry.process = connection;
    entry.relay = connection;
    entry.stoppingRequested = false;
    entry.restarting = false;
    entry.state.relayed = true;
    entry.state.foreign = false;
    entry.state.pid = connection.pid;
    entry.state.pidMark = connection.pid ? processStartMark(connection.pid) : null;
    entry.state.startedAt = state.startedAt ?? Date.now();
    entry.state.exitCode = null;
    entry.state.ready = true;
    entry.state.lastError = null;
    setStatus(row.id, "online");
    startMetrics(row.id, entry);
    systemLine(
      row.id,
      `Console reconnected (pid ${connection.pid ?? "?"}). This server kept running while RSLMC restarted, and the panel took its console back.`,
    );
    recordActivity({
      type: "server.relay_adopted", serverId: row.id, target: row.name,
      metadata: { pid: connection.pid, relay: connection.state.relayPid },
    });
    adopted += 1;
  }
  return { adopted, failed };
}

/**
 * Runs before the panel process exits for a restart. The opposite of `shutdownAll()`: servers are
 * left running, every relay connection is closed cleanly (the relay keeps the JVM alive), and no
 * server is marked offline. Console history is already on disk, so nothing is lost.
 */
export function handOffForPanelRestart(): { serversKept: number; relayed: number } {
  let serversKept = 0;
  let relayed = 0;
  for (const [, entry] of managed) {
    if (!entry.process) continue;
    serversKept += 1;
    if (entry.relay) relayed += 1;
    if (entry.flushTimer) { clearTimeout(entry.flushTimer); entry.flushTimer = undefined; }
    const pending = entry.pendingLines.splice(0, entry.pendingLines.length);
    if (pending.length > 0) bus.publish(serverTopic(entry.state.serverId), { type: "console", serverId: entry.state.serverId, lines: pending });
    stopMetrics(entry.state.serverId);
    try { entry.relay?.disconnect(); } catch { /* ignore */ }
    entry.relay = null;
    entry.process = null; // the next panel process re-attaches; we must not report a process we no longer hold
  }
  return { serversKept, relayed };
}

/** How many servers are currently running (used by the restart dialog and the boot report). */
export function runningServerCount(): number {
  return [...managed.values()].filter((entry) => Boolean(entry.process)).length;
}

export function shutdownAll(): void {
  shuttingDown = true;
  for (const [serverId, entry] of managed) {
    entry.stoppingRequested = true;
    try {
      if (entry.process) {
        const server = getServerRow(serverId);
        setStatus(serverId, "stopping");
        systemLine(serverId, isAppSoftware(server.software)
          ? "Panel shutdown requested — sending SIGTERM to the app process."
          : "Panel shutdown requested — sending stop.");
        void requestGracefulStop(serverId, entry, server);
        setTimeout(() => killCgroup(serverId), 8000);
      }
    } catch { /* ignore */ }
    stopMetrics(serverId);
    if (entry.flushTimer) clearTimeout(entry.flushTimer);
    if (entry.stopTimer) clearTimeout(entry.stopTimer);
  }
}

/** Waits (bounded) until every managed server has left the running state. */
export async function waitForIdle(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const busy = [...managed.values()].some((entry) =>
      entry.process !== null || ["online", "starting", "stopping", "restarting", "recovering"].includes(entry.state.status));
    if (!busy) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export function listManaged(): { serverId: number; status: ServerStatus; pid: number | null }[] {
  return [...managed.entries()].map(([serverId, entry]) => ({
    serverId, status: entry.state.status, pid: entry.state.pid,
  }));
}
