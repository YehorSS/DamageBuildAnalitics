// Turns each skill's localised effect template into structured stat effects.
//
// The game ships the effect text with positional placeholders ("ATK +{1:.1f}%")
// and the numbers for every level in a separate table. Matching the two gives
// exact values without hardcoding anything, and it keeps working after patches.
//
// Anything this file cannot recognise is reported as unmodelled rather than
// silently dropped, so the analyzer never pretends to know more than it does.

/** A placeholder such as {0}, {1:.1f} or {0:10}. `NUM` captures its index. */
const NUM = '\\{(\\d+)(?::[^}]*)?\\}';

/**
 * Ordered rules. Earlier rules win: once a span of the template is consumed by
 * a rule it is blanked out, so "Skill DMG Cap" never also matches "DMG Cap".
 *
 *  stat    - key in the resulting effect vector
 *  sign    - +1 adds, -1 subtracts (used for "Max HP -{0}%" style penalties)
 *  scale   - multiplied into the value (percentages stay as whole numbers)
 */
const RULES = [
  // --- damage cap: most specific variants first --------------------------
  { re: `<d>/<d> [Aa]ttack DMG Cap \\+${NUM}%`, stat: 'dmgCapNormal' },
  { re: `Skill DMG Cap \\+${NUM}%`,             stat: 'dmgCapSkill' },
  { re: `SBA DMG Cap \\+${NUM}%`,               stat: 'dmgCapSba' },
  { re: `Grade [IV]+ Shot DMG Cap \\+${NUM}%`,  stat: 'dmgCapNormal' },
  { re: `Boosts DMG Cap by a max of \\+${NUM}%`, stat: 'dmgCapAll', conditional: true },
  { re: `DMG Cap ?[↑] ?\\(${NUM}%\\)`,          stat: 'dmgCapAll', conditional: true },
  { re: `DMG Cap ?\\+${NUM}%`,                  stat: 'dmgCapAll' },

  // --- attack ------------------------------------------------------------
  { re: `Boosts ATK by a max of \\+${NUM}%`,    stat: 'atkPct', conditional: true },
  { re: `ATK ?[↑] ?\\(${NUM}%\\)`,              stat: 'atkPct', conditional: true },
  { re: `ATK \\+${NUM}%`,                       stat: 'atkPct' },
  { re: `Grants ATK \\+${NUM}(?!%)`,            stat: 'atkFlat' },
  { re: `ATK \\+${NUM}(?!%)`,                   stat: 'atkFlat' },

  // --- health ------------------------------------------------------------
  { re: `Max HP \\+${NUM}%`,                    stat: 'hpPct' },
  { re: `Max HP -${NUM}%`,                      stat: 'hpPct', sign: -1 },
  { re: `Lose ${NUM}% of max HP`,               stat: 'hpPct', sign: -1 },
  { re: `HP \\+${NUM}%`,                        stat: 'hpPct' },
  { re: `max HP \\+${NUM}(?!%)`,                stat: 'hpFlat' },
  { re: `HP \\+${NUM}(?!%)`,                    stat: 'hpFlat' },

  // --- defence -----------------------------------------------------------
  { re: `Boosts DEF by a max of \\+${NUM}%`,    stat: 'defPct', conditional: true },
  { re: `DEF ?[↑] ?\\(${NUM}%\\)`,              stat: 'defPct', conditional: true },
  { re: `DEF \\+${NUM}%`,                       stat: 'defPct' },
  { re: `DEF -${NUM}%`,                         stat: 'defPct', sign: -1 },
  { re: `DMG Taken -${NUM}%`,                   stat: 'dmgTaken' },
  { re: `DMG Taken from Debuffs -${NUM}%`,      stat: 'dmgTaken' },
  { re: `Auto DMG Taken \\+${NUM}%`,            stat: 'dmgTaken', sign: -1 },
  { re: `Grants ${NUM}% DMG Cut`,               stat: 'dmgTaken' },

  // --- crit / weak point -------------------------------------------------
  { re: `Critical Hit Rate: [^|]*? x ${NUM}%`,  stat: 'critRate', conditional: true },
  { re: `Critical Hit Rate \\+${NUM}%`,         stat: 'critRate' },
  { re: `DMG Dealt to weak points \\+${NUM}%`,  stat: 'weakPointDmg' },
  { re: `Back Attack DMG \\+${NUM}%`,           stat: 'backAttackDmg' },

  // --- generic damage ----------------------------------------------------
  { re: `Boosts DMG Dealt by a max of \\+${NUM}%`, stat: 'dmgDealt', conditional: true },
  { re: `DMG ?[↑] ?\\(${NUM}%\\)`,              stat: 'dmgDealt', conditional: true },
  { re: `DMG ?[↓] ?\\(${NUM}%\\)`,              stat: 'dmgDealt', sign: -1, conditional: true },
  { re: `Enhanced DMG \\+${NUM}%`,              stat: 'postCapDmg', conditional: true },
  { re: `DMG Dealt \\+${NUM}%`,                 stat: 'dmgDealt' },
  { re: `DMG \\+${NUM}%`,                       stat: 'dmgDealt', conditional: true },
  { re: `Deal ${NUM}% Supplementary DMG`,       stat: 'supplementaryFlat', conditional: true },
  { re: `Supplementary DMG \\+?\\(?${NUM}%\\)?`, stat: 'supplementary', conditional: true },
  { re: `${NUM}% chance to trigger Supplementary DMG`, stat: 'supplementary' },
  { re: `Supplementary DMG deals ${NUM}% of base DMG Dealt`, stat: 'supplementary' },

  // --- link / chain / SBA ------------------------------------------------
  { re: `Link Attack DMG \\+${NUM}%`,           stat: 'linkDmg' },
  { re: `Chain Burst DMG \\+${NUM}%`,           stat: 'chainBurstDmg' },
  { re: `SBA DMG \\+${NUM}%`,                   stat: 'sbaDmg' },
  { re: `Link Lvl Gain \\+${NUM}%`,             stat: 'linkGain' },
  { re: `SBA Gauge Gain \\+${NUM}%`,            stat: 'sbaGain' },
  { re: `SBA Gauge Gain -${NUM}%`,              stat: 'sbaGain', sign: -1 },
  { re: `Gauge Gain \\+${NUM}%`,                stat: 'sbaGain' },

  // --- sustain -----------------------------------------------------------
  { re: `Healing Amount \\+${NUM}%`,            stat: 'healAmount' },
  { re: `Healing Cap \\+${NUM}%`,               stat: 'healCap' },
  { re: `Regen Amount \\+${NUM}%`,              stat: 'regen' },
  { re: `Regen \\(${NUM}%\\)`,                  stat: 'regen', conditional: true },
  { re: `Recover ${NUM}% of max HP over time`,  stat: 'regen' },
  { re: `Recover ${NUM}% of max HP`,            stat: 'regen' },
  { re: `Restores ${NUM}% HP`,                  stat: 'regen' },
  { re: `HP Recovery \\+${NUM}% when dealing DMG`, stat: 'drain' },
  { re: `Recover ${NUM}% of DMG dealt as HP`,   stat: 'drain' },

  // --- utility -----------------------------------------------------------
  { re: `Stun Power \\+${NUM}%`,                stat: 'stunPower' },
  { re: `Stun Power \\+${NUM}`,                 stat: 'stunPower' },
  { re: `Stun Gauge Fill \\+${NUM}%`,           stat: 'stunPower' },
  { re: `Skill Cooldown -${NUM}%`,              stat: 'cooldown' },
  { re: `Charge Time -${NUM}%`,                 stat: 'chargeTime' },
  { re: `Charge Time \\+${NUM}%`,               stat: 'chargeTime', sign: -1 },
  { re: `Attack Interval -${NUM}%`,             stat: 'attackSpeed' },
  { re: `Rate of Fire \\+${NUM}%`,              stat: 'attackSpeed' },
  { re: `Hostility \\+${NUM}`,                  stat: 'hostility' },
  { re: `Hostility -${NUM}`,                    stat: 'hostility', sign: -1 },
  { re: `Guard Break Resistance \\+${NUM}%`,    stat: 'guardResist' },
  { re: `Effect Duration -${NUM}%`,             stat: 'debuffResist' },
  { re: `Debuff Duration -${NUM}%`,             stat: 'debuffResist' },
  { re: `Movement Restriction -${NUM}%`,        stat: 'debuffResist' },
  { re: `Invincibility \\+${NUM} sec`,          stat: 'invincibility' },
  { re: `Dodge Count \\+${NUM}`,                stat: 'invincibility' },
  { re: `Activations \\+${NUM}`,                stat: 'revive' },
  { re: `Trait Lvl \\+${NUM}`,                  stat: 'traitBoost' },

  // --- out-of-combat progression (deliberately scored at zero) -----------
  { re: `EXP \\+${NUM}%`,                       stat: 'farming' },
  { re: `Rupies \\+${NUM}%`,                    stat: 'farming' },
  { re: `MSP \\+${NUM}%`,                       stat: 'farming' },
];

