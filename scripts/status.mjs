/**
 * Heartbeats for the background services. Each service writes
 * deploy/status/<name>.json after every step; the pricer serves them at
 * GET /status so the admin page can show when each last ran and whether
 * anything needs a human. Holds no secrets: public keys and summaries only.
 */
import { mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } from "node:fs";

export const STATUS_DIR = new URL("../deploy/status/", import.meta.url);

export function heartbeat(name, fields) {
  try {
    mkdirSync(STATUS_DIR, { recursive: true });
    writeFileSync(new URL(`${name}.json`, STATUS_DIR), JSON.stringify({ name, at: Math.floor(Date.now() / 1000), ...fields }, null, 1));
  } catch (e) {
    console.error(`  heartbeat not written: ${e.message}`);
  }
}

export function readStatuses() {
  if (!existsSync(STATUS_DIR)) return [];
  return readdirSync(STATUS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      try {
        return JSON.parse(readFileSync(new URL(f, STATUS_DIR), "utf8"));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
