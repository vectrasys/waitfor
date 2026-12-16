// On-the-fly JavaScript Profile & Custom Detector DSL loader.

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function getGlobalProfilesDir() {
  if (process.env.WAITFOR_HOME) {
    return path.join(process.env.WAITFOR_HOME, "profiles");
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "waitfor", "profiles");
}

export function getProjectProfilesDir(cwd = process.cwd()) {
  return path.join(cwd, ".waitfor");
}

// Builder passed to profile factories: defineProfile("name", (w, vars) => ({ ok: [...], fail: [...] }))
export function createConditionBuilder() {
  return {
    tcp(target, port) {
      if (port != null) return { kind: "tcp", host: String(target), port: Number(port), spec: `tcp:${target}:${port}` };
      return `tcp:${target}`;
    },
    portFree(target, port) {
      if (port != null) return { kind: "port-free", host: String(target), port: Number(port), spec: `port-free:${target}:${port}` };
      return `port-free:${target}`;
    },
    http(url, opts = {}) {
      return {
        kind: "http",
        url,
        method: opts.method || "GET",
        status: opts.status ?? null,
        contains: opts.contains ?? null,
        jsonPath: opts.jsonPath ?? null,
        jsonExpected: opts.jsonExpected ?? null,
        spec: `http:${url}`,
      };
    },
    pidExit(pid) {
      return { kind: "pid-exit", pid: Number(pid), spec: `pid-exit:${pid}` };
    },
    fileExists(filePath) {
      return { kind: "file-exists", path: String(filePath), spec: `file-exists:${filePath}` };
    },
    fileStable(filePath, window = "2s") {
      return `file-stable:${filePath}:${window}`;
    },
    log(filePath, pattern, opts = {}) {
      const regex = pattern instanceof RegExp ? pattern : new RegExp(String(pattern));
      return {
        kind: "log",
        path: String(filePath),
        regex,
        fromStart: Boolean(opts.fromStart),
        spec: `log:${filePath}~${regex.toString()}`,
      };
    },
    cmd(command) {
      return { kind: "cmd", command: String(command), spec: `cmd:${command}` };
    },
    ghPr(number, state = "green", repo = null) {
      return {
        kind: "gh-pr",
        repo,
        number: String(number),
        state,
        spec: `gh-pr:${repo ? `${repo}#` : ""}${number}:${state}`,
      };
    },
    memFree(expr) {
      return `mem-free:${expr}`;
    },
    cpu(expr) {
      return `cpu:${expr}`;
    },
    custom(kind, target, extra = {}) {
      return {
        kind: String(kind).toLowerCase(),
        target: target ?? "",
        ...extra,
        spec: `${kind}:${target ?? ""}`,
      };
    },
  };
}

async function listJsFiles(dir) {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && /\.(m?js)$/.test(e.name))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

