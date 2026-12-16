// Cross-platform desktop notification and --then post-hook runner.

import { execCmd, shell } from "./helpers.js";

export async function sendNotification(title, message) {
  const safeTitle = String(title).replace(/"/g, '\\"');
  const safeMsg = String(message).replace(/"/g, '\\"');
  if (process.platform === "darwin") {
    await execCmd("osascript", [
      "-e",
      `display notification "${safeMsg}" with title "${safeTitle}" sound name "Glass"`,
    ]);
    return;
  }
  if (process.platform === "linux") {
    await execCmd("notify-send", [title, message]);
    return;
  }
  // Fallback terminal bell.
  process.stderr.write("\x07");
}

export async function runThenHook(command, result) {
  const env = {
    ...process.env,
    WAITFOR_OUTCOME: result.outcome,
    WAITFOR_EXIT_CODE: String(result.exit_code),
    WAITFOR_ELAPSED_MS: String(result.elapsed_ms),
    WAITFOR_MATCHED_SPEC: result.matched?.spec || "",
    WAITFOR_MATCHED_DETAIL: result.matched?.detail || "",
  };
  return shell(command, { env, timeoutMs: 0 });
}
