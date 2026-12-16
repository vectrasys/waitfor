# waitfor

Deterministic CLI & TUI event waiter with `--ok` / `--fail` composition, strict JSON output, and an on-the-fly JavaScript profile DSL.

Built as a composable Unix building block for local development, CI pipelines, and AI coding agents — zero external runtime dependencies, instant startup, predictable exit codes.

## Why waitfor?

Classic wait utilities (`wait-for-it`, `wait4x`, `wait-on`) only wait for *success* until the timeout expires. If your server crashes on second 2, you still sit idle for the remaining 118 seconds.

`waitfor` pairs **target conditions** (`--ok` / `--ok-any`) with **fail-fast guards** (`--fail`). The instant any guard trips (process exits, fatal log line appears, CI check turns red), `waitfor` wakes up immediately with exit code `2` and tells you exactly why.

```bash
# Wait for HTTP 200 AND ready log line — but fail immediately if the process dies or port is busy
waitfor \
  --ok "http://localhost:3000/health[status=200]" \
  --ok "log:dev.log~/Server ready/" \
  --fail "pid-exit:$SERVER_PID" \
  --fail "log:dev.log~/EADDRINUSE|FATAL/" \
  --timeout 60s --json
```

## Features

- **Zero dependencies:** Runs directly on Node.js 22+ or Bun, and can be compiled into a single native binary with `bun run build:bin`.
- **Interactive TUI + strict JSON CLI:** Auto-opens a live ANSI dashboard in interactive terminals (`[q]` quit, `[r]` refresh now, `[v]` toggle details, `[j]` live JSON snapshot). Automatically switches to silent JSON output with `--json` or non-TTY pipes.
- **Fail-fast composition:** Combine `--ok` (AND), `--ok-any` (OR), and `--fail` (fail-fast OR) in one command.
- **Built-in detectors:** `tcp`, `port-free`, `http` (status, substring, JSON path), `pid-exit`, `file-exists`, `file-stable`, `log` (fs.watch + regex), `cmd`, `gh-pr` (green/red/merged via local `gh`), `mem-free`, `cpu`.
- **On-the-fly JavaScript DSL:** Add machine-specific or project-specific wait profiles and custom detectors in plain `.js` files without modifying or rebuilding `waitfor`.

## Quick Start

### One-line install (macOS & Linux, no `sudo`)

```bash
curl -fsSL https://raw.githubusercontent.com/vectrasys/waitfor/main/install.sh | sh
```

Prefer inspecting scripts before running?

```bash
curl -fsSL https://raw.githubusercontent.com/vectrasys/waitfor/main/install.sh -o install.sh
less install.sh
sh install.sh
```

The installer downloads a prebuilt native binary with `SHA-256` verification when a release exists, or falls back cleanly to a zero-dependency source install (Node.js 22+ or Bun) in `~/.local/share/waitfor` linked to `~/.local/bin/waitfor`.

Uninstall anytime:

```bash
curl -fsSL https://raw.githubusercontent.com/vectrasys/waitfor/main/install.sh | sh -s -- --uninstall
```

### From source / standalone binary

```bash
git clone https://github.com/vectrasys/waitfor.git
cd waitfor
npm link
waitfor --help
```

Or compile a standalone binary locally with Bun:

```bash
bun run build:bin
./dist/waitfor --help
```

## Common Recipes

```bash
# Wait for a port to open
waitfor tcp:3000 --timeout 30s

# Wait for a port to become free before restarting a server
waitfor port-free:3000 --timeout 15s

# Wait for a video/archive export to finish writing (unchanged for 3s), fail if encoder dies
waitfor --ok "file-stable:render.mp4:3s" --fail "pid-exit:$FFMPEG_PID" --notify

# Wait for GitHub PR checks to pass, wake up immediately on the first red check
waitfor --ok "gh-pr:142:green" --fail "gh-pr:142:red" --timeout 20m --notify

# Wait for HTTP JSON readiness field
waitfor --ok "http://localhost:8080/health[status=200,json=db.ready==true]" --json

# Wait for free memory before launching a heavy local build or model
waitfor --ok "mem-free:>8G" --ok "cpu:<40%:3s" --then "make build"
```

## On-the-Fly JavaScript DSL

Drop `.js` or `.mjs` files into either:
- **Global (per machine):** `~/.config/waitfor/profiles/*.js` (or `$WAITFOR_HOME/profiles/*.js`)
- **Project (per repo):** `./.waitfor/*.js`

`waitfor` discovers them automatically on startup (project profiles override global ones).

### Create a profile quickly

```bash
waitfor init-profile dev-server --project
waitfor profiles
waitfor --profile dev-server --var port=3000 --var log=dev.log --var pid=$PID
```

### Example profile (`defineProfile`)

```js
defineProfile("dev-server", (w, vars) => ({
  description: "Wait for local API readiness with crash guards",
  ok: [
    w.http(`http://localhost:${vars.port || 3000}/health`, { status: 200 }),
    w.log(vars.log || "dev.log", /Server ready/),
  ],
  fail: [
    vars.pid ? w.pidExit(vars.pid) : null,
    w.log(vars.log || "dev.log", /EADDRINUSE|FATAL/),
  ],
  timeout: "60s",
}));
```

### Example custom detector (`defineDetector`)

```js
import fs from "node:fs/promises";

defineDetector("json-file", (spec, helpers) => {
  const [filePath, expected] = spec.target.split(":");
  return {
    async check() {
      const data = JSON.parse(await fs.readFile(filePath, "utf8"));
      const actual = helpers.getJsonPath(data, "status");
      return { matched: String(actual) === expected, detail: `status=${actual}` };
    },
  };
});
```

See [examples/dev-server.js](examples/dev-server.js) and [examples/custom-detector.js](examples/custom-detector.js).

## Exit Codes & JSON Contract

| Code | Outcome | Meaning |
|---|---|---|
| `0` | `ok` | Target conditions satisfied |
| `1` | `error` | Usage or configuration error |
| `2` | `fail` | A `--fail` guard tripped early |
| `124` | `timeout` | `--timeout` elapsed |
| `130` | `interrupted` | Aborted via `SIGINT` / `q` |

Sample `--json` output:

```json
{
  "outcome": "fail",
  "exit_code": 2,
  "elapsed_ms": 1842,
  "matched": {
    "group": "fail",
    "kind": "log",
    "spec": "log:dev.log~/EADDRINUSE|FATAL/",
    "detail": "FATAL: port already in use"
  },
  "satisfied": [],
  "pending": [
    {
      "kind": "http",
      "spec": "http://localhost:3000/health[status=200]",
      "detail": "ECONNREFUSED"
    }
  ]
}
```

## Testing

```bash
npm test
```

## License

MIT
