import { endpoint } from "$lib/server/analytics/context";
import { Deadline, parseRollup, rollup, Retry } from "$lib/server/analytics/rollup";
export const POST = endpoint(parseRollup, async (ctx, input) => {
  try {
    return await rollup(ctx, input);
  } catch (error) {
    if (error instanceof Retry || error instanceof Deadline)
      return { skipped: error instanceof Retry ? "retry" : "deadline_exceeded" };
    throw error;
  }
});