/**
 * Placeholders that are real parts of the text but are not stats: durations,
 * activation thresholds, cosmetic ranges. Applied after the stat rules so they
 * only mop up what is left, which keeps the "unmodelled" report honest.
 */
const IGNORE_RULES = [
  `for ${NUM} sec`,
  `for ${NUM} seconds`,
  `Ready for reactivation after ${NUM}`,
  `over ${NUM} sec`,
  `within ${NUM} sec`,
  `Invincibility for ${NUM} sec`,
  `Can't be interrupted by foe attacks for ${NUM} sec`,
  // Enmity/Stamina/Stronghold quote both ends of their curve; the max is
  // already taken above, so the floor value is consumed here.
  `Boosts ATK by at least \\+${NUM}%`,
  `Boosts DEF by at least \\+${NUM}%`,
  // Activation thresholds and stack counters.
  `When at ${NUM}[^|]*?max HP or (?:less|more)`,
  `While at ${NUM}%? HP or (?:less|more)`,
  `At ${NUM} max HP or more`,
  `at ${NUM}% HP or less`,
  `when ATK is ${NUM} or (?:more|less)`,
  `when HP is ${NUM} or (?:more|less)`,
  `Crit\\. Hit Rate ${NUM}%\\+`,
  `max stacks: ${NUM}`,
  `Wee pincers rescued: ${NUM}`,
  `Dark wee pincers rescued: ${NUM}`,
  `At ${NUM} Jumbo Crab`,
  `${NUM}% of link level`,
  // Cosmetic or non-combat numbers.
  `Movement Speed \\+${NUM}%`,
  `Movement Range \\+${NUM}%`,
  `Attack Range \\+${NUM}%`,
  `Green potion \\+${NUM}`,
  `blue potion \\+${NUM}`,
  `mega potion \\+${NUM}`,
  `revival potion \\+${NUM}`,
  `Bullet Capacity \\+${NUM}`,
  `Butterfly \\+${NUM}`,
  `Rotations \\+${NUM}`,
  `Turbine Hits \\+${NUM}`,
  `Swordshine Lvl \\+${NUM}%`,
  `Veil Gauge Gain \\+${NUM}%`,
  `Versalis Gauge (?:Gain|Depletion) \\+${NUM}%`,
  `Rose Gauge Depletion \\+${NUM}%`,
  `Grynoth gauge depletes \\+${NUM}%`,
  `Beatdown Gauge \\+${NUM}%`,
  `Upright Gauge Gain \\+${NUM}%`,
  `Reversed Gauge Gain \\+${NUM}%`,
  `Consume ${NUM}% HP`,
  `Critical Condition Recovery Time -${NUM}%`,
  `${NUM}% chance`,          // residual "N% chance to <do something>" qualifiers
  `${NUM}% (?:ATK|DEF)[↓↑]`, // debuffs applied to the enemy
  `${NUM}% DEF[↓↑]`,
  `Strength \\(${NUM}%\\)`,
  `Time before Grynoth gauge depletes \\+${NUM}%`,
  `Automatically uses a green potion at ${NUM}`,
  `${NUM}% chance to trigger`,
];

