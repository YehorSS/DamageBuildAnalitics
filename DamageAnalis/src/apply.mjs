// Writing a chosen loadout back into the save.
//
// Equipment lives in two places that the game keeps in agreement:
//   2706  per sigil - the hash of the character wearing it
//   1403  per character - the ordered list of that character's sigil slot ids
// plus a copy of 1403 for each of the four active party slots (unit 104000+).
//
// Every write is a fixed-size, in-place scalar patch: no record changes type,
// length or offset, so the FlatBuffer layout and the file size stay identical.
// Only the checksum the game validates is recalculated afterwards.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SaveFile, FIELD, traitBaseForSigil, TRAIT_SLOTS } from './save.mjs';
import { EMPTY_HASH } from './hash.mjs';
import { refreshActiveHash, verifyActiveHash, activeHashIndex } from './checksum.mjs';

const CHARACTER_UNIT_BASE = 10000;
const PARTY_LOADOUT_BASE = 104000;
const LOADOUT_FIELD = 1403;

export class ApplyError extends Error {}

/** True when Relink is running - it would overwrite our edit on exit. */
export function isGameRunning() {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "if (Get-Process -Name 'granblue_fantasy_relink' -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }",
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out === 'yes';
  } catch {
    return null; // could not tell
  }
}

/**
 * Work out every field write needed to put `chosen` on `target`.
 * Pure planning - touches nothing.
 */
export function planEquip({ save, sigils, target, chosen }) {
  if (!target?.hash) throw new ApplyError('Не указан персонаж.');

  const slots = save.capacity(LOADOUT_FIELD, target.unit);
  if (slots === 0) throw new ApplyError(`В сейве нет записи лоадаута для «${target.name}».`);
  const maxSigils = slots - 1; // the list is null-terminated: 12 ids + one 0

  if (chosen.length > maxSigils) {
    throw new ApplyError(`Выбрано ${chosen.length} сигил, а помещается ${maxSigils}.`);
  }
  const unique = new Set(chosen.map((s) => s.unit));
  if (unique.size !== chosen.length) throw new ApplyError('В наборе есть повторяющиеся сигилы.');

  for (const sigil of chosen) {
    if (sigil.playerReq && sigil.playerReq !== target.key) {
      throw new ApplyError(`«${sigil.name}» предназначен только для ${sigil.playerReq}.`);
    }
  }

  const byUnit = new Map(sigils.map((s) => [s.unit, s]));
  for (const sigil of chosen) {
    if (!byUnit.has(sigil.unit)) throw new ApplyError(`Сигила ${sigil.unit} нет в сейве.`);
  }

  const chosenUnits = new Set(chosen.map((s) => s.unit));

  // New owner for every sigil whose wearer changes.
  const ownerChanges = [];
  for (const sigil of sigils) {
    const wasTargets = sigil.wornByHash === target.hash;
    const willBeTargets = chosenUnits.has(sigil.unit);
    if (wasTargets === willBeTargets) continue;
    ownerChanges.push({
      sigil,
      from: sigil.wornByHash,
      to: willBeTargets ? target.hash : EMPTY_HASH,
    });
  }

  // Characters whose loadout list must be rebuilt: the target, plus anyone we
  // took a sigil away from.
  const affectedHashes = new Set([target.hash]);
  for (const change of ownerChanges) {
    if (change.from !== EMPTY_HASH) affectedHashes.add(change.from);
  }

  // Final wearer of every sigil, after the changes above.
  const finalOwner = new Map();
  for (const sigil of sigils) finalOwner.set(sigil.unit, sigil.wornByHash);
  for (const change of ownerChanges) finalOwner.set(change.sigil.unit, change.to);

  const party = save.party();
  const loadouts = [];
  for (const hash of affectedHashes) {
    const owned = hash === target.hash
      ? chosen
      : sigils.filter((s) => finalOwner.get(s.unit) === hash);
    const slotIds = owned.map((s) => s.slotId);
    const characterUnit = characterUnitFor(save, hash);
    if (characterUnit === null) {
      throw new ApplyError(`Не нашёл запись персонажа 0x${hash.toString(16).toUpperCase()} в сейве.`);
    }
    const partySlot = party.indexOf(hash);
    loadouts.push({
      hash,
      characterUnit,
      slotIds,
      partyUnit: partySlot >= 0 ? PARTY_LOADOUT_BASE + partySlot : null,
      isTarget: hash === target.hash,
    });
  }

  return { target, chosen, ownerChanges, loadouts, maxSigils };
}

