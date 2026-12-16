// Core wait engine: AND (--ok), OR (--ok-any), fail-fast (--fail), timeout, backoff, event stream.

import { parseCondition, createDetector } from "./detectors.js";
import { sleep } from "./helpers.js";

export const EXIT_OK = 0;
export const EXIT_USAGE = 1;
export const EXIT_FAIL = 2;
export const EXIT_TIMEOUT = 124;
export const EXIT_SIGINT = 130;

export async function runWait({
  ok = [],
  okAny = [],
  fail = [],
  timeoutMs = null,
  intervalMs = 250,
  backoff = false,
  fromStart = false,
  customDetectors = new Map(),
  signal = null,
  onEvent = () => {},
} = {}) {
  const okConds = ok.map((c) => parseCondition(c, { fromStart }));
  const okAnyConds = okAny.map((c) => parseCondition(c, { fromStart }));
  const failConds = fail.map((c) => parseCondition(c, { fromStart }));

  if (okConds.length === 0 && okAnyConds.length === 0) {
    throw new Error("At least one --ok or --ok-any condition is required");
  }

  const startedAt = Date.now();
  const innerCtrl = new AbortController();
  const abortAll = () => innerCtrl.abort();
  signal?.addEventListener("abort", abortAll, { once: true });

  // Wake signal so fs.watch triggers or TUI manual re-check immediately break sleep.
  let wakeResolve = null;
  const triggerWake = () => {
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    }
  };

  const makeEntry = (cond, group, index) => ({
    id: `${group}-${index}`,
    group,
    cond,
    detector: createDetector(cond, customDetectors, triggerWake),
    status: "waiting", // waiting | matched | failed
    checks: 0,
    detail: "starting...",
    lastCheckedAt: null,
  });

  const entries = [
    ...okConds.map((c, i) => makeEntry(c, "ok", i)),
    ...okAnyConds.map((c, i) => makeEntry(c, "okAny", i)),
    ...failConds.map((c, i) => makeEntry(c, "fail", i)),
  ];

  const snapshot = () => ({
    startedAt,
    elapsedMs: Date.now() - startedAt,
    timeoutMs,
    entries: entries.map((e) => ({
      id: e.id,
      group: e.group,
      kind: e.cond.kind,
      spec: e.cond.spec,
      status: e.status,
      checks: e.checks,
      detail: e.detail,
    })),
  });

  onEvent({ type: "start", snapshot: snapshot(), triggerWake });

  let timeoutTimer = null;
  let timedOut = false;
  if (timeoutMs != null && timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      innerCtrl.abort();
      triggerWake();
    }, timeoutMs);
  }

  const evalEntry = async (entry) => {
    if (entry.status !== "waiting") return;
    entry.checks++;
    entry.lastCheckedAt = Date.now();
    const res = await entry.detector.check(innerCtrl.signal);
    const prevDetail = entry.detail;
    entry.detail = res.detail || (res.matched ? "matched" : "waiting");
    if (res.matched) {
      entry.status = entry.group === "fail" ? "failed" : "matched";
      onEvent({
        type: entry.group === "fail" ? "fail-match" : "ok-match",
        entry: {
          id: entry.id,
          group: entry.group,
          kind: entry.cond.kind,
          spec: entry.cond.spec,
          detail: entry.detail,
        },
        snapshot: snapshot(),
      });
    } else if (entry.detail !== prevDetail) {
      onEvent({
        type: "update",
        entry: {
          id: entry.id,
          group: entry.group,
          kind: entry.cond.kind,
          spec: entry.cond.spec,
          detail: entry.detail,
        },
        snapshot: snapshot(),
      });
    }
  };

  let curInterval = Math.max(50, intervalMs);
  const maxInterval = Math.max(curInterval, 5000);

  const finish = (outcome, exitCode, matchedEntry = null) => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    signal?.removeEventListener("abort", abortAll);
    for (const e of entries) {
      e.detector.cleanup();
    }
    const result = {
      outcome,
      exit_code: exitCode,
      elapsed_ms: Date.now() - startedAt,
      matched: matchedEntry
        ? {
            group: matchedEntry.group,
            kind: matchedEntry.cond.kind,
            spec: matchedEntry.cond.spec,
            detail: matchedEntry.detail,
          }
        : null,
      satisfied: entries
        .filter((e) => e.status === "matched")
        .map((e) => ({ kind: e.cond.kind, spec: e.cond.spec, detail: e.detail })),
      pending: entries
        .filter((e) => e.group !== "fail" && e.status === "waiting")
        .map((e) => ({ kind: e.cond.kind, spec: e.cond.spec, detail: e.detail })),
    };
    onEvent({ type: "done", result, snapshot: snapshot() });
    return result;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        return finish("interrupted", EXIT_SIGINT, null);
      }
      if (timedOut) {
        return finish("timeout", EXIT_TIMEOUT, null);
      }

      // Evaluate all waiting detectors in parallel on each tick.
      await Promise.all(entries.filter((e) => e.status === "waiting").map(evalEntry));
      onEvent({ type: "tick", snapshot: snapshot() });

      // 1. Check fail-fast triggers first.
      const trippedFail = entries.find((e) => e.group === "fail" && e.status === "failed");
      if (trippedFail) {
        return finish("fail", EXIT_FAIL, trippedFail);
      }

      // 2. Check ok-any (OR) and ok (AND).
      const okEntries = entries.filter((e) => e.group === "ok");
      const okAnyEntries = entries.filter((e) => e.group === "okAny");

      const allOkDone = okEntries.length > 0 && okEntries.every((e) => e.status === "matched");
      const anyOkDone = okAnyEntries.find((e) => e.status === "matched");

      if (okEntries.length > 0 && okAnyEntries.length > 0) {
        if (allOkDone && anyOkDone) {
          return finish("ok", EXIT_OK, anyOkDone);
        }
      } else if (allOkDone) {
        return finish("ok", EXIT_OK, okEntries[okEntries.length - 1]);
      } else if (anyOkDone) {
        return finish("ok", EXIT_OK, anyOkDone);
      }

      if (signal?.aborted) {
        return finish("interrupted", EXIT_SIGINT, null);
      }
      if (timedOut) {
        return finish("timeout", EXIT_TIMEOUT, null);
      }

      // Sleep until next tick, fs.watch wake, timeout, or manual refresh.
      await Promise.race([
        sleep(curInterval, innerCtrl.signal),
        new Promise((resolve) => {
          wakeResolve = resolve;
        }),
      ]);
      wakeResolve = null;

      if (backoff) {
        curInterval = Math.min(maxInterval, Math.round(curInterval * 1.4));
      }
    }
  } catch (err) {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    signal?.removeEventListener("abort", abortAll);
    for (const e of entries) e.detector.cleanup();
    throw err;
  }
}
