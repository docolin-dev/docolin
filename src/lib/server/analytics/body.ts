export async function readCappedBody(
  request: Request,
  maxBytes: number,
): Promise<{ body: string } | { status: number }> {
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) return { status: 413 };

  const body = request.body;
  if (body === null) return { body: "" };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let isOverCap = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        isOverCap = true;
        break;
      }
      chunks.push(value);
    }
  } catch {
    return { status: 400 };
  }
  // Outside the read loop: a cancel that rejects must not turn an oversized body into a 400.
  if (isOverCap) {
    await reader.cancel().catch(() => undefined);
    return { status: 413 };
  }

  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return { body: new TextDecoder().decode(joined) };
}