function characterUnitFor(save, hash) {
  for (const unit of save.unitIds(FIELD.CHARACTER_ID)) {
    if ((save.value(FIELD.CHARACTER_ID, unit) ?? EMPTY_HASH) >>> 0 === (hash >>> 0)) return unit;
  }
  return null;
}

/** Every write the plan implies, as inspectable records. */
export function describeWrites(plan) {
  const writes = [];
  for (const change of plan.ownerChanges) {
    writes.push({
      field: FIELD.SIGIL_WORN_BY, unit: change.sigil.unit, kind: 'scalar',
      what: `${change.sigil.name}: владелец ` +
        `${change.from === EMPTY_HASH ? '—' : '0x' + change.from.toString(16).toUpperCase()} → ` +
        `${change.to === EMPTY_HASH ? '—' : '0x' + change.to.toString(16).toUpperCase()}`,
    });
  }
  for (const l of plan.loadouts) {
    writes.push({
      field: LOADOUT_FIELD, unit: l.characterUnit, kind: 'vector',
      what: `лоадаут персонажа ${l.characterUnit}: [${l.slotIds.join(', ')}]`,
    });
    if (l.partyUnit !== null) {
      writes.push({
        field: LOADOUT_FIELD, unit: l.partyUnit, kind: 'vector',
        what: `копия для слота пати ${l.partyUnit - PARTY_LOADOUT_BASE}: [${l.slotIds.join(', ')}]`,
      });
    }
  }
  return writes;
}

/**
 * Apply the plan to `save` in memory, refresh the checksum, and write the file.
 * Makes a timestamped backup first and verifies the result by re-reading it.
 */
export function applyPlan({ save, plan, savePath, backupDir = null, grants = [] }) {
  // Validate the whole plan before touching a single byte.
  for (const change of plan.ownerChanges) {
    if (save.capacity(FIELD.SIGIL_WORN_BY, change.sigil.unit) < 1) {
      throw new ApplyError(`Нет поля владельца у сигила ${change.sigil.unit}.`);
    }
  }
  for (const l of plan.loadouts) {
    const cap = save.capacity(LOADOUT_FIELD, l.characterUnit);
    if (cap === 0) throw new ApplyError(`Нет записи лоадаута ${l.characterUnit}.`);
    if (l.slotIds.length > cap - 1) {
      throw new ApplyError(`Лоадаут ${l.characterUnit}: ${l.slotIds.length} сигил не влезает в ${cap - 1}.`);
    }
    if (l.partyUnit !== null && save.capacity(LOADOUT_FIELD, l.partyUnit) < l.slotIds.length) {
      throw new ApplyError(`Копия пати ${l.partyUnit} слишком короткая.`);
    }
  }

  const backupPath = makeBackup(savePath, backupDir);

  for (const change of plan.ownerChanges) {
    save.setValue(FIELD.SIGIL_WORN_BY, change.sigil.unit, 0, change.to);
  }
  for (const l of plan.loadouts) {
    save.setVector(LOADOUT_FIELD, l.characterUnit, l.slotIds);
    if (l.partyUnit !== null) save.setVector(LOADOUT_FIELD, l.partyUnit, l.slotIds);
  }

  const hash = refreshActiveHash(save);
  save.writeTo(savePath);

  let verification;
  try {
    verification = verifyWritten(savePath, plan, grants);
  } catch (error) {
    fs.copyFileSync(backupPath, savePath);
    throw error;
  }
  if (!verification.ok) {
    fs.copyFileSync(backupPath, savePath);
    throw new ApplyError(
      `Проверка после записи не прошла (${verification.problems.join('; ')}). ` +
      `Сейв восстановлен из ${path.basename(backupPath)}.`
    );
  }

  return { backupPath, hashIndex: hash.index, verification };
}