const COMPILED_IGNORE = IGNORE_RULES.map((re) => new RegExp(re, 'g'));

/** Flag effects that carry no number but still matter. */
const FLAG_RULES = [
  { re: 'Grants Stout Heart', stat: 'stoutHeart' },
  { re: 'All attacks count as the superior element', stat: 'warElemental' },
  { re: 'Debuff Immunity', stat: 'debuffImmunity' },
];

const COMPILED = RULES.map((r) => ({ ...r, rx: new RegExp(r.re, 'g') }));
const COMPILED_FLAGS = FLAG_RULES.map((r) => ({ ...r, rx: new RegExp(r.re, 'g') }));

/**
 * Parse one skill's template into a list of effect descriptors.
 * Each descriptor says which LevelValue slot feeds which stat.
 */
export function parseSkillTemplate(template) {
  const effects = [];
  if (!template) return { effects, unparsed: [] };

  // Work on a mutable copy; consumed spans are blanked so later (more generic)
  // rules cannot double-count the same text.
  let rest = template;
  const consume = (start, end) => {
    rest = rest.slice(0, start) + ' '.repeat(end - start) + rest.slice(end);
  };

  for (const rule of COMPILED) {
    rule.rx.lastIndex = 0;
    const hits = [];
    let m;
    while ((m = rule.rx.exec(rest)) !== null) {
      hits.push({ index: Number(m[1]), start: m.index, end: m.index + m[0].length });
      if (m[0].length === 0) rule.rx.lastIndex++;
    }
    for (const h of hits) {
      effects.push({
        stat: rule.stat,
        valueIndex: h.index,
        sign: rule.sign ?? 1,
        conditional: !!rule.conditional,
        pos: h.start, // where it sits in the template, used to pick the base branch
      });
      consume(h.start, h.end);
    }
  }

  // Mop up numbers that belong to the sentence but are not stats.
  for (const rx of COMPILED_IGNORE) {
    rx.lastIndex = 0;
    const spans = [];
    let m;
    while ((m = rx.exec(rest)) !== null) {
      spans.push([m.index, m.index + m[0].length]);
      if (m[0].length === 0) rx.lastIndex++;
    }
    for (const [s, e] of spans) consume(s, e);
  }

  for (const rule of COMPILED_FLAGS) {
    rule.rx.lastIndex = 0;
    if (rule.rx.test(rest)) {
      effects.push({ stat: rule.stat, valueIndex: null, sign: 1, conditional: false, pos: 0 });
    }
  }

  // Any placeholder still standing is a number we did not attribute to a stat.
  const leftover = [...rest.matchAll(new RegExp(NUM, 'g'))].map((m) => Number(m[1]));
  const unparsed = [...new Set(leftover)];

  return { effects, unparsed };
}

