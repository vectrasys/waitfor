#!/usr/bin/env node
// waitfor — deterministic CLI & TUI event waiter with ok/fail composition and JS DSL profiles.

import fs from "node:fs";
import path from "node:path";
import { parseDuration, formatDuration } from "../src/duration.js";
import { loadDslRegistry, resolveProfile, scaffoldProfile } from "../src/dsl.js";
import { runWait, EXIT_OK, EXIT_USAGE, EXIT_FAIL, EXIT_TIMEOUT, EXIT_SIGINT } from "../src/engine.js";
import { createTui } from "../src/tui.js";
import { sendNotification, runThenHook } from "../src/notify.js";

const VERSION = "0.1.0";

const HELP = `waitfor v${VERSION} — deterministic CLI & TUI event waiter with ok/fail guards and JS DSL

USAGE
  waitfor [options] [condition...]
  waitfor --profile <name|path.js> [--var key=value ...] [options]
  waitfor profiles [--json]
  waitfor init-profile <name> [--project | --global]

CONDITIONS
  tcp:<host:port|port>               Wait for TCP port to accept connections
  port-free:<port|host:port>         Wait for TCP port to become free
  http(s)://<url>[status=200,...]    Wait for HTTP status / contains=... / json=path==val
  pid-exit:<pid>                     Wait for an external PID to exit
  file-exists:<path>                 Wait for a file or directory to appear
  file-stable:<path>:<duration>      Wait for a file to stop changing for <duration>
  log:<path>~/<regex>/[flags]        Wait for regex match in growing log file
  cmd:<shell-command>                Wait for command to exit with code 0
  gh-pr:<num|repo#num>:green|red|merged  Wait for GitHub PR checks or merge (via gh CLI)
  mem-free:><size>                   Wait for free system memory (e.g. mem-free:>4G)
  cpu:<<pct>%[:<duration>]           Wait for CPU load below threshold (e.g. cpu:<30%:3s)
  <custom>:<target>                  Any detector registered via defineDetector() in JS DSL

OPTIONS
  --ok <cond>            Add required target condition (AND across all --ok)
  --ok-any <cond>        Add alternative target condition (OR across --ok-any)
  --fail <cond>          Add fail-fast guard (exits immediately with code 2 if matched)
  --profile <name|file>  Load a JS DSL profile by name or path
  --var <k=v>            Pass variable into JS DSL profile (repeatable)
  --timeout <dur>        Max wait time (e.g. 30s, 2m, 1h); exits 124 on timeout
  --interval <dur>       Poll interval (default 250ms)
  --backoff              Gradually increase poll interval up to 5s
  --from-start           Read log: files from byte 0 instead of tail
  --json                 Print strict JSON result to stdout (disables TUI)
  --tui                  Force interactive TUI dashboard (default in TTY unless --json/--quiet)
  --no-tui               Plain text output in TTY
  --quiet, -q            Suppress progress output
  --notify               Send desktop notification on completion
  --then <cmd>           Run shell command after outcome=ok
  -h, --help             Show this help
  -v, --version          Show version

EXIT CODES
  0    Target condition(s) satisfied
  1    Usage or configuration error
  2    Fail-fast guard (--fail) triggered
  124  Timed out (--timeout)
  130  Interrupted (SIGINT)

JS DSL PROFILE LOCATIONS
  Global:   ~/.config/waitfor/profiles/*.js  (or $WAITFOR_HOME/profiles/*.js)
  Project:  ./.waitfor/*.js
`;

