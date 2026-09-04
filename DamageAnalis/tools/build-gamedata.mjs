// Turns the extracted game tables + localisation into one compact
// data/gamedata.json that the analyzer loads at runtime.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readTextMsg } from '../src/msgpack.mjs';
import { gbfrHash } from '../src/hash.mjs';

const TEXT_FILES = ['text.msg', 'text_chara.msg', 'text_battle.msg', 'text_status.msg', 'text_ui.msg'];

function loadText(textDir) {
  const strings = new Map();
  for (const file of TEXT_FILES) {
    const full = path.join(textDir, file);
    if (!fs.existsSync(full)) continue;
    for (const [k, v] of readTextMsg(fs.readFileSync(full))) strings.set(k, v);
  }
  return strings;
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
      hash: gbfrHash(r.Key),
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
