import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  PATCH_RULES,
  TARGET_FILES,
  extractLauncherServerHash,
  sha256Hex,
  updateLauncherServerHash,
} from "./patches.mjs";
import {
  clearOrcadCompileCache,
  clearOrcadStartupQualified,
  clearQoderCnModelCatalogCache,
  createBackup,
  findLatestBackup,
  findRunningOrcadProcesses,
  probeQoderCnAcp,
  resolveOrcadDir,
  restartOrcadProcesses,
  runStartupPreflightCheck,
  syntaxCheckJs,
} from "./orcad-locator.mjs";

const VERSION = "1.0.0";

function printHelp() {
  console.log(`orca-qoder-fix v${VERSION}
Patch Orca (orcad) for full qoder-cn (qoderclicn) workspace session history & reasoning effort support.

Usage:
  orca-qoder-fix <command> [options]

Commands:
  status                 Inspect patch status of all rules in the active orcad installation
  apply                  Apply patches (creates backup, checks syntax, clears stale model cache)
  restore                Restore original files from the latest (or specified) backup
  verify                 Run syntax checks & patch integrity checks (optionally probe qoderclicn --acp)
  restart                Send SIGTERM to running session-scanner & orcad so Orca reloads patched code

Options:
  --orcad-dir <path>     Target a specific orcad directory (defaults to ~/.orca-remote/orcad-active.json)
  --backup <path>        (restore) Restore from a specific backup directory
  --dry-run              (apply/restore) Preview changes without writing any files
  --no-backup            (apply) Skip creating a backup before patching
  --clear-model-cache    (apply) Clear stale qoder-cn rows from ~/.orca/agent-model-catalog.db (default)
  --keep-model-cache     (apply) Keep existing qoder-cn rows in ~/.orca/agent-model-catalog.db
  --keep-compile-cache   (apply/restore) Do not clear .orcad-compile-cache
  --restart              (apply/restore) Restart session-scanner & orcad after writing (interrupts active chats!)
  --scanner-only         (restart) Only restart session-scanner-service-entry.js, leave orcad.js running
  --skip-preflight       (apply/verify/restart) Skip running orcad.js --orcad-startup-preflight check
  --probe-acp            (verify) Spawn qoderclicn --acp to verify session/delete & reasoning_effort
  --json                 Output machine-readable JSON
  -h, --help             Show this help message
  -v, --version          Show version
`);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let command = null;
  const opts = {
    orcadDir: null,
    backupDir: null,
    dryRun: false,
    noBackup: false,
    clearModelCache: true,
    keepCompileCache: false,
    restart: false,
    scannerOnly: false,
    skipPreflight: false,
    probeAcp: false,
    json: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "-v" || a === "--version") {
      opts.version = true;
    } else if (a === "--orcad-dir") {
      opts.orcadDir = args[++i];
      if (!opts.orcadDir) throw new Error("--orcad-dir requires a path");
    } else if (a === "--backup") {
      opts.backupDir = args[++i];
      if (!opts.backupDir) throw new Error("--backup requires a path");
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else if (a === "--no-backup") {
      opts.noBackup = true;
    } else if (a === "--clear-model-cache") {
      opts.clearModelCache = true;
    } else if (a === "--keep-model-cache") {
      opts.clearModelCache = false;
    } else if (a === "--keep-compile-cache") {
      opts.keepCompileCache = true;
    } else if (a === "--restart") {
      opts.restart = true;
    } else if (a === "--scanner-only") {
      opts.scannerOnly = true;
    } else if (a === "--skip-preflight") {
      opts.skipPreflight = true;
    } else if (a === "--probe-acp") {
      opts.probeAcp = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else if (!command) {
      command = a;
    } else {
      throw new Error(`Unexpected argument: ${a}`);
    }
  }
  return { command, opts };
}

async function readTargetFiles(orcadDir) {
  const contents = new Map();
  for (const rel of TARGET_FILES) {
    const full = path.join(orcadDir, rel);
    contents.set(rel, await fs.readFile(full, "utf8"));
  }
  return contents;
}

function evaluateRules(contents) {
  const results = [];
  for (const rule of PATCH_RULES) {
    const text = contents.get(rule.file);
    if (rule.detectPatched(text)) {
      results.push({ id: rule.id, file: rule.file, category: rule.category, status: "patched", description: rule.description });
      continue;
    }
    try {
      rule.apply(text);
      results.push({ id: rule.id, file: rule.file, category: rule.category, status: "unpatched", description: rule.description });
    } catch (err) {
      results.push({
        id: rule.id,
        file: rule.file,
        category: rule.category,
        status: "unsupported",
        description: rule.description,
        error: err.message,
      });
    }
  }
  return results;
}

async function cmdStatus(opts) {
  const target = await resolveOrcadDir(opts.orcadDir);
  const contents = await readTargetFiles(target.orcadDir);
  const rules = evaluateRules(contents);
  const latestBackup = await findLatestBackup(target.orcadDir, null);
  const runningProcesses = await findRunningOrcadProcesses(target.orcadDir);
  const staleProcesses = runningProcesses.filter((p) => p.stale);
  const actualServerHash = sha256Hex(contents.get("orcad-server.js"));
  const expectedLauncherHash = extractLauncherServerHash(contents.get("orcad.js"));
  const launcherHashMatches = expectedLauncherHash !== null && expectedLauncherHash === actualServerHash;

  const summary = {
    orcadDir: target.orcadDir,
    version: target.version,
    source: target.source,
    backupAvailable: Boolean(latestBackup),
    latestBackupDir: latestBackup?.backupDir ?? null,
    launcherHashMatches,
    expectedLauncherHash,
    actualServerHash,
    runningProcesses,
    staleProcesses,
    counts: {
      patched: rules.filter((r) => r.status === "patched").length,
      unpatched: rules.filter((r) => r.status === "unpatched").length,
      unsupported: rules.filter((r) => r.status === "unsupported").length,
      total: rules.length,
    },
    rules,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`Target orcad: ${target.orcadDir} (version=${target.version}, via ${target.source})`);
    console.log(`Backup: ${latestBackup ? latestBackup.backupDir : "none"}`);
    console.log(
      `Launcher hash (orcad.js -> orcad-server.js): ${launcherHashMatches ? "MATCH" : `MISMATCH (orcad.js=${expectedLauncherHash ?? "not-found"}, actual=${actualServerHash})`}`
    );
    if (staleProcesses.length > 0) {
      console.log(
        `WARNING: ${staleProcesses.length} running process(es) started BEFORE the latest file edits (run "orca-qoder-fix restart" in an external shell or restart Orca):`
      );
      for (const p of staleProcesses) {
        console.log(`  - ${p.role} (pid=${p.pid}, started=${p.startedAt})`);
      }
    }
    console.log(
      `Rules: ${summary.counts.patched} patched, ${summary.counts.unpatched} unpatched, ${summary.counts.unsupported} unsupported (total ${summary.counts.total})\n`
    );
    for (const r of rules) {
      const tag = r.status === "patched" ? "[PATCHED]" : r.status === "unpatched" ? "[PENDING]" : "[UNSUPPORTED]";
      console.log(`  ${tag.padEnd(13)} ${r.id} (${r.file}) - ${r.description}`);
      if (r.error) console.log(`                -> ${r.error}`);
    }
  }

  if (summary.counts.unsupported > 0) process.exitCode = 2;
}

