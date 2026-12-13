import { sql } from "drizzle-orm";
import type { Tx } from "./db";

export type Metadata = Partial<Record<string, string>>;
export async function metadata(tx: Tx): Promise<Metadata> {
  const result = await tx.execute<{ key: string; value: string }>(
    sql`select key,value from meta where starts_with(key,'analytics_') or starts_with(key,'breakdowns_') or starts_with(key,'pango_') or key='uniques_pruned_through_day'`,
  );
  return Object.fromEntries(result.rows.map((r) => [r.key, r.value]));
}
export async function storeMeta(tx: Tx, values: Record<string, string>): Promise<void> {
  await tx.execute(sql`insert into meta(key,value)
 select key,value from jsonb_each_text(${JSON.stringify(values)}::jsonb)
 on conflict(key) do update set value=excluded.value,updated_at=now()`);
}
export async function clearStage(tx: Tx, day?: string): Promise<void> {
  const where = day ? sql`where day=${day}::date` : sql.empty();
  await tx.execute(sql`with removed_counters as (delete from analytics_flush_counters_stage ${where}),
    removed_sketches as (delete from analytics_flush_hll_stage ${where})
    delete from analytics_flush_progress ${where}`);
}
