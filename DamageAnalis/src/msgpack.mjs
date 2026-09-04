// Minimal MessagePack reader. The game's .msg localisation files are plain
// MessagePack maps, so this is all we need to read every text string.

export function decodeMsgpack(buf) {
  let p = 0;

  const str = (n) => { const v = buf.toString('utf8', p, p + n); p += n; return v; };
  const bin = (n) => { const v = buf.subarray(p, p + n); p += n; return v; };
  const arr = (n) => { const o = new Array(n); for (let i = 0; i < n; i++) o[i] = read(); return o; };
  const map = (n) => { const o = {}; for (let i = 0; i < n; i++) { const k = read(); o[k] = read(); } return o; };

  function read() {
    const b = buf[p++];
    if (b <= 0x7f) return b;                       // positive fixint
    if (b >= 0xe0) return b - 256;                 // negative fixint
    if ((b & 0xf0) === 0x80) return map(b & 0x0f); // fixmap
    if ((b & 0xf0) === 0x90) return arr(b & 0x0f); // fixarray
    if ((b & 0xe0) === 0xa0) return str(b & 0x1f); // fixstr

    switch (b) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return bin(buf[p++]);
      case 0xc5: { const n = buf.readUInt16BE(p); p += 2; return bin(n); }
      case 0xc6: { const n = buf.readUInt32BE(p); p += 4; return bin(n); }
      case 0xca: { const v = buf.readFloatBE(p); p += 4; return v; }
      case 0xcb: { const v = buf.readDoubleBE(p); p += 8; return v; }
      case 0xcc: return buf[p++];
      case 0xcd: { const v = buf.readUInt16BE(p); p += 2; return v; }
      case 0xce: { const v = buf.readUInt32BE(p); p += 4; return v; }
      case 0xcf: { const v = buf.readBigUInt64BE(p); p += 8; return v; }
      case 0xd0: { const v = buf.readInt8(p); p += 1; return v; }
      case 0xd1: { const v = buf.readInt16BE(p); p += 2; return v; }
      case 0xd2: { const v = buf.readInt32BE(p); p += 4; return v; }
      case 0xd3: { const v = buf.readBigInt64BE(p); p += 8; return v; }
      case 0xd9: return str(buf[p++]);
      case 0xda: { const n = buf.readUInt16BE(p); p += 2; return str(n); }
      case 0xdb: { const n = buf.readUInt32BE(p); p += 4; return str(n); }
      case 0xdc: { const n = buf.readUInt16BE(p); p += 2; return arr(n); }
      case 0xdd: { const n = buf.readUInt32BE(p); p += 4; return arr(n); }
      case 0xde: { const n = buf.readUInt16BE(p); p += 2; return map(n); }
      case 0xdf: { const n = buf.readUInt32BE(p); p += 4; return map(n); }
      default: throw new Error(`unsupported msgpack tag 0x${b.toString(16)} at ${p - 1}`);
    }
  }

  return read();
}

/** Flatten one of the game's text.msg files into an id -> text Map. */
export function readTextMsg(buf) {
  const doc = decodeMsgpack(buf);
  const out = new Map();
  for (const row of doc.rows_ ?? []) {
    const c = row.column_ ?? row;
    if (c && c.id_hash_ !== undefined && c.id_hash_ !== '') out.set(c.id_hash_, c.text_ ?? '');
  }
  return out;
}
