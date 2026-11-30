import { aggregate, deriveMetrics, scoreMetrics } from './model.mjs';
import { EMPTY_HASH, tableKeyHash } from './hash.mjs';

const traitProfile = (traits) => traits.map(({ hash, level }) => hash + ':' + level).sort().join(',');
const identity = (sigil) => [sigil.gemHash, sigil.level, ...sigil.traits.map((t) => t.hash + ':' + t.level)].join('/');

export function catalogCandidates(session, character, rolls, slots, reserved = null) {
  const { ctx, sigils } = session;
  const available = sigils.filter((sigil) => (!sigil.playerReq || sigil.playerReq === character.key) &&
    (!sigil.equipped || sigil.wornByHash === character.hash) && !reserved?.units.has(sigil.unit));
  const ownedHashes = new Set(sigils.map((sigil) => sigil.gemHash));

  const groups = new Map();
  function add(sigil, limit) {
    const unique = sigil.def?.onlyOne ? sigil.gemHash : null;
    const traits = sigil.traits.filter(({ hash }) => ctx.effects.get(ctx.skillByHash.get(hash))?.effects.length);
    const key = (unique ?? '-') + '/' + traitProfile(traits);
    if (!groups.has(key)) groups.set(key, { traits, owned: [], limit: 0, unique });
    const group = groups.get(key);
    if (sigil.grant) {
      group.template ??= sigil;
      group.limit = Math.max(group.limit, limit);
    }
    else group.owned.push(sigil);
  }
  for (const sigil of available) add(sigil, 1);

  const catalog = new Set();
  for (const def of Object.values(ctx.gameData.sigils)) {
    if (def.playerReq && def.playerReq !== character.key) continue;
    const level = ctx.gameData.rarityLevels?.[def.rarity]?.max;
    if (!Number.isInteger(level) || !ctx.gameData.skills[def.skill1]) continue;
    const gemHash = tableKeyHash(def.key);
    const lot = rolls.gems[def.key];
    const rolled = (rolls.rolls[lot] ?? []).filter((key) => key !== def.skill1 && ctx.gameData.skills[key]);
    const secondary = def.skill2 ? [def.skill2] : rolled.length ? rolled : [null];
    for (const second of secondary) {
      if (second && !ctx.gameData.skills[second]) continue;
      const traitNames = [def.skill1, second].filter(Boolean).map((key, slot) => ({
        key, slot, hash: tableKeyHash(key), level, name: ctx.gameData.skills[key].name || key,
      }));
      const sigil = {
        def, gemHash, level, name: def.name, traits: traitNames, traitNames,
        playerReq: def.playerReq, wornByHash: EMPTY_HASH, equipped: false, grant: true,
      };
      catalog.add(identity(sigil));
      // The owned copy satisfies this catalog entry even if another character is wearing it.
      if (def.onlyOne && (ownedHashes.has(gemHash) || reserved?.uniqueHashes.has(gemHash))) continue;
      add(sigil, def.onlyOne ? 1 : slots);
    }
  }
  // Group members are interchangeable in the model. Spend owned copies first.
  for (const group of groups.values()) {
    group.owned.sort((a, b) => Number(b.equipped) - Number(a.equipped) || a.unit - b.unit);
    group.limit = Math.min(group.unique === null ? slots : 1, Math.max(group.limit, group.owned.length));
  }
  return { groups: [...groups.values()], catalogSize: catalog.size };
}

