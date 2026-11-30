import assert from 'node:assert/strict';
import test from 'node:test';
import { loadContext } from '../src/context.mjs';
import { tableKeyHash } from '../src/hash.mjs';
import { aggregate, deriveMetrics, scoreMetrics } from '../src/model.mjs';
import { buildObjective } from '../src/damage-profile.mjs';
import { chooseAbilities, describeAbilities } from '../src/abilities.mjs';

const ctx = loadContext();
const base = { atk: 220, hp: 100, crit: 0, damageCaps: [10, 50, 100] };
const metrics = (stats, scenario = base) => deriveMetrics(stats, scenario, ctx.config);

test('extra attack stops helping once all three hit types are capped', () => {
  const original = metrics({});
  assert.equal(original.detail.damage.normal.raw, 220);
  assert.equal(original.detail.damage.normal.main, 10);
  assert.equal(metrics({ atkPct: 900 }).offense, original.offense);
  const raised = metrics({ dmgCapAll: 100 });
  assert.equal(raised.detail.damage.normal.main, 20);
  assert.ok(raised.offense > original.offense);
});

test('crit is capped independently and extra cap is idle below the limit', () => {
  const mixed = { ...base, atk: 6, crit: 50 };
  assert.equal(metrics({}, mixed).detail.damage.normal.main, 8);
  assert.equal(metrics({ dmgCapAll: 100 }, mixed).detail.damage.normal.main, 9);
  const below = { ...mixed, crit: 0 };
  assert.equal(metrics({ dmgCapAll: 100 }, below).offense, metrics({}, below).offense);
});

test('supplementary damage is added after cap and Skilled Assault affects skills', () => {
  const trait = (key, level) => aggregate([{ traits: [{ hash: tableKeyHash(key), level }] }], ctx).stats;
  const echo = trait('SKILL_151_00', 45);
  assert.equal(echo.supplementaryFlat, 20);
  assert.equal(metrics(echo).detail.damage.normal.average, 12);
  assert.equal(metrics(echo).detail.damage.sba.average, 100);
  const low = { ...base, atk: 1 };
  const skilled = trait('SKILL_083_00', 15);
  assert.equal(metrics(skilled, low).detail.damage.normal.main, 1);
  assert.equal(metrics(skilled, low).detail.damage.skill.main, 8.5);
});

test('skill cap priority changes DPS ranking while retaining the DPS weights', () => {
  const scenario = { ...base, atk: 1 };
  const attack = metrics({ atkPct: 20 }, scenario);
  const skillCap = metrics({ dmgCapSkill: 100 }, scenario);
  const dps = buildObjective(ctx.config, 'dps');
  const combined = buildObjective(ctx.config, 'dps', 'cap-skill');
  assert.equal(combined.capGoal, 'capSkill');
  assert.equal(combined.weights.offense, dps.weights.offense);
  assert.ok(scoreMetrics(attack, dps.weights) > scoreMetrics(skillCap, dps.weights));
  assert.ok(scoreMetrics(skillCap, combined.weights) > scoreMetrics(attack, combined.weights));
  assert.deepEqual(buildObjective(ctx.config, 'cap-skill', '', { allowCapOnly: true }).weights, { capSkill: 1 });
});

test('DPS and healer select different sets of open skills and reject locked skills', () => {
  const definitions = [
    { key: 'starter', hash: 1, starter: true, damage: true },
    { key: 'equipped', hash: 2, damage: true },
    { key: 'attack-1', hash: 3, damage: true },
    { key: 'attack-2', hash: 4, damage: true },
    { key: 'heal', hash: 5, heal: true },
    { key: 'locked', hash: 6, heal: true },
    { key: 'unknown', hash: 7, heal: true },
  ].map((ability) => ({ character: 'hero', ...ability }));
  const states = new Map([[3, true], [4, true], [5, true], [6, false]]);
  const abilities = describeAbilities({ equippedAbilityIds: () => [2] },
    { abilities: definitions }, { key: 'hero', unit: 10000 }, states);
  const dps = chooseAbilities(abilities, ctx.config.roles.dps.weights);
  const healer = chooseAbilities(abilities, ctx.config.roles.healer.weights);
  assert.deepEqual(dps.selected.map(({ key }) => key), ['equipped', 'starter', 'attack-1', 'attack-2']);
  assert.equal(healer.selected[0].key, 'heal');
  assert.equal(healer.unknown, 1);
  assert.ok(healer.profile.skillShare < dps.profile.skillShare);
  assert.throws(() => chooseAbilities(abilities, ctx.config.roles.healer.weights, ['locked']));
  assert.ok(chooseAbilities(abilities, ctx.config.roles.healer.weights, ['unknown']).selected
    .some(({ key }) => key === 'unknown'));
});

test('healing modifiers and skill damage affect scores according to the selected rotation', () => {
  const scenario = { ...base, atk: 1 };
  const attackOnly = { ...scenario, abilityProfile: { skillShare: 0, healingSkills: false } };
  const skills = { ...scenario, abilityProfile: { skillShare: 0.4, healingSkills: true } };
  assert.equal(metrics({ skillDmg: 50 }, attackOnly).offense, metrics({}, attackOnly).offense);
  assert.ok(metrics({ skillDmg: 50 }, skills).offense > metrics({}, skills).offense);
  assert.equal(metrics({ healAmount: 50 }, attackOnly).sustain, metrics({}, attackOnly).sustain);
  assert.ok(metrics({ healAmount: 50 }, skills).sustain > metrics({}, skills).sustain);
});

test('Support prioritizes effects that help allies over personal buffs', () => {
  const percival = ctx.gameData.abilities.filter(({ character }) => character === 'PL1000')
    .map((ability) => ({ ...ability, state: 'open' }));
  const support = chooseAbilities(percival, ctx.config.roles.support.weights);
  const dps = chooseAbilities(percival, ctx.config.roles.dps.weights);
  assert.deepEqual(support.selected.slice(0, 2).map(({ name }) => name), ['Flammenmarsch', 'X-Seele']);
  assert.ok(!support.selected.some(({ name }) => name === 'Träumerei'));
  assert.notDeepEqual(dps.selected.map(({ key }) => key), support.selected.map(({ key }) => key));
  assert.ok(support.profile.team.cooldown > dps.profile.team.cooldown);
});

test('support score rewards cooldown, healing, and SBA gain for the team effects they strengthen', () => {
  const self = { ...base, abilityProfile: {
    skillShare: 0, healingSkills: true, team: { cooldown: 0, healing: 0, sba: 0.6 },
  } };
  const team = { ...base, abilityProfile: {
    skillShare: 0, healingSkills: true, team: { cooldown: 1.05, healing: 0.6, sba: 0.95 },
  } };
  assert.equal(metrics({ cooldown: 20, healAmount: 10 }, self).support, 1);
  for (const stats of [{ cooldown: 20 }, { healAmount: 10 }, { sbaGain: 20 }]) {
    assert.ok(metrics(stats, team).support > metrics(stats, self).support);
  }
});
