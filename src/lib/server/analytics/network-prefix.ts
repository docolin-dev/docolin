// Preserve the separate, historical verification stamp serialization.
function ipv4(input: string): number[] | null {
  const bytes = input.split(".");
  if (bytes.length !== 4) return null;
  for (const part of bytes) {
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255 || String(value) !== part) return null;
  }
  return bytes.map(Number);
}

function hextets(part: string): number[] | null {
  if (!part) return [];
  const result: number[] = [];
  for (const word of part.split(":")) {
    if (!word || word.length > 4 || Array.from(word).some((c) => !"0123456789abcdef".includes(c)))
      return null;
    result.push(parseInt(word, 16));
  }
  return result;
}

export function networkPrefix(address: string | null): string | null {
  if (!address || address.length > 45) return null;
  if (!address.includes(":")) return ipv4(address) ? "v4:" + address : null;
  let input = address.toLowerCase();
  if (input.includes(".")) {
    const index = input.lastIndexOf(":") + 1;
    const bytes = ipv4(input.slice(index));
    if (!bytes) return null;
    input =
      input.slice(0, index) +
      (bytes[0] * 256 + bytes[1]).toString(16) +
      ":" +
      (bytes[2] * 256 + bytes[3]).toString(16);
  }
  const halves = input.split("::");
  if (halves.length > 2) return null;
  const left = hextets(halves[0]),
    right = hextets(halves[1] ?? "");
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const words = [...left, ...Array<number>(missing).fill(0), ...right];
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 65535) {
    return (
      "v4:" +
      words
        .slice(6)
        .flatMap((word) => [word >>> 8, word & 255])
        .join(".")
    );
  }
  return (
    "v6:" +
    words
      .slice(0, 4)
      .map((word) => word.toString(16))
      .join(":")
  );
}

export function connectingNetwork(headers: Headers, pseudoIPv4Overwrite = false): string | null {
  const ip = headers.get("CF-Connecting-IP");
  if (!ip) return null;
  if (pseudoIPv4Overwrite && ipv4(ip) && Number(ip.split(".")[0]) >= 240) {
    const v6 = headers.get("CF-Connecting-IPv6");
    return v6?.includes(":") ? networkPrefix(v6) : null;
  }
  return networkPrefix(ip);
}
