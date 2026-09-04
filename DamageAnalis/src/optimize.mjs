// Picks the best set of sigils for a role.
//
// Trait levels stack and then hit a cap, so the objective has diminishing
// returns and plain greedy leaves value on the table. We greedily seed a
// loadout, then run first-improvement swap search, repeated from several
// randomised starts. Deterministic for a given seed.

import { aggregate, deriveMetrics, scoreMetrics } from './model.mjs';

/** Small deterministic PRNG (mulberry32) so runs are reproducible. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Drop sigils that cannot matter. Two sigils with the same set of traits are
 * interchangeable apart from level, and you can never benefit from more than
 * `slots` copies of one signature, so keep the best `slots` of each.
 */
export function prunePool(pool, slots) {
  const groups = new Map();
  for (const sigil of pool) {
    const signature = sigil.traits
      .map((t) => `${t.hash >>> 0}`)
      .sort()
      .join('+') || `gem:${sigil.gemHash}`;
    let bucket = groups.get(signature);
    if (!bucket) groups.set(signature, (bucket = []));
    bucket.push(sigil);
  }
  const kept = [];
  for (const bucket of groups.values()) {
    bucket.sort((a, b) => {
      const la = a.traits.reduce((n, t) => n + t.level, 0);
      const lb = b.traits.reduce((n, t) => n + t.level, 0);
      return lb - la || a.unit - b.unit;
    });
    kept.push(...bucket.slice(0, slots));
  }
  kept.sort((a, b) => a.unit - b.unit);
  return kept;
}

export function optimize({ pool, ctx, base, weights, slots, keep = [], restarts, maxPasses, seed }) {
  const cfg = ctx.config.optimizer;
  slots = slots ?? cfg.sigilSlots;
  restarts = restarts ?? cfg.restarts;
  maxPasses = maxPasses ?? cfg.maxPasses;
  const random = rng(seed ?? cfg.randomSeed);

  const keepUnits = new Set(keep.map((s) => s.unit));
  const candidates = prunePool(pool.filter((s) => !keepUnits.has(s.unit)), slots);

  let evaluations = 0;
  const score = (sigils) => {
    evaluations++;
    const agg = aggregate(sigils, ctx);
    return scoreMetrics(deriveMetrics(agg.stats, base, ctx.config), weights);
  };

  const freeSlots = Math.max(0, slots - keep.length);
  if (freeSlots === 0 || candidates.length === 0) {
    const chosen = keep.slice(0, slots);
    return { sigils: chosen, score: score(chosen), evaluations, restarts: 0 };
  }

  /** Greedy build; `noise` randomises the pick among near-best options. */
  const greedy = (noise) => {
    const chosen = [...keep];
    const used = new Set(chosen.map((s) => s.unit));
    for (let n = 0; n < freeSlots; n++) {
      let best = null;
      let bestScore = -Infinity;
      for (const cand of candidates) {
        if (used.has(cand.unit)) continue;
        const trial = score([...chosen, cand]) * (noise ? 1 + (random() - 0.5) * noise : 1);
        if (trial > bestScore) { bestScore = trial; best = cand; }
      }
      if (!best) break;
      chosen.push(best);
      used.add(best.unit);
    }
    return chosen;
  };

  /** First-improvement swap search over a randomised order. */
  const improve = (start) => {
    let current = [...start];
    let currentScore = score(current);
    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = false;
      const order = candidates.map((c, i) => i);
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      const used = new Set(current.map((s) => s.unit));

      for (const idx of order) {
        const cand = candidates[idx];
        if (used.has(cand.unit)) continue;
        for (let slot = keep.length; slot < current.length; slot++) {
          const trial = [...current];
          const removed = trial[slot];
          trial[slot] = cand;
          const trialScore = score(trial);
          if (trialScore > currentScore + 1e-12) {
            current = trial;
            currentScore = trialScore;
            used.delete(removed.unit);
            used.add(cand.unit);
            improved = true;
            break;
          }
        }
      }
      if (!improved) break;
    }
    return { sigils: current, score: currentScore };
  };

  let best = improve(greedy(0));
  for (let r = 1; r < restarts; r++) {
    const trial = improve(greedy(0.25));
    if (trial.score > best.score) best = trial;
  }

  best.sigils.sort((a, b) => b.level - a.level || a.unit - b.unit);
  return { ...best, evaluations, restarts };
}