function parseArgs(argv) {
  const args = {
    subcommand: null,
    subArgs: [],
    ok: [],
    okAny: [],
    fail: [],
    profiles: [],
    vars: {},
    timeout: null,
    interval: null,
    backoff: false,
    fromStart: false,
    json: false,
    tui: null, // null = auto
    quiet: false,
    notify: false,
    thenCmd: null,
    scope: "project",
    help: false,
    version: false,
  };

  if (argv[0] === "profiles" || argv[0] === "init-profile" || argv[0] === "help") {
    args.subcommand = argv[0];
    argv = argv.slice(1);
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Option ${a} requires a value`);
      return argv[++i];
    };

    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "-v" || a === "--version") args.version = true;
    else if (a === "--ok") args.ok.push(next());
    else if (a === "--ok-any" || a === "--any") args.okAny.push(next());
    else if (a === "--fail") args.fail.push(next());
    else if (a === "--profile" || a === "-p") args.profiles.push(next());
    else if (a === "--var") {
      const kv = next();
      const eq = kv.indexOf("=");
      if (eq === -1) throw new Error(`Invalid --var "${kv}" (expected key=value)`);
      args.vars[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (a === "--timeout" || a === "-t") args.timeout = next();
    else if (a === "--interval") args.interval = next();
    else if (a === "--backoff") args.backoff = true;
    else if (a === "--from-start") args.fromStart = true;
    else if (a === "--json") args.json = true;
    else if (a === "--tui") args.tui = true;
    else if (a === "--no-tui") args.tui = false;
    else if (a === "--quiet" || a === "-q") args.quiet = true;
    else if (a === "--notify") args.notify = true;
    else if (a === "--then") args.thenCmd = next();
    else if (a === "--global") args.scope = "global";
    else if (a === "--project") args.scope = "project";
    else if (a.startsWith("-")) throw new Error(`Unknown option: ${a}`);
    else if (args.subcommand) args.subArgs.push(a);
    else args.ok.push(a);
  }

  return args;
}

function formatSummaryLine(res) {
  const dur = formatDuration(res.elapsed_ms);
  if (res.outcome === "ok") {
    return `✓ ok (${dur}) — ${res.matched?.spec || ""} (${res.matched?.detail || ""})`;
  }
  if (res.outcome === "fail") {
    return `✗ fail-fast (${dur}) — ${res.matched?.spec || ""} (${res.matched?.detail || ""})`;
  }
  if (res.outcome === "timeout") {
    return `⏱ timeout (${dur}) — ${res.pending.length} pending`;
  }
  return `⏹ interrupted (${dur})`;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`waitfor: ${err.message}\n`);
    process.exit(EXIT_USAGE);
  }

  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(EXIT_OK);
  }
  if (args.help || args.subcommand === "help") {
    process.stdout.write(HELP);
    process.exit(EXIT_OK);
  }

  if (args.subcommand === "init-profile") {
    const name = args.subArgs[0];
    if (!name) {
      process.stderr.write("waitfor: init-profile requires a profile name\n");
      process.exit(EXIT_USAGE);
    }
    try {
      const created = await scaffoldProfile(name, { scope: args.scope });
      if (args.json) {
        process.stdout.write(`${JSON.stringify({ created, scope: args.scope })}\n`);
      } else {
        process.stdout.write(`Created ${args.scope} profile: ${created}\n`);
      }
      process.exit(EXIT_OK);
    } catch (err) {
      process.stderr.write(`waitfor: ${err.message}\n`);
      process.exit(EXIT_USAGE);
    }
  }

  // Detect any explicit JS file paths passed to --profile
  const explicitFiles = [];
  const profileNames = [];
  for (const p of args.profiles) {
    if (p.endsWith(".js") || p.endsWith(".mjs") || p.includes(path.sep) || fs.existsSync(p)) {
      explicitFiles.push(p);
      profileNames.push({ raw: p, isFile: true });
    } else {
      profileNames.push({ raw: p, isFile: false });
    }
  }

  const registry = await loadDslRegistry({ extraFiles: explicitFiles });

  if (args.subcommand === "profiles") {
    const payload = {
      dirs: registry.dirs,
      profiles: [...registry.profiles.values()].map((p) => ({
        name: p.name,
        scope: p.scope,
        source: p.source,
        description: p.description,
      })),
      detectors: [...registry.detectors.values()].map((d) => ({
        name: d.name,
        scope: d.scope,
        source: d.source,
        description: d.description,
      })),
      errors: registry.errors,
    };
    if (args.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(`Profiles (${payload.profiles.length}):\n`);
      for (const p of payload.profiles) {
        process.stdout.write(`  - ${p.name} [${p.scope}] ${p.description ? `— ${p.description}` : ""}\n    ${p.source}\n`);
      }
      if (payload.detectors.length > 0) {
        process.stdout.write(`\nCustom detectors (${payload.detectors.length}):\n`);
        for (const d of payload.detectors) {
          process.stdout.write(`  - ${d.name} [${d.scope}] ${d.description ? `— ${d.description}` : ""}\n    ${d.source}\n`);
        }
      }
      if (payload.errors.length > 0) {
        process.stdout.write(`\nLoad errors (${payload.errors.length}):\n`);
        for (const e of payload.errors) {
          process.stdout.write(`  ! ${e.file}: ${e.message}\n`);
        }
      }
      if (payload.profiles.length === 0 && payload.detectors.length === 0) {
        process.stdout.write(`  (none found in ${registry.dirs.globalDir} or ${registry.dirs.projectDir})\n`);
        process.stdout.write(`  Run "waitfor init-profile my-service" to create one.\n`);
      }
    }
    process.exit(EXIT_OK);
  }

  // Merge profile plans with CLI overrides.
  const ok = [];
  const okAny = [];
  const fail = [];
  let profileTimeout = null;
  let profileInterval = null;
  let profileBackoff = false;
  let activeProfileLabel = null;

  try {
    for (const pRef of profileNames) {
      let lookupName = pRef.raw;
      if (pRef.isFile) {
        const abs = path.resolve(pRef.raw);
        const match = [...registry.profiles.values()].find((p) => path.resolve(p.source) === abs);
        if (!match) {
          const loadErr = registry.errors.find((e) => path.resolve(e.file) === abs);
          throw new Error(loadErr ? `Failed to load ${pRef.raw}: ${loadErr.message}` : `No profile defined in ${pRef.raw}`);
        }
        lookupName = match.name;
      }
      const plan = resolveProfile(registry, lookupName, args.vars);
      activeProfileLabel = activeProfileLabel ? `${activeProfileLabel}+${plan.name}` : plan.name;
      ok.push(...plan.ok);
      okAny.push(...plan.okAny);
      fail.push(...plan.fail);
      if (plan.timeout && !profileTimeout) profileTimeout = plan.timeout;
      if (plan.interval && !profileInterval) profileInterval = plan.interval;
      if (plan.backoff) profileBackoff = true;
    }

    ok.push(...args.ok);
    okAny.push(...args.okAny);
    fail.push(...args.fail);

    if (ok.length === 0 && okAny.length === 0) {
      process.stderr.write("waitfor: no conditions provided. Run \"waitfor --help\" for usage.\n");
      process.exit(EXIT_USAGE);
    }

    const timeoutMs = args.timeout
      ? parseDuration(args.timeout)
      : profileTimeout
        ? parseDuration(profileTimeout)
        : null;
    const intervalMs = args.interval
      ? parseDuration(args.interval)
      : profileInterval
        ? parseDuration(profileInterval)
        : 250;
    const backoff = args.backoff || profileBackoff;

    const useTui =
      args.tui === true ||
      (args.tui === null && process.stdout.isTTY && !args.json && !args.quiet);

    const ctrl = new AbortController();
    const onSig = () => ctrl.abort();
    process.on("SIGINT", onSig);
    process.on("SIGTERM", onSig);

    let wakeFn = () => {};
    const tui = useTui
      ? createTui({
          title: activeProfileLabel ? `waitfor [${activeProfileLabel}]` : "waitfor",
          onQuit: () => ctrl.abort(),
          onRefresh: () => wakeFn(),
        })
      : null;

    if (tui) tui.start();

    const result = await runWait({
      ok,
      okAny,
      fail,
      timeoutMs,
      intervalMs,
      backoff,
      fromStart: args.fromStart,
      customDetectors: registry.detectorFactories,
      signal: ctrl.signal,
      onEvent(ev) {
        if (ev.type === "start" && ev.triggerWake) wakeFn = ev.triggerWake;
        if (tui) tui.handleEvent(ev);
      },
    });

    if (tui) tui.stop();
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);

    if (activeProfileLabel) {
      result.profile = activeProfileLabel;
    }

    if (args.notify) {
      await sendNotification(`waitfor: ${result.outcome}`, formatSummaryLine(result));
    }

    let thenResult = null;
    if (args.thenCmd && result.outcome === "ok") {
      thenResult = await runThenHook(args.thenCmd, result);
      result.then = { code: thenResult.code };
    }

    if (args.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else if (!args.quiet) {
      const stream = result.exit_code === EXIT_OK ? process.stdout : process.stderr;
      stream.write(`${formatSummaryLine(result)}\n`);
    }

    if (thenResult && thenResult.code !== 0) {
      process.exit(thenResult.code);
    }
    process.exit(result.exit_code);
  } catch (err) {
    process.stderr.write(`waitfor: ${err.message}\n`);
    process.exit(EXIT_USAGE);
  }
}

main();
