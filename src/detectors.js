// Built-in deterministic detectors + custom JS detector registry.

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseDuration, formatDuration, parseBytes, formatBytes } from "./duration.js";
import {
  tcpConnect,
  isPidAlive,
  execCmd,
  shell,
  safeStat,
  getJsonPath,
  sampleCpuTimes,
  calcCpuPercent,
  firstLine,
  createDslHelpers,
} from "./helpers.js";

function parseHostPort(raw, defaultHost = "127.0.0.1") {
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) {
    return { host: defaultHost, port: Number(s) };
  }
  const idx = s.lastIndexOf(":");
  if (idx === -1) {
    throw new Error(`Invalid host:port "${raw}"`);
  }
  const host = s.slice(0, idx).replace(/^\[|\]$/g, "") || defaultHost;
  const port = Number(s.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port in "${raw}"`);
  }
  return { host, port };
}

function parseHttpSpec(raw) {
  let url = String(raw).trim();
  if (url.startsWith("http:") && (url.startsWith("http:http://") || url.startsWith("http:https://"))) {
    url = url.slice(5);
  }
  const opts = {
    method: "GET",
    status: null,
    contains: null,
    jsonPath: null,
    jsonExpected: null,
  };
  const bracket = url.match(/^(https?:\/\/.+?)\[([^\]]+)\]$/);
  if (bracket) {
    url = bracket[1];
    const parts = bracket[2].split(",").map((s) => s.trim()).filter(Boolean);
    for (const p of parts) {
      const eq = p.indexOf("=");
      if (eq === -1) continue;
      const k = p.slice(0, eq).trim().toLowerCase();
      const v = p.slice(eq + 1).trim();
      if (k === "status") opts.status = v;
      else if (k === "method") opts.method = v.toUpperCase();
      else if (k === "contains") opts.contains = v;
      else if (k === "json") {
        const dbl = v.indexOf("==");
        if (dbl !== -1) {
          opts.jsonPath = v.slice(0, dbl).trim();
          opts.jsonExpected = v.slice(dbl + 2).trim();
        } else {
          opts.jsonPath = v;
        }
      }
    }
  }
  return { url, ...opts };
}

function statusMatches(code, expected) {
  if (!expected) return code >= 200 && code < 300;
  const str = String(expected).trim();
  for (const part of str.split("|")) {
    const p = part.trim();
    const range = p.match(/^(\d+)-(\d+)$/);
    if (range) {
      if (code >= Number(range[1]) && code <= Number(range[2])) return true;
    } else if (/^\d+$/.test(p)) {
      if (code === Number(p)) return true;
    }
  }
  return false;
}

function parseLogSpec(raw, globalFromStart = false) {
  // Format: path~/regex/flags or path~pattern
  const tilde = raw.indexOf("~/");
  let filePath;
  let patternStr;
  let flags = "";
  if (tilde !== -1) {
    filePath = raw.slice(0, tilde);
    const rest = raw.slice(tilde + 2);
    const lastSlash = rest.lastIndexOf("/");
    if (lastSlash === -1) {
      throw new Error(`Invalid log spec "${raw}" (missing closing "/" in regex)`);
    }
    patternStr = rest.slice(0, lastSlash);
    flags = rest.slice(lastSlash + 1);
  } else {
    const simple = raw.indexOf("~");
    if (simple === -1) {
      throw new Error(`Invalid log spec "${raw}" (expected log:<path>~/<regex>/)`);
    }
    filePath = raw.slice(0, simple);
    patternStr = raw.slice(simple + 1);
  }
  let fromStart = globalFromStart;
  if (flags.includes("^")) {
    fromStart = true;
    flags = flags.replaceAll("^", "");
  }
  return {
    path: filePath.trim(),
    regex: new RegExp(patternStr, flags),
    fromStart,
  };
}

function parseFileStableSpec(raw) {
  // Support paths with colons only sparingly: split from last colon if duration matches
  const lastColon = raw.lastIndexOf(":");
  if (lastColon > 1) {
    const maybeDur = raw.slice(lastColon + 1);
    try {
      const windowMs = parseDuration(maybeDur);
      return { path: raw.slice(0, lastColon), windowMs };
    } catch {
      // Fall through to default window
    }
  }
  return { path: raw, windowMs: 2000 };
}

function parseGhPrSpec(raw) {
  // Formats: "142:green", "owner/repo#142:red", "142" (defaults to green)
  const parts = String(raw).split(":");
  const ref = parts[0].trim();
  const state = (parts[1] || "green").trim().toLowerCase();
  if (!["green", "red", "merged"].includes(state)) {
    throw new Error(`Invalid gh-pr state "${state}" (expected green, red, or merged)`);
  }
  let repo = null;
  let number = ref;
  if (ref.includes("#")) {
    const [r, n] = ref.split("#");
    repo = r.trim();
    number = n.trim();
  }
  if (!/^\d+$/.test(number)) {
    throw new Error(`Invalid PR number in "${raw}"`);
  }
  return { repo, number, state };
}

// Parse a CLI string OR a structured DSL object into a normalized descriptor.
export function parseCondition(input, opts = {}) {
  if (input && typeof input === "object" && input.kind) {
    return {
      ...input,
      spec: input.spec || `${input.kind}:${input.label || input.target || input.url || input.path || ""}`,
    };
  }
  const raw = String(input || "").trim();
  if (!raw) throw new Error("Empty condition spec");

  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    return { kind: "http", spec: raw, ...parseHttpSpec(raw) };
  }
  const colon = raw.indexOf(":");
  if (colon === -1) {
    if (/^\d+$/.test(raw)) {
      return { kind: "tcp", spec: `tcp:127.0.0.1:${raw}`, host: "127.0.0.1", port: Number(raw) };
    }
    throw new Error(`Unknown condition format "${raw}" (expected kind:target, e.g. tcp:3000 or http://...)`);
  }

  const kind = raw.slice(0, colon).toLowerCase();
  const target = raw.slice(colon + 1);

  switch (kind) {
    case "tcp":
    case "port": {
      const hp = parseHostPort(target);
      return { kind: "tcp", spec: raw, ...hp };
    }
    case "port-free": {
      const hp = parseHostPort(target);
      return { kind: "port-free", spec: raw, ...hp };
    }
    case "http": {
      return { kind: "http", spec: raw, ...parseHttpSpec(target) };
    }
    case "pid":
    case "pid-exit": {
      const pid = Number(target.trim());
      if (!Number.isInteger(pid) || pid <= 0) {
        throw new Error(`Invalid PID "${target}"`);
      }
      return { kind: "pid-exit", spec: raw, pid };
    }
    case "file":
    case "file-exists": {
      return { kind: "file-exists", spec: raw, path: target.trim() };
    }
    case "file-stable": {
      return { kind: "file-stable", spec: raw, ...parseFileStableSpec(target.trim()) };
    }
    case "log": {
      return { kind: "log", spec: raw, ...parseLogSpec(target, Boolean(opts.fromStart)) };
    }
    case "cmd": {
      return { kind: "cmd", spec: raw, command: target.trim() };
    }
    case "gh-pr": {
      return { kind: "gh-pr", spec: raw, ...parseGhPrSpec(target) };
    }
    case "mem-free": {
      const m = target.trim().match(/^([<>]=?)\s*(.+)$/);
      if (!m) throw new Error(`Invalid mem-free spec "${raw}" (expected e.g. mem-free:>4G)`);
      return { kind: "mem-free", spec: raw, op: m[1], bytes: parseBytes(m[2]) };
    }
    case "cpu": {
      const m = target.trim().match(/^([<>]=?)\s*(\d+(?:\.\d+)?)%?(?::(.+))?$/);
      if (!m) throw new Error(`Invalid cpu spec "${raw}" (expected e.g. cpu:<30%:3s)`);
      return {
        kind: "cpu",
        spec: raw,
        op: m[1],
        threshold: Number(m[2]),
        windowMs: m[3] ? parseDuration(m[3]) : 2000,
      };
    }
    default:
      // Allow custom detectors registered via JS DSL!
      return { kind, spec: raw, target };
  }
}