export function makeBackup(savePath, backupDir = null, label = 'bak') {
  const dir = backupDir ?? path.dirname(savePath);
  fs.mkdirSync(dir, { recursive: true });
  for (let timestamp = Date.now(); ; timestamp++) {
    const stamp = new Date(timestamp).toISOString().replace(/:/g, '-').slice(0, -1);
    const target = path.join(dir, path.basename(savePath) + '.' + label + '-' + stamp);
    try {
      fs.copyFileSync(savePath, target, fs.constants.COPYFILE_EXCL);
      return target;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

/** Re-read the written file and confirm it says what we intended. */
function verifyWritten(savePath, plan, grants) {
  const problems = [];
  const reread = SaveFile.open(savePath);

  if (verifyActiveHash(reread) !== true) {
    problems.push(`контрольная сумма секции ${activeHashIndex(reread)} не сходится`);
  }

  const sigils = reread.sigils();
  for (const target of plan.targets ?? [plan]) {
    const worn = sigils.filter((s) => s.wornByHash === target.target.hash);
    const expected = new Set(target.chosen.map((s) => s.unit));
    if (worn.length !== expected.size || worn.some((sigil) => !expected.has(sigil.unit))) {
      problems.push('Набор надетых сигил не совпал для «' + target.target.name + '».');
    }
  }

  for (const l of plan.loadouts) {
    const listed = reread.values(LOADOUT_FIELD, l.characterUnit).filter((v) => v !== 0);
    const want = [...l.slotIds].sort((a, b) => a - b).join(',');
    const got = [...listed].sort((a, b) => a - b).join(',');
    if (want !== got) problems.push(`лоадаут ${l.characterUnit}: [${got}] вместо [${want}]`);
  }

  for (const grant of grants) {
    const actual = sigils.find((sigil) => sigil.unit === grant.unit);
    if (!actual || actual.gemHash !== grant.gemHash || actual.slotId !== grant.slotId ||
        actual.level !== grant.level || actual.traits.length !== grant.traits.length ||
        grant.traits.some(({ slot, hash, level }) =>
          !actual.traits.some((trait) => trait.slot === slot && trait.hash === hash && trait.level === level))) {
      problems.push('Не удалось проверить добавленный сигил «' + grant.name + '».');
    }
  }
  if (grants.length || plan.targets) {
    for (const { partyUnit, slotIds } of plan.loadouts) {
      if (partyUnit !== null && reread.values(LOADOUT_FIELD, partyUnit).filter(Boolean).join(',') !== slotIds.join(',')) {
        problems.push('Не совпал набор сигил в отряде.');
      }
    }
  }
  return { ok: problems.length === 0, problems };
}

// ---- levelling sigils up --------------------------------------------------

/**
 * Write an upgrade plan: new sigil levels, the matching trait levels, and the
 * materials and rupies it costs. A sigil's level is mirrored on both of its
 * trait slots - including the empty one - so all of them are written.
 */
export function applyUpgrades({ save, plan, gameData, savePath, backupDir = null }) {
  const changed = plan.upgrades.filter((u) => u.gained > 0);
  if (changed.length === 0) throw new ApplyError('В плане нет ни одного улучшения.');

  // Validate everything before touching a byte.
  for (const u of changed) {
    if (save.capacity(FIELD.SIGIL_LEVEL, u.sigil.unit) < 1) {
      throw new ApplyError(`Нет поля уровня у сигила ${u.sigil.unit}.`);
    }
    if (u.to > u.max) throw new ApplyError(`${u.sigil.name}: уровень ${u.to} выше потолка редкости ${u.max}.`);
    const base = traitBaseForSigil(u.sigil.unit);
    for (let slot = 0; slot < TRAIT_SLOTS; slot++) {
      if (save.capacity(FIELD.TRAIT_LEVEL, base + slot) < 1) {
        throw new ApplyError(`Нет поля уровня трейта ${base + slot}.`);
      }
    }
  }

  const inventory = plan.inventory;
  for (const spent of plan.spentItems) {
    const hash = gameData.items?.[spent.key]?.hash;
    const entry = hash === undefined ? null : inventory.get(hash >>> 0);
    if (!entry) throw new ApplyError(`Предмета «${spent.name}» нет в инвентаре сейва.`);
    if (entry.count < spent.count) {
      throw new ApplyError(`«${spent.name}»: нужно ${spent.count}, есть ${entry.count}.`);
    }
  }
  if (plan.spentRupies > save.rupies()) {
    throw new ApplyError(`Нужно ${plan.spentRupies} рупий, есть ${save.rupies()}.`);
  }

  const backupPath = makeBackup(savePath, backupDir);

  for (const u of changed) {
    save.setValue(FIELD.SIGIL_LEVEL, u.sigil.unit, 0, u.to);
    const base = traitBaseForSigil(u.sigil.unit);
    for (let slot = 0; slot < TRAIT_SLOTS; slot++) {
      save.setValue(FIELD.TRAIT_LEVEL, base + slot, 0, u.to);
    }
  }
  for (const spent of plan.spentItems) {
    const hash = gameData.items[spent.key].hash >>> 0;
    const entry = inventory.get(hash);
    save.setValue(FIELD.ITEM_COUNT, entry.unit, 0, entry.count - spent.count);
  }
  save.setValue(FIELD.RUPIES, 0, 0, save.rupies() - plan.spentRupies);

  const hash = refreshActiveHash(save);
  save.writeTo(savePath);

  const verification = verifyUpgrades(savePath, plan, gameData, changed);
  if (!verification.ok) {
    fs.copyFileSync(backupPath, savePath);
    throw new ApplyError(
      `Проверка после записи не прошла (${verification.problems.join('; ')}). ` +
      `Сейв восстановлен из ${path.basename(backupPath)}.`
    );
  }

  return { backupPath, hashIndex: hash.index, verification, levels: plan.totalLevels };
}

function verifyUpgrades(savePath, plan, gameData, changed) {
  const problems = [];
  const reread = SaveFile.open(savePath);

  if (verifyActiveHash(reread) !== true) {
    problems.push(`контрольная сумма секции ${activeHashIndex(reread)} не сходится`);
  }

  for (const u of changed) {
    const level = reread.value(FIELD.SIGIL_LEVEL, u.sigil.unit);
    if (level !== u.to) problems.push(`${u.sigil.name}: уровень ${level} вместо ${u.to}`);
    const base = traitBaseForSigil(u.sigil.unit);
    for (let slot = 0; slot < TRAIT_SLOTS; slot++) {
      const traitLevel = reread.value(FIELD.TRAIT_LEVEL, base + slot);
      if (traitLevel !== undefined && traitLevel !== u.to) {
        problems.push(`${u.sigil.name}: трейт ${slot} на уровне ${traitLevel} вместо ${u.to}`);
      }
    }
  }

  for (const spent of plan.spentItems) {
    const entry = plan.inventory.get(gameData.items[spent.key].hash >>> 0);
    const now = reread.value(FIELD.ITEM_COUNT, entry.unit);
    const want = entry.count - spent.count;
    if (now !== want) problems.push(`«${spent.name}»: ${now} вместо ${want}`);
  }

  if (reread.rupies() !== plan.rupiesAfter) {
    problems.push(`рупии ${reread.rupies()} вместо ${plan.rupiesAfter}`);
  }

  return { ok: problems.length === 0, problems };
}

export { LOADOUT_FIELD, PARTY_LOADOUT_BASE };
