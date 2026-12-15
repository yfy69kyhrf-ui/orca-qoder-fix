import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { PATCH_RULES, TARGET_FILES, sha256Hex } from "../src/patches.mjs";
import { findLatestBackup, resolveBundledNodePath, resolveOrcadDir } from "../src/orcad-locator.mjs";

const execFileAsync = promisify(execFile);
const CLI_BIN = path.resolve(import.meta.dirname, "../bin/orca-qoder-fix.mjs");

const RUNTIME_STATE_SKIP = new Set([
  ".orcad-compile-cache",
  ".orcad-pid",
  ".orcad-pid-machine",
  ".orcad-readiness",
  ".orcad-startup-qualified",
  "orcad.log",
  "orcad.log.1",
]);

async function runCli(args, envExtra = {}) {
  const { stdout } = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
    env: { ...process.env, ...envExtra },
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout };
}

async function stageFullOrcadDir(liveDir, tmpOrcad, backup) {
  await fs.mkdir(path.join(tmpOrcad, "out/cli"), { recursive: true });
  const targetTopLevels = new Set(TARGET_FILES.map((f) => f.split("/")[0]));

  // Symlink every non-target entry from liveDir so cad(e) & native workers work identically to live
  for (const entry of await fs.readdir(liveDir)) {
    if (RUNTIME_STATE_SKIP.has(entry) || targetTopLevels.has(entry)) continue;
    await fs.symlink(path.join(liveDir, entry), path.join(tmpOrcad, entry));
  }
  // Inside out/, symlink siblings of out/cli (e.g. out/package.json, out/mobile-web)
  for (const entry of await fs.readdir(path.join(liveDir, "out"))) {
    if (entry === "cli") continue;
    await fs.symlink(path.join(liveDir, "out", entry), path.join(tmpOrcad, "out", entry));
  }
  for (const entry of await fs.readdir(path.join(liveDir, "out/cli"))) {
    if (entry === "index.js") continue;
    await fs.symlink(path.join(liveDir, "out/cli", entry), path.join(tmpOrcad, "out/cli", entry));
  }

  // Copy the 5 target files (prefer clean unpatched originals from backup if present)
  const originals = new Map();
  for (const rel of TARGET_FILES) {
    const backupCandidate = backup ? path.join(backup.backupDir, rel) : null;
    const useBackup = backupCandidate && (await fs.stat(backupCandidate).then(() => true, () => false));
    const src = useBackup ? backupCandidate : path.join(liveDir, rel);
    const dst = path.join(tmpOrcad, rel);
    const buf = await fs.readFile(src);
    originals.set(rel, buf);
    await fs.writeFile(dst, buf);
  }
  return originals;
}

