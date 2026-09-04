// Just enough FlatBuffers to walk the save payload. The save is a single
// root table holding ten vectors of records (one per scalar type).

export class FlatBufferView {
  constructor(buf, base, size) {
    this.buf = buf;
    this.base = base;
    this.size = size;
  }

  inBounds(off, len) {
    return off >= 0 && len >= 0 && off + len <= this.size && this.base + off + len <= this.buf.length;
  }

  u8(o) { return this.buf.readUInt8(this.base + o); }
  i8(o) { return this.buf.readInt8(this.base + o); }
  u16(o) { return this.buf.readUInt16LE(this.base + o); }
  i16(o) { return this.buf.readInt16LE(this.base + o); }
  u32(o) { return this.buf.readUInt32LE(this.base + o); }
  i32(o) { return this.buf.readInt32LE(this.base + o); }
  u64(o) { return this.buf.readBigUInt64LE(this.base + o); }
  i64(o) { return this.buf.readBigInt64LE(this.base + o); }
  f32(o) { return this.buf.readFloatLE(this.base + o); }

  /** Offset of the root table. */
  root() { return this.u32(0); }

  /** Absolute offset of a table field, or 0 when the field is absent. */
  field(table, index) {
    if (!this.inBounds(table, 4)) return 0;
    const vtable = table - this.i32(table);
    if (!this.inBounds(vtable, 4)) return 0;
    const vtableSize = this.u16(vtable);
    if (vtableSize < 4 || vtableSize > 512 || !this.inBounds(vtable, vtableSize)) return 0;
    const entry = 4 + index * 2;
    if (entry + 2 > vtableSize) return 0;
    const rel = this.u16(vtable + entry);
    if (rel === 0) return 0;
    const pos = table + rel;
    return this.inBounds(pos, 1) ? pos : 0;
  }

  /** { count, data } for a vector field, or null. */
  vector(table, index) {
    const at = this.field(table, index);
    if (!at || !this.inBounds(at, 4)) return null;
    const vec = at + this.u32(at);
    if (!this.inBounds(vec, 4)) return null;
    const count = this.u32(vec);
    if (count > 5_000_000) return null;
    return { count, data: vec + 4 };
  }
}

/**
 * The ten scalar record vectors hanging off the save's root table.
 * `field` is the vtable slot, `read` pulls one element.
 */
export const SCALAR_KINDS = {
  bool:   { field: 1,  size: 1, read: (v, o) => v.u8(o) !== 0 },
  byte:   { field: 2,  size: 1, read: (v, o) => v.i8(o) },
  ubyte:  { field: 3,  size: 1, read: (v, o) => v.u8(o) },
  short:  { field: 4,  size: 2, read: (v, o) => v.i16(o) },
  ushort: { field: 5,  size: 2, read: (v, o) => v.u16(o) },
  int:    { field: 6,  size: 4, read: (v, o) => v.i32(o) },
  uint:   { field: 7,  size: 4, read: (v, o) => v.u32(o) },
  long:   { field: 8,  size: 8, read: (v, o) => v.i64(o) },
  ulong:  { field: 9,  size: 8, read: (v, o) => v.u64(o) },
  float:  { field: 10, size: 4, read: (v, o) => v.f32(o) },
};
