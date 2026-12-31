// Node-only entry point. No cloud credentials or network fallback in runner mode.
import type { DatabaseSync } from "node:sqlite";
import { r2StoreFromEnv } from "./r2-store.js";
import type { ObjectStore, StoredObject } from "./artifacts.js";

export class RunnerStore implements ObjectStore {
  private readonly db: DatabaseSync;
  constructor(filename: string) {
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    this.db = new sqlite.DatabaseSync(filename);
    this.db.exec(
      "PRAGMA max_page_count=32768; CREATE TABLE IF NOT EXISTS objects (key TEXT PRIMARY KEY, body TEXT NOT NULL, uploaded TEXT NOT NULL)",
    );
  }
  async get(key: string): Promise<string | null> {
    const row = this.db.prepare("SELECT body FROM objects WHERE key=?").get(key);
    return row ? String(row.body) : null;
  }
  async put(key: string, value: string) {
    this.db
      .prepare("INSERT OR REPLACE INTO objects VALUES (?,?,?)")
      .run(key, value, new Date().toISOString());
  }
  async delete(key: string) {
    this.db.prepare("DELETE FROM objects WHERE key=?").run(key);
  }
  async listDetailed(prefix: string): Promise<StoredObject[]> {
    return this.db
      .prepare(
        "SELECT key,length(cast(body as blob)) AS size,uploaded FROM objects WHERE instr(key,?)=1 ORDER BY key",
      )
      .all(prefix)
      .map((r) => ({
        key: String(r.key),
        sizeBytes: Number(r.size),
        uploadedAt: String(r.uploaded),
      }));
  }
  async list(prefix: string) {
    return (await this.listDetailed(prefix)).map((r) => r.key);
  }
  async accountStorageBytes() {
    return (await this.listDetailed("")).reduce((n, row) => n + row.sizeBytes, 0);
  }
  close() {
    this.db.close();
  }
}

export function pipelineStore(env: Record<string, string | undefined>) {
  if (env.BUSSTOPS_RUNNER_DB)
    return { ok: true as const, store: new RunnerStore(env.BUSSTOPS_RUNNER_DB) };
  return r2StoreFromEnv(env);
}
