import { validDay } from "./accumulator/storage";

export function canonicalId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id === id.trim();
}
export interface ReleaseState {
  enabled: string | null;
  start: string | null;
  analyticsStart: string | null;
  generationStart: string | null;
}

// The caller verifies the paired release and the operator verifies restore evidence.
// Check this both before the DO call and under the completion lock.
export function completionPlan(
  request: string,
  state: ReleaseState,
  hasEmitters: boolean,
  savedDay?: string,
):
  | { status: "ready"; minimumStartDay: string; breakdownsStartDay: string | null }
  | { status: "breakdowns_config_mismatch" | "invalid_start_day" } {
  const mismatch = { status: "breakdowns_config_mismatch" } as const;
  const { enabled, start, analyticsStart } = state;
  if (!validDay(request)) throw Error("Invalid start day");
  if (enabled !== null || start !== null) {
    if (
      !hasEmitters ||
      enabled !== "true" ||
      !start ||
      !validDay(start) ||
      !analyticsStart ||
      !validDay(analyticsStart) ||
      start < analyticsStart ||
      (savedDay !== undefined && start > savedDay)
    )
      return mismatch;
  }
  // A previous recovery may have finalized future days as lost.
  // Never admit events before the frontier can settle them, even after a wipe.
  let minimumStartDay = request;
  for (const bound of [analyticsStart, state.generationStart, start]) {
    if (bound === null) continue;
    if (!validDay(bound)) return { status: "invalid_start_day" };
    if (bound > minimumStartDay) minimumStartDay = bound;
  }
  if (savedDay !== undefined && (!validDay(savedDay) || savedDay < minimumStartDay))
    return { status: "invalid_start_day" };
  return {
    status: "ready",
    minimumStartDay,
    breakdownsStartDay: hasEmitters ? (start ?? savedDay ?? null) : null,
  };
}

export interface RecoveryEvidence {
  doEnvFenceOpId: string | null;
  recoveryHoldOpId: string | null;
  currentGenerationId: string | null;
  saved: { generationId: string } | null;
}
export function canSupersede(
  predecessor: string,
  successor: string,
  ev: RecoveryEvidence,
): boolean {
  const { doEnvFenceOpId: fence, recoveryHoldOpId: hold, saved, currentGenerationId } = ev;
  if (!canonicalId(successor) || !canonicalId(predecessor) || successor === predecessor)
    return false;
  if (fence !== null && fence !== successor) return false;
  if (hold !== null && hold !== predecessor && hold !== successor) return false;
  return fence === successor || (saved !== null && saved.generationId !== currentGenerationId);
}
