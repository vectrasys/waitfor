// Deterministic OS, process, network, and filesystem helpers shared by detectors and JS DSL.

import net from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import { spawn } from "node:child_process";

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function tcpConnect(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, detail });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true, `connected ${host}:${port}`));
    socket.once("timeout", () => finish(false, `timeout ${host}:${port}`));
    socket.once("error", (err) => finish(false, err.code || err.message));
    socket.connect(port, host);
  });
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return err && err.code === "EPERM";
  }
}

export function execCmd(command, args = [], opts = {}) {
  return new Promise((resolve) => {
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const child = spawn(command, args, {
      cwd: opts.cwd || process.cwd(),
      env: opts.env || process.env,
      shell: Boolean(opts.shell),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, timeoutMs)
      : null;

    const onAbort = () => {
      child.kill("SIGTERM");
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 65_536) stdout = stdout.slice(-65_536);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 65_536) stderr = stderr.slice(-65_536);
    });

    child.once("error", (err) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code: -1, stdout, stderr: err.message, timedOut: false });
    });

    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

export function shell(command, opts = {}) {
  return execCmd(command, [], { ...opts, shell: true });
}

export async function safeStat(filePath) {
  try {
    return await fs.stat(filePath);
  } catch {
    return null;
  }
}

export async function readTail(filePath, maxBytes = 8192) {
  try {
    const st = await fs.stat(filePath);
    const start = Math.max(0, st.size - maxBytes);
    const length = st.size - start;
    if (length <= 0) return "";
    const fh = await fs.open(filePath, "r");
    try {
      const buf = Buffer.alloc(length);
      await fh.read(buf, 0, length, start);
      return buf.toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return "";
  }
}

export function getJsonPath(obj, dotPath) {
  const parts = String(dotPath).split(".").filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[p];
  }
  return cur;
}

export function sampleCpuTimes() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
  }
  return { idle, total };
}

export function calcCpuPercent(prev, curr) {
  const totalDelta = curr.total - prev.total;
  const idleDelta = curr.idle - prev.idle;
  if (totalDelta <= 0) return 0;
  return Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100));
}

export function firstLine(str, maxLen = 140) {
  const line = String(str || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean) || "";
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

export function createDslHelpers() {
  return {
    exec: execCmd,
    shell,
    fetch: globalThis.fetch,
    stat: safeStat,
    readTail,
    tcpConnect,
    isPidAlive,
    getJsonPath,
    sleep,
  };
}
