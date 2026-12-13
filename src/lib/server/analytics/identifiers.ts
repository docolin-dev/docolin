const hex = "0123456789abcdef";

function usesOnly(value: string, alphabet: string): boolean {
  for (const character of value) {
    if (!alphabet.includes(character)) return false;
  }
  return value.length > 0;
}

export function isObjectIdHex(value: string): boolean {
  return value.length === 64 && usesOnly(value, hex);
}

export function isAccountId(value: string): boolean {
  return value.length === 32 && usesOnly(value, hex);
}

export function isExportEtag(value: string): boolean {
  return value.length >= 16 && value.length <= 100 && usesOnly(value, hex + "ABCDEF-");
}

// Neon resource IDs and the Workers subdomain share this character set.
export function isResourceLabel(value: string): boolean {
  return usesOnly(value, "abcdefghijklmnopqrstuvwxyz0123456789-");
}
