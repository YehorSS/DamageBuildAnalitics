// Levelling sigils up with the materials the player already owns.
//
// A sigil's level range is fixed by its rarity (V: 11..15). Each step from
// level L to L+1 has a recipe reached through the sigil's tier map, costing
// plain items plus rupies. Nothing is random and nothing else is consumed -
// all 116 sigil recipes use ordinary item slots only.

import { FIELD } from './save.mjs';
import { EMPTY_HASH } from './hash.mjs';

/** itemHash -> { unit, count } for everything in the player's bag. */
export function readInventory(save) {
  const inventory = new Map();
  for (const unit of save.unitIds(FIELD.ITEM_ID)) {
    const hash = save.value(FIELD.ITEM_ID, unit);
    if (hash === undefined || hash === EMPTY_HASH) continue;
    inventory.set(hash >>> 0, { unit, count: save.value(FIELD.ITEM_COUNT, unit) ?? 0 });
  }
  return inventory;
}

/** The ceiling a sigil can reach, from its rarity. */
export function maxLevelFor(sigil, gameData) {
  const rarity = sigil.def?.rarity;
  const band = rarity === undefined ? null : gameData.rarityLevels?.[rarity];
  return band ? band.max : sigil.level;
}

/**
 * Every remaining step for one sigil, cheapest first in level order.
 * Returns [] when the sigil is already at its rarity ceiling or has no data.
 */
export function upgradePath(sigil, gameData) {
  const tierId = sigil.def?.tierId;
  if (!tierId) return [];
  const tier = gameData.tiers?.[tierId];
  if (!tier) return [];

  const max = maxLevelFor(sigil, gameData);
  const steps = [];
  for (let level = sigil.level; level < max; level++) {
    const recipeId = tier[level];
    if (!recipeId) break; // ceiling for this rarity
    const recipe = gameData.recipes?.[recipeId];
    if (!recipe) break;
    steps.push({ from: level, to: level + 1, recipeId, rupies: recipe.rupies, items: recipe.items });
  }
  return steps;
}

const itemHash = (gameData, key) => gameData.items?.[key]?.hash ?? null;
const itemName = (gameData, key) => gameData.items?.[key]?.name ?? key;

/**
 * Spend what the player has on the given sigils.
 *
 * Policy: repeatedly take the cheapest affordable next step, across all
 * sigils, until nothing more is affordable. That maximises the number of
 * levels gained rather than pouring everything into one sigil.
 */
export function planUpgrades({ sigils, save, gameData }) {
  const inventory = readInventory(save);
  const budget = new Map();
  for (const [hash, entry] of inventory) budget.set(hash, entry.count);
  let rupies = save.rupies();

  const state = sigils.map((sigil) => ({
    sigil,
    level: sigil.level,
    max: maxLevelFor(sigil, gameData),
    steps: upgradePath(sigil, gameData),
    stepIndex: 0,
    gained: 0,
  }));

  const spentItems = new Map(); // itemKey -> count
  let spentRupies = 0;
  const applied = [];

  const affordable = (step) => {
    if (step.rupies > rupies - spentRupies) return false;
    for (const item of step.items) {
      const hash = itemHash(gameData, item.key);
      if (hash === null) return false;          // unknown item: refuse to guess
      if ((budget.get(hash) ?? 0) < item.count) return false;
    }
    return true;
  };

  for (;;) {
    let best = null;
    for (const entry of state) {
      const step = entry.steps[entry.stepIndex];
      if (!step || !affordable(step)) continue;
      if (!best || step.rupies < best.step.rupies) best = { entry, step };
    }
    if (!best) break;

    const { entry, step } = best;
    for (const item of step.items) {
      const hash = itemHash(gameData, item.key);
      budget.set(hash, budget.get(hash) - item.count);
      spentItems.set(item.key, (spentItems.get(item.key) ?? 0) + item.count);
    }
    spentRupies += step.rupies;
    entry.level = step.to;
    entry.stepIndex += 1;
    entry.gained += 1;
    applied.push({ sigil: entry.sigil, from: step.from, to: step.to, rupies: step.rupies, items: step.items });
  }

  // Why each unfinished sigil stopped.
  const upgrades = [];
  for (const entry of state) {
    if (entry.gained === 0 && entry.steps.length === 0) continue;
    const next = entry.steps[entry.stepIndex];
    let blockedBy = null;
    if (next) {
      const missing = [];
      if (next.rupies > rupies - spentRupies) missing.push('рупии');
      for (const item of next.items) {
        const hash = itemHash(gameData, item.key);
        const have = hash === null ? 0 : (budget.get(hash) ?? 0);
        if (have < item.count) {
          missing.push(`${itemName(gameData, item.key)} ${item.count - have}`);
        }
      }
      blockedBy = missing;
    }
    upgrades.push({
      sigil: entry.sigil,
      from: entry.sigil.level,
      to: entry.level,
      max: entry.max,
      gained: entry.gained,
      atCeiling: !next,
      blockedBy,
    });
  }

  return {
    upgrades: upgrades.sort((a, b) => b.gained - a.gained || a.sigil.name.localeCompare(b.sigil.name)),
    applied,
    spentRupies,
    spentItems: [...spentItems]
      .map(([key, count]) => ({ key, count, name: itemName(gameData, key) }))
      .sort((a, b) => b.count - a.count),
    rupiesBefore: rupies,
    rupiesAfter: rupies - spentRupies,
    totalLevels: applied.length,
    inventory,
  };
}