function compareOp(actual, op, expected) {
  switch (op) {
    case "<": return actual < expected;
    case "<=": return actual <= expected;
    case ">": return actual > expected;
    case ">=": return actual >= expected;
    default: return false;
  }
}

// Instantiate a live stateful detector from a normalized condition.
export function createDetector(cond, customDetectors = new Map(), onWake = () => {}) {
  switch (cond.kind) {
    case "tcp":
      return {
        cond,
        async check() {
          const res = await tcpConnect(cond.host, cond.port);
          return { matched: res.ok, detail: res.detail };
        },
        cleanup() {},
      };

    case "port-free":
      return {
        cond,
        async check() {
          const res = await tcpConnect(cond.host, cond.port, 800);
          if (!res.ok) {
            return { matched: true, detail: `port ${cond.host}:${cond.port} is free` };
          }
          return { matched: false, detail: `port ${cond.host}:${cond.port} still in use` };
        },
        cleanup() {},
      };

    case "http":
      return {
        cond,
        async check(signal) {
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 5000);
            const onOuterAbort = () => ctrl.abort();
            signal?.addEventListener("abort", onOuterAbort, { once: true });
            try {
              const res = await fetch(cond.url, {
                method: cond.method || "GET",
                signal: ctrl.signal,
              });
              const statusOk = statusMatches(res.status, cond.status);
              if (!statusOk) {
                return { matched: false, detail: `HTTP ${res.status} (want ${cond.status || "2xx"})` };
              }
              if (cond.contains || cond.jsonPath) {
                const body = await res.text();
                if (cond.contains && !body.includes(cond.contains)) {
                  return { matched: false, detail: `HTTP ${res.status}, body missing "${cond.contains}"` };
                }
                if (cond.jsonPath) {
                  let parsed;
                  try {
                    parsed = JSON.parse(body);
                  } catch {
                    return { matched: false, detail: `HTTP ${res.status}, non-JSON body` };
                  }
                  const val = getJsonPath(parsed, cond.jsonPath);
                  if (cond.jsonExpected != null) {
                    if (String(val) !== String(cond.jsonExpected)) {
                      return {
                        matched: false,
                        detail: `HTTP ${res.status}, ${cond.jsonPath}=${JSON.stringify(val)} != ${cond.jsonExpected}`,
                      };
                    }
                  } else if (!val) {
                    return { matched: false, detail: `HTTP ${res.status}, ${cond.jsonPath} is falsy` };
                  }
                }
              }
              return { matched: true, detail: `HTTP ${res.status} OK` };
            } finally {
              clearTimeout(timer);
              signal?.removeEventListener("abort", onOuterAbort);
            }
          } catch (err) {
            return { matched: false, detail: err.cause?.code || err.code || err.message };
          }
        },
        cleanup() {},
      };

    case "pid-exit":
      return {
        cond,
        async check() {
          const alive = isPidAlive(cond.pid);
          if (!alive) {
            return { matched: true, detail: `PID ${cond.pid} exited` };
          }
          return { matched: false, detail: `PID ${cond.pid} running` };
        },
        cleanup() {},
      };

    case "file-exists": {
      const targetPath = path.resolve(cond.path);
      const dir = path.dirname(targetPath);
      let watcher = null;
      try {
        if (fs.existsSync(dir)) {
          watcher = fs.watch(dir, { persistent: false }, () => onWake());
          watcher.on("error", () => {});
        }
      } catch {
        watcher = null;
      }
      return {
        cond,
        async check() {
          const st = await safeStat(targetPath);
          if (st) {
            return { matched: true, detail: `exists (${formatBytes(st.size)})` };
          }
          return { matched: false, detail: "not found yet" };
        },
        cleanup() {
          try { watcher?.close(); } catch {}
        },
      };
    }

    case "file-stable": {
      const targetPath = path.resolve(cond.path);
      let lastSize = null;
      let lastMtime = null;
      let stableSince = null;
      return {
        cond,
        async check() {
          const st = await safeStat(targetPath);
          if (!st) {
            lastSize = null;
            lastMtime = null;
            stableSince = null;
            return { matched: false, detail: "waiting for file to appear" };
          }
          const now = Date.now();
          if (st.size !== lastSize || st.mtimeMs !== lastMtime) {
            lastSize = st.size;
            lastMtime = st.mtimeMs;
            stableSince = now;
            return { matched: false, detail: `growing (${formatBytes(st.size)})` };
          }
          const heldMs = now - stableSince;
          if (heldMs >= cond.windowMs) {
            return {
              matched: true,
              detail: `stable ${formatDuration(heldMs)} (${formatBytes(st.size)})`,
            };
          }
          return {
            matched: false,
            detail: `steady ${formatDuration(heldMs)}/${formatDuration(cond.windowMs)} (${formatBytes(st.size)})`,
          };
        },
        cleanup() {},
      };
    }

    case "log": {
      const targetPath = path.resolve(cond.path);
      const regex = cond.regex instanceof RegExp ? cond.regex : new RegExp(cond.pattern || cond.regex);
      let initialized = false;
      let offset = 0;
      let remainder = "";
      let lastLine = "";
      let watcher = null;

      const attachWatcher = () => {
        if (watcher) return;
        const dir = path.dirname(targetPath);
        try {
          if (fs.existsSync(dir)) {
            watcher = fs.watch(dir, { persistent: false }, (_ev, filename) => {
              if (!filename || filename === path.basename(targetPath)) {
                onWake();
              }
            });
            watcher.on("error", () => {});
          }
        } catch {
          watcher = null;
        }
      };
      attachWatcher();

      return {
        cond,
        async check() {
          attachWatcher();
          const st = await safeStat(targetPath);
          if (!st) {
            if (!initialized) {
              initialized = true;
              offset = 0;
            }
            return { matched: false, detail: "waiting for log file" };
          }
          if (!initialized) {
            initialized = true;
            offset = cond.fromStart ? 0 : st.size;
          }
          if (st.size < offset) {
            // File rotated or truncated.
            offset = 0;
            remainder = "";
          }
          if (st.size > offset) {
            const length = st.size - offset;
            const fh = await fsp.open(targetPath, "r");
            let chunk = "";
            try {
              const buf = Buffer.alloc(length);
              await fh.read(buf, 0, length, offset);
              chunk = buf.toString("utf8");
            } finally {
              await fh.close();
            }
            offset = st.size;
            const combined = remainder + chunk;
            const lines = combined.split(/\r?\n/);
            remainder = combined.endsWith("\n") ? "" : (lines.pop() || "");
            for (const line of lines) {
              if (line.trim()) lastLine = line.trim();
              if (regex.test(line)) {
                return { matched: true, detail: firstLine(line) };
              }
            }
            // Also test incomplete trailing line (common when prompts/logs flush without newline).
            if (remainder && regex.test(remainder)) {
              return { matched: true, detail: firstLine(remainder) };
            }
          }
          return {
            matched: false,
            detail: lastLine ? `last: ${firstLine(lastLine, 90)}` : `watching (${formatBytes(st.size)})`,
          };
        },
        cleanup() {
          try { watcher?.close(); } catch {}
        },
      };
    }

    case "cmd":
      return {
        cond,
        async check(signal) {
          const res = await shell(cond.command, { signal, timeoutMs: 15_000 });
          const snippet = firstLine(res.stdout || res.stderr) || `exit ${res.code}`;
          return { matched: res.code === 0, detail: snippet };
        },
        cleanup() {},
      };

    case "gh-pr":
      return {
        cond,
        async check(signal) {
          const args = ["pr", "view", cond.number];
          if (cond.repo) args.push("-R", cond.repo);
          args.push("--json", "state,mergedAt,statusCheckRollup");
          const res = await execCmd("gh", args, { signal, timeoutMs: 15_000 });
          if (res.code !== 0) {
            return { matched: false, detail: firstLine(res.stderr) || `gh exit ${res.code}` };
          }
          let data;
          try {
            data = JSON.parse(res.stdout);
          } catch {
            return { matched: false, detail: "invalid JSON from gh" };
          }
          if (cond.state === "merged") {
            const merged = data.state === "MERGED" || Boolean(data.mergedAt);
            return { matched: merged, detail: `PR #${cond.number} state=${data.state}` };
          }
          const checks = Array.isArray(data.statusCheckRollup) ? data.statusCheckRollup : [];
          const failStates = new Set([
            "FAILURE",
            "ERROR",
            "TIMED_OUT",
            "CANCELLED",
            "STARTUP_FAILURE",
            "ACTION_REQUIRED",
          ]);
          const pendingStates = new Set([
            "IN_PROGRESS",
            "QUEUED",
            "PENDING",
            "WAITING",
            "REQUESTED",
            "EXPECTED",
          ]);
          let failed = [];
          let pending = 0;
          let passed = 0;
          for (const c of checks) {
            const verdict = String(c.conclusion || c.state || c.status || "").toUpperCase();
            if (failStates.has(verdict)) {
              failed.push(c.name || c.context || "check");
            } else if (pendingStates.has(verdict) || !verdict) {
              pending++;
            } else {
              passed++;
            }
          }
          if (cond.state === "red") {
            if (failed.length > 0) {
              return { matched: true, detail: `failed: ${failed.slice(0, 3).join(", ")}` };
            }
            return { matched: false, detail: `checks: ${passed} pass, ${pending} pending` };
          }
          // green
          const allGreen = checks.length > 0 && pending === 0 && failed.length === 0;
          return {
            matched: allGreen,
            detail: `checks: ${passed}/${checks.length} pass, ${pending} pending, ${failed.length} fail`,
          };
        },
        cleanup() {},
      };

    case "mem-free":
      return {
        cond,
        async check() {
          const free = os.freemem();
          const ok = compareOp(free, cond.op, cond.bytes);
          return {
            matched: ok,
            detail: `free ${formatBytes(free)} (want ${cond.op}${formatBytes(cond.bytes)})`,
          };
        },
        cleanup() {},
      };

    case "cpu": {
      let prev = sampleCpuTimes();
      let heldSince = null;
      return {
        cond,
        async check() {
          const curr = sampleCpuTimes();
          const pct = calcCpuPercent(prev, curr);
          prev = curr;
          const now = Date.now();
          if (compareOp(pct, cond.op, cond.threshold)) {
            if (!heldSince) heldSince = now;
            const heldMs = now - heldSince;
            if (heldMs >= cond.windowMs) {
              return { matched: true, detail: `CPU ${pct.toFixed(1)}% for ${formatDuration(heldMs)}` };
            }
            return {
              matched: false,
              detail: `CPU ${pct.toFixed(1)}% (${formatDuration(heldMs)}/${formatDuration(cond.windowMs)})`,
            };
          }
          heldSince = null;
          return { matched: false, detail: `CPU ${pct.toFixed(1)}% (want ${cond.op}${cond.threshold}%)` };
        },
        cleanup() {},
      };
    }

    default: {
      const factory = customDetectors.get(cond.kind);
      if (!factory) {
        throw new Error(`Unknown detector "${cond.kind}". Run "waitfor profiles" to see loaded custom detectors.`);
      }
      const helpers = createDslHelpers();
      const instance = factory(cond, helpers);
      if (!instance || typeof instance.check !== "function") {
        throw new Error(`Custom detector "${cond.kind}" must return { check() }`);
      }
      return {
        cond,
        async check(signal) {
          const res = await instance.check(signal);
          if (typeof res === "boolean") return { matched: res, detail: res ? "matched" : "waiting" };
          return { matched: Boolean(res?.matched), detail: String(res?.detail || "") };
        },
        cleanup() {
          try { instance.cleanup?.(); } catch {}
        },
      };
    }
  }
}
