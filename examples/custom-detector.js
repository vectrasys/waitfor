// Example JS DSL custom detector + profile added on the fly without touching waitfor itself.
// Copy to ./.waitfor/custom-detector.js or ~/.config/waitfor/profiles/custom-detector.js
// Run: waitfor --ok "json-file:./status.json:ready" --timeout 30s

import fs from "node:fs/promises";

defineDetector(
  "json-file",
  (spec, helpers) => {
    // Format: json-file:<path>:<expectedStatus>
    const idx = spec.target.lastIndexOf(":");
    const filePath = idx > 0 ? spec.target.slice(0, idx) : spec.target;
    const expected = idx > 0 ? spec.target.slice(idx + 1) : "ready";
    return {
      async check() {
        try {
          const raw = await fs.readFile(filePath, "utf8");
          const data = JSON.parse(raw);
          const actual = helpers.getJsonPath(data, "status");
          return {
            matched: String(actual) === expected,
            detail: `status=${JSON.stringify(actual)} (want ${expected})`,
          };
        } catch (err) {
          return { matched: false, detail: err.code || err.message };
        }
      },
    };
  },
  { description: "Wait until a JSON file has status == expected" }
);

defineProfile("job-complete", (w, vars) => ({
  description: "Wait for job status file to reach ready or fail on error",
  ok: [w.custom("json-file", `${vars.file || "status.json"}:ready`)],
  fail: [w.custom("json-file", `${vars.file || "status.json"}:failed`)],
  timeout: "5m",
}));
