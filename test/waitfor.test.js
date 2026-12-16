import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, "../bin/waitfor.js");

function runCli(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: opts.cwd || process.cwd(),
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("tcp and port-free detectors work on live ephemeral port", async () => {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  const openRes = await runCli(["--ok", `tcp:127.0.0.1:${port}`, "--timeout", "3s", "--json"]);
  assert.equal(openRes.code, 0);
  const openJson = JSON.parse(openRes.stdout);
  assert.equal(openJson.outcome, "ok");
  assert.equal(openJson.matched.kind, "tcp");

  setTimeout(() => server.close(), 200);
  const freeRes = await runCli(["--ok", `port-free:127.0.0.1:${port}`, "--interval", "50ms", "--timeout", "3s", "--json"]);
  assert.equal(freeRes.code, 0);
  const freeJson = JSON.parse(freeRes.stdout);
  assert.equal(freeJson.outcome, "ok");
  assert.equal(freeJson.matched.kind, "port-free");
});

test("http detector matches status, body substring, and JSON path", async () => {
  let ready = false;
  const srv = http.createServer((req, res) => {
    if (!ready) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ state: "booting" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ state: "ready", service: "api" }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  setTimeout(() => { ready = true; }, 220);

  try {
    const res = await runCli([
      "--ok",
      `http://127.0.0.1:${port}/health[status=200,contains=api,json=state==ready]`,
      "--interval",
      "60ms",
      "--timeout",
      "4s",
      "--json",
    ]);
    assert.equal(res.code, 0);
    const data = JSON.parse(res.stdout);
    assert.equal(data.outcome, "ok");
    assert.equal(data.matched.kind, "http");
  } finally {
    srv.close();
  }
});

test("log fail-fast guard trips immediately with exit code 2", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "waitfor-log-"));
  const logFile = path.join(dir, "app.log");
  await fs.writeFile(logFile, "booting...\n");

  setTimeout(async () => {
    await fs.appendFile(logFile, "FATAL: port already in use\n");
  }, 180);

  const res = await runCli([
    "--ok",
    `log:${logFile}~/Server ready/`,
    "--fail",
    `log:${logFile}~/FATAL|EADDRINUSE/`,
    "--interval",
    "50ms",
    "--timeout",
    "5s",
    "--json",
  ]);
  assert.equal(res.code, 2);
  const data = JSON.parse(res.stdout);
  assert.equal(data.outcome, "fail");
  assert.equal(data.exit_code, 2);
  assert.match(data.matched.detail, /FATAL/);
  assert.ok(data.elapsed_ms < 2500, `expected fast fail, got ${data.elapsed_ms}ms`);
});

test("pid-exit guard trips fail-fast when watched child exits", async () => {
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(1), 180)"]);
  const res = await runCli([
    "--ok",
    "cmd:exit 1",
    "--fail",
    `pid-exit:${sleeper.pid}`,
    "--interval",
    "50ms",
    "--timeout",
    "5s",
    "--json",
  ]);
  assert.equal(res.code, 2);
  const data = JSON.parse(res.stdout);
  assert.equal(data.outcome, "fail");
  assert.equal(data.matched.kind, "pid-exit");
});

test("file-stable waits until writes stop", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "waitfor-stable-"));
  const out = path.join(dir, "video.bin");
  await fs.writeFile(out, "chunk1");
  setTimeout(() => fs.appendFile(out, "chunk2"), 120);

  const res = await runCli([
    "--ok",
    `file-stable:${out}:300ms`,
    "--interval",
    "60ms",
    "--timeout",
    "4s",
    "--json",
  ]);
  assert.equal(res.code, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.outcome, "ok");
  assert.ok(data.elapsed_ms >= 350);
});

test("timeout returns exit code 124 with pending list", async () => {
  const res = await runCli([
    "--ok",
    "cmd:exit 1",
    "--interval",
    "50ms",
    "--timeout",
    "250ms",
    "--json",
  ]);
  assert.equal(res.code, 124);
  const data = JSON.parse(res.stdout);
  assert.equal(data.outcome, "timeout");
  assert.equal(data.pending.length, 1);
});

test("on-the-fly JS DSL loads project profiles and custom detectors", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "waitfor-dsl-"));
  const wfDir = path.join(dir, ".waitfor");
  await fs.mkdir(wfDir, { recursive: true });
  const flagFile = path.join(dir, "state.json");
  await fs.writeFile(flagFile, JSON.stringify({ status: "running" }));

  const profileCode = `
import fs from "node:fs/promises";
defineDetector("state-json", (spec) => {
  const [file, want] = spec.target.split("=");
  return {
    async check() {
      const obj = JSON.parse(await fs.readFile(file, "utf8"));
      return { matched: obj.status === want, detail: "status=" + obj.status };
    },
  };
}, { description: "Check status field in JSON file" });

defineProfile("my-job", (w, vars) => ({
  description: "Custom DSL job watcher",
  ok: [w.custom("state-json", vars.file + "=done")],
  fail: [w.custom("state-json", vars.file + "=error")],
  timeout: "4s",
  interval: "50ms",
}));
`;
  await fs.writeFile(path.join(wfDir, "job.js"), profileCode, "utf8");

  // Verify discovery via "waitfor profiles --json"
  const listRes = await runCli(["profiles", "--json"], {
    cwd: dir,
    env: { WAITFOR_HOME: path.join(dir, ".global-empty") },
  });
  assert.equal(listRes.code, 0);
  const listed = JSON.parse(listRes.stdout);
  assert.equal(listed.profiles.length, 1);
  assert.equal(listed.profiles[0].name, "my-job");
  assert.equal(listed.detectors[0].name, "state-json");

  // Flip status to done after 150ms
  setTimeout(() => fs.writeFile(flagFile, JSON.stringify({ status: "done" })), 150);

  const runRes = await runCli(
    ["--profile", "my-job", "--var", `file=${flagFile}`, "--json"],
    { cwd: dir, env: { WAITFOR_HOME: path.join(dir, ".global-empty") } }
  );
  assert.equal(runRes.code, 0);
  const data = JSON.parse(runRes.stdout);
  assert.equal(data.outcome, "ok");
  assert.equal(data.profile, "my-job");
  assert.equal(data.matched.detail, "status=done");
});
