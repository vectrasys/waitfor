// Duration and byte-size parsing and formatting utilities.

const UNIT_MS = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function parseDuration(input) {
  if (typeof input === "number" && Number.isFinite(input) && input >= 0) {
    return input;
  }
  if (typeof input !== "string" || !input.trim()) {
    throw new Error(`Invalid duration: "${input}"`);
  }
  const str = input.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(str)) {
    return Math.round(Number(str) * 1000);
  }
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  let total = 0;
  let matched = 0;
  for (const m of str.matchAll(re)) {
    total += Number(m[1]) * UNIT_MS[m[2]];
    matched += m[0].length;
  }
  if (matched !== str.length || total < 0) {
    throw new Error(`Invalid duration: "${input}" (expected e.g. 250ms, 3s, 2m, 1h30m)`);
  }
  return Math.round(total);
}

export function formatDuration(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(totalSec < 10 ? 2 : 1)}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.floor(totalSec % 60);
  if (mins < 60) return `${mins}m${String(remSec).padStart(2, "0")}s`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return `${hrs}h${String(remMin).padStart(2, "0")}m`;
}

const BYTE_UNIT = {
  b: 1,
  k: 1024,
  kb: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
};

export function parseBytes(input) {
  const m = String(input).trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(b|kb?|mb?|gb?|tb?)?$/);
  if (!m) {
    throw new Error(`Invalid byte size: "${input}" (expected e.g. 512M, 8G)`);
  }
  const unit = m[2] || "b";
  return Math.round(Number(m[1]) * BYTE_UNIT[unit]);
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)}KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)}MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)}GB`;
}