/** Build the effect table for every skill in the game data, once. */
export function buildEffectTable(gameData) {
  const table = new Map();
  for (const skill of Object.values(gameData.skills)) {
    const parsed = parseSkillTemplate(skill.template);
    const damageScope = { SKILL_083_00: 'skillDmg', SKILL_013_00: 'critDmg' }[skill.key];
    for (const effect of parsed.effects) {
      if (damageScope && effect.stat === 'dmgDealt') effect.stat = damageScope;
      if (skill.key === 'A7726190') effect.conditional = true;
    }
    table.set(skill.key, {
      key: skill.key,
      name: skill.name,
      cap: skill.cap,
      isResistance: skill.isResistance,
      template: skill.template,
      effects: parsed.effects,
      unparsed: parsed.unparsed,
      // A skill is fully understood when every placeholder was attributed.
      modelled: parsed.effects.length > 0 && parsed.unparsed.length === 0,
      values: skill.values,
    });
  }
  return table;
}

/**
 * Resolve one skill at one (already stack-capped) level into stat contributions.
 * `uptimeFor(skillKey, isConditional)` returns the fraction of combat the bonus
 * is actually live; the caller owns that judgement.
 * Returns a plain object of stat -> number.
 */
export function evaluateSkill(entry, level, uptimeFor) {
  const out = {};
  if (!entry || level <= 0) return out;

  const capped = Math.min(level, entry.cap || level);
  const values = entry.values?.[capped - 1];

  for (const eff of entry.effects) {
    let amount;
    if (eff.valueIndex === null) {
      amount = 1; // flag effect
    } else {
      if (!values) continue;
      amount = values[eff.valueIndex];
      if (amount === undefined || amount === null) continue;
    }
    const uptime = uptimeFor(entry.key, eff.conditional);
    if (entry.key === 'SKILL_151_00' && eff.stat === 'supplementary') {
      out.supplementaryFlat = { value: amount * (values[1] ?? 20) * uptime / 100, pos: eff.pos };
      continue;
    }
    const contribution = eff.sign * amount * uptime;

    // Within a single skill, repeated hits on the same stat are alternatives,
    // not additions: "ATK +{0}% when 3 skills assigned, ATK +{1}% when 2 ...",
    // "Arts Lvl II / III / IV", "Min boost / Max boost". Summing them would
    // invent damage the game never grants, and taking the largest would assume
    // the most favourable branch always applies. The branch the text lists
    // first is the baseline case, so that is the one we score.
    const previous = out[eff.stat];
    if (previous === undefined || eff.pos < previous.pos) {
      out[eff.stat] = { value: contribution, pos: eff.pos ?? 0 };
    }
  }
  for (const stat of Object.keys(out)) out[stat] = out[stat].value;
  return out;
}
