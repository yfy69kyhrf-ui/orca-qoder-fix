import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function getOrcaRemoteDir() {
  return process.env.ORCA_REMOTE_DIR?.trim() || path.join(os.homedir(), ".orca-remote");
}

export function getOrcaHomeDir() {
  return process.env.ORCA_HOME_DIR?.trim() || path.join(os.homedir(), ".orca");
}

export function getBackupRootDir() {
  return path.join(getOrcaRemoteDir(), ".orca-qoder-fix-backups");
}

export async function resolveOrcadDir(explicitDir) {
  if (explicitDir) {
    const resolved = path.resolve(explicitDir);
    await assertOrcadDir(resolved);
    return { orcadDir: resolved, version: path.basename(resolved), source: "flag" };
  }

  const remoteDir = getOrcaRemoteDir();
  const activeJsonPath = path.join(remoteDir, "orcad-active.json");
  try {
    const raw = await fs.readFile(activeJsonPath, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.active === "string" && parsed.active.trim()) {
      const version = parsed.active.trim();
      const candidate = path.join(remoteDir, `orcad-${version}`);
      await assertOrcadDir(candidate);
      return { orcadDir: candidate, version, source: "orcad-active.json" };
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw new Error(`Failed to read ${activeJsonPath}: ${err.message}`);
    }
  }

  const entries = await fs.readdir(remoteDir, { withFileTypes: true }).catch(() => []);
  const candidates = entries
    .filter((e) => e.isDirectory() && e.name.startsWith("orcad-0."))
    .map((e) => e.name)
    .sort()
    .reverse();

  for (const dirName of candidates) {
    const candidate = path.join(remoteDir, dirName);
    try {
      await assertOrcadDir(candidate);
      return { orcadDir: candidate, version: dirName.replace(/^orcad-/, ""), source: "scan" };
    } catch {
      // try next candidate
    }
  }

  throw new Error(`Could not locate active orcad directory under ${remoteDir}. Pass --orcad-dir <path>.`);
}

async function assertOrcadDir(dir) {
  const serverJs = path.join(dir, "orcad-server.js");
  const scannerJs = path.join(dir, "session-scanner-service-entry.js");
  for (const p of [serverJs, scannerJs]) {
    const st = await fs.stat(p).catch(() => null);
    if (!st || !st.isFile()) {
      throw new Error(`Invalid orcad directory (missing ${path.basename(p)}): ${dir}`);
    }
  }
}

export async function syntaxCheckJs(filePath) {
  await execFileAsync(process.execPath, ["--check", filePath], { timeout: 30000 });
}

export async function createBackup(orcadDir, version, relFiles) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(getBackupRootDir(), `${version}__${stamp}`);
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });

  const backedUp = [];
  for (const rel of relFiles) {
    const src = path.join(orcadDir, rel);
    const dst = path.join(backupDir, rel);
    await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
    await fs.copyFile(src, dst);
    const st = await fs.stat(src);
    backedUp.push({ file: rel, mode: st.mode & 0o777, size: st.size });
  }

  const manifest = {
    createdAt: new Date().toISOString(),
    orcadDir,
    version,
    files: backedUp,
  };
  await fs.writeFile(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return backupDir;
}

export async function findLatestBackup(orcadDir, explicitBackupDir) {
  if (explicitBackupDir) {
    const resolved = path.resolve(explicitBackupDir);
    const manifestRaw = await fs.readFile(path.join(resolved, "manifest.json"), "utf8");
    return { backupDir: resolved, manifest: JSON.parse(manifestRaw) };
  }

  const root = getBackupRootDir();
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();

  for (const name of dirs) {
    const candidate = path.join(root, name);
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(candidate, "manifest.json"), "utf8"));
      if (path.resolve(manifest.orcadDir) === path.resolve(orcadDir)) {
        return { backupDir: candidate, manifest };
      }
    } catch {
      // ignore invalid backup dir
    }
  }
  return null;
}

export async function clearOrcadCompileCache(orcadDir) {
  const cacheDir = path.join(orcadDir, ".orcad-compile-cache");
  const st = await fs.stat(cacheDir).catch(() => null);
  if (!st) return false;
  await fs.rm(cacheDir, { recursive: true, force: true });
  return true;
}

