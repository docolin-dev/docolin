interface Config {
  DOCOLIN_BASE_URL: string;
  ANALYTICS_CANARY_SECRET?: string;
}
export async function probe(env: Config, scheduled: number): Promise<Record<string, unknown>> {
  const day = new Date(scheduled).toISOString().slice(0, 10),
    slotIndex = Math.floor((scheduled % 86400000) / 900000);
  if (!env.ANALYTICS_CANARY_SECRET) {
    console.error("canary_misconfigured");
    return {};
  }
  try {
    const response = await fetch(env.DOCOLIN_BASE_URL + "/api/e", {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: {
        Origin: env.DOCOLIN_BASE_URL,
        "Content-Type": "text/plain;charset=UTF-8",
        Authorization: "Bearer " + env.ANALYTICS_CANARY_SECRET,
      },
      body: JSON.stringify({
        canary: true,
        slotDay: day,
        slotIndex,
        probePayload: { type: "view" },
      }),
    });
    if (
      response.headers.get("X-Docolin-Canary") === "1" &&
      response.headers.get("content-type")?.split(";")[0] === "application/json"
    ) {
      const body: unknown = await response.json();
      if (!body || typeof body !== "object") throw Error("invalid response");
      const { ok, status, generationId, code } = body as Record<string, unknown>;
      const keyed = typeof generationId === "string" && generationId.length > 0;
      if (
        response.status === 200 &&
        ok === true &&
        typeof status === "string" &&
        ((keyed &&
          ["recorded", "already_recorded", "pre_activation", "stale_slot_ignored"].includes(
            status,
          )) ||
          (status === "recovery_held" && (generationId === null || keyed)))
      )
        return { canaryProbeStatus: { status, generationId } };
      if (
        response.status === 503 &&
        ok === false &&
        typeof code === "string" &&
        (code === "do_not_activated"
          ? keyed
          : (code === "disabled" || code === "token_secret_unconfigured") && generationId === null)
      )
        return { canaryFailure: { day, slotIndex, outcome: code, generationId } };
    }
    console.error(
      response.status >= 500 ? "canary_transport_unverified" : "canary_misconfigured",
      response.status,
    );
  } catch {
    console.error("canary_transport_unverified");
  }
  return {};
}
