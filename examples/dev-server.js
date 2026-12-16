// Example JS DSL profile for a local dev server with fail-fast crash detection.
// Copy to ./.waitfor/dev-server.js or ~/.config/waitfor/profiles/dev-server.js
// Run: waitfor --profile dev-server --var port=3000 --var log=dev.log --var pid=$SERVER_PID

defineProfile("dev-server", (w, vars) => {
  const port = vars.port || 3000;
  const logFile = vars.log || "dev.log";
  const fail = [w.log(logFile, /EADDRINUSE|FATAL|SyntaxError/)];
  if (vars.pid) {
    fail.push(w.pidExit(vars.pid));
  }
  return {
    description: "Wait for dev server HTTP 200 and ready log line, fail fast on crash",
    ok: [
      w.http(`http://localhost:${port}/health`, { status: 200 }),
      w.log(logFile, /listening|ready/i),
    ],
    fail,
    timeout: "60s",
    interval: "250ms",
  };
});
