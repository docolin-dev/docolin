import { Database } from "bun:sqlite";
import type { SqlStorageAdapter, Row, Bind } from "./storage";
import { int } from "./storage";
export class Local implements SqlStorageAdapter {
  readonly sql = new Database(":memory:");
  exec(query: string, ...args: Bind[]): Row[] {
    return this.sql
      .query<Row, (string | number | Uint8Array | null)[]>(query)
      .all(...args.map((a) => (a instanceof ArrayBuffer ? new Uint8Array(a) : a)));
  }
  transactionSync<T>(fn: () => T): T {
    return this.sql.transaction(fn)();
  }
  getDatabaseSizeBytes(): number {
    const size = (name: string): number => int(Object.values(this.exec("PRAGMA " + name)[0])[0]);
    return (size("page_count") - size("freelist_count")) * size("page_size");
  }
  changes(): number {
    return int(this.exec("SELECT total_changes() AS n")[0].n);
  }
}