export async function clearOrcadStartupQualified(orcadDir) {
  const qualPath = path.join(orcadDir, ".orcad-startup-qualified");
  const st = await fs.stat(qualPath).catch(() => null);
  if (!st) return false;
  await fs.rm(qualPath, { force: true });
  return true;
}

export async function resolveBundledNodePath(orcadDir) {
  const runtimeNodeFile = path.join(orcadDir, ".runtime-node");
  const sha = await fs
    .readFile(runtimeNodeFile, "utf8")
    .then((s) => s.trim())
    .catch(() => "");
  if (!/^[a-f0-9]{64}$/i.test(sha)) return null;
  const exeName = process.platform === "win32" ? "node.exe" : "node";
  const subDir = process.platform === "win32" ? [] : ["bin"];
  const candidate = path.join(path.dirname(orcadDir), "runtimes", `node-${sha}`, ...subDir, exeName);
  const exists = await fs.stat(candidate).then((s) => s.isFile(), () => false);
  return exists ? candidate : null;
}

export async function runStartupPreflightCheck(orcadDir) {
  const expectedVersion = await fs
    .readFile(path.join(orcadDir, ".version"), "utf8")
    .then((s) => s.trim())
    .catch(() => null);
  const bundledNode = await resolveBundledNodePath(orcadDir);
  const runtimeExec = bundledNode || process.execPath;
  const launcherPath = path.join(orcadDir, "orcad.js");
  const nonce = crypto.randomUUID();

  try {
    const { stdout, stderr } = await execFileAsync(
      runtimeExec,
      [launcherPath, "--orcad-startup-preflight", nonce],
      {
        env: { ...process.env, ORCA_BACKGROUND_LAUNCH: "1" },
        timeout: 30000,
        maxBuffer: 1024 * 1024,
      }
    );
    const trimmed = stdout.trim();
    const parsed = JSON.parse(trimmed);
    const nonceMatches = parsed?.nonce === nonce;
    const versionMatches = !expectedVersion || parsed?.artifactVersion === expectedVersion;
    const typeMatches = parsed?.type === "orca_profile_state_ready";
    const ok = typeMatches && nonceMatches && versionMatches;
    return {
      ok,
      runtimeExec,
      usedBundledRuntime: Boolean(bundledNode),
      expectedVersion,
      actualArtifactVersion: parsed?.artifactVersion ?? null,
      runtime: parsed?.runtime ?? null,
      runtimeVersion: parsed?.runtimeVersion ?? null,
      sqliteVersion: parsed?.sqliteVersion ?? null,
      error: ok
        ? null
        : !typeMatches
          ? `Unexpected preflight payload type: ${parsed?.type}`
          : !nonceMatches
            ? "Preflight nonce mismatch"
            : `Artifact version mismatch: expected ${expectedVersion}, got ${parsed?.artifactVersion}`,
      stderr: stderr.trim() || null,
    };
  } catch (err) {
    return {
      ok: false,
      runtimeExec,
      usedBundledRuntime: Boolean(bundledNode),
      expectedVersion,
      actualArtifactVersion: null,
      runtime: null,
      runtimeVersion: null,
      sqliteVersion: null,
      error: err?.stderr?.trim() || err?.message || String(err),
      stderr: err?.stderr?.trim() || null,
    };
  }
}

export async function clearQoderCnModelCatalogCache() {
  const dbPath = path.join(getOrcaHomeDir(), "agent-model-catalog.db");
  const st = await fs.stat(dbPath).catch(() => null);
  if (!st) return { cleared: 0, dbPath, existed: false };

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    const stmt = db.prepare("DELETE FROM rows WHERE key LIKE ?");
    const info = stmt.run("qoder-cn\0%");
    return { cleared: Number(info?.changes ?? 0), dbPath, existed: true };
  } finally {
    db.close();
  }
}