async function bootIsolatedOrcad(runtimeExec, tmpOrcad, tmpRoot) {
  const isoHome = path.join(tmpRoot, "iso-home");
  const isoUserData = path.join(tmpRoot, "iso-userdata");
  const isoRuntime = path.join(tmpRoot, "iso-xdg-runtime");
  await fs.mkdir(isoHome, { recursive: true });
  await fs.mkdir(isoUserData, { recursive: true });
  await fs.mkdir(isoRuntime, { recursive: true, mode: 0o700 });

  const child = spawn(
    runtimeExec,
    [path.join(tmpOrcad, "orcad.js"), "--port", "0", "--bind", "127.0.0.1", "--no-pairing", "--json"],
    {
      env: {
        ...process.env,
        HOME: isoHome,
        ORCA_USER_DATA: isoUserData,
        XDG_RUNTIME_DIR: isoRuntime,
        ORCA_ORCAD_MANAGED_ACTIVATION_ROOT: path.dirname(tmpOrcad),
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  let stdoutBuf = "";
  let stderrBuf = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  try {
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for orca_server_ready.\nstdout=${stdoutBuf}\nstderr=${stderrBuf}`));
      }, 30000);

      const onData = (chunk) => {
        stdoutBuf += chunk;
        for (const line of stdoutBuf.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed.type === "orca_server_ready") {
              clearTimeout(timer);
              resolve(parsed);
              return;
            }
          } catch {
            // partial line
          }
        }
      };

      child.stdout.on("data", onData);
      child.stderr.on("data", (d) => {
        stderrBuf += d;
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`orcad exited early (code=${code}, signal=${signal}).\nstdout=${stdoutBuf}\nstderr=${stderrBuf}`));
      });
    });

    return ready;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 10000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }
}

test("CLI apply -> verify -> bundled preflight -> full isolated orcad boot -> restore round-trip", async (t) => {
  const resolved = await resolveOrcadDir(process.env.ORCAD_TEST_DIR || null).catch(() => null);
  const liveOrcadDir = resolved?.orcadDir ?? null;
  if (!liveOrcadDir) {
    t.skip("No active local orcad directory found (set ORCAD_TEST_DIR to run integration test)");
    return;
  }

  const backup = await findLatestBackup(liveOrcadDir, null).catch(() => null);
  const versionName = path.basename(liveOrcadDir);

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orca-qoder-fix-test-"));
  const tmpRemote = path.join(tmpRoot, "orca-remote");
  const tmpOrcad = path.join(tmpRemote, versionName);

  try {
    const originals = await stageFullOrcadDir(liveOrcadDir, tmpOrcad, backup);
    const liveRuntimes = path.join(path.dirname(liveOrcadDir), "runtimes");
    if (await fs.stat(liveRuntimes).then(() => true, () => false)) {
      await fs.symlink(liveRuntimes, path.join(tmpRemote, "runtimes"));
    }

    const env = { ORCA_REMOTE_DIR: tmpRemote, ORCA_HOME_DIR: path.join(tmpRoot, "orca-home") };
    const expectedVersion = (await fs.readFile(path.join(tmpOrcad, ".version"), "utf8")).trim();

    // 1. status before apply
    const st1 = JSON.parse((await runCli(["status", "--orcad-dir", tmpOrcad, "--json"], env)).stdout);
    assert.equal(st1.counts.total, PATCH_RULES.length);
    assert.equal(st1.counts.unsupported, 0);
    assert.equal(st1.counts.unpatched, PATCH_RULES.length);

    // 2. apply (includes real --orcad-startup-preflight under bundled node)
    const ap1 = JSON.parse((await runCli(["apply", "--orcad-dir", tmpOrcad, "--json"], env)).stdout);
    assert.equal(ap1.ok, true);
    assert.equal(ap1.appliedRules.length, PATCH_RULES.length);
    assert.equal(ap1.changedFiles.length, 5);
    assert.equal(ap1.launcherHashUpdated, true);
    assert.equal(ap1.startupPreflight?.ok, true);
    assert.equal(ap1.startupPreflight?.usedBundledRuntime, true);
    assert.equal(ap1.startupPreflight?.actualArtifactVersion, expectedVersion);
    assert.ok(ap1.backupDir);

    // 3. verify (syntax + all patched + launcher hash + startup preflight)
    const ver = JSON.parse((await runCli(["verify", "--orcad-dir", tmpOrcad, "--json"], env)).stdout);
    assert.equal(ver.ok, true);
    assert.equal(ver.allPatched, true);
    assert.equal(ver.allSyntaxOk, true);
    assert.equal(ver.launcherHashMatches, true);
    assert.equal(ver.startupPreflight?.ok, true);
    assert.equal(ver.startupPreflight?.actualArtifactVersion, expectedVersion);

    // 3b. Direct bundled-runtime --version & --orcad-profile-state-preflight checks
    const bundledNode = await resolveBundledNodePath(tmpOrcad);
    assert.ok(bundledNode, "Expected bundled Node runtime to be resolved");
    const verOut = await execFileAsync(bundledNode, [path.join(tmpOrcad, "orcad.js"), "--version"]);
    assert.equal(verOut.stdout.trim(), expectedVersion);

    const profileNonce = crypto.randomUUID();
    const profOut = await execFileAsync(
      bundledNode,
      [path.join(tmpOrcad, "orcad.js"), "--orcad-profile-state-preflight", profileNonce],
      { env: { ...process.env, ORCA_BACKGROUND_LAUNCH: "1" }, timeout: 30000 }
    );
    const profJson = JSON.parse(profOut.stdout.trim());
    assert.equal(profJson.type, "orca_profile_state_ready");
    assert.equal(profJson.nonce, profileNonce);
    assert.equal(profJson.artifactVersion, expectedVersion);

    // 3c. FULL isolated orcad.js boot test (runs Frb -> h0I -> vhs -> Ulo -> hrb -> nad -> terminalDaemon -> Grb)
    const ready = await bootIsolatedOrcad(bundledNode, tmpOrcad, tmpRoot);
    const expectedPatchedBuildHash = sha256Hex(await fs.readFile(path.join(tmpOrcad, "orcad.js"), "utf8")).slice(0, 16);
    assert.equal(ready.type, "orca_server_ready");
    assert.equal(ready.health?.buildVersion, expectedVersion);
    assert.equal(ready.health?.buildHash, expectedPatchedBuildHash);
    assert.equal(ready.health?.terminalDaemon?.state, "live");
    assert.equal(ready.health?.terminalDaemon?.selfTest?.ok, true);
    assert.equal(ready.health?.terminalDaemon?.selfTest?.coverage, "pty-spawn");
    assert.ok(ready.boundEndpoint?.startsWith("ws://127.0.0.1:"));

    // Also make sure the isolated terminal daemon is cleaned up if still alive
    if (ready.health?.terminalDaemon?.pid) {
      try {
        process.kill(ready.health.terminalDaemon.pid, "SIGTERM");
      } catch {
        // already exited
      }
    }

    // 4. idempotent re-apply
    const ap2 = JSON.parse((await runCli(["apply", "--orcad-dir", tmpOrcad, "--json"], env)).stdout);
    assert.equal(ap2.ok, true);
    assert.equal(ap2.appliedRules.length, 0);
    assert.equal(ap2.changedFiles.length, 0);
    assert.equal(ap2.skippedRules.length, PATCH_RULES.length);

    // 5. restore
    const rst = JSON.parse((await runCli(["restore", "--orcad-dir", tmpOrcad, "--json"], env)).stdout);
    assert.equal(rst.ok, true);
    assert.equal(rst.restoredFiles.length, 5);

    for (const rel of TARGET_FILES) {
      const currentBuf = await fs.readFile(path.join(tmpOrcad, rel));
      assert.equal(Buffer.compare(currentBuf, originals.get(rel)), 0, `Restored ${rel} must match original byte-for-byte`);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
