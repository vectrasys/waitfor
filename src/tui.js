// Zero-dependency interactive ANSI TUI dashboard for waitfor.

import { formatDuration } from "./duration.js";

const ANSI = {
  altOn: "\x1b[?1049h\x1b[?25l",
  altOff: "\x1b[?25h\x1b[?1049l",
  clear: "\x1b[2J\x1b[H",
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
};

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function truncate(str, max) {
  const s = String(str || "");
  if (max <= 3 || s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

function progressBar(elapsed, total, width = 20) {
  if (!total || total <= 0) return "";
  const ratio = Math.max(0, Math.min(1, elapsed / total));
  const filled = Math.round(ratio * width);
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}] ${Math.round(ratio * 100)}%`;
}

export function createTui({ title = "waitfor", onQuit = () => {}, onRefresh = () => {} } = {}) {
  let active = false;
  let frame = 0;
  let timer = null;
  let lastSnapshot = null;
  let showJson = false;
  let verbose = true;
  const events = [];

  const pushEvent = (msg) => {
    const now = new Date();
    const stamp = now.toTimeString().slice(0, 8);
    events.push(`${ANSI.dim}${stamp}${ANSI.reset} ${msg}`);
    if (events.length > 8) events.shift();
  };

  const render = () => {
    if (!active || !lastSnapshot) return;
    const cols = process.stdout.columns || 90;
    const elapsed = Date.now() - lastSnapshot.startedAt;
    const spin = SPINNER[frame % SPINNER.length];
    frame++;

    const lines = [];
    const bar = lastSnapshot.timeoutMs ? `  ${progressBar(elapsed, lastSnapshot.timeoutMs, 18)}` : "";
    const timeoutLabel = lastSnapshot.timeoutMs ? ` / ${formatDuration(lastSnapshot.timeoutMs)}` : "";
    lines.push(
      `${ANSI.bold}${ANSI.cyan}${spin} ${title}${ANSI.reset}  ${ANSI.bold}${formatDuration(elapsed)}${ANSI.reset}${ANSI.dim}${timeoutLabel}${ANSI.reset}${bar}`
    );
    lines.push(`${ANSI.dim}${"─".repeat(Math.min(cols, 96))}${ANSI.reset}`);

    if (showJson) {
      lines.push(`${ANSI.bold}${ANSI.magenta}LIVE JSON SNAPSHOT${ANSI.reset} ${ANSI.dim}(press j to return)${ANSI.reset}`);
      const dump = JSON.stringify({ elapsed_ms: elapsed, entries: lastSnapshot.entries }, null, 2);
      for (const l of dump.split("\n").slice(0, 22)) {
        lines.push(truncate(l, cols - 1));
      }
    } else {
      const okList = lastSnapshot.entries.filter((e) => e.group !== "fail");
      const failList = lastSnapshot.entries.filter((e) => e.group === "fail");

      lines.push(`${ANSI.bold}${ANSI.green}TARGETS (OK)${ANSI.reset}`);
      for (const e of okList) {
        const badge = e.status === "matched"
          ? `${ANSI.green}✓ OK  ${ANSI.reset}`
          : `${ANSI.yellow}● WAIT${ANSI.reset}`;
        const tag = e.group === "okAny" ? `${ANSI.dim}[any]${ANSI.reset} ` : "";
        const specText = truncate(e.spec, Math.max(24, Math.floor(cols * 0.45)));
        const checks = `${ANSI.dim}#${e.checks}${ANSI.reset}`;
        lines.push(`  ${badge} ${tag}${ANSI.bold}${specText}${ANSI.reset} ${checks}`);
        if (verbose && e.detail) {
          lines.push(`         ${ANSI.dim}↳ ${truncate(e.detail, cols - 12)}${ANSI.reset}`);
        }
      }

      if (failList.length > 0) {
        lines.push("");
        lines.push(`${ANSI.bold}${ANSI.red}FAIL-FAST GUARDS${ANSI.reset}`);
        for (const e of failList) {
          const badge = e.status === "failed"
            ? `${ANSI.red}✗ TRIP${ANSI.reset}`
            : `${ANSI.dim}○ ARM ${ANSI.reset}`;
          const specText = truncate(e.spec, Math.max(24, Math.floor(cols * 0.45)));
          const checks = `${ANSI.dim}#${e.checks}${ANSI.reset}`;
          lines.push(`  ${badge} ${specText} ${checks}`);
          if (verbose && e.detail) {
            lines.push(`         ${ANSI.dim}↳ ${truncate(e.detail, cols - 12)}${ANSI.reset}`);
          }
        }
      }

      if (events.length > 0) {
        lines.push("");
        lines.push(`${ANSI.bold}${ANSI.cyan}LIVE EVENTS${ANSI.reset}`);
        for (const ev of events.slice(-5)) {
          lines.push(`  ${truncate(ev, cols - 3)}`);
        }
      }
    }

    lines.push("");
    lines.push(
      `${ANSI.dim}[q] quit   [r] re-check now   [v] details:${verbose ? "on" : "off"}   [j] json:${showJson ? "on" : "off"}${ANSI.reset}`
    );

    process.stdout.write(`${ANSI.clear}${lines.join("\n")}\n`);
  };

  const onKey = (buf) => {
    const key = buf.toString("utf8");
    if (key === "q" || key === "Q" || key === "\u0003") {
      onQuit();
    } else if (key === "r" || key === "R") {
      pushEvent(`${ANSI.cyan}manual refresh${ANSI.reset}`);
      onRefresh();
      render();
    } else if (key === "j" || key === "J") {
      showJson = !showJson;
      render();
    } else if (key === "v" || key === "V") {
      verbose = !verbose;
      render();
    }
  };

  return {
    start() {
      if (active || !process.stdout.isTTY) return;
      active = true;
      process.stdout.write(ANSI.altOn);
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on("data", onKey);
      }
      timer = setInterval(render, 120);
    },
    handleEvent(ev) {
      if (ev.snapshot) lastSnapshot = ev.snapshot;
      if (ev.type === "ok-match") {
        pushEvent(`${ANSI.green}✓ ${ev.entry.spec}${ANSI.reset} — ${ev.entry.detail}`);
      } else if (ev.type === "fail-match") {
        pushEvent(`${ANSI.red}✗ ${ev.entry.spec}${ANSI.reset} — ${ev.entry.detail}`);
      } else if (ev.type === "update") {
        pushEvent(`${ANSI.dim}${ev.entry.kind}:${ANSI.reset} ${ev.entry.detail}`);
      }
      render();
    },
    stop() {
      if (!active) return;
      active = false;
      if (timer) clearInterval(timer);
      timer = null;
      if (process.stdin.isTTY) {
        process.stdin.off("data", onKey);
        try { process.stdin.setRawMode(false); } catch {}
        process.stdin.pause();
      }
      process.stdout.write(ANSI.altOff);
    },
  };
}