export async function probeQoderCnAcp() {
  const { spawn } = await import("node:child_process");
  const tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "orca-qoder-fix-probe-"));
  const proc = spawn("qoderclicn", ["--acp"], {
    cwd: tmpCwd,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderrBuf = "";
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stdout.on("data", (d) => { stdoutBuf += d; });
  proc.stderr.on("data", (d) => { stderrBuf += d; });

  const send = (obj) => proc.stdin.write(`${JSON.stringify(obj)}\n`);
  const waitForId = (id, timeoutMs = 10000) =>
    new Promise((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        for (const line of stdoutBuf.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed.id === id) return resolve(parsed);
          } catch {
            // ignore non-json
          }
        }
        if (Date.now() - start > timeoutMs) {
          return reject(new Error(`Timeout waiting for ACP response id=${id}; stderr=${stderrBuf.trim()}`));
        }
        setTimeout(check, 50);
      };
      check();
    });

  let sessionId = null;
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    const init = await waitForId(1);
    const canDelete = Boolean(init?.result?.agentCapabilities?.sessionCapabilities?.delete);
    const canList = Boolean(init?.result?.agentCapabilities?.sessionCapabilities?.list);

    send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tmpCwd, mcpServers: [] } });
    const created = await waitForId(2);
    sessionId = created?.result?.sessionId ?? null;
    const models = created?.result?.models?.availableModels ?? [];
    const configOptions = created?.result?.configOptions ?? [];
    const effortOpt = configOptions.find((o) => o.id === "reasoning_effort" || o.category === "thought_level") ?? null;

    if (sessionId && canDelete) {
      send({ jsonrpc: "2.0", id: 3, method: "session/delete", params: { sessionId } });
      await waitForId(3).catch(() => null);
    }

    return {
      ok: true,
      agentInfo: init?.result?.agentInfo ?? null,
      canDelete,
      canList,
      modelCount: models.length,
      hasEffortConfigOption: Boolean(effortOpt),
      effortOptionSample: effortOpt,
    };
  } finally {
    proc.kill("SIGTERM");
    await fs.rm(tmpCwd, { recursive: true, force: true }).catch(() => {});
    const probeSlug = path.basename(tmpCwd);
    const qoderProjectsDir = path.join(
      process.env.QODERCN_CONFIG_DIR?.trim() || path.join(os.homedir(), ".qoder-cn"),
      "projects"
    );
    const entries = await fs.readdir(qoderProjectsDir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.isDirectory() && ent.name.endsWith(probeSlug)) {
        const dirPath = path.join(qoderProjectsDir, ent.name);
        const inner = await fs.readdir(dirPath).catch(() => []);
        if (inner.length === 0) {
          await fs.rm(dirPath, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }
}

export async function findRunningOrcadProcesses(orcadDir) {
  if (process.platform === "win32") return [];
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,lstart=,args="], { timeout: 5000 });
    const resolved = path.resolve(orcadDir);
    const serverMtimeMs = await fs
      .stat(path.join(resolved, "orcad-server.js"))
      .then((s) => s.mtimeMs)
      .catch(() => 0);
    const scannerMtimeMs = await fs
      .stat(path.join(resolved, "session-scanner-service-entry.js"))
      .then((s) => s.mtimeMs)
      .catch(() => 0);

    const results = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.includes(resolved)) continue;
      // ps lstart format: "Tue Dec 15 13:59:36 2026"
      const m = /^(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const startedAt = m[2];
      const cmd = m[3];
      let role = null;
      let fileMtimeMs = serverMtimeMs;
      if (cmd.includes("orcad.js")) role = "orcad";
      else if (cmd.includes("session-scanner-service-entry.js")) {
        role = "session-scanner";
        fileMtimeMs = scannerMtimeMs;
      } else if (cmd.includes("daemon-entry.js")) role = "daemon";
      if (!role) continue;
      const startedMs = Date.parse(startedAt);
      const stale = Number.isFinite(startedMs) && fileMtimeMs > startedMs;
      results.push({ pid, role, startedAt, stale });
    }
    return results;
  } catch {
    return [];
  }
}

export async function restartOrcadProcesses(orcadDir, { includeOrcad = true } = {}) {
  const procs = await findRunningOrcadProcesses(orcadDir);
  const targets = procs.filter((p) => p.role === "session-scanner" || (includeOrcad && p.role === "orcad"));
  const signaled = [];
  for (const p of targets) {
    try {
      process.kill(p.pid, "SIGTERM");
      signaled.push({ ...p, signal: "SIGTERM", sent: true });
    } catch (err) {
      signaled.push({ ...p, signal: "SIGTERM", sent: false, error: err.message });
    }
  }
  return signaled;
}
