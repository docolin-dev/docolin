import { endpoint } from "$lib/server/analytics/context";
import { parse, operate } from "$lib/server/analytics/operator";
export const POST = endpoint(parse, operate);
