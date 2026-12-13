export type Bind = string | number | ArrayBuffer | null;
export type Row = Record<string, unknown>;
export interface SqlStorageAdapter {
  exec(sql: string, ...args: Bind[]): Row[];
  transactionSync<T>(fn: () => T): T;
  getDatabaseSizeBytes(): number;
}
export function bytes(value: unknown): Uint8Array<ArrayBuffer> {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof Uint8Array) return new Uint8Array(value);
  throw Error("Expected BLOB");
}
export function int(value: unknown): number {
  if (typeof value !== "bigint" && typeof value !== "number") throw Error("Expected integer");
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw Error("Unsafe integer");
  return n;
}
export function text(value: unknown): string {
  if (typeof value !== "string") throw Error("Expected text");
  return value;
}
export function optional(value: unknown): string | null {
  return value == null ? null : text(value);
}
export function dayAt(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
export function validDay(day: string): boolean {
  const ms = Date.parse(day);
  return day.length === 10 && Number.isFinite(ms) && dayAt(ms) === day;
}
export function plusDays(day: string, count: number): string {
  if (!validDay(day)) throw Error("Invalid date");
  return dayAt(Date.parse(day) + count * 86400000);
}
export function setBit(row: Row, field: string, index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= 96) throw Error("Invalid UTC slot");
  const name = field + (index < 48 ? "_lo" : "_hi");
  row[name] = Number(BigInt(int(row[name])) | (1n << BigInt(index % 48)));
}

export function materialize(db: SqlStorageAdapter, day: string): Row {
  const existing = db.exec("SELECT * FROM day_meta WHERE day=?", day).at(0);
  if (existing) return existing;
  db.exec(
    "INSERT INTO day_meta(day,pinned_doco_headlines_cap) SELECT ?,doco_headlines_cap FROM do_meta WHERE id=1",
    day,
  );
  return db.exec("SELECT * FROM day_meta WHERE day=?", day)[0];
}
