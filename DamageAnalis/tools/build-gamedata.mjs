// Turns the extracted game tables + localisation into one compact
// data/gamedata.json that the analyzer loads at runtime.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readTextMsg } from '../src/msgpack.mjs';
import { gbfrHash, tableKeyHash } from '../src/hash.mjs';
import { damageSamples } from '../src/damage-profile.mjs';

export function attachDamageCaps(db, characters) {
  const standard = db.prepare('SELECT DamageCap FROM chara_damage_limit WHERE Character = ? AND AttackRate = ?');
  const arts = db.prepare('SELECT DamageCap FROM chara_arts_damage_limit WHERE Character = ? AND AttackRate = ?');
  for (const character of Object.values(characters)) {
    character.damageCaps = damageSamples.map(({ key, rate, cap }) =>
      (key === 'sba' ? arts : standard).get(character.key, rate)?.DamageCap ?? cap);
  }
}

const TEXT_FILES = ['text.msg', 'text_chara.msg', 'text_battle.msg', 'text_status.msg', 'text_ui.msg', 'text_uskill.msg'];

function loadText(textDir) {
  const strings = new Map();
  for (const file of TEXT_FILES) {
    const full = path.join(textDir, file);
    if (!fs.existsSync(full)) continue;
    for (const [k, v] of readTextMsg(fs.readFileSync(full))) strings.set(k, v);
  }
  return strings;
}

