import type { Accumulator } from "./accumulator/core";
import type { Target } from "./db";
export type Rpc = {
  [K in Exclude<keyof Accumulator, "fence">]: (
    ...args: Parameters<Accumulator[K]>
  ) => Promise<Awaited<ReturnType<Accumulator[K]>>>;
};
export interface Context {
  target: Target;
  rpc: Rpc;
  id: string;
  pin: string | null;
  started: number;
}
export class Failure extends Error {
  constructor(
    readonly code: string,
    readonly status = 409,
  ) {
    super(code);
  }
}