async function cmdApply(opts) {
  const target = await resolveOrcadDir(opts.orcadDir);
  const contents = await readTargetFiles(target.orcadDir);
  const working = new Map(contents);
  const appliedRules = [];
  const skippedRules = [];
  const failedRules = [];

  for (const rule of PATCH_RULES) {
    const current = working.get(rule.file);
    if (rule.detectPatched(current)) {
      skippedRules.push(rule.id);
      continue;
    }
    try {
      const next = rule.apply(current);
      if (!rule.detectPatched(next)) {
        throw new Error(`Post-apply verification failed for rule "${rule.id}"`);
      }
      working.set(rule.file, next);
      appliedRules.push(rule.id);
    } catch (err) {
      failedRules.push({ id: rule.id, file: rule.file, error: err.message });
    }
  }

  // Sync orcad.js embedded SHA-256 hash to match the final orcad-server.js
  const finalServerHash = sha256Hex(working.get("orcad-server.js"));
  const currentLauncherHash = extractLauncherServerHash(working.get("orcad.js"));
  let launcherHashUpdated = false;
  if (currentLauncherHash === null) {
    failedRules.push({
      id: "orcad.launcher-server-sha256",
      file: "orcad.js",
      error: "Could not locate embedded orcad-server.js sha256 check in orcad.js",
    });
  } else if (currentLauncherHash !== finalServerHash) {
    try {
      working.set("orcad.js", updateLauncherServerHash(working.get("orcad.js"), finalServerHash));
      launcherHashUpdated = true;
    } catch (err) {
      failedRules.push({ id: "orcad.launcher-server-sha256", file: "orcad.js", error: err.message });
    }
  }

  if (failedRules.length > 0) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, orcadDir: target.orcadDir, failedRules, appliedRules, skippedRules }, null, 2));
    } else {
      console.error("Aborting apply because some rules did not match:");
      for (const f of failedRules) {
        console.error(`  - ${f.id} (${f.file}): ${f.error}`);
      }
    }
    process.exitCode = 1;
    return;
  }

  const changedFiles = TARGET_FILES.filter((rel) => working.get(rel) !== contents.get(rel));

  if (opts.dryRun) {
    const payload = {
      ok: true,
      dryRun: true,
      orcadDir: target.orcadDir,
      changedFiles,
      appliedRules,
      skippedRules,
      launcherHashUpdated,
      finalServerHash,
    };
    if (opts.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`[dry-run] Target: ${target.orcadDir}`);
      console.log(`[dry-run] Would apply ${appliedRules.length} rule(s) across ${changedFiles.length} file(s); ${skippedRules.length} already patched.`);
      if (launcherHashUpdated) console.log(`[dry-run] Would sync orcad.js sha256 -> ${finalServerHash}`);
      for (const f of changedFiles) console.log(`  * ${f}`);
    }
    return;
  }

  // Stage and syntax-check all changed files before touching the live orcad directory
  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), "orca-qoder-fix-stage-"));
  try {
    for (const rel of changedFiles) {
      const stagedPath = path.join(stageDir, rel);
      await fs.mkdir(path.dirname(stagedPath), { recursive: true });
      await fs.writeFile(stagedPath, working.get(rel), "utf8");
      await syntaxCheckJs(stagedPath);
    }

    let backupDir = null;
    const existingBackup = changedFiles.length > 0 && !opts.noBackup
      ? await findLatestBackup(target.orcadDir, null)
      : null;
    if (changedFiles.length > 0 && !opts.noBackup) {
      if (existingBackup && skippedRules.length > 0) {
        backupDir = existingBackup.backupDir;
      } else {
        backupDir = await createBackup(target.orcadDir, target.version, TARGET_FILES);
      }
    }

    for (const rel of changedFiles) {
      const dst = path.join(target.orcadDir, rel);
      const st = await fs.stat(dst);
      const tmpDst = `${dst}.orca-qoder-fix.tmp-${process.pid}`;
      await fs.writeFile(tmpDst, working.get(rel), { encoding: "utf8", mode: st.mode & 0o777 });
      await fs.rename(tmpDst, dst);
    }

    let compileCacheCleared = false;
    let startupQualifiedCleared = false;
    if (changedFiles.length > 0 && !opts.keepCompileCache) {
      compileCacheCleared = await clearOrcadCompileCache(target.orcadDir);
    }
    if (changedFiles.length > 0) {
      startupQualifiedCleared = await clearOrcadStartupQualified(target.orcadDir);
    }

    let startupPreflight = null;
    if (!opts.skipPreflight) {
      startupPreflight = await runStartupPreflightCheck(target.orcadDir);
      if (!startupPreflight.ok) {
        // Auto-rollback if we modified files and have a backup so live orcad is never left unbootable
        let rolledBack = false;
        if (changedFiles.length > 0 && backupDir) {
          const manifestRaw = await fs.readFile(path.join(backupDir, "manifest.json"), "utf8").catch(() => null);
          const manifest = manifestRaw ? JSON.parse(manifestRaw) : null;
          if (manifest?.files) {
            for (const entry of manifest.files) {
              const src = path.join(backupDir, entry.file);
              const dst = path.join(target.orcadDir, entry.file);
              const tmpDst = `${dst}.orca-qoder-fix.rollback-${process.pid}`;
              await fs.copyFile(src, tmpDst);
              if (typeof entry.mode === "number") await fs.chmod(tmpDst, entry.mode);
              await fs.rename(tmpDst, dst);
            }
            rolledBack = true;
          }
        }
        const failPayload = {
          ok: false,
          orcadDir: target.orcadDir,
          rolledBack,
          backupDir,
          startupPreflight,
        };
        if (opts.json) {
          console.log(JSON.stringify(failPayload, null, 2));
        } else {
          console.error(`Startup preflight FAILED: ${startupPreflight.error}`);
          if (rolledBack) {
            console.error(`Automatically rolled back all modified files from ${backupDir}.`);
          }
        }
        process.exitCode = 1;
        return;
      }
    }

    let modelCacheResult = null;
    if (opts.clearModelCache) {
      modelCacheResult = await clearQoderCnModelCatalogCache();
    }

    let restartedProcesses = null;
    if (opts.restart) {
      restartedProcesses = await restartOrcadProcesses(target.orcadDir, { includeOrcad: !opts.scannerOnly });
    }
    const runningAfter = await findRunningOrcadProcesses(target.orcadDir);
    const staleAfter = runningAfter.filter((p) => p.stale);

    const payload = {
      ok: true,
      orcadDir: target.orcadDir,
      version: target.version,
      backupDir,
      changedFiles,
      appliedRules,
      skippedRules,
      launcherHashUpdated,
      finalServerHash,
      compileCacheCleared,
      startupQualifiedCleared,
      startupPreflight,
      modelCacheResult,
      restartedProcesses,
      staleProcesses: staleAfter,
    };

    if (opts.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Target: ${target.orcadDir}`);
      if (changedFiles.length === 0) {
        console.log("Already fully patched. No files modified.");
      } else {
        if (backupDir) console.log(`Backup saved to: ${backupDir}`);
        console.log(`Applied ${appliedRules.length} rule(s) to ${changedFiles.length} file(s) (syntax checked with node --check):`);
        for (const f of changedFiles) console.log(`  + ${f}`);
        if (launcherHashUpdated) console.log(`Synced orcad.js sha256 -> ${finalServerHash}`);
        if (compileCacheCleared) console.log("Cleared .orcad-compile-cache.");
        if (startupQualifiedCleared) console.log("Cleared .orcad-startup-qualified.");
      }
      if (startupPreflight) {
        console.log(
          `Startup preflight: [OK] (version=${startupPreflight.actualArtifactVersion}, runtime=${startupPreflight.runtime} ${startupPreflight.runtimeVersion}, bundled=${startupPreflight.usedBundledRuntime})`
        );
      }
      if (modelCacheResult) {
        console.log(
          modelCacheResult.existed
            ? `Cleared ${modelCacheResult.cleared} cached qoder-cn row(s) from ${modelCacheResult.dbPath}.`
            : `Model catalog DB not found (${modelCacheResult.dbPath}); skipped.`
        );
      }
      if (restartedProcesses?.length) {
        console.log(`Sent SIGTERM to ${restartedProcesses.length} process(es).`);
      } else if (staleAfter.length > 0) {
        console.log("\nIMPORTANT: Active Orca processes are still running old code in memory:");
        for (const p of staleAfter) {
          console.log(`  - ${p.role} (pid=${p.pid}, started=${p.startedAt})`);
        }
        console.log('Run "orca-qoder-fix restart" in an external terminal (or fully quit & reopen Orca) so the patch takes effect.');
      }
    }
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function cmdRestore(opts) {
  const target = await resolveOrcadDir(opts.orcadDir);
  const found = await findLatestBackup(target.orcadDir, opts.backupDir);
  if (!found) {
    throw new Error(`No backup found for ${target.orcadDir}. Pass --backup <path> if stored elsewhere.`);
  }

  const { backupDir, manifest } = found;
  if (opts.dryRun) {
    const payload = { ok: true, dryRun: true, orcadDir: target.orcadDir, backupDir, files: manifest.files.map((f) => f.file) };
    if (opts.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`[dry-run] Would restore ${manifest.files.length} file(s) from ${backupDir} into ${target.orcadDir}`);
    }
    return;
  }

  for (const entry of manifest.files) {
    const src = path.join(backupDir, entry.file);
    const dst = path.join(target.orcadDir, entry.file);
    await syntaxCheckJs(src);
    const tmpDst = `${dst}.orca-qoder-fix.restore-${process.pid}`;
    await fs.copyFile(src, tmpDst);
    if (typeof entry.mode === "number") {
      await fs.chmod(tmpDst, entry.mode);
    }
    await fs.rename(tmpDst, dst);
  }

  let compileCacheCleared = false;
  if (!opts.keepCompileCache) {
    compileCacheCleared = await clearOrcadCompileCache(target.orcadDir);
  }
  const startupQualifiedCleared = await clearOrcadStartupQualified(target.orcadDir);

  const payload = {
    ok: true,
    orcadDir: target.orcadDir,
    backupDir,
    restoredFiles: manifest.files.map((f) => f.file),
    compileCacheCleared,
    startupQualifiedCleared,
  };

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(`Restored ${manifest.files.length} file(s) from ${backupDir} into ${target.orcadDir}.`);
    if (compileCacheCleared) console.log("Cleared .orcad-compile-cache.");
    console.log("Restart Orca / orcad to take effect.");
  }
}

async function cmdVerify(opts) {
  const target = await resolveOrcadDir(opts.orcadDir);
  const contents = await readTargetFiles(target.orcadDir);
  const rules = evaluateRules(contents);

  const syntaxResults = [];
  for (const rel of TARGET_FILES) {
    const full = path.join(target.orcadDir, rel);
    try {
      await syntaxCheckJs(full);
      syntaxResults.push({ file: rel, ok: true });
    } catch (err) {
      syntaxResults.push({ file: rel, ok: false, error: err.message });
    }
  }

  let acpProbe = null;
  if (opts.probeAcp) {
    acpProbe = await probeQoderCnAcp();
  }

  let startupPreflight = null;
  if (!opts.skipPreflight) {
    startupPreflight = await runStartupPreflightCheck(target.orcadDir);
  }

  const actualServerHash = sha256Hex(contents.get("orcad-server.js"));
  const expectedLauncherHash = extractLauncherServerHash(contents.get("orcad.js"));
  const launcherHashMatches = expectedLauncherHash !== null && expectedLauncherHash === actualServerHash;

  const allSyntaxOk = syntaxResults.every((r) => r.ok);
  const allPatched = rules.every((r) => r.status === "patched");
  const preflightOk = opts.skipPreflight || Boolean(startupPreflight?.ok);
  const ok =
    allSyntaxOk &&
    launcherHashMatches &&
    preflightOk &&
    (!opts.probeAcp || Boolean(acpProbe?.ok && acpProbe?.canDelete && acpProbe?.hasEffortConfigOption));

  const payload = {
    ok,
    allPatched,
    allSyntaxOk,
    launcherHashMatches,
    expectedLauncherHash,
    actualServerHash,
    startupPreflight,
    orcadDir: target.orcadDir,
    syntaxResults,
    rules,
    ...(acpProbe ? { acpProbe } : {}),
  };

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(`Target: ${target.orcadDir}`);
    console.log("Syntax checks:");
    for (const s of syntaxResults) {
      console.log(`  ${s.ok ? "[OK]" : "[FAIL]"} ${s.file}${s.error ? ` -> ${s.error}` : ""}`);
    }
    console.log(
      `Launcher hash check: ${launcherHashMatches ? "[OK]" : "[FAIL]"} (orcad.js=${expectedLauncherHash ?? "not-found"}, orcad-server.js=${actualServerHash})`
    );
    if (startupPreflight) {
      console.log(
        `Startup preflight: ${startupPreflight.ok ? "[OK]" : "[FAIL]"} (version=${startupPreflight.actualArtifactVersion ?? "?"}, expected=${startupPreflight.expectedVersion ?? "?"}, runtime=${startupPreflight.runtime ?? "?"} ${startupPreflight.runtimeVersion ?? ""}, bundled=${startupPreflight.usedBundledRuntime})${startupPreflight.error ? ` -> ${startupPreflight.error}` : ""}`
      );
    }
    console.log(`Patch rules: ${rules.filter((r) => r.status === "patched").length}/${rules.length} patched`);
    if (acpProbe) {
      console.log(
        `ACP probe (qoderclicn ${acpProbe.agentInfo?.version ?? "?"}): delete=${acpProbe.canDelete}, list=${acpProbe.canList}, models=${acpProbe.modelCount}, reasoning_effort=${acpProbe.hasEffortConfigOption}`
      );
    }
  }

  if (!ok) process.exitCode = 1;
}

export async function runCli(argv = process.argv) {
  const { command, opts } = parseArgs(argv);
  if (opts.version) {
    console.log(VERSION);
    return;
  }
  if (opts.help || !command) {
    printHelp();
    if (!command && !opts.help) process.exitCode = 1;
    return;
  }

  switch (command) {
    case "status":
      await cmdStatus(opts);
      break;
    case "apply":
      await cmdApply(opts);
      break;
    case "restore":
      await cmdRestore(opts);
      break;
    case "verify":
      await cmdVerify(opts);
      break;
    case "restart": {
      const target = await resolveOrcadDir(opts.orcadDir);
      if (!opts.scannerOnly && !opts.skipPreflight) {
        const preflight = await runStartupPreflightCheck(target.orcadDir);
        if (!preflight.ok) {
          if (opts.json) {
            console.log(JSON.stringify({ ok: false, aborted: true, orcadDir: target.orcadDir, startupPreflight: preflight }, null, 2));
          } else {
            console.error(`Refusing to restart orcad because startup preflight FAILED: ${preflight.error}`);
            console.error('Fix the installation or run "orca-qoder-fix restore" first.');
          }
          process.exitCode = 1;
          break;
        }
      }
      const signaled = await restartOrcadProcesses(target.orcadDir, { includeOrcad: !opts.scannerOnly });
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, orcadDir: target.orcadDir, signaled }, null, 2));
      } else if (signaled.length === 0) {
        console.log(`No running session-scanner/orcad processes found for ${target.orcadDir}.`);
      } else {
        console.log(`Signaled ${signaled.length} process(es) for ${target.orcadDir}:`);
        for (const p of signaled) {
          console.log(`  - ${p.role} pid=${p.pid} -> ${p.sent ? "SIGTERM sent" : `failed: ${p.error}`}`);
        }
      }
      break;
    }
    default:
      throw new Error(`Unknown command: ${command}. Run "orca-qoder-fix --help" for usage.`);
  }
}
