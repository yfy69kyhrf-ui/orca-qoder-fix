import crypto from "node:crypto";

/**
 * Idempotent patch rules for Orca (`orcad`) qoder-cn support:
 *  1) Workspace historical sessions (scanner + AI Vault + transcriptImport + resume)
 *  2) Reasoning effort selection & ACP session model discovery
 */

const LAUNCHER_HASH_RE =
  /(digest\("hex"\)!==")([0-9a-f]{64})("\)throw new Error\("The Orca server does not match its launcher"\))/;

export function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function extractLauncherServerHash(orcadJsText) {
  const m = LAUNCHER_HASH_RE.exec(orcadJsText);
  return m ? m[2] : null;
}

export function updateLauncherServerHash(orcadJsText, newHash) {
  if (!/^[0-9a-f]{64}$/.test(newHash)) {
    throw new Error(`Invalid sha256 hex digest: ${newHash}`);
  }
  return replaceExactOnce(
    orcadJsText,
    LAUNCHER_HASH_RE,
    (_, prefix, _oldHash, suffix) => `${prefix}${newHash}${suffix}`,
    "orcad.launcher-server-sha256"
  );
}

function replaceExactOnce(content, pattern, replacer, label) {
  const re = new RegExp(pattern.source, pattern.flags.replace(/g/g, ""));
  const match = re.exec(content);
  if (!match) {
    throw new Error(`Pattern not found for rule "${label}"`);
  }
  const second = re.exec(content.slice(match.index + match[0].length));
  if (second) {
    throw new Error(`Pattern matched multiple times for rule "${label}"`);
  }
  const replacement = typeof replacer === "function" ? replacer(...match) : replacer;
  return content.slice(0, match.index) + replacement + content.slice(match.index + match[0].length);
}

function replaceAllExact(content, search, replacement, expectedMinCount, label) {
  const parts = content.split(search);
  const count = parts.length - 1;
  if (count < expectedMinCount) {
    throw new Error(`Expected at least ${expectedMinCount} occurrence(s) for "${label}", found ${count}`);
  }
  return parts.join(replacement);
}

export const TARGET_FILES = [
  "orcad.js",
  "orcad-server.js",
  "session-scanner-service-entry.js",
  "foreign-sqlite-reader-entry.js",
  "out/cli/index.js",
];

