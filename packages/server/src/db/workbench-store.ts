import type { ColabDeckDb } from "./sqlite.js";

export type RecordKind = "project" | "run" | "job" | "sync" | "cost";

/** Additive storage for versioned workflow records. Account tables stay intact. */
export class WorkbenchStore {
  constructor(private readonly db: ColabDeckDb) {}

  get<T>(kind: RecordKind, id: string): T | undefined {
    const row = this.db.db
      .prepare("SELECT value_json FROM workbench_records WHERE kind=? AND id=?")
      .get(kind, id) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : undefined;
  }

  list<T>(kind: RecordKind): T[] {
    const rows = this.db.db
      .prepare(
        "SELECT value_json FROM workbench_records WHERE kind=? ORDER BY updated_at DESC",
      )
      .all(kind) as { value_json: string }[];
    return rows.map((r) => JSON.parse(r.value_json) as T);
  }

  put<T extends { id: string }>(kind: RecordKind, value: T): T {
    this.db.db
      .prepare(
        "INSERT INTO workbench_records(kind,id,value_json,updated_at) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at",
      )
      .run(kind, value.id, JSON.stringify(value), new Date().toISOString());
    return value;
  }
}