export async function loadDslRegistry({ cwd = process.cwd(), extraFiles = [] } = {}) {
  const profiles = new Map();
  const detectors = new Map();
  const loadedFiles = [];
  const errors = [];

  const globalDir = getGlobalProfilesDir();
  const projectDir = getProjectProfilesDir(cwd);

  const candidates = [
    ...(await listJsFiles(globalDir)).map((file) => ({ file, scope: "global" })),
    ...(await listJsFiles(projectDir)).map((file) => ({ file, scope: "project" })),
    ...extraFiles.map((file) => ({ file: path.resolve(cwd, file), scope: "explicit" })),
  ];

  // Deduplicate by resolved path while preserving override order (project overrides global).
  const seen = new Set();
  for (const item of candidates) {
    const abs = path.resolve(item.file);
    if (seen.has(abs) || !fs.existsSync(abs)) continue;
    seen.add(abs);

    const registerProfile = (name, factoryOrObj, meta = {}) => {
      if (!name || typeof name !== "string") {
        throw new Error(`defineProfile requires a string name in ${abs}`);
      }
      profiles.set(name, {
        name,
        source: abs,
        scope: item.scope,
        description: meta.description || (typeof factoryOrObj === "object" ? factoryOrObj.description : "") || "",
        factory: typeof factoryOrObj === "function" ? factoryOrObj : () => factoryOrObj,
      });
    };

    const registerDetector = (name, factory, meta = {}) => {
      if (!name || typeof name !== "string" || typeof factory !== "function") {
        throw new Error(`defineDetector requires (name, factory) in ${abs}`);
      }
      const key = name.toLowerCase();
      detectors.set(key, {
        name: key,
        source: abs,
        scope: item.scope,
        description: meta.description || "",
        factory,
      });
    };

    // Temporarily expose clean globals so profiles work with zero boilerplate imports.
    const prevDefineProfile = globalThis.defineProfile;
    const prevDefineDetector = globalThis.defineDetector;
    globalThis.defineProfile = registerProfile;
    globalThis.defineDetector = registerDetector;

    try {
      const url = `${pathToFileURL(abs).href}?t=${Date.now()}`;
      const mod = await import(url);
      if (typeof mod.default === "function") {
        await mod.default({
          defineProfile: registerProfile,
          defineDetector: registerDetector,
        });
      } else if (mod.default && typeof mod.default === "object") {
        const defaultName = mod.default.name || path.basename(abs).replace(/\.(m?js)$/, "");
        registerProfile(defaultName, mod.default, { description: mod.default.description });
      }
      loadedFiles.push({ file: abs, scope: item.scope });
    } catch (err) {
      errors.push({ file: abs, message: err.message });
    } finally {
      if (prevDefineProfile === undefined) delete globalThis.defineProfile;
      else globalThis.defineProfile = prevDefineProfile;
      if (prevDefineDetector === undefined) delete globalThis.defineDetector;
      else globalThis.defineDetector = prevDefineDetector;
    }
  }

  return {
    profiles,
    detectors,
    detectorFactories: new Map([...detectors.entries()].map(([k, v]) => [k, v.factory])),
    loadedFiles,
    errors,
    dirs: { globalDir, projectDir },
  };
}

export function resolveProfile(registry, name, vars = {}) {
  const entry = registry.profiles.get(name);
  if (!entry) {
    throw new Error(
      `Profile "${name}" not found. Checked ${registry.dirs.globalDir} and ${registry.dirs.projectDir}. Run "waitfor profiles" to inspect available profiles.`
    );
  }
  const builder = createConditionBuilder();
  const plan = entry.factory(builder, vars);
  if (!plan || typeof plan !== "object") {
    throw new Error(`Profile "${name}" must return an object with ok / okAny / fail conditions`);
  }
  return {
    name: entry.name,
    source: entry.source,
    description: plan.description || entry.description || "",
    ok: Array.isArray(plan.ok) ? plan.ok.filter(Boolean) : [],
    okAny: Array.isArray(plan.okAny) ? plan.okAny.filter(Boolean) : [],
    fail: Array.isArray(plan.fail) ? plan.fail.filter(Boolean) : [],
    timeout: plan.timeout ?? null,
    interval: plan.interval ?? null,
    backoff: Boolean(plan.backoff),
  };
}

export async function scaffoldProfile(name, { scope = "project", cwd = process.cwd() } = {}) {
  const cleanName = String(name || "").trim().replace(/[^a-zA-Z0-9_-]/g, "-");
  if (!cleanName) throw new Error("Profile name is required");
  const dir = scope === "global" ? getGlobalProfilesDir() : getProjectProfilesDir(cwd);
  await fsp.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${cleanName}.js`);
  if (fs.existsSync(filePath)) {
    throw new Error(`Profile file already exists: ${filePath}`);
  }
  const template = `// waitfor JS DSL profile: ${cleanName}
// Run with: waitfor --profile ${cleanName} --var port=3000 --var log=dev.log

defineProfile("${cleanName}", (w, vars) => {
  const port = vars.port || 3000;
  const logFile = vars.log || "dev.log";
  const fail = [w.log(logFile, /EADDRINUSE|FATAL|SyntaxError/)];
  if (vars.pid) {
    fail.push(w.pidExit(vars.pid));
  }
  return {
    description: "Wait for local service on port and ready log line",
    ok: [
      w.http(\`http://localhost:\${port}/health\`, { status: 200 }),
      w.log(logFile, /ready|listening/i),
    ],
    fail,
    timeout: "60s",
  };
});
`;
  await fsp.writeFile(filePath, template, "utf8");
  return filePath;
}