export const PATCH_RULES = [
  // ========================
  // 1. session-scanner-service-entry.js
  // ========================
  {
    id: "scanner.agent-list-and-labels",
    file: "session-scanner-service-entry.js",
    category: "history",
    description: "Register qoder-cn in scanner supported agent list (ds) and display names (I0)",
    detectPatched: (s) =>
      /\["claude","codebuddy","qoder","qoder-cn","codex"/.test(s) &&
      /qoder:"Qoder","qoder-cn":"Qoder CLI China"/.test(s),
    apply: (s) => {
      let out = replaceExactOnce(
        s,
        /\["claude","codebuddy","qoder","codex"/,
        '["claude","codebuddy","qoder","qoder-cn","codex"',
        "scanner.agent-list"
      );
      out = replaceExactOnce(
        out,
        /\{claude:"Claude",codebuddy:"CodeBuddy",qoder:"Qoder",codex:"Codex"/,
        '{claude:"Claude",codebuddy:"CodeBuddy",qoder:"Qoder","qoder-cn":"Qoder CLI China",codex:"Codex"',
        "scanner.agent-labels"
      );
      return out;
    },
  },
  {
    id: "scanner.resume-cmd",
    file: "session-scanner-service-entry.js",
    category: "history",
    description: "Add qoder-cn case to scanner resume command builder",
    detectPatched: (s) => /case"qoder":case"qoder-cn":case"codebuddy":case"claude":/.test(s),
    apply: (s) =>
      replaceExactOnce(
        s,
        /case"cline":return`\$\{([A-Za-z_$][\w$]*)\} --id \$\{([A-Za-z_$][\w$]*)\}`;case"qoder":case"codebuddy":case"claude":/,
        (_, t, n) => `case"cline":return\`\${${t}} --id \${${n}}\`;case"qoder":case"qoder-cn":case"codebuddy":case"claude":`,
        "scanner.resume-cmd"
      ),
  },
  {
    id: "scanner.cwd-reader",
    file: "session-scanner-service-entry.js",
    category: "history",
    description: "Add qoder-cn CWD reader and guard No[e]?.kind / a?.kind against unknown agents",
    detectPatched: (s) =>
      /"qoder-cn":[A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*=>[A-Za-z_$][\w$]*\.cwd\?\?/.test(s) &&
      /No\[[A-Za-z_$][\w$]*\]\?\.kind/.test(s) &&
      /&&[A-Za-z_$][\w$]*\?\.kind==="read"/.test(s),
    apply: (s) => {
      let out = s;
      if (!/"qoder-cn":[A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*=>[A-Za-z_$][\w$]*\.cwd\?\?/.test(out)) {
        out = replaceExactOnce(
          out,
          /qoder:([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)=>\2\.cwd\),/,
          (_, fn, arg) =>
            `qoder:${fn}(${arg}=>${arg}.cwd??(${arg}.type==="workspace-directories"&&Array.isArray(${arg}.directories)?${arg}.directories[0]:void 0)),"qoder-cn":${fn}(${arg}=>${arg}.cwd??(${arg}.type==="workspace-directories"&&Array.isArray(${arg}.directories)?${arg}.directories[0]:void 0)),`,
          "scanner.cwd-reader"
        );
      }
      if (!/No\[[A-Za-z_$][\w$]*\]\?\.kind/.test(out)) {
        out = replaceExactOnce(
          out,
          /let ([A-Za-z_$][\w$]*)=No\[([A-Za-z_$][\w$]*)\]\.kind;return/,
          (_, n, e) => `let ${n}=No[${e}]?.kind;return`,
          "scanner.Ne-kind-guard"
        );
      }
      if (!/&&[A-Za-z_$][\w$]*\?\.kind==="read"/.test(out)) {
        out = replaceExactOnce(
          out,
          /([A-Za-z_$][\w$]*)=No\[([A-Za-z_$][\w$]*)\.agent\];if\(([A-Za-z_$][\w$]*)==="read"&&\1\.kind==="read"/,
          (_, a, e, o) => `${a}=No[${e}.agent];if(${o}==="read"&&${a}?.kind==="read"`,
          "scanner.gM-kind-guard"
        );
      }
      return out;
    },
  },
  {
    id: "scanner.root-dirs",
    file: "session-scanner-service-entry.js",
    category: "history",
    description: "Scan ~/.qoder-cn/projects (and QODERCN_CONFIG_DIR/projects) for qoder-cn sessions",
    detectPatched: (s) => /"qoder-cn":\{rootDirs:\(/.test(s),
    apply: (s) =>
      replaceExactOnce(
        s,
        /qoder:\{rootDirs:\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)=>([A-Za-z_$][\w$]*)\(\1\.qoderProjectsDir\?\?\(0,([A-Za-z_$][\w$]*)\.join\)\(\(0,([A-Za-z_$][\w$]*)\.homedir\)\(\),"\.qoder","projects"\),\2,\["\.qoder","projects"\]\),extensions:\["\.jsonl"\],directoryPredicate:([A-Za-z_$][\w$]*)=>\6!==([A-Za-z_$][\w$]*)\}/,
        (full, e, t, me, pathMod, osMod, dirArg, euVar) =>
          `${full},"qoder-cn":{rootDirs:(${e},${t})=>${me}(${e}.qoderCnProjectsDir??(0,${pathMod}.join)(process.env.QODERCN_CONFIG_DIR?.trim()||(0,${pathMod}.join)((0,${osMod}.homedir)(),".qoder-cn"),"projects"),${t},[".qoder-cn","projects"]),extensions:[".jsonl"],directoryPredicate:${dirArg}=>${dirArg}!==${euVar}}`,
        "scanner.root-dirs"
      ),
  },
  {
    id: "scanner.parser-and-switches",
    file: "session-scanner-service-entry.js",
    category: "history",
    description: "Parameterize qoder parser agent and route qoder-cn in scanner Ru/Xu/vJ/SQL caches",
    detectPatched: (s) =>
      /case"qoder-cn":return [A-Za-z_$][\w$]*=>lP\([A-Za-z_$][\w$]*\.file,[A-Za-z_$][\w$]*,"qoder-cn"\)/.test(s) &&
      /case"qoder-cn":return cP\([A-Za-z_$][\w$]*\.file,/.test(s),
    apply: (s) => {
      let out = replaceExactOnce(
        s,
        /function iP\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=pu\(\1,\2\);return \3\.accumulator\.agent="qoder",\3\}/,
        (_, e, t, n) => `function iP(${e},${t},__ag="qoder"){let ${n}=pu(${e},${t});return ${n}.accumulator.agent=__ag,${n}}`,
        "scanner.iP"
      );
      out = replaceExactOnce(
        out,
        /function lP\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{return aP\(iP\(\1,\2\)\)\}/,
        (_, e, t) => `function lP(${e},${t},__ag="qoder"){return aP(iP(${e},${t},__ag))}`,
        "scanner.lP"
      );
      out = replaceExactOnce(
        out,
        /async function cP\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)=process\.platform,([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=M\(\1\.path,\{encoding:"utf-8"\},"scan"\),([A-Za-z_$][\w$]*)=\(0,([A-Za-z_$][\w$]*)\.createInterface\)\(\{input:\4,crlfDelay:1\/0\}\);try\{return await jj\(\1,\5,\2,\{\},\3\)\}finally\{\5\.close\(\),\4\.destroy\(\)\}\}async function jj\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=iP\(\7,\11\);/,
        (_, e, t, n, r, sVar, sP, a, b, c, d, f, iVar) =>
          `async function cP(${e},${t}=process.platform,${n},__ag="qoder"){let ${r}=M(${e}.path,{encoding:"utf-8"},"scan"),${sVar}=(0,${sP}.createInterface)({input:${r},crlfDelay:1/0});try{return await jj(${e},${sVar},${t},{},${n},__ag)}finally{${sVar}.close(),${r}.destroy()}}async function jj(${a},${b},${c},${d},${f},__ag="qoder"){let ${iVar}=iP(${a},${f},__ag);`,
        "scanner.cP-jj"
      );
      out = replaceExactOnce(
        out,
        /case"qoder":return ([A-Za-z_$][\w$]*)=>lP\(([A-Za-z_$][\w$]*)\.file,\1\);/,
        (full, t, e) => `${full}case"qoder-cn":return ${t}=>lP(${e}.file,${t},"qoder-cn");`,
        "scanner.Ru-switch"
      );
      out = replaceExactOnce(
        out,
        /case"qoder":return cP\(([A-Za-z_$][\w$]*)\.file,([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\);/,
        (full, e, t, n) => `${full}case"qoder-cn":return cP(${e}.file,${t},${n},"qoder-cn");`,
        "scanner.Xu-switch"
      );
      out = replaceExactOnce(
        out,
        /claude:!0,qoder:!0,codebuddy:!0,codex:!1/,
        'claude:!0,qoder:!0,"qoder-cn":!0,codebuddy:!0,codex:!1',
        "scanner.vJ"
      );
      out = replaceAllExact(
        out,
        `instr(rows.session, '"agent":"qoder"') > 0`,
        `(instr(rows.session, '"agent":"qoder"') > 0 OR instr(rows.session, '"agent":"qoder-cn"') > 0)`,
        2,
        "scanner.sql-versions"
      );
      return out;
    },
  },

  // ========================
  // 2. foreign-sqlite-reader-entry.js
  // ========================
  {
    id: "foreign-sqlite.agent-list-and-resume",
    file: "foreign-sqlite-reader-entry.js",
    category: "history",
    description: "Register qoder-cn in foreign-sqlite-reader agent list, labels, and resume command",
    detectPatched: (s) =>
      /\["claude","codebuddy","qoder","qoder-cn","codex"/.test(s) &&
      /case"qoder":case"qoder-cn":case"codebuddy":case"claude":/.test(s),
    apply: (s) => {
      let out = replaceExactOnce(
        s,
        /\["claude","codebuddy","qoder","codex"/,
        '["claude","codebuddy","qoder","qoder-cn","codex"',
        "foreign-sqlite.list"
      );
      out = replaceExactOnce(
        out,
        /\{claude:"Claude",codebuddy:"CodeBuddy",qoder:"Qoder",codex:"Codex"/,
        '{claude:"Claude",codebuddy:"CodeBuddy",qoder:"Qoder","qoder-cn":"Qoder CLI China",codex:"Codex"',
        "foreign-sqlite.labels"
      );
      out = replaceExactOnce(
        out,
        /case"cline":return`\$\{([A-Za-z_$][\w$]*)\} --id \$\{([A-Za-z_$][\w$]*)\}`;case"qoder":case"codebuddy":case"claude":/,
        (_, t, r) => `case"cline":return\`\${${t}} --id \${${r}}\`;case"qoder":case"qoder-cn":case"codebuddy":case"claude":`,
        "foreign-sqlite.resume"
      );
      return out;
    },
  },

  // ========================
  // 3. out/cli/index.js
  // ========================
  {
    id: "cli.agent-list-and-filter",
    file: "out/cli/index.js",
    category: "history",
    description: "Register qoder-cn in CLI session search agent list, labels, and supportsQoderHistory filter",
    detectPatched: (s) =>
      /\["claude","codebuddy","qoder","qoder-cn","codex"/.test(s) &&
      /supportsQoderHistory===!0\?\["codebuddy","zcode","qoder","qoder-cn"\]:\[\]/.test(s),
    apply: (s) => {
      let out = replaceExactOnce(
        s,
        /\["claude","codebuddy","qoder","codex"/,
        '["claude","codebuddy","qoder","qoder-cn","codex"',
        "cli.list"
      );
      out = replaceExactOnce(
        out,
        /\{claude:"Claude",codebuddy:"CodeBuddy",qoder:"Qoder",codex:"Codex"/,
        '{claude:"Claude",codebuddy:"CodeBuddy",qoder:"Qoder","qoder-cn":"Qoder CLI China",codex:"Codex"',
        "cli.labels"
      );
      out = replaceExactOnce(
        out,
        /supportsQoderHistory===!0\?\["codebuddy","zcode","qoder"\]:\[\]/,
        'supportsQoderHistory===!0?["codebuddy","zcode","qoder","qoder-cn"]:[]',
        "cli.supportsQoderHistory"
      );
      return out;
    },
  },

  // ========================
  // 4. orcad-server.js (History)
  // ========================
  {
    id: "server.scanner-agent-list-and-filter",
    file: "orcad-server.js",
    category: "history",
    description: "Register qoder-cn in orcad-server agent list (Mj), labels (fyv), and jWc filter",
    detectPatched: (s) =>
      /\["claude","codebuddy","qoder","qoder-cn","codex"/.test(s) &&
      /supportsQoderHistory===!0\?\["codebuddy","zcode","qoder","qoder-cn"\]:\[\]/.test(s),
    apply: (s) => {
      let out = replaceExactOnce(
        s,
        /\["claude","codebuddy","qoder","codex"/,
        '["claude","codebuddy","qoder","qoder-cn","codex"',
        "server.Mj"
      );
      out = replaceExactOnce(
        out,
        /\{claude:"Claude",codebuddy:"CodeBuddy",qoder:"Qoder",codex:"Codex"/,
        '{claude:"Claude",codebuddy:"CodeBuddy",qoder:"Qoder","qoder-cn":"Qoder CLI China",codex:"Codex"',
        "server.fyv"
      );
      out = replaceExactOnce(
        out,
        /supportsQoderHistory===!0\?\["codebuddy","zcode","qoder"\]:\[\]/,
        'supportsQoderHistory===!0?["codebuddy","zcode","qoder","qoder-cn"]:[]',
        "server.jWc"
      );
      return out;
    },
  },
  {
    id: "server.resume-and-delete-and-family",
    file: "orcad-server.js",
    category: "history",
    description: "Add qoder-cn to resume command builder, AI Vault delete whitelist, and CLI session family (Tue)",
    detectPatched: (s) =>
      /case"cline":return`[^`]+`;case"qoder":case"qoder-cn":case"codebuddy":case"claude":/.test(s) &&
      /,"codebuddy","rovo","grok","cline","qoder","qoder-cn"\]/.test(s) &&
      /"qoder-cn":\["qoder-cn"\]/.test(s),
    apply: (s) => {
      let out = replaceExactOnce(
        s,
        /case"cline":return`\$\{([A-Za-z_$][\w$]*)\} --id \$\{([A-Za-z_$][\w$]*)\}`;case"qoder":case"codebuddy":case"claude":/,
        (_, t, r) => `case"cline":return\`\${${t}} --id \${${r}}\`;case"qoder":case"qoder-cn":case"codebuddy":case"claude":`,
        "server.kyv"
      );
      out = replaceExactOnce(
        out,
        /\["antigravity","gemini","copilot","cursor","devin","openclaw","droid","pi","omp","claude","codebuddy","rovo","grok","cline"\]/,
        '["antigravity","gemini","copilot","cursor","devin","openclaw","droid","pi","omp","claude","codebuddy","rovo","grok","cline","qoder","qoder-cn"]',
        "server.j7f"
      );
      out = replaceExactOnce(
        out,
        /Tue=\{antigravity:\["antigravity"\],claude:\["claude"\],/,
        'Tue={antigravity:["antigravity"],claude:["claude"],"qoder-cn":["qoder-cn"],',
        "server.Tue"
      );
      return out;
    },
  },
  {
    id: "server.scanner-cwd-and-roots",
    file: "orcad-server.js",
    category: "history",
    description: "Add qoder-cn CWD reader (auR), guard auR[e]?.kind, and add project rootDirs (Vcr) in orcad-server",
    detectPatched: (s) =>
      /"qoder-cn":[A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*=>[A-Za-z_$][\w$]*\.cwd\?\?/.test(s) &&
      /auR\[[A-Za-z_$][\w$]*\]\?\.kind/.test(s) &&
      /"qoder-cn":\{rootDirs:\(/.test(s),
    apply: (s) => {
      let out = s;
      if (!/"qoder-cn":[A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*=>[A-Za-z_$][\w$]*\.cwd\?\?/.test(out)) {
        out = replaceExactOnce(
          out,
          /qoder:([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)=>\2\.cwd\),/,
          (_, fn, arg) =>
            `qoder:${fn}(${arg}=>${arg}.cwd??(${arg}.type==="workspace-directories"&&Array.isArray(${arg}.directories)?${arg}.directories[0]:void 0)),"qoder-cn":${fn}(${arg}=>${arg}.cwd??(${arg}.type==="workspace-directories"&&Array.isArray(${arg}.directories)?${arg}.directories[0]:void 0)),`,
          "server.auR"
        );
      }
      if (!/auR\[[A-Za-z_$][\w$]*\]\?\.kind/.test(out)) {
        out = replaceExactOnce(
          out,
          /let ([A-Za-z_$][\w$]*)=auR\[([A-Za-z_$][\w$]*)\]\.kind;return/,
          (_, r, e) => `let ${r}=auR[${e}]?.kind;return`,
          "server.W4-kind-guard"
        );
      }
      if (!/"qoder-cn":\{rootDirs:\(/.test(out)) {
        out = replaceExactOnce(
          out,
          /qoder:\{rootDirs:\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)=>([A-Za-z_$][\w$]*)\(\1\.qoderProjectsDir\?\?\(0,([A-Za-z_$][\w$]*)\.join\)\(\(0,([A-Za-z_$][\w$]*)\.homedir\)\(\),"\.qoder","projects"\),\2,\["\.qoder","projects"\]\),extensions:\["\.jsonl"\],directoryPredicate:([A-Za-z_$][\w$]*)=>\6!==([A-Za-z_$][\w$]*)\}/,
          (full, e, t, d1Fn, pathMod, osMod, dirArg, mzoVar) =>
            `${full},"qoder-cn":{rootDirs:(${e},${t})=>${d1Fn}(${e}.qoderCnProjectsDir??(0,${pathMod}.join)(process.env.QODERCN_CONFIG_DIR?.trim()||(0,${pathMod}.join)((0,${osMod}.homedir)(),".qoder-cn"),"projects"),${t},[".qoder-cn","projects"]),extensions:[".jsonl"],directoryPredicate:${dirArg}=>${dirArg}!==${mzoVar}}`,
          "server.Vcr"
        );
      }
      return out;
    },
  },
  {
    id: "server.scanner-parser-and-switches",
    file: "orcad-server.js",
    category: "history",
    description: "Parameterize qoder parser agent and route qoder-cn in server dbs/RZy/iTC/SQL caches",
    detectPatched: (s) =>
      /case"qoder-cn":return [A-Za-z_$][\w$]*=>fQy\([A-Za-z_$][\w$]*\.file,[A-Za-z_$][\w$]*,"qoder-cn"\)/.test(s) &&
      /case"qoder-cn":return gQy\([A-Za-z_$][\w$]*\.file,/.test(s),
    apply: (s) => {
      let out = replaceExactOnce(
        s,
        /function uQy\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=\$ws\(\1,\2\);return \3\.accumulator\.agent="qoder",\3\}/,
        (_, e, t, r) => `function uQy(${e},${t},__ag="qoder"){let ${r}=$ws(${e},${t});return ${r}.accumulator.agent=__ag,${r}}`,
        "server.uQy"
      );
      out = replaceExactOnce(
        out,
        /function fQy\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{return mQy\(uQy\(\1,\2\)\)\}/,
        (_, e, t) => `function fQy(${e},${t},__ag="qoder"){return mQy(uQy(${e},${t},__ag))}`,
        "server.fQy"
      );
      out = replaceExactOnce(
        out,
        /async function gQy\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)=process\.platform,([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=ll\(\1\.path,\{encoding:"utf-8"\},"scan"\),([A-Za-z_$][\w$]*)=\(0,([A-Za-z_$][\w$]*)\.createInterface\)\(\{input:\4,crlfDelay:1\/0\}\);try\{return await \$EC\(\1,\5,\2,\{\},\3\)\}finally\{\5\.close\(\),\4\.destroy\(\)\}\}async function \$EC\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=uQy\(\7,\11\);/,
        (_, e, t, r, n, o, dQy, a, b, c, d, f, iVar) =>
          `async function gQy(${e},${t}=process.platform,${r},__ag="qoder"){let ${n}=ll(${e}.path,{encoding:"utf-8"},"scan"),${o}=(0,${dQy}.createInterface)({input:${n},crlfDelay:1/0});try{return await $EC(${e},${o},${t},{},${r},__ag)}finally{${o}.close(),${n}.destroy()}}async function $EC(${a},${b},${c},${d},${f},__ag="qoder"){let ${iVar}=uQy(${a},${f},__ag);`,
        "server.gQy-$EC"
      );
      out = replaceExactOnce(
        out,
        /case"qoder":return ([A-Za-z_$][\w$]*)=>fQy\(([A-Za-z_$][\w$]*)\.file,\1\);/,
        (full, t, e) => `${full}case"qoder-cn":return ${t}=>fQy(${e}.file,${t},"qoder-cn");`,
        "server.dbs"
      );
      out = replaceExactOnce(
        out,
        /case"qoder":return gQy\(([A-Za-z_$][\w$]*)\.file,([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\);/,
        (full, e, t, r) => `${full}case"qoder-cn":return gQy(${e}.file,${t},${r},"qoder-cn");`,
        "server.RZy"
      );
      out = replaceExactOnce(
        out,
        /claude:!0,qoder:!0,codebuddy:!0,codex:!1/,
        'claude:!0,qoder:!0,"qoder-cn":!0,codebuddy:!0,codex:!1',
        "server.iTC"
      );
      out = replaceAllExact(
        out,
        `instr(rows.session, '"agent":"qoder"') > 0`,
        `(instr(rows.session, '"agent":"qoder"') > 0 OR instr(rows.session, '"agent":"qoder-cn"') > 0)`,
        2,
        "server.sql-versions"
      );
      return out;
    },
  },
  {
    id: "server.transcript-import-helpers",
    file: "orcad-server.js",
    category: "history",
    description: "Enable transcript validation and journal import for qoder-cn (Nmn, RPR, rSm, b8o)",
    detectPatched: (s) =>
      /e\.agent==="qoder-cn"\?tc\(e\.filePath\)/.test(s) ||
      /\(e\.agent==="claude"\|\|e\.agent==="qoder-cn"\)/.test(s),
    apply: (s) => {
      let out = replaceExactOnce(
        s,
        /let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\.agent==="claude"\|\|\2\.agent==="codex"\?tc\(\2\.filePath\):null/,
        (_, t, e) => `let ${t}=${e}.agent==="claude"||${e}.agent==="codex"||${e}.agent==="qoder-cn"?tc(${e}.filePath):null`,
        "server.Nmn-init"
      );
      out = replaceExactOnce(
        out,
        /if\(([A-Za-z_$][\w$]*)\.agent==="claude"\)([A-Za-z_$][\w$]*)=ke\(([A-Za-z_$][\w$]*)\.sessionId\)\?\?\2,([A-Za-z_$][\w$]*)\?\?=ke\(\3\.cwd\);/,
        (_, e, t, sVar, r) =>
          `if(${e}.agent==="claude"||${e}.agent==="qoder-cn")${t}=ke(${sVar}.sessionId)??${t},${r}??=ke(${sVar}.cwd)??(${sVar}.type==="workspace-directories"&&Array.isArray(${sVar}.directories)?ke(${sVar}.directories[0]):null);`,
        "server.Nmn-branch"
      );
      out = replaceExactOnce(
        out,
        /return ([A-Za-z_$][\w$]*)\===\"claude\"&&BXr\(([A-Za-z_$][\w$]*)\)\.some/,
        (_, e, r) => `return (${e}==="claude"||${e}==="qoder-cn")&&BXr(${r}).some`,
        "server.RPR"
      );
      out = replaceExactOnce(
        out,
        /if\(([A-Za-z_$][\w$]*)==="droid"\|\|\1==="kimi"\|\|\1==="dsh"\)return \1;/,
        (_, e) => `if(${e}==="droid"||${e}==="kimi"||${e}==="dsh"||${e}==="qoder-cn")return ${e};`,
        "server.rSm"
      );
      out = replaceExactOnce(
        out,
        /let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\.agent==="pi"\?"omp":hS\(\2\.agent\);if\(!\1\)return\{ok:!1,error:`Unsupported agent for journal import: \$\{\2\.agent\}`\};if\(\1==="opencode"\)return KCR\(\{\.\.\.\2,limits:([A-Za-z_$][\w$]*)\}\);let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\.filePath\?\?await Yu\(\2\.agent,\2\.sessionId,\5\);/,
        (_, n, e, r, o, t) =>
          `let ${n}=${e}.agent==="pi"?"omp":${e}.agent==="qoder-cn"?"claude":hS(${e}.agent);if(!${n})return{ok:!1,error:\`Unsupported agent for journal import: \${${e}.agent}\`};if(${n}==="opencode")return KCR({...${e},limits:${r}});let ${o}=${t}.filePath??(${e}.agent==="qoder-cn"?await xDu(${t}.source?.conversationStore??require("node:path").join(require("node:os").homedir(),".qoder-cn","projects"),${e}.sessionId,{cwd:${t}.source?.workspaceCwd,signal:${t}.signal}):await Yu(${e}.agent,${e}.sessionId,${t}));`,
        "server.b8o"
      );
      return out;
    },
  },

  // ========================
  // 5. orcad-server.js (Dialect + Adapter + Effort + TranscriptImport)
  // ========================
  {
    id: "server.qoder-cn-dialect-effort",
    file: "orcad-server.js",
    category: "effort",
    description: "Enable eager ACP model effort probing and listedSelection modelId mapping in iTo",
    detectPatched: (s) => /iTo=\{probesModelEfforts:"eager",/.test(s),
    apply: (s) =>
      replaceExactOnce(
        s,
        /iTo=\{unlistedChatModel:\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)=>\{let ([A-Za-z_$][\w$]*)=\2\.filter\(([A-Za-z_$][\w$]*)=>\4\.label\.replace\(\/ \\\(default\\\)\$\/,""\)===\1\);return \3\.length===1\?\{model:\3\[0\]\.id,fastMode:"false",thinking:"false"\}:null\}\}/,
        (_, e, t, r, n) =>
          `iTo={probesModelEfforts:"eager",unlistedChatModel:(${e},${t})=>{let ${r}=${t}.filter(${n}=>${n}.label.replace(/ \\(default\\)$/,"")===${e});return ${r}.length===1?{model:${r}[0].id}:null},listedSelection:(${e},${t})=>{let __m=${e}.model;if(!__m||${t}.length===0)return null;if(${t}.some(${n}=>${n}.id===__m))return null;let ${r}=${t}.filter(${n}=>${n}.label.replace(/ \\(default\\)$/,"")===__m);return ${r}.length===1?{...${e},model:${r}[0].id}:null}}`,
        "server.iTo"
      ),
  },
  {
    id: "server.qoder-cn-adapter",
    file: "orcad-server.js",
    category: "effort",
    description: "Switch qoder-cn adapter (I5u) to session-based ACP modelDiscovery, rowAgents, and transcriptImport",
    detectPatched: (s) =>
      /jLv=\{rowAgents:\["qoder-cn"\]/.test(s) &&
      /agent:"qoder-cn",command:"qoderclicn"[\s\S]{0,400}modelDiscovery:\{kind:"session",listingNamesConfiguredModel:!1\}/.test(s),
    apply: (s) => {
      let out = replaceExactOnce(
        s,
        /jLv=\{rowAgents:\[\],resumeAgents:\["qoder-cn"\],/,
        'jLv={rowAgents:["qoder-cn"],resumeAgents:["qoder-cn"],',
        "server.jLv"
      );
      out = replaceExactOnce(
        out,
        /(E5u=f\(\(\)=>\{[A-Za-z_$][\w$]*=require\("node:path"\);DEa\(\);qx\(\);Kv\(\);iw\(\);Kg\(\);wg\(\);)/,
        (_, prefix) => `${prefix}ODu();`,
        "server.E5u-init"
      );
      out = replaceExactOnce(
        out,
        /I5u=\{agent:"qoder-cn",command:"qoderclicn",args:\(\)=>\["--acp"\],env:\{\},dialect:iTo,loginCommand:wc\("qoder-cn"\)\?\.loginCommand\?\?\[\],account:Ip\("QODERCN_CONFIG_DIR",([A-Za-z_$][\w$]*)=>\(0,([A-Za-z_$][\w$]*)\.join\)\(\1,"\.qoder-cn"\)\),installDirectories:\(\{homePath:[A-Za-z_$][\w$]*\}\)=>XLv\([A-Za-z_$][\w$]*\),modelDiscovery:\{kind:"command",args:\["--list-models"\],parse:JLv,listingNamesConfiguredModel:!1\},modelConfigFiles:\(\{env:([A-Za-z_$][\w$]*),homePath:([A-Za-z_$][\w$]*)\}\)=>\[\(0,\2\.join\)\(YLv\(\3,\4\),"settings\.json"\)\],instructions:HSa,absoluteMcpCommands:!0,transcriptImport:null,sessionHistory:jLv\}/,
        (_, e, pathMod, envVar, homeVar) =>
          `I5u={agent:"qoder-cn",command:"qoderclicn",args:()=>["--acp"],env:{},dialect:iTo,loginCommand:wc("qoder-cn")?.loginCommand??[],account:Ip("QODERCN_CONFIG_DIR",${e}=>(0,${pathMod}.join)(${e},".qoder-cn")),installDirectories:({homePath:${e}})=>XLv(${e}),modelDiscovery:{kind:"session",listingNamesConfiguredModel:!1},modelConfigFiles:({env:${envVar},homePath:${homeVar}})=>[(0,${pathMod}.join)(YLv(${envVar},${homeVar}),"settings.json")],instructions:HSa,absoluteMcpCommands:!0,transcriptImport:sT({conversationStore:({accountHomePath:__h})=>(0,${pathMod}.join)(__h,"projects"),accountHomeCandidates:({selectedAccountHomePath:__h})=>[...new Set([__h,YLv(process.env,require("node:os").homedir())])],findTranscript:({providerSessionId:__id,store:__st,workspaceCwd:__cwd,signal:__sig,strictErrors:__err})=>xDu(__st,__id,{cwd:__cwd,signal:__sig,strictErrors:__err})}),sessionHistory:jLv}`,
        "server.I5u"
      );
      return out;
    },
  },
  {
    id: "server.u8-effort-merge",
    file: "orcad-server.js",
    category: "effort",
    description: "Include qoder-cn in u8() so readOptions/NNe/KNb merge catalog efforts into live session options",
    detectPatched: (s) =>
      /function u8\(([A-Za-z_$][\w$]*)\)\{return[^}]*==="kimi"\|\|\1==="qoder-cn"/.test(s),
    apply: (s) =>
      replaceExactOnce(
        s,
        /function u8\(([A-Za-z_$][\w$]*)\)\{return \1==="opencode"\|\|\1==="opencode2"\|\|\1==="omp"\|\|\1==="kilo"\|\|\1==="dsh"\|\|\1==="devin"\|\|\1==="kimi"\}/,
        (_, e) =>
          `function u8(${e}){return ${e}==="opencode"||${e}==="opencode2"||${e}==="omp"||${e}==="kilo"||${e}==="dsh"||${e}==="devin"||${e}==="kimi"||${e}==="qoder-cn"}`,
        "server.u8"
      ),
  },
  {
    id: "server.terminal-launch-options",
    file: "orcad-server.js",
    category: "effort",
    description: "Register qoder-cn --model and --reasoning-effort flags in terminal launch options validator (VRm)",
    detectPatched: (s) => /"qoder-cn":\[jnl,\{kind:"effort",aliases:\["--reasoning-effort"\]\}\]/.test(s),
    apply: (s) =>
      replaceExactOnce(
        s,
        /VRm=\{antigravity:\[\{kind:"model",aliases:pBe\},\{kind:"effort",aliases:uRe\}\],/,
        'VRm={antigravity:[{kind:"model",aliases:pBe},{kind:"effort",aliases:uRe}],"qoder-cn":[jnl,{kind:"effort",aliases:["--reasoning-effort"]}],',
        "server.VRm"
      ),
  },
  {
    id: "server.aivault-qoder-cn-client-compat",
    file: "orcad-server.js",
    category: "history",
    description: "Map qoder-cn <-> qoder at aiVault RPC boundary so desktop/mobile UIs whose agent filter list lacks qoder-cn still display, search, resume, and delete qoder-cn sessions",
    detectPatched: (s) =>
      /__qcnIsPath/.test(s) &&
      /__qcnHits/.test(s) &&
      /__qcnRow\.agent==="qoder-cn"/.test(s),
    apply: (s) => {
      const qcnCheck =
        '((__fp)=>typeof __fp=="string"&&(/(?:^|[\\\\/])\\.qoder-cn(?:[\\\\/]|$)/.test(__fp)||Boolean(process.env.QODERCN_CONFIG_DIR?.trim()&&__fp.startsWith(process.env.QODERCN_CONFIG_DIR.trim()))))';
      let out = replaceExactOnce(
        s,
        /m=jWc\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)==="ipc"\?\{supportedAgents:\[\.\.\.Mj\]\}:\{supportedAgents:([A-Za-z_$][\w$]*)\?\?\(([A-Za-z_$][\w$]*)\?\.length\?\4:void 0\),supportsQoderHistory:([A-Za-z_$][\w$]*),supportsJcodeHistory:([A-Za-z_$][\w$]*)\}\),/,
        (full) => `${full.slice(0, -1)};m=m.includes("qoder")&&!m.includes("qoder-cn")?[...m,"qoder-cn"]:m;let `,
        "server.Ibs-expand-qoder-cn"
      );
      out = replaceExactOnce(
        out,
        /\{name:"aiVault\.searchSessions",requires:\["sessionSearch"\],permission:"workspace",share:"not-shared",params:qKn,handler:async\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)=>\{let ([A-Za-z_$][\w$]*)=sis\(\2\.clientKind\),([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)=>Ibs\(\1,\3,void 0,\{redact:!1,chatNamed:\5\}\);return bKe\(\2\)\?lis\(\4,\{query:\1\.titles===!1\?void 0:\1\.query,ensureHost:\(\)=>yAt\(\(\)=>\2\.runtime\.ensureStructuredAgentSessionHost\(\)\),transport:\3,opensChat:\5=>EFl\(\2,\5\)\}\):ais\(await \4\(\),\3\)\}\}/,
        (_, e, t, r, n, o) =>
          `{name:"aiVault.searchSessions",requires:["sessionSearch"],permission:"workspace",share:"not-shared",params:qKn,handler:async(${e},${t})=>{let ${r}=sis(${t}.clientKind),${n}=${o}=>Ibs(${e},${r},void 0,{redact:!1,chatNamed:${o}}),__qcnHits=await(bKe(${t})?lis(${n},{query:${e}.titles===!1?void 0:${e}.query,ensureHost:()=>yAt(()=>${t}.runtime.ensureStructuredAgentSessionHost()),transport:${r},opensChat:${o}=>EFl(${t},${o})}):ais(await ${n}(),${r}));return __qcnHits?.kind==="results"&&Array.isArray(__qcnHits.hits)&&!${e}.supportedAgents?.includes("qoder-cn")&&!${e}.filters?.agents?.includes("qoder-cn")?{...__qcnHits,hits:__qcnHits.hits.map(__h=>__h.agent==="qoder-cn"?{...__h,agent:"qoder"}:__h)}: __qcnHits}}`,
        "server.l4C-searchSessions"
      );
      out = replaceExactOnce(
        out,
        /\{name:"aiVault\.resolveSessionTitles",permission:"workspace",share:"not-shared",params:yUS,handler:\(([A-Za-z_$][\w$]*),\{runtime:([A-Za-z_$][\w$]*),signal:([A-Za-z_$][\w$]*)\}\)=>\2\.resolveAiVaultSessionTitles\(\1\.requests,\3\)\}/,
        (_, e, t, r) =>
          `{name:"aiVault.resolveSessionTitles",permission:"workspace",share:"not-shared",params:yUS,handler:(${e},{runtime:${t},signal:${r}})=>{let __qcnIsPath=${qcnCheck};return ${t}.resolveAiVaultSessionTitles(${e}.requests.map(__q=>__q.agent==="qoder"&&__qcnIsPath(__q.transcriptPath)?{...__q,agent:"qoder-cn"}:__q),${r})}}`,
        "server.l4C-resolveSessionTitles"
      );
      out = replaceExactOnce(
        out,
        /let ([A-Za-z_$][\w$]*)=Gpy\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)=>EFl\(\{clientKind:([A-Za-z_$][\w$]*),clientCapabilities:([A-Za-z_$][\w$]*)\},\3\),\5\?\.includes\(yui\)===!0\);return cUS\(([A-Za-z_$][\w$]*)\.executionHostId\?uUS\(\1,\6\.executionHostId\):\1,\6\.unlimited\?void 0:\6\.afterFingerprint,\6\.force\)/,
        (_, sVar, iVar, aVar, rVar, nVar, eVar) =>
          `let ${sVar}=Gpy(${iVar},${aVar}=>EFl({clientKind:${rVar},clientCapabilities:${nVar}},${aVar}),${nVar}?.includes(yui)===!0);${sVar}=${sVar}.sessions.some(__qcnRow=>__qcnRow.agent==="qoder-cn")?{...${sVar},sessions:${sVar}.sessions.map(__qcnRow=>__qcnRow.agent==="qoder-cn"?{...__qcnRow,agent:"qoder"}:__qcnRow)}:${sVar};return cUS(${eVar}.executionHostId?uUS(${sVar},${eVar}.executionHostId):${sVar},${eVar}.unlimited?void 0:${eVar}.afterFingerprint,${eVar}.force)`,
        "server.l4C-listSessions"
      );
      out = replaceExactOnce(
        out,
        /let ([A-Za-z_$][\w$]*)=\{agent:([A-Za-z_$][\w$]*)\.agent,\.\.\.\2\.sessionId\?\{sessionId:\2\.sessionId\}:\{\},\.\.\.\2\.fork\?\{fork:!0\}:\{\},filePath:\2\.filePath,codexHome:\2\.codexHome,executionHostId:X\};/,
        (_, rVar, eVar) =>
          `let __qcnIsPath=${qcnCheck},${rVar}={agent:${eVar}.agent==="qoder"&&__qcnIsPath(${eVar}.filePath)?"qoder-cn":${eVar}.agent,...${eVar}.sessionId?{sessionId:${eVar}.sessionId}:{},...${eVar}.fork?{fork:!0}:{},filePath:${eVar}.filePath,codexHome:${eVar}.codexHome,executionHostId:X};`,
        "server.l4C-prepareSessionResume"
      );
      out = replaceExactOnce(
        out,
        /\{name:"aiVault\.deleteSession",permission:"workspace",share:"not-shared",params:SUS,handler:\(([A-Za-z_$][\w$]*),\{runtime:([A-Za-z_$][\w$]*)\}\)=>\2\.deleteAiVaultSession\(\1\)\}/,
        (_, eVar, tVar) =>
          `{name:"aiVault.deleteSession",permission:"workspace",share:"not-shared",params:SUS,handler:(${eVar},{runtime:${tVar}})=>{let __qcnIsPath=${qcnCheck};return ${tVar}.deleteAiVaultSession(${eVar}.agent==="qoder"&&__qcnIsPath(${eVar}.filePath)?{...${eVar},agent:"qoder-cn"}:${eVar})}}`,
        "server.l4C-deleteSession"
      );
      return out;
    },
  },
  {
    id: "server.artifact-version-preflight",
    file: "orcad-server.js",
    category: "runtime",
    description: "Keep startup preflight (krb) aligned with installed .version after local patching while still verifying all bundled files",
    detectPatched: (s) =>
      /async function krb\(([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=\(0,[A-Za-z_$][\w$]*\.createHash\)\("sha256"\);for\(let [A-Za-z_$][\w$]* of await cad\(\1\)\)for await\(let [A-Za-z_$][\w$]* of\(0,[A-Za-z_$][\w$]*\.createReadStream\)\(\(0,[A-Za-z_$][\w$]*\.join\)\(\1,[A-Za-z_$][\w$]*\)\)\)\2\.update\([A-Za-z_$][\w$]*\);return await jrb\(\1\)\}/.test(
        s
      ),
    apply: (s) =>
      replaceExactOnce(
        s,
        /(async function krb\(([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=\(0,[A-Za-z_$][\w$]*\.createHash\)\("sha256"\);for\(let [A-Za-z_$][\w$]* of await cad\(\2\)\)for await\(let [A-Za-z_$][\w$]* of\(0,[A-Za-z_$][\w$]*\.createReadStream\)\(\(0,[A-Za-z_$][\w$]*\.join\)\(\2,[A-Za-z_$][\w$]*\)\)\)\3\.update\([A-Za-z_$][\w$]*\);)return`\$\{cyt\}\+\$\{\3\.digest\("hex"\)\.slice\(0,12\)\}`\}/,
        (_, prefix, argName) => `${prefix}return await jrb(${argName})}`,
        "server.krb-artifact-version"
      ),
  },
];
