// GBFR's custom XXHash32 variant. Used for every string id in the save and
// in the game's own tables (GEEN_*, SKILL_*, PL*, ITEM_*).
// Seed and the four long-input accumulators differ from stock xxhash32.

const P1 = 0x9e3779b1, P2 = 0x85ebca77, P3 = 0xc2b2ae3d, P4 = 0x27d4eb2f, P5 = 0x165667b1;

const u32 = (x) => x >>> 0;
const rotl = (x, r) => u32((x << r) | (x >>> (32 - r)));
const mul = (a, b) => u32(Math.imul(a, b));
const round = (seed, input) => mul(rotl(u32(seed + mul(input, P2)), 13), P1);

/** Hash an ASCII string to the game's 32-bit id. */
export function gbfrHash(text) {
  const p = Buffer.from(String(text), 'ascii');
  const len = p.length;
  let off = 0;
  let h = 0x178a54a4;

  if (len >= 16) {
    let v1 = 0x2557311b, v2 = 0x871fb76a, v3 = 0x0133ecf3, v4 = 0x62fc7342;
    // The game's loop runs while remaining > 16, not >= 16.
    while (len - off > 16) {
      v1 = round(v1, p.readUInt32LE(off)); off += 4;
      v2 = round(v2, p.readUInt32LE(off)); off += 4;
      v3 = round(v3, p.readUInt32LE(off)); off += 4;
      v4 = round(v4, p.readUInt32LE(off)); off += 4;
    }
    h = u32(rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18));
  }

  h = u32(h + len);
  while (len - off >= 4) { h = mul(rotl(u32(h + mul(p.readUInt32LE(off), P3)), 17), P4); off += 4; }
  while (len - off > 0) { h = mul(rotl(u32(h + mul(p[off], P5)), 11), P1); off += 1; }

  h ^= h >>> 15; h = mul(h, P2);
  h ^= h >>> 13; h = mul(h, P3);
  h ^= h >>> 16;
  return u32(h);
}

export const gbfrHashHex = (text) => gbfrHash(text).toString(16).toUpperCase().padStart(8, '0');

/** Hash of the empty string - the game's "nothing here" sentinel. */
export const EMPTY_HASH = gbfrHash('');

/** Extracted tables use an uppercase hex hash when the original key is unknown. */
export function tableKeyHash(key) {
  return /^[0-9A-F]{8}$/.test(key) ? Number.parseInt(key, 16) >>> 0 : gbfrHash(key);
}
