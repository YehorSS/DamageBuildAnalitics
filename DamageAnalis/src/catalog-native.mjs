import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { aggregate } from './model.mjs';
import { damageSamples, damageShares } from './damage-profile.mjs';
import { supportFactors } from './abilities.mjs';

// Keep this order in sync with native/catalog/src/model.rs.
const statNames = [
  'atkFlat', 'atkPct', 'hpFlat', 'hpPct', 'critRate', 'dmgCapAll', 'dmgCapNormal',
  'dmgCapSkill', 'dmgCapSba', 'dmgDealt', 'weakPointDmg', 'backAttackDmg', 'supplementary',
  'warElemental', 'attackSpeed', 'chargeTime', 'linkDmg', 'chainBurstDmg', 'sbaDmg',
  'dmgTaken', 'defPct', 'revive', 'stoutHeart', 'invincibility', 'guardResist',
  'debuffResist', 'regen', 'drain', 'healAmount', 'healCap', 'sbaGain', 'cooldown',
  'linkGain', 'stunPower', 'hostility', 'critDmg', 'skillDmg', 'supplementaryFlat', 'postCapDmg',
];
const metrics = ['offense', 'survivability', 'sustain', 'support', 'aggro', 'capNormal', 'capSkill', 'capSba'];
const statIds = new Map(statNames.map((name, index) => [name, index]));
const binary = fileURLToPath(new URL(
  '../native/catalog/target/release/gbfr-catalog-v2' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url,
));

function encode({ groups, ctx, base, weights, slots }) {
  const shares = damageShares(base);
  const hashes = new Map();
  for (const group of groups) {
    const totals = new Map();
    for (const { hash, level } of group.traits) {
      if (!Number.isSafeInteger(level) || level < 0 || level > 0x7fffffff / slots) {
        throw new Error('Trait level is outside the Rust catalog engine range.');
      }
      totals.set(hash, (totals.get(hash) ?? 0) + level);
    }
    for (const [hash, level] of totals) hashes.set(hash, Math.max(hashes.get(hash) ?? 0, level));
  }
  const ordered = [...hashes.keys()].sort((a, b) => a - b);
  const ids = new Map(ordered.map((hash, index) => [hash, index]));
  const tables = ordered.map((hash) => {
    const cap = ctx.effects.get(ctx.skillByHash.get(hash))?.cap || Infinity;
    const max = Math.min(cap, slots * hashes.get(hash));
    if (max > 4096) throw new Error('Trait table is too large for the Rust catalog engine.');
    return Array.from({ length: max + 1 }, (_, level) =>
      Object.entries(aggregate([{ traits: [{ hash, level }] }], ctx).stats)
        .filter(([name]) => statIds.has(name))
        .map(([name, value]) => [statIds.get(name), value]));
  });
  return {
    groups: groups.map(({ traits, limit, owned, unique }) => ({
      traits: traits.map(({ hash, level }) => [ids.get(hash), level]),
      limit, owned: owned.length, unique,
    })),
    tables,
    model: {
      atk: Math.max(1, base.atk), hp: Math.max(1, base.hp), crit: base.crit ?? 0,
      external_cap: (base.externalCap ?? 0) / 100,
      samples: damageSamples.map(({ rate, cap }, index) => [rate, base.damageCaps?.[index] ?? cap, shares[index]]),
      healing_skills: base.abilityProfile?.healingSkills !== false,
      team: supportFactors(base.abilityProfile),
      assumptions: ctx.config.assumptions,
      weights: Object.entries(weights).filter(([name, weight]) => weight && metrics.includes(name))
        .map(([name, weight]) => [metrics.indexOf(name), weight]),
    },
    slots,
  };
}

export async function searchCatalogNative(options, { stopped, onProgress }) {
  const input = JSON.stringify(encode(options));
  const child = spawn(binary, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-2048); });
  const lines = createInterface({ input: child.stdout });
  let final;
  let protocolError;
  lines.on('line', (line) => {
    try {
      const { chosen, score, grants, evaluations, done, complete } = JSON.parse(line);
      if (done) {
        const used = new Map();
        const sigils = chosen.map((index) => {
          const count = used.get(index) ?? 0;
          used.set(index, count + 1);
          const group = options.groups[index];
          return group.owned[count] ?? group.template;
        });
        final = { sigils, score, grants, evaluations, complete };
      } else onProgress({ score, evaluations, count: chosen.length, engine: 'Rust' });
    } catch (error) {
      protocolError = error;
      child.kill();
    }
  });
  const timer = setInterval(() => {
    if (stopped()) {
      child.stdin.end();
      clearInterval(timer);
    }
  }, 25);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        if (protocolError) reject(protocolError);
        else if (code === 0 && final) resolve(final);
        else reject(new Error(stderr.trim() || 'Rust catalog engine exited without a result.'));
      });
      child.stdin.write(input + '\n');
    });
  } finally {
    clearInterval(timer);
  }
}
