// Aggregates a set of equipped sigils into stats, then into the five derived
// metrics the role weights are expressed over.

import { evaluateSkill } from './effects.mjs';
import { tableKeyHash } from './hash.mjs';
import { damageSamples, damageShares } from './damage-profile.mjs';
import { supportFactors } from './abilities.mjs';

const HEX_KEY = /^[0-9A-F]{8}$/;

/** hash -> skill key, covering skills whose key is itself an unresolved hash. */
export function buildSkillHashIndex(gameData, hashFn) {
  const byHash = new Map();
  for (const key of Object.keys(gameData.skills)) {
    const hash = HEX_KEY.test(key) ? parseInt(key, 16) >>> 0 : hashFn(key);
    byHash.set(hash >>> 0, key);
  }
  return byHash;
}

/** hash -> sigil definition. */
export function buildSigilHashIndex(gameData) {
  const byHash = new Map();
  for (const sigil of Object.values(gameData.sigils)) byHash.set(tableKeyHash(sigil.key), sigil);
  return byHash;
}

/**
 * Sum trait levels across equipped sigils, capping each trait at its own
 * maximum, then turn the capped levels into a flat stat vector.
 */
export function aggregate(sigils, ctx) {
  const { skillByHash, effects, config } = ctx;

  const levelByskill = new Map();
  const unknownTraits = [];
  for (const sigil of sigils) {
    for (const trait of sigil.traits) {
      const key = skillByHash.get(trait.hash >>> 0);
      if (!key) { unknownTraits.push(trait.hash >>> 0); continue; }
      levelByskill.set(key, (levelByskill.get(key) ?? 0) + trait.level);
    }
  }

  // An explicit per-skill uptime in config.json always wins, and it covers
  // every effect of that skill - not just the ones whose wording happened to
  // look conditional. Otherwise a conditional effect falls back to the shared
  // default and an unconditional one is always on.
  const uptimeFor = (skillKey, isConditional) => {
    const explicit = config.uptimes?.[skillKey];
    if (typeof explicit === 'number') return explicit;
    return isConditional ? config.assumptions.conditionalUptime : 1;
  };

  const stats = {};
  const traits = [];
  const unmodelled = [];

  for (const [key, rawLevel] of levelByskill) {
    const entry = effects.get(key);
    if (!entry) { unmodelled.push({ key, name: key, level: rawLevel, reason: 'unknown skill' }); continue; }

    const cap = entry.cap || rawLevel;
    const level = Math.min(rawLevel, cap);
    const contribution = evaluateSkill(entry, level, uptimeFor);

    // Status resistances are worded "DMG Taken -X%", but that only applies to
    // the one status they name - not to everything the boss does. Counting
    // them as global mitigation would make two resistance sigils look like a
    // 78% damage cut, so they are scored as debuff resistance instead.
    if (entry.isResistance && contribution.dmgTaken !== undefined) {
      contribution.debuffResist = (contribution.debuffResist ?? 0) + contribution.dmgTaken;
      delete contribution.dmgTaken;
    }

    for (const [stat, value] of Object.entries(contribution)) {
      stats[stat] = (stats[stat] ?? 0) + value;
    }

    traits.push({
      key,
      name: entry.name || key,
      level,
      rawLevel,
      cap,
      overCap: rawLevel > cap,
      wasted: Math.max(0, rawLevel - cap),
      modelled: entry.effects.length > 0,
      contribution,
    });

    if (entry.effects.length === 0) {
      unmodelled.push({ key, name: entry.name || key, level, reason: 'no numeric effect in the game text' });
    }
  }

  traits.sort((a, b) => b.level - a.level || a.name.localeCompare(b.name));
  return { stats, traits, unmodelled, unknownTraits };
}

const num = (stats, key) => stats[key] ?? 0;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Turn a stat vector into five metrics, each a multiplier relative to the
 * same character wearing nothing (so 1.0 means "no gain").
 */