export function searchCatalog({ groups, ctx, base, weights, slots, onProgress, stopped = () => false }) {
  const tables = new Map();
  const chosen = [];
  const levels = new Map();
  const uniques = new Set();
  let best = { sigils: [], score: -Infinity, grants: 0 };
  let evaluations = 0;
  let grants = 0;

  for (const group of groups) {
    for (const { hash } of group.traits) {
      const key = ctx.skillByHash.get(hash);
      const cap = ctx.effects.get(key)?.cap;
      if (!tables.has(hash)) tables.set(hash, { cap: cap || Infinity, rows: new Map() });
    }
  }
  const statsAt = (hash, raw) => {
    const { cap, rows } = tables.get(hash);
    const level = Math.min(raw, cap);
    if (!rows.has(level)) rows.set(level, Object.entries(aggregate([{ traits: [{ hash, level }] }], ctx).stats));
    return rows.get(level);
  };
  const orderedHashes = [...tables.keys()].sort((a, b) => a - b);

  function score() {
    evaluations++;
    const stats = {};
    for (const hash of orderedHashes) {
      const level = levels.get(hash);
      if (!level) continue;
      for (const [name, value] of statsAt(hash, level)) stats[name] = (stats[name] ?? 0) + value;
    }
    return scoreMetrics(deriveMetrics(stats, base, ctx.config), weights);
  }

  function adjust(group, sign) {
    for (const { hash, level } of group.traits) {
      const total = (levels.get(hash) ?? 0) + sign * level;
      if (total) levels.set(hash, total);
      else levels.delete(hash);
    }
  }

  function push(group, count) {
    const sigil = group.owned[count] ?? group.template;
    chosen.push(sigil);
    grants += Number(!!sigil.grant);
    if (group.unique !== null) uniques.add(group.unique);
    adjust(group, 1);
  }

  function pop(group) {
    grants -= Number(!!chosen.pop().grant);
    if (group.unique !== null) uniques.delete(group.unique);
    adjust(group, -1);
  }

  function consider(value) {
    if (value > best.score || value === best.score &&
        (chosen.length > best.sigils.length || chosen.length === best.sigils.length && grants < best.grants)) {
      best = { sigils: [...chosen], score: value, grants };
    }
  }

  // Score every option for the first slot, then seed the exact search with greedy additions.
  const ordered = groups.map((group) => {
    push(group, 0);
    const initial = score();
    pop(group);
    return { ...group, initial };
  }).sort((a, b) => b.initial - a.initial);
  const seed = [];
  const counts = new Map();
  consider(score());
  while (chosen.length < slots && !stopped()) {
    let next;
    let highest = -Infinity;
    for (const group of ordered) {
      const count = counts.get(group) ?? 0;
      if (count >= group.limit || uniques.has(group.unique)) continue;
      push(group, count);
      const value = score();
      pop(group);
      if (value > highest || value === highest && group.owned[count] && !next?.owned[counts.get(next) ?? 0]) {
        next = group;
        highest = value;
      }
    }
    if (!next) break;
    push(next, counts.get(next) ?? 0);
    counts.set(next, (counts.get(next) ?? 0) + 1);
    seed.push(next);
    consider(highest);
  }
  for (let slot = seed.length - 1; slot >= 0; slot--) pop(seed[slot]);
  onProgress({ ...best, evaluations, complete: false });

  // Improve the initial answer with complete single-slot swap passes while the
  // full search is still pending. Every swap scans the same catalog.
  for (let pass = 0; pass < 2 && !stopped(); pass++) {
    let improved = false;
    for (let slot = 0; slot < seed.length && !stopped(); slot++) {
      const remaining = seed.filter((_, index) => index !== slot);
      counts.clear();
      for (const group of remaining) {
        const count = counts.get(group) ?? 0;
        push(group, count);
        counts.set(group, count + 1);
      }
      let replacement = seed[slot];
      let highest = -Infinity;
      for (const group of ordered) {
        const count = counts.get(group) ?? 0;
        if (count >= group.limit || uniques.has(group.unique)) continue;
        push(group, count);
        const value = score();
        consider(value);
        pop(group);
        if (value > highest) {
          replacement = group;
          highest = value;
        }
      }
      if (seed[slot] !== replacement) improved = true;
      seed[slot] = replacement;
      while (remaining.length) pop(remaining.pop());
    }
    onProgress({ ...best, evaluations, complete: false });
    if (!improved) break;
  }

  // Enumerate multisets, not all permutations of the same loadout.
  // Equivalent states at the same suffix can only differ by how many grants they need.
  const seen = new Map();
  function visit(start, repeated) {
    if (stopped()) return;
    const key = [start, repeated, chosen.length, [...uniques].sort().join('.'),
      orderedHashes.filter((hash) => levels.has(hash)).map((hash) =>
        hash + ':' + Math.min(levels.get(hash), tables.get(hash).cap)).join('.')].join('/');
    if (seen.has(key) && seen.get(key) <= grants) return;
    if (seen.size < 60_000) seen.set(key, grants);
    consider(score());
    if (evaluations % 8192 === 0) onProgress({ ...best, evaluations, complete: false });
    if (chosen.length === slots) return;
    for (let index = start; index < ordered.length && !stopped(); index++) {
      const group = ordered[index];
      const count = index === start ? repeated : 0;
      if (count >= group.limit || uniques.has(group.unique)) continue;
      push(group, count);
      visit(index, count + 1);
      pop(group);
    }
  }
  visit(0, 0);
  return { ...best, evaluations, complete: !stopped() };
}
