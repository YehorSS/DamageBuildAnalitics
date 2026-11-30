import { FIELD, traitBaseForSigil, TRAIT_SLOTS } from './save.mjs';
import { EMPTY_HASH } from './hash.mjs';
import { applyPlan, planEquip } from './apply.mjs';

const sigilFields = [FIELD.SIGIL_GEM_ID, FIELD.SIGIL_SLOT_ID, FIELD.SIGIL_LEVEL,
  FIELD.SIGIL_WORN_BY, FIELD.SIGIL_FLAGS];
const empty = (value) => value === 0 || value === EMPTY_HASH;

function freeUnits(save) {
  return save.unitIds(FIELD.SIGIL_GEM_ID).filter((unit) => {
    if (save.value(FIELD.SIGIL_GEM_ID, unit) !== EMPTY_HASH ||
        !sigilFields.every((field) => save.capacity(field, unit) === 1) ||
        !empty(save.value(FIELD.SIGIL_WORN_BY, unit))) return false;
    const base = traitBaseForSigil(unit);
    for (let slot = 0; slot < TRAIT_SLOTS; slot++) {
      if (save.capacity(FIELD.TRAIT_ID, base + slot) !== 1 ||
          save.capacity(FIELD.TRAIT_LEVEL, base + slot) !== 1 ||
          !empty(save.value(FIELD.TRAIT_ID, base + slot))) return false;
    }
    const third = save.value(FIELD.TRAIT_ID, base + TRAIT_SLOTS);
    return third === undefined || empty(third);
  });
}

export function planCatalogGrant(session, target, chosen) {
  return planCatalogBatch(session, [{ character: target, chosen }]);
}

export function planCatalogBatch(session, builds) {
  const { save, sigils } = session;
  if (new Set(builds.map(({ character }) => character.hash)).size !== builds.length) {
    throw new Error('Один герой выбран несколько раз.');
  }
  const chosen = builds.flatMap((build) => build.chosen);
  const needed = chosen.filter((sigil) => sigil.grant).length;
  const units = needed ? freeUnits(save) : [];
  if (units.length < needed) {
    throw new Error('Для добавления нужно свободных ячеек: ' + needed + '. Найдено: ' + units.length + '.');
  }
  const ids = new Set(sigils.map((sigil) => sigil.slotId));
  const occupiedHashes = new Set(sigils.map((sigil) => sigil.gemHash));
  const selectedUnits = new Set();
  let nextId = Math.max(0, ...ids);
  const grants = [];
  const equipped = chosen.map((sigil) => {
    if (!sigil.grant) {
      if (selectedUnits.has(sigil.unit)) throw new Error('Один экземпляр сигила выбран для двух героев.');
      selectedUnits.add(sigil.unit);
      return sigil;
    }
    if (sigil.def.onlyOne && occupiedHashes.has(sigil.gemHash)) {
      throw new Error('Уникальный сигил уже есть в инвентаре: ' + sigil.name);
    }
    const unit = units[grants.length];
    const reserved = save.value(FIELD.SIGIL_SLOT_ID, unit);
    const slotId = reserved > 0 && reserved < 0x7fffffff && !ids.has(reserved) ? reserved : ++nextId;
    if (slotId >= 0x7fffffff || ids.has(slotId)) throw new Error('Не удалось выделить новый ID сигила.');
    nextId = Math.max(nextId, slotId);
    ids.add(slotId);
    occupiedHashes.add(sigil.gemHash);
    const grant = { ...sigil, unit, slotId };
    grants.push(grant);
    return grant;
  });
  const inventory = [...sigils, ...grants];
  let offset = 0;
  const targets = builds.map(({ character, chosen: items }) => {
    const selected = equipped.slice(offset, offset + items.length);
    offset += items.length;
    if (builds.length > 1 && selected.some((sigil) => sigil.equipped && sigil.wornByHash !== character.hash)) {
      throw new Error('Сигил для отряда уже экипирован на другом герое.');
    }
    return planEquip({ save, sigils: inventory, target: character, chosen: selected });
  });
  const plan = targets.length === 1 ? targets[0] : {
    targets, ownerChanges: targets.flatMap((target) => target.ownerChanges),
    loadouts: targets.flatMap((target) => target.loadouts),
  };
  return { grants, plan };
}

export function applyCatalogGrant(session, target, chosen) {
  return applyCatalogBatch(session, [{ character: target, chosen }]);
}

export function applyCatalogBatch(session, builds) {
  const { save, savePath } = session;
  const { grants, plan } = planCatalogBatch(session, builds);
  for (const { unit, slotId, gemHash, level, traits } of grants) {
    save.setValue(FIELD.SIGIL_SLOT_ID, unit, 0, slotId);
    save.setValue(FIELD.SIGIL_GEM_ID, unit, 0, gemHash);
    save.setValue(FIELD.SIGIL_LEVEL, unit, 0, level);
    save.setValue(FIELD.SIGIL_FLAGS, unit, 0, 0);
    const base = traitBaseForSigil(unit);
    for (let slot = 0; slot < TRAIT_SLOTS; slot++) {
      const trait = traits.find((entry) => entry.slot === slot);
      save.setValue(FIELD.TRAIT_ID, base + slot, 0, trait?.hash ?? EMPTY_HASH);
      save.setValue(FIELD.TRAIT_LEVEL, base + slot, 0, trait?.level ?? level);
    }
  }
  return applyPlan({ save, plan, savePath, grants });
}
