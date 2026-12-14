import { parentPort, workerData } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

// A single worker owns the snapshot and serializes CAS writes for this process.
const file = join(workerData, "state.json");
const allowed = new Set(["bossclaw-data", "bossclaw-settings-v2", "bossclaw-schedule"]);
let state;
try {
  state = JSON.parse(await readFile(file, "utf8"));
  if (state.format !== 1 || !state.items || !state.revisions) throw new Error("Invalid state");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  state = { format: 1, items: {}, revisions: {} };
}

async function commit({ key, revision, value, expectedSettings }) {
  if (expectedSettings !== undefined && expectedSettings !== (state.revisions["bossclaw-settings-v2"] ?? 0)) return { status: 409 };
  if (!allowed.has(key) || (value !== null && typeof value !== "string")) return { status: 400 };
  if (revision !== (state.revisions[key] ?? 0)) return { status: 409 };
  if (value !== null) {
    let data;
    try { data = JSON.parse(value)?.state; } catch { return { status: 400 }; }
    if (!data || typeof data !== "object" || Array.isArray(data)) return { status: 400 };
    if (key === "bossclaw-settings-v2" && (data.config?.model || data.config?.modelProfiles)) return { status: 400 };
  }
  const next = { format: 1, items: { ...state.items }, revisions: { ...state.revisions, [key]: revision + 1 } };
  if (value === null) delete next.items[key];
  else next.items[key] = value;
  const temp = file + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600, flush: true });
    await rename(temp, file);
    state = next;
    return { status: 200, revision: revision + 1 };
  } finally {
    await rm(temp, { force: true });
  }
}

let queue = Promise.resolve();
parentPort.on("message", ({ id, change }) => {
  queue = queue.then(async () => {
    try {
      const result = change === null ? { status: 200, ...state } : await commit(change);
      parentPort.postMessage({ id, result });
    } catch {
      parentPort.postMessage({ id, result: { status: 500 } });
    }
  });
});
