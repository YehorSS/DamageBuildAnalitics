// Ties the three data sources together: the extracted game tables, the tunable
// config, and the player's save.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gbfrHash, EMPTY_HASH } from './hash.mjs';
import { buildEffectTable } from './effects.mjs';
import { buildSkillHashIndex, buildSigilHashIndex, baseStatsFor } from './model.mjs';
import { describeAbilities } from './abilities.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const GAMEDATA_PATH = path.join(ROOT, 'data', 'gamedata.json');
export const CONFIG_PATH = path.join(ROOT, 'config.json');

export class MissingGameDataError extends Error {}

export function loadContext() {
  if (!fs.existsSync(GAMEDATA_PATH)) {
    throw new MissingGameDataError(
      `Нет файла ${path.relative(ROOT, GAMEDATA_PATH)}.\n` +
      `Запусти  node gbfr.mjs  и выбери «Пересобрать данные игры».`
    );
  }
  const gameData = JSON.parse(fs.readFileSync(GAMEDATA_PATH, 'utf8'));
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

  const effects = buildEffectTable(gameData);
  const skillByHash = buildSkillHashIndex(gameData, gbfrHash);
  const sigilByHash = buildSigilHashIndex(gameData);

  const characterByHash = new Map();
  for (const c of Object.values(gameData.characters)) characterByHash.set(c.hash >>> 0, c);

  const weaponByHash = new Map();
  for (const w of Object.values(gameData.weapons)) weaponByHash.set(w.hash >>> 0, w);

  return { gameData, config, effects, skillByHash, sigilByHash, characterByHash, weaponByHash };
}

/**
 * Sigil ids follow a fixed GEEN_<family>_<variant> shape, so a hash the game
 * tables do not list (a DLC sigil, or one dropped by a later patch) can still
 * be named by brute-forcing the id space. Built once, only if needed.
 */
let geenReverse = null;
function recoverSigilKey(hash) {
  if (!geenReverse) {
    geenReverse = new Map();
    for (let family = 0; family < 400; family++) {
      for (let variant = 0; variant < 100; variant++) {
        const key = `GEEN_${String(family).padStart(3, '0')}_${String(variant).padStart(2, '0')}`;
        geenReverse.set(gbfrHash(key), key);
      }
    }
  }
  return geenReverse.get(hash >>> 0) ?? null;
}

/** Attach game-data names to the raw sigils read out of the save. */
export function describeSigils(save, ctx) {
  return save.sigils().map((sigil) => {
    const def = ctx.sigilByHash.get(sigil.gemHash);
    const recoveredKey = def ? null : recoverSigilKey(sigil.gemHash);
    const traitNames = sigil.traits.map((t) => {
      const key = ctx.skillByHash.get(t.hash >>> 0);
      const entry = key ? ctx.effects.get(key) : null;
      return {
        ...t,
        key: key ?? null,
        name: entry?.name || key || `0x${(t.hash >>> 0).toString(16).toUpperCase()}`,
        cap: entry?.cap ?? 0,
      };
    });
    return {
      ...sigil,
      def,
      name: def?.name ?? recoveredKey ?? `0x${sigil.gemHash.toString(16).toUpperCase()}`,
      key: def?.key ?? recoveredKey,
      knownToGame: !!def,
      playerReq: def?.playerReq ?? null,
      traitNames,
      wornBy: ctx.characterByHash.get(sigil.wornByHash) ?? null,
    };
  });
}

/** Characters that exist in the save, enriched with names and base stats. */
export function describeCharacters(save, ctx) {
  const abilityStates = save.abilityStates();
  return save.characters().map((c) => {
    const def = ctx.characterByHash.get(c.hash);
    return {
      ...c,
      def,
      key: def?.key ?? `0x${c.hash.toString(16).toUpperCase()}`,
      name: def?.name || def?.key || `0x${c.hash.toString(16).toUpperCase()}`,
      base: def ? baseStatsFor(def, c.level) : null,
      abilities: def ? describeAbilities(save, ctx.gameData, { ...c, key: def.key }, abilityStates) : [],
    };
  });
}

/** Resolve "eugen", "PL0500" or a hash to one of the save's characters. */
export function resolveCharacter(characters, query) {
  if (!query) return null;
  const q = String(query).trim().toLowerCase();
  return (
    characters.find((c) => c.key.toLowerCase() === q) ??
    characters.find((c) => c.name.toLowerCase() === q) ??
    characters.find((c) => c.name.toLowerCase().startsWith(q)) ??
    characters.find((c) => c.name.toLowerCase().includes(q)) ??
    null
  );
}

/**
 * Which sigils this character may wear.
 * `exclusive` also removes sigils currently worn by someone else.
 */
export function eligibleSigils(sigils, character, { exclusive = true } = {}) {
  return sigils.filter((s) => {
    if (s.playerReq && s.playerReq !== character.key) return false;
    if (exclusive && s.equipped && s.wornByHash !== character.hash) return false;
    return true;
  });
}

export { EMPTY_HASH };
