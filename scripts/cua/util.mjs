export const textOf = result => (result?.content ?? []).filter(i => i?.type === "text").map(i => i.text ?? "").join("\n");
export const imagesOf = result => (result?.content ?? []).filter(i => i?.type === "image" && typeof i.data === "string");
export function imageSize(bytes) {
  if (bytes.length > 24 && bytes.readUInt32BE(0) === 0x89504e47) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let i = 2; i + 9 < bytes.length;) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const marker = bytes[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
      i += 2 + bytes.readUInt16BE(i + 2);
    }
  }
  return null;
}
export const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
export const isLabel = v => typeof v === "string" || (isObject(v) && typeof v.text === "string");
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function clip(value, n) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export function pick(source, keys) {
  const out = {};
  for (const [from, to = from] of keys.map(k => [].concat(k))) if (source?.[from] !== undefined) out[to] = source[from];
  return out;
}

export function waitBudget(timeout, remaining, reserve = 2000) {
  const room = Math.max(500, Math.floor(remaining - reserve));
  return timeout > room ? { ms: room, note: " (shortened to fit this call's time limit; pass timeout_ms to the cua tool for longer waits)" } : { ms: timeout, note: "" };
}