export function buildAbilities(db, textDir) {
  const local = loadText(textDir);
  const english = path.basename(textDir) === 'en' ? local : loadText(path.join(textDir, '..', 'en'));
  return db.prepare(
    'SELECT Key, ReqCharaId1, Unk5, Unk7, DefaultSkill, SkillType FROM ability WHERE ReqCharaId1 LIKE ? ORDER BY SortOrder, Key'
  ).all('PL%').map((row) => {
    const description = english.get(row.Unk7) || '';
    const text = description.replace(/\s+/g, ' ');
    const type = row.SkillType;
    const allyTarget = /entire party|\ballies\b|\ban ally\b/i.test(text);
    const guardAllies = /takes damage in place of allies|casts a circle[^.]*grants Invincibility/i.test(text);
    const control = /inflicts? (?:Paralysis|Slow|Freeze|Glaciate|Petrifi)|inflicts? [^.]+ and (?:Paralysis|Slow|Freeze|Glaciate|Petrifi)/i.test(text);
    const teamEffects = [
      ['buff', allyTarget && /ATK↑|Critical Hit Rate↑|Phantasmagoria|Supplementary DMG|grants? (?:Strength|Stamina)/i.test(text)],
      ['protection', guardAllies || allyTarget && /DMG Cut|Shield|DEF↑|Invincibility|Debuff Immunity|Stout Heart|removes? all debuffs/i.test(text)],
      ['heal', allyTarget && /restor(?:es?|ing) (?:allies' )?HP|heals? (?:HP|allies)|grants? (?:Regen|Drain)|and (?:Regen|Drain)/i.test(text)],
      ['revive', /rescu(?:es?|ing) allies from critical condition/i.test(text)],
      ['debuff', /inflicts? [^.]*?(?:ATK↓|DEF↓)/i.test(text)],
      ['dispel', /removes? (?:[1-9]\d*|all) buffs?\b/i.test(text)],
      ['control', control],
      ['stun', /high amount of stun|more stun|pulls in [^.]*foes/i.test(text)],
      ['sba', /SBA gauge to (?:all )?allies/i.test(text)],
    ].filter(([, applies]) => applies).map(([effect]) => effect);
    return {
      key: row.Key, hash: tableKeyHash(row.Key), character: row.ReqCharaId1, starter: row.DefaultSkill === 1,
      name: local.get(row.Unk5) || english.get(row.Unk5) || row.Key,
      description: local.get(row.Unk7) || description,
      damage: type === 0 || /deals? (?:heavy |continuous |bonus )?damage|fires? [1-9]|multi-hit/i.test(text),
      heal: type === 1 || /restor(?:es?|ing) HP|heals? (?:self|allies)|grants? (?:Drain|Regen)/i.test(text),
      protect: /DMG Cut|Shield|DEF↑|Invincibility|takes\s+damage in place|readies to parry|debuff immunity/i.test(text),
      aggro: text.includes('Hostility↑'),
      control: control || teamEffects.includes('stun'),
      teamEffects,
      buff: type === 2,
    };
  });
}

export function buildSigilRolls({ dbPath, gameVersion }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const byLot = new Map();
    for (const row of db.prepare('SELECT Key, SkillId FROM skill_lot WHERE Unk3 > 0 ORDER BY SkillId').all()) {
      if (!byLot.has(row.Key)) byLot.set(row.Key, []);
      byLot.get(row.Key).push(row.SkillId);
    }
    const rolls = {};
    for (const row of db.prepare('SELECT * FROM skill_type_lot ORDER BY Key').all()) {
      const skills = new Set();
      for (let i = 1; i <= 6; i++) {
        if (row['ChancePercent' + i] > 0) {
          for (const skill of byLot.get(row['SkillLotId' + i]) ?? []) skills.add(skill);
        }
      }
      rolls[row.Key] = [...skills].sort();
    }
    const gems = Object.fromEntries(db.prepare(
      'SELECT Key, SkillTypeLotIdForRandom2ndSkill AS Lot FROM gem WHERE SkillTypeLotIdForRandom2ndSkill >= 0 ORDER BY Key'
    ).all().map(({ Key, Lot }) => [Key, Lot]));
    return { gameVersion, gems, rolls };
  } finally {
    db.close();
  }
}

export function buildGameData({ dbPath, textDir, gameVersion }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const text = loadText(textDir);
  const t = (key) => (key ? text.get(key) ?? '' : '');

  // ---- skills: name, effect template, per-level numbers ----
  const skillRows = db.prepare(
    'SELECT Key, Name, Summary, Explain, IsResistance, GemCategory FROM skill'
  ).all();

  // skill_status.Key is often an unresolved hash, but LevelDescription always
  // matches the skill's own Explain id, so join on that instead.
  const levelsByExplain = new Map();
  for (const r of db.prepare(
    'SELECT LevelDescription, Level, LevelValue1, LevelValue2, LevelValue3, LevelValue4, ' +
    'LevelValue5, LevelValue6, LevelValue7, LevelValue8, LevelValue9, LevelValue10 ' +
    'FROM skill_status ORDER BY LevelDescription, Level'
  ).all()) {
    if (!r.LevelDescription) continue;
    let arr = levelsByExplain.get(r.LevelDescription);
    if (!arr) levelsByExplain.set(r.LevelDescription, (arr = []));
    arr[r.Level] = [
      r.LevelValue1, r.LevelValue2, r.LevelValue3, r.LevelValue4, r.LevelValue5,
      r.LevelValue6, r.LevelValue7, r.LevelValue8, r.LevelValue9, r.LevelValue10,
    ];
  }

  const skills = {};
  for (const r of skillRows) {
    const levels = levelsByExplain.get(r.Explain) ?? [];
    const cap = Math.max(0, levels.length - 1);
    // Trim trailing all-zero value slots to keep the file small.
    const used = levels.reduce((n, vals) => {
      if (!vals) return n;
      let last = 0;
      for (let i = 0; i < vals.length; i++) if (vals[i]) last = i + 1;
      return Math.max(n, last);
    }, 0);
    skills[r.Key] = {
      key: r.Key,
      name: t(r.Name),
      summary: t(r.Summary),
      template: t(r.Explain),
      isResistance: !!r.IsResistance,
      cap,
      values: levels.slice(1).map((vals) => (vals ?? []).slice(0, used)),
    };
  }

  // ---- sigils ----
  const sigils = {};
  for (const r of db.prepare(
    'SELECT Key, Name, SkillId1, SkillId2, PlayerReq, Rarity, Category, CanOnlyHoldOne, ItemTierId FROM gem'
  ).all()) {
    if (!r.Key) continue;
    sigils[r.Key] = {
      key: r.Key,
        hash: tableKeyHash(r.Key),
      name: t(r.Name) || r.Key,
      skill1: r.SkillId1 || null,
      skill2: r.SkillId2 || null,
      playerReq: r.PlayerReq || null,
      rarity: r.Rarity ?? 0,
      category: r.Category ?? 0,
      onlyOne: !!r.CanOnlyHoldOne,
      tierId: r.ItemTierId || null,
    };
  }

  // ---- upgrading sigils -------------------------------------------------
  // A sigil's level range comes from its rarity; each step from level L to
  // L+1 has a recipe found through the sigil's tier map. A zero entry means
  // the sigil is at its rarity's ceiling and cannot go further.
  const rarityLevels = {};
  for (const r of db.prepare('SELECT Key, DefaultLevel, MaxedLevel FROM gem_rare').all()) {
    rarityLevels[r.Key] = { base: r.DefaultLevel, max: r.MaxedLevel };
  }

  const usedTiers = new Set(Object.values(sigils).map((s) => s.tierId).filter(Boolean));
  const tiers = {};
  const neededRecipes = new Set();
  for (const r of db.prepare('SELECT * FROM item_tier_map').all()) {
    if (!usedTiers.has(r.Key)) continue;
    const steps = {};
    for (let level = 1; level <= 14; level++) {
      const id = Number(r[`MaterialId${level}`]);
      if (!id) continue;
      steps[level] = id;
      neededRecipes.add(id);
    }
    tiers[r.Key] = steps;
  }

  const recipes = {};
  for (const r of db.prepare('SELECT * FROM item_material_list').all()) {
    const id = Number(r.Key);
    if (!neededRecipes.has(id)) continue;
    const items = [];
    for (let i = 1; i <= 12; i++) {
      const key = r[`Item${i}`];
      const count = r[`ItemCount${i}`];
      if (key && count) items.push({ key, count });
    }
    recipes[id] = { rupies: r.CoinCost ?? 0, items };
  }

  // ---- items (names for the material lists) ----
  const items = {};
  for (const r of db.prepare('SELECT Key, ItemName, Rarity FROM item').all()) {
    if (!r.Key) continue;
    items[r.Key] = { key: r.Key, hash: gbfrHash(r.Key), name: t(r.ItemName) || r.Key, rarity: r.Rarity ?? 0 };
  }

  // ---- characters + their base stat curves ----
  const characters = {};
  const charKeys = new Set(db.prepare('SELECT DISTINCT Key FROM chara_status').all().map((r) => r.Key));
  for (const key of charKeys) {
    if (!key) continue;
    characters[key] = {
      key,
      hash: gbfrHash(key),
      name: t(`TXT_${key}`) || key,
      stats: {},
    };
  }
  for (const r of db.prepare(
    'SELECT Key, Level, Hp, Attack, DefenseLikely, Stun, CritRate FROM chara_status'
  ).all()) {
    const c = characters[r.Key];
    if (!c) continue;
    c.stats[r.Level] = { hp: r.Hp, atk: r.Attack, def: r.DefenseLikely, stun: r.Stun, crit: r.CritRate };
  }

  attachDamageCaps(db, characters);

  // ---- weapons ----
  const weapons = {};
  for (const r of db.prepare(
    'SELECT Key, Name, CharaId, MaxLevel, MaxUncap, SortOrder FROM weapon'
  ).all()) {
    if (!r.Key) continue;
    weapons[r.Key] = {
      key: r.Key,
      hash: gbfrHash(r.Key),
      name: t(r.Name) || r.Key,
      charaId: r.CharaId || null,
      maxLevel: r.MaxLevel ?? 0,
      maxUncap: r.MaxUncap ?? 0,
    };
  }

  const abilities = buildAbilities(db, textDir);
  db.close();

  return {
    generatedAt: new Date().toISOString(),
    gameVersion,
    counts: {
      skills: Object.keys(skills).length,
      sigils: Object.keys(sigils).length,
      characters: Object.keys(characters).length,
      weapons: Object.keys(weapons).length,
      items: Object.keys(items).length,
      recipes: Object.keys(recipes).length,
    },
    skills,
    sigils,
    characters,
    abilities,
    weapons,
    items,
    rarityLevels,
    tiers,
    recipes,
  };
}

if (process.argv[1] && process.argv[1].endsWith('build-gamedata.mjs')) {
  const [dbPath, textDir, gameVersion, outPath] = process.argv.slice(2);
  if (!dbPath || !textDir || !outPath) {
    console.error('usage: node tools/build-gamedata.mjs <tables.db> <textDir> <gameVersion> <out.json>');
    process.exit(2);
  }
  const data = buildGameData({ dbPath, textDir, gameVersion });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(data));
  console.log(`wrote ${outPath}`);
  console.log(`  ${JSON.stringify(data.counts)}`);
  console.log(`  ${(fs.statSync(outPath).size / 1048576).toFixed(1)} MB`);
}