export function deriveMetrics(stats, base, config) {
  const a = config.assumptions;

  const baseAtk = Math.max(1, base.atk);
  const baseHp = Math.max(1, base.hp);
  const baseCrit = base.crit ?? 0;

  const atk = (baseAtk + num(stats, 'atkFlat')) * (1 + num(stats, 'atkPct') / 100);
  const hp = (baseHp + num(stats, 'hpFlat')) * (1 + num(stats, 'hpPct') / 100);
  const crit = clamp(baseCrit + num(stats, 'critRate'), 0, 100);

  const generalCap = num(stats, 'dmgCapAll');
  const capNormal = 1 + (generalCap + num(stats, 'dmgCapNormal')) / 100;
  const capSkill = 1 + (generalCap + num(stats, 'dmgCapSkill')) / 100;
  const capSba = 1 + (generalCap + num(stats, 'dmgCapSba')) / 100;
  const capEffective =
    generalCap +
    num(stats, 'dmgCapNormal') * 0.6 +
    num(stats, 'dmgCapSkill') * 0.3 +
    num(stats, 'dmgCapSba') * 0.1;

  const raw =
    atk *
    (1 + num(stats, 'dmgDealt') / 100) *
    (1 + (num(stats, 'weakPointDmg') / 100) * a.weakPointUptime
       + (num(stats, 'backAttackDmg') / 100) * a.backAttackUptime);
  const critBonus = a.critDamageMultiplier + num(stats, 'critDmg') / 100;
  const externalCap = (base.externalCap ?? 0) / 100;
  const elemental = 1 + num(stats, 'warElemental') * a.warElementalBonus;
  const echo = 1 + (num(stats, 'supplementary') / 100) * a.supplementaryValue
    + num(stats, 'supplementaryFlat') / 100;
  const enhanced = 1 + num(stats, 'postCapDmg') / 100;
  const capMultipliers = [capNormal, capSkill, capSba];
  const rawMultipliers = [1, 1 + num(stats, 'skillDmg') / 100, 1 + num(stats, 'sbaDmg') / 100];
  const hitRate = [
    1 + num(stats, 'attackSpeed') / 100 + num(stats, 'chargeTime') / 200,
    1 + num(stats, 'cooldown') / 100,
    1 + (num(stats, 'sbaGain') / 100) * a.sbaUptime,
  ];
  const averageHit = (normal, critical, cap, chance) =>
    Math.min(normal, cap) * (1 - chance / 100) + Math.min(critical, cap) * (chance / 100);
  const damage = {};
  const shares = damageShares(base);
  let offense = 0;
  for (const [index, sample] of damageSamples.entries()) {
    const baseCap = base.damageCaps?.[index] ?? sample.cap;
    const normal = Math.max(0, raw * sample.rate * rawMultipliers[index]);
    const critical = normal * (1 + critBonus);
    const cap = Math.max(0, baseCap * (capMultipliers[index] + externalCap));
    const main = averageHit(normal, critical, cap, crit);
    const average = main * elemental * enhanced * (index === 2 ? 1 : echo);
    const reference = averageHit(baseAtk * sample.rate, baseAtk * sample.rate * (1 + a.critDamageMultiplier),
      baseCap * (1 + externalCap), baseCrit);
    offense += shares[index] * average / Math.max(1, reference) * hitRate[index];
    damage[sample.key] = { raw: averageHit(normal, critical, Infinity, crit), cap, main, average };
  }
  offense *= 1 + ((num(stats, 'linkDmg') + num(stats, 'chainBurstDmg')) / 100) * a.linkUptime;

  const mitigation = 1 / (1 - clamp(num(stats, 'dmgTaken'), 0, 80) / 100);
  const survivability =
    (hp / baseHp) *
    mitigation *
    (1 + (num(stats, 'defPct') / 100) * a.defenceEfficiency) *
    (1 + num(stats, 'revive') * 0.15
       + num(stats, 'stoutHeart') * 0.05
       + num(stats, 'invincibility') * 0.03
       + (num(stats, 'guardResist') / 100) * 0.10
       + (num(stats, 'debuffResist') / 100) * 0.05);

  const team = supportFactors(base.abilityProfile);
  const healingBonus = base.abilityProfile?.healingSkills !== false
    ? (num(stats, 'healAmount') + num(stats, 'healCap') * 0.5) / 100 : 0;
  const sustain =
    1 +
    (num(stats, 'regen') / 100) * 3.0 +
    (num(stats, 'drain') / 100) * 4.0 +
    healingBonus;

  const support =
    1 +
    (num(stats, 'sbaGain') / 100) * team.sba +
    (num(stats, 'cooldown') / 100) * team.cooldown +
    healingBonus * team.healing +
    (num(stats, 'linkGain') / 100) * 0.4 +
    num(stats, 'stunPower') / 400;

  // Bounded so that stacking Provoke (or Low Profile) cannot run away with the
  // score: hostility is a targeting preference, not a linear stat.
  const aggro = clamp(1 + num(stats, 'hostility') / 25, 0.3, 3.0);

  return {
    offense, survivability, sustain, support, aggro, capNormal, capSkill, capSba,
    detail: { atk, hp, crit, capEffective, mitigation, damage },
  };
}

/** Weighted product of the metrics, evaluated in log space. */
export function scoreMetrics(metrics, weights) {
  let score = 0;
  for (const [key, weight] of Object.entries(weights)) {
    if (!weight) continue;
    const value = metrics[key];
    if (!Number.isFinite(value)) continue;
    score += weight * Math.log(Math.max(value, 0.01));
  }
  return score;
}

/** Base stats for a character at a level, falling back to the nearest lower level. */
export function baseStatsFor(character, level) {
  if (!character?.stats) return { hp: 1000, atk: 100, def: 0, stun: 0, crit: 0 };
  const levels = Object.keys(character.stats).map(Number).sort((a, b) => a - b);
  let chosen = levels[0];
  for (const l of levels) if (l <= level) chosen = l;
  return character.stats[chosen] ?? character.stats[levels[levels.length - 1]];
}

/** Convenience: sigils -> stats -> metrics -> score, in one call. */
export function evaluateLoadout(sigils, ctx, base, weights) {
  const agg = aggregate(sigils, ctx);
  const metrics = deriveMetrics(agg.stats, base, ctx.config);
  return { ...agg, metrics, score: scoreMetrics(metrics, weights) };
}
