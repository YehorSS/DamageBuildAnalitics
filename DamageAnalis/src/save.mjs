import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FlatBufferView, SCALAR_KINDS } from './flatbuf.mjs';
import { EMPTY_HASH } from './hash.mjs';

// Field ids inside the save's generic key/value store. Names follow the
// public GBFRDataTools SaveIDType mapping.
export const FIELD = {
  RUPIES: 1104,
  MASTERY_POINTS: 1112,
  CHARACTER_ID: 1301,
  CHARACTER_LEVEL: 1308,
  CHARACTER_OVERMASTERY: 1404,
  TRAIT_ID: 1701,
  TRAIT_LEVEL: 1702,
  ITEM_ID: 1801,
  ITEM_COUNT: 1802,
  PARTY_MEMBER: 2201,
  ABILITY_ID: 3903,
  ABILITY_STATE: 3904,
  SIGIL_MAX_SLOT: 2701,
  SIGIL_SLOT_ID: 2702,
  SIGIL_GEM_ID: 2703,
  SIGIL_LEVEL: 2704,
  SIGIL_WORN_BY: 2706,
  SIGIL_FLAGS: 2707,
  WEAPON_MAX_SLOT: 2801,
  WEAPON_SLOT_ID: 2802,
  WEAPON_ID: 2803,
  WEAPON_XP: 2804,
  WEAPON_UNCAP: 2805,
  WEAPON_FLAGS: 2815,
  WEAPON_TRAITS: 2818,
};

// Unit-id bases. Records are addressed by a synthetic unit id per manager.
const SIGIL_UNIT_BASE = 30000;
const CHARACTER_UNIT_BASE = 10000;
const WEAPON_UNIT_BASE = 40000;
// Traits of every slot-bearing object live in one flat space:
// TRAIT_BASE + objectIndex * TRAIT_STRIDE + traitSlot.
export const SIGIL_TRAIT_BASE = 120000000;
export const TRAIT_STRIDE = 100;
/** Trait slots per sigil: the main trait plus a wrightstone-added one. */
export const TRAIT_SLOTS = 2;

/** Where a sigil's trait records live, given its unit id. */
export function traitBaseForSigil(sigilUnit) {
  return SIGIL_TRAIT_BASE + (sigilUnit - SIGIL_UNIT_BASE) * TRAIT_STRIDE;
}

const SIGIL_FLAG_LOCKED = 1;

export class SaveFile {
  constructor(filePath, buf) {
    this.path = filePath;
    this.buf = buf;
    this.header = SaveFile.#readHeader(buf);
    this.view = new FlatBufferView(buf, this.header.slotOffset, this.header.slotSize);
    this.index = new Map(); // fieldId -> Map(unitId -> record)
    this.#indexRecords();
  }

