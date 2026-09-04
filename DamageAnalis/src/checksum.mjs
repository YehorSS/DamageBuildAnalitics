// The save carries ten xxHash64 checksums over overlapping regions of the
// payload. Field 1003 picks which one the game actually validates; the other
// nine are left stale by the game itself, so we match that behaviour exactly.

const MASK = (1n << 64n) - 1n;
const P1 = 11400714785074694791n;
const P2 = 14029467366897019727n;
const P3 = 1609587929392839161n;
const P4 = 9650029242287828579n;
const P5 = 2870177450012600261n;

/** Seed the game uses for save checksums. */
export const SAVE_HASH_SEED = 0x2f1a43ebcdn;

/** [regionStart, tailCutFromHashTable] for each of the ten sections. */
export const HASH_SECTIONS = [
  [0x58, 0x80], [0x30, 0xa0], [0x28, 0x30], [0x38, 0xc0], [0x40, 0xb0],
  [0x68, 0x50], [0x48, 0x60], [0x70, 0x90], [0x50, 0x40], [0x60, 0x70],
];

const rotl = (v, bits) => ((v << BigInt(bits)) & MASK) | (v >> BigInt(64 - bits));
const round = (acc, value) => {
  acc = (acc + value * P2) & MASK;
  acc = rotl(acc, 31);
  return (acc * P1) & MASK;
};
const merge = (acc, value) => {
  const v = round(0n, value);
  acc ^= v;
  return (acc * P1 + P4) & MASK;
};

/** xxHash64 over buf[start, end). */
export function xxh64(buf, start, end, seed = 0n) {
  let pos = start;
  const len = end - start;
  let h;

  if (len >= 32) {
    let v1 = (seed + P1 + P2) & MASK;
    let v2 = (seed + P2) & MASK;
    let v3 = seed & MASK;
    let v4 = (seed - P1) & MASK;
    const limit = end - 32;
    while (pos <= limit) {
      v1 = round(v1, buf.readBigUInt64LE(pos)); pos += 8;
      v2 = round(v2, buf.readBigUInt64LE(pos)); pos += 8;
      v3 = round(v3, buf.readBigUInt64LE(pos)); pos += 8;
      v4 = round(v4, buf.readBigUInt64LE(pos)); pos += 8;
    }
    h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) & MASK;
    h = merge(h, v1); h = merge(h, v2); h = merge(h, v3); h = merge(h, v4);
  } else {
    h = (seed + P5) & MASK;
  }

  h = (h + BigInt(len)) & MASK;

  while (pos + 8 <= end) {
    h ^= round(0n, buf.readBigUInt64LE(pos));
    h = (rotl(h, 27) * P1 + P4) & MASK;
    pos += 8;
  }
  if (pos + 4 <= end) {
    h ^= (BigInt(buf.readUInt32LE(pos)) * P1) & MASK;
    h = (rotl(h, 23) * P2 + P3) & MASK;
    pos += 4;
  }
  while (pos < end) {
    h ^= (BigInt(buf[pos]) * P5) & MASK;
    h = (rotl(h, 11) * P1) & MASK;
    pos += 1;
  }

  h ^= h >> 33n; h = (h * P2) & MASK;
  h ^= h >> 29n; h = (h * P3) & MASK;
  h ^= h >> 32n;
  return h & MASK;
}

/** Offset (payload-relative) of the ten-entry hash table. */
export function hashTableOffset(save) {
  const { slotOffset, slotSize } = save.header;
  if (slotSize < 0x14) return null;
  const offset = save.buf.readUInt32LE(slotOffset + slotSize - 0x14);
  return offset + 8 * HASH_SECTIONS.length <= slotSize ? offset : null;
}

/** Which of the ten sections the game will validate, from save field 1003. */
export function activeHashIndex(save) {
  const seed = save.value(1003, 0);
  return seed === undefined ? null : seed % HASH_SECTIONS.length;
}

export function computeHash(save, index) {
  const table = hashTableOffset(save);
  if (table === null) throw new Error('Не нашёл таблицу контрольных сумм в сейве.');
  const [start, tail] = HASH_SECTIONS[index];
  const end = table - tail;
  if (start < 0 || end <= start || end > save.header.slotSize) {
    throw new Error(`Некорректные границы секции ${index}.`);
  }
  const base = save.header.slotOffset;
  return xxh64(save.buf, base + start, base + end, SAVE_HASH_SEED);
}

export function storedHash(save, index) {
  const table = hashTableOffset(save);
  if (table === null) return null;
  return save.buf.readBigUInt64LE(save.header.slotOffset + table + index * 8);
}

/** True when the section the game checks currently validates. */
export function verifyActiveHash(save) {
  const index = activeHashIndex(save);
  if (index === null) return null;
  return computeHash(save, index) === storedHash(save, index);
}

/**
 * Rewrite the checksum the game validates. Only that one: a real save keeps
 * the other nine stale, and refreshing them all would make the file look
 * unlike anything the game produces.
 */
export function refreshActiveHash(save) {
  const index = activeHashIndex(save);
  const table = hashTableOffset(save);
  if (index === null || table === null) throw new Error('Не удалось определить активную контрольную сумму.');
  const value = computeHash(save, index);
  save.buf.writeBigUInt64LE(value, save.header.slotOffset + table + index * 8);
  return { index, value };
}
