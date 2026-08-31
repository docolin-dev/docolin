// The contract between the analytics cron endpoints and the Worker that fires them. Pure, with no
// `$lib` alias and no `$env`, because the cron Worker is bundled outside the SvelteKit app and
// imports this file by relative path the way `workers/edge/index.ts` imports the beacon.

/**
 * What a tick found the perturbation secret to be.
 *
 * Shared rather than spelled at both ends: the endpoint produces these strings and the Worker
 * decides which of them are worth an error line, and a value renamed on one side without the other
 * would leave the alarm permanently quiet with the whole gate green.
 */
export type PerturbSecretState = "ok" | "missing" | "changed";

/** The states worth waking someone for. `ok` is every other tick, and must stay quiet. */
export const UNHEALTHY_PERTURB_STATES: readonly PerturbSecretState[] = ["missing", "changed"];