  static open(filePath) {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 52) throw new Error(`${filePath}: too small to be a GBFR save`);
    return new SaveFile(filePath, buf);
  }

  static #readHeader(buf) {
    const h = {
      mainVersion: buf.readInt32LE(0),
      steamId: buf.readBigUInt64LE(4),
      subVersion: buf.readInt32LE(16),
      systemOffset: Number(buf.readBigInt64LE(20)),
      slotOffset: Number(buf.readBigInt64LE(28)),
      systemSize: Number(buf.readBigInt64LE(36)),
      slotSize: Number(buf.readBigInt64LE(44)),
    };
    const ok = h.slotOffset > 0 && h.slotSize > 0 && h.slotOffset + h.slotSize <= buf.length;
    if (!ok) {
      throw new Error(
        'Save payload points outside the file. It may be encrypted, truncated, ' +
        'or not a Granblue Fantasy: Relink save.'
      );
    }
    return h;
  }

  #indexRecords() {
    const v = this.view;
    const root = v.root();
    for (const [kind, spec] of Object.entries(SCALAR_KINDS)) {
      const vec = v.vector(root, spec.field);
      if (!vec) continue;
      for (let i = 0; i < vec.count; i++) {
        const slot = vec.data + i * 4;
        if (!v.inBounds(slot, 4)) continue;
        const table = slot + v.u32(slot);
        const idAt = v.field(table, 0);
        const unitAt = v.field(table, 1);
        const values = v.vector(table, 2);
        if (!idAt || !values) continue;
        if (!v.inBounds(values.data, values.count * spec.size)) continue;

        const fieldId = v.u32(idAt);
        const unitId = unitAt ? v.u32(unitAt) : 0;
        let byUnit = this.index.get(fieldId);
        if (!byUnit) this.index.set(fieldId, (byUnit = new Map()));
        byUnit.set(unitId, { kind, count: values.count, data: values.data });
      }
    }
    if (this.index.size === 0) throw new Error('No records found - the save looks encrypted or corrupt.');
  }

  /** All values of one record. */
  values(fieldId, unitId) {
    const rec = this.index.get(fieldId)?.get(unitId);
    if (!rec) return [];
    const spec = SCALAR_KINDS[rec.kind];
    const out = new Array(rec.count);
    for (let i = 0; i < rec.count; i++) out[i] = spec.read(this.view, rec.data + i * spec.size);
    return out;
  }

  /** One value of one record. */
  value(fieldId, unitId, i = 0) {
    const rec = this.index.get(fieldId)?.get(unitId);
    if (!rec || i >= rec.count) return undefined;
    const spec = SCALAR_KINDS[rec.kind];
    return spec.read(this.view, rec.data + i * spec.size);
  }

  unitIds(fieldId) {
    const byUnit = this.index.get(fieldId);
    return byUnit ? [...byUnit.keys()].sort((a, b) => a - b) : [];
  }

  /** How many values a record holds, or 0 when it does not exist. */
  capacity(fieldId, unitId) {
    return this.index.get(fieldId)?.get(unitId)?.count ?? 0;
  }

  /**
   * Overwrite one scalar in place. The record keeps its type, length and
   * offset, so the file layout never changes - which is what makes editing
   * safe without rebuilding the FlatBuffer.
   */
  setValue(fieldId, unitId, index, value) {
    const rec = this.index.get(fieldId)?.get(unitId);
    if (!rec) throw new Error(`В сейве нет записи ${fieldId}/${unitId}`);
    if (index < 0 || index >= rec.count) {
      throw new Error(`Индекс ${index} вне записи ${fieldId}/${unitId} (длина ${rec.count})`);
    }
    const spec = SCALAR_KINDS[rec.kind];
    const at = this.header.slotOffset + rec.data + index * spec.size;

    switch (rec.kind) {
      case 'bool':   this.buf.writeUInt8(value ? 1 : 0, at); break;
      case 'byte':   this.buf.writeInt8(value, at); break;
      case 'ubyte':  this.buf.writeUInt8(value, at); break;
      case 'short':  this.buf.writeInt16LE(value, at); break;
      case 'ushort': this.buf.writeUInt16LE(value, at); break;
      case 'int':    this.buf.writeInt32LE(value, at); break;
      case 'uint':   this.buf.writeUInt32LE(value >>> 0, at); break;
      case 'long':   this.buf.writeBigInt64LE(BigInt(value), at); break;
      case 'ulong':  this.buf.writeBigUInt64LE(BigInt(value), at); break;
      case 'float':  this.buf.writeFloatLE(value, at); break;
      default: throw new Error(`Неизвестный тип записи: ${rec.kind}`);
    }
  }

  /** Write the whole vector of a record, zero-padding to its fixed length. */
  setVector(fieldId, unitId, values) {
    const capacity = this.capacity(fieldId, unitId);
    if (capacity === 0) throw new Error(`В сейве нет записи ${fieldId}/${unitId}`);
    if (values.length > capacity) {
      throw new Error(`В запись ${fieldId}/${unitId} влезает ${capacity} значений, а надо ${values.length}`);
    }
    for (let i = 0; i < capacity; i++) this.setValue(fieldId, unitId, i, values[i] ?? 0);
  }

  /** Persist the buffer. Always writes through a temp file plus fsync. */
  writeTo(targetPath) {
    const tmp = `${targetPath}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, this.buf, 0, this.buf.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, targetPath);
  }

  // ---- domain views -------------------------------------------------------

  /** Every sigil the player owns. */
  sigils() {
    const out = [];
    for (const unit of this.unitIds(FIELD.SIGIL_GEM_ID)) {
      const gemHash = this.value(FIELD.SIGIL_GEM_ID, unit);
      if (gemHash === undefined || gemHash === EMPTY_HASH) continue;

      const traitBase = traitBaseForSigil(unit);
      const traits = [];
      for (let slot = 0; slot < TRAIT_SLOTS; slot++) {
        const id = this.value(FIELD.TRAIT_ID, traitBase + slot);
        const level = this.value(FIELD.TRAIT_LEVEL, traitBase + slot);
        if (id === undefined || id === EMPTY_HASH) continue;
        traits.push({ slot, hash: id >>> 0, level: level ?? 0 });
      }

      const flags = this.value(FIELD.SIGIL_FLAGS, unit) ?? 0;
      const wornBy = this.value(FIELD.SIGIL_WORN_BY, unit) ?? EMPTY_HASH;
      out.push({
        unit,
        slotId: this.value(FIELD.SIGIL_SLOT_ID, unit) ?? 0,
        gemHash: gemHash >>> 0,
        level: this.value(FIELD.SIGIL_LEVEL, unit) ?? 1,
        wornByHash: wornBy >>> 0,
        equipped: wornBy !== EMPTY_HASH,
        locked: (flags & SIGIL_FLAG_LOCKED) !== 0,
        flags,
        traits,
      });
    }
    return out;
  }

  characters() {
    const out = [];
    for (const unit of this.unitIds(FIELD.CHARACTER_ID)) {
      const hash = this.value(FIELD.CHARACTER_ID, unit);
      if (hash === undefined || hash === EMPTY_HASH) continue;
      out.push({
        unit,
        index: unit - CHARACTER_UNIT_BASE,
        hash: hash >>> 0,
        level: this.value(FIELD.CHARACTER_LEVEL, unit) ?? 1,
        overmastery: this.values(FIELD.CHARACTER_OVERMASTERY, unit)
          .map((h) => h >>> 0)
          .filter((h) => h !== EMPTY_HASH),
      });
    }
    return out;
  }

  abilityStates() {
    const states = new Map();
    for (const unit of this.unitIds(FIELD.ABILITY_ID)) {
      const ids = this.values(FIELD.ABILITY_ID, unit);
      const flags = this.values(FIELD.ABILITY_STATE, unit);
      if (ids.length !== flags.length) continue;
      for (const [index, id] of ids.entries()) {
        // Leave unrecognized flag values unresolved.
        const flag = flags[index];
        if (flag === true || flag === 1) states.set(Number(id) >>> 0, true);
        else if ((flag === false || flag === 0) && !states.has(Number(id) >>> 0)) {
          states.set(Number(id) >>> 0, false);
        }
      }
    }
    return states;
  }

  equippedAbilityIds(unit, known) {
    // Direct character records vary by save version. Recognize a four-entry
    // loadout by its character-specific ability hashes and empty sentinels.
    for (const [field, units] of this.index) {
      if (field < 1300 || field >= 1700 || units.get(unit)?.count !== 4) continue;
      const ids = this.values(field, unit).map((id) => Number(id) >>> 0)
        .filter((id) => id !== EMPTY_HASH && id !== 0);
      if (ids.length && ids.every((id) => known.has(id))) return ids;
    }
    return [];
  }

  weapons() {
    const out = [];
    for (const unit of this.unitIds(FIELD.WEAPON_ID)) {
      const hash = this.value(FIELD.WEAPON_ID, unit);
      if (hash === undefined || hash === EMPTY_HASH) continue;
      out.push({
        unit,
        index: unit - WEAPON_UNIT_BASE,
        hash: hash >>> 0,
        slotId: this.value(FIELD.WEAPON_SLOT_ID, unit) ?? 0,
        xp: this.value(FIELD.WEAPON_XP, unit) ?? 0,
        uncap: this.value(FIELD.WEAPON_UNCAP, unit) ?? 0,
        flags: this.value(FIELD.WEAPON_FLAGS, unit) ?? 0,
      });
    }
    return out;
  }

  party() {
    return this.unitIds(FIELD.PARTY_MEMBER)
      .map((u) => (this.value(FIELD.PARTY_MEMBER, u) ?? EMPTY_HASH) >>> 0)
      .filter((h) => h !== EMPTY_HASH);
  }

  rupies() { return this.value(FIELD.RUPIES, 0) ?? 0; }
}

// ---- locating saves -------------------------------------------------------

export function defaultSaveDir() {
  return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
    'GBFR', 'Saved', 'SaveGames');
}

/** Save slots on this machine, newest first. Backups are excluded. */
export function findSaves(dir = defaultSaveDir()) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => /^SaveData\d+\.dat$/i.test(f))
    .map((f) => {
      const full = path.join(dir, f);
      return { name: f, path: full, mtime: fs.statSync(full).mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);
}
