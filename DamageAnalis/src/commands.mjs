// Every action the program can perform, expressed once. Both the interactive
// menu and the command-line flags call straight into these.

import fs from 'node:fs';
import path from 'node:path';
import { SaveFile, findSaves, defaultSaveDir } from './save.mjs';
import { loadContext, describeSigils, describeCharacters, eligibleSigils } from './context.mjs';
import { evaluateLoadout } from './model.mjs';
import { buildObjective, damageBase } from './damage-profile.mjs';
import { chooseAbilities } from './abilities.mjs';
import { optimize } from './optimize.mjs';
import { planEquip, describeWrites, applyPlan, applyUpgrades, isGameRunning, makeBackup, ApplyError } from './apply.mjs';
import { planUpgrades } from './upgrade.mjs';
import { verifyActiveHash, activeHashIndex } from './checksum.mjs';
import * as R from './report.mjs';

const { c } = R;

/**
 * Load the game data and one save, and pre-describe everything derived from
 * them. Cheap enough to redo whenever the save or the game data changes.
 */
export function openSession(savePath) {
  const ctx = loadContext();
  const save = SaveFile.open(savePath);
  const sigils = describeSigils(save, ctx);
  const characters = describeCharacters(save, ctx);
  return {
    ctx,
    save,
    savePath,
    sigils,
    characters,
    /** The subset the optimiser understands, most developed first. */
    playableCharacters: characters
      .filter((ch) => ch.def && ch.base)
      .sort((a, b) => b.level - a.level || a.name.localeCompare(b.name)),
    modelCtx: { skillByHash: ctx.skillByHash, effects: ctx.effects, config: ctx.config },
  };
}

export function pickDefaultSave() {
  const saves = findSaves();
  if (saves.length === 0) {
    throw new Error(
      `Сейвы не найдены в ${defaultSaveDir()}\n` +
      `Укажи файл вручную:  --save "путь\\к\\SaveData1.dat"`
    );
  }
  return saves[0].path;
}

// ---- scan -----------------------------------------------------------------

export function renderScan(session) {
  const { save, sigils, ctx, savePath } = session;
  // Save slots exist for characters the game data does not describe; they are
  // placeholders, not people, so keep them out of the overview.
  const characters = session.playableCharacters;
  const weapons = save.weapons();
  const partyHashes = save.party();

  console.log(R.heading('Сейв'));
  console.log(R.table([
    ['Файл', savePath],
    ['Версия', `${save.header.mainVersion}.${save.header.subVersion}`],
    ['Steam ID', String(save.header.steamId)],
    ['Рупии', save.rupies().toLocaleString('ru-RU')],
    ['Данные игры', `${ctx.gameData.gameVersion} (${ctx.gameData.counts.sigils} сигил, ${ctx.gameData.counts.skills} трейтов)`],
  ]));

  const equipped = sigils.filter((s) => s.equipped).length;
  console.log(R.heading('Инвентарь'));
  console.log(R.table([
    ['Сигилы', `${sigils.length}  ${c.dim(`(${equipped} надето, ${sigils.length - equipped} свободно)`)}`],
    ['Оружие', String(weapons.length)],
    ['Персонажи', String(characters.length)],
  ]));

  const party = partyHashes.map((h) => ctx.characterByHash.get(h)?.name ?? `0x${h.toString(16)}`);
  if (party.length) {
    console.log(R.heading('Текущая пати'));
    console.log('  ' + party.join(', '));
  }

  console.log(R.heading('Персонажи'));
  const byLevel = [...characters].sort((a, b) => b.level - a.level);
  console.log(R.table([
    [c.dim('персонаж'), c.dim('ур.'), c.dim('сигил'), c.dim('ATK'), c.dim('HP')],
    ...byLevel.map((ch) => {
      const worn = sigils.filter((s) => s.wornByHash === ch.hash).length;
      return [
        ch.name, String(ch.level),
        worn ? String(worn) : c.dim('0'),
        ch.base ? String(ch.base.atk) : c.dim('?'),
        ch.base ? String(ch.base.hp) : c.dim('?'),
      ];
    }),
  ], { align: [null, 'right', 'right', 'right', 'right'] }));

  const unknown = sigils.filter((s) => !s.knownToGame);
  if (unknown.length) {
    const ids = [...new Set(unknown.map((s) => s.name))].join(', ');
    console.log(c.dim(`\n${unknown.length} сигил нет в таблицах игры (${ids}) — имя восстановлено по ID, ` +
      `эффекты читаются из трейтов и учитываются.`));
  }
}

// ---- sigils ---------------------------------------------------------------

export function renderSigils(session, { filter = '', free = false, limit = 40 } = {}) {
  const needle = String(filter ?? '').toLowerCase();
  let list = session.sigils;
  if (needle) {
    list = list.filter((s) =>
      s.name.toLowerCase().includes(needle) ||
      s.traitNames.some((t) => t.name.toLowerCase().includes(needle)));
  }
  if (free) list = list.filter((s) => !s.equipped);

  list = [...list].sort((a, b) => b.level - a.level || a.name.localeCompare(b.name));

  console.log(R.heading(`Сигилы (${list.length}${needle ? `, фильтр «${needle}»` : ''}${free ? ', только свободные' : ''})`));
  if (list.length === 0) { console.log(c.dim('  ничего не найдено')); return; }

  console.log(R.table([
    [c.dim('сигил'), c.dim('ур.'), c.dim('носит'), c.dim('трейты')],
    ...list.slice(0, limit).map((s) => [
      s.name, String(s.level),
      s.equipped ? (s.wornBy?.name ?? c.dim('?')) : c.dim('—'),
      s.traitNames.map((t) => `${t.name} ${c.dim(`lv${t.level}`)}`).join(c.dim(' + ')),
    ]),
  ], { align: [null, 'right'] }));
  if (list.length > limit) console.log(c.dim(`\n… ещё ${list.length - limit}`));
}

// ---- roles ----------------------------------------------------------------

export function renderRoles(ctx) {
  console.log(R.heading('Роли'));
  console.log(R.table([
    [c.dim('роль'), c.dim('название'), c.dim('веса метрик')],
    ...Object.entries(ctx.config.roles).map(([key, role]) => [
      key, role.label,
      Object.entries(role.weights).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(' '),
    ]),
  ]));

  console.log(R.heading('Допущения'));
  console.log(R.table(Object.entries(ctx.config.assumptions).map(([k, v]) => [k, String(v)])));

  const uptimes = Object.entries(ctx.config.uptimes).filter(([k]) => !k.startsWith('_'));
  console.log(R.heading(`Uptime отдельных трейтов (${uptimes.length})`));
  console.log(R.table(uptimes.map(([key, value]) => {
    const entry = ctx.effects.get(key);
    return [entry?.name ?? key, String(value), c.dim(key)];
  })));
  console.log(c.dim('\nВсё это правится в config.json.'));
}

// ---- doctor ---------------------------------------------------------------

export function renderDoctor(ctx) {
  let full = 0, partial = 0, none = 0;
  const problems = [];
  for (const [, e] of ctx.effects) {
    if (!e.template) continue;
    if (e.effects.length === 0) { none++; problems.push([c.red('нет'), e.key, e.name, e.template.split('\n')[0]]); }
    else if (e.unparsed.length) { partial++; problems.push([c.yellow('часть'), e.key, e.name, e.template.split('\n')[0]]); }
    else full++;
  }
  console.log(R.heading('Покрытие модели эффектов'));
  console.log(R.table([
    ['Полностью оцифровано', c.green(String(full))],
    ['Частично', c.yellow(String(partial))],
    ['Не распознано', c.red(String(none))],
  ]));
  if (problems.length) {
    console.log(R.heading('Требуют внимания'));
    console.log(R.table([[c.dim('статус'), c.dim('ключ'), c.dim('название'), c.dim('текст')], ...problems]));
    console.log(c.dim('\nБольшинство — трейты оружия и Ascension конкретных персонажей, а не сигилы.'));
  }
}

// ---- build ----------------------------------------------------------------

export function calculateBuild(session, {
  character, roleKey = 'dps', exclusive = true, slots = null, restarts = null, damageScenario, capPriority, confirmedAbilities,
} = {}) {
  const { ctx, sigils, modelCtx } = session;

  const { role, capGoal, weights } = buildObjective(ctx.config, roleKey, capPriority);
  if (!character?.base) throw new Error(`Для «${character?.name ?? '?'}» нет базовых статов в данных игры.`);

  const slotCount = Number(slots ?? ctx.config.optimizer.sigilSlots);
  const currentSigils = sigils.filter((s) => s.wornByHash === character.hash);
  const pool = eligibleSigils(sigils, character, { exclusive });

  const abilities = chooseAbilities(character.abilities, weights, confirmedAbilities);
  const base = { ...damageBase(character, damageScenario), abilityProfile: abilities.profile };
  const current = evaluateLoadout(currentSigils, modelCtx, base, weights);

  const started = Date.now();
  const result = optimize({
    pool, ctx: modelCtx, base, weights,
    slots: slotCount, restarts: restarts == null ? undefined : Number(restarts),
  });
  const proposed = evaluateLoadout(result.sigils, modelCtx, base, weights);
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  return { role, capGoal, slotCount, currentSigils, pool, current, proposed, result, elapsed, abilities };
}

export function renderBuild(session, { detail = false, ...options } = {}) {
  const { character, exclusive = true } = options;
  const { role, slotCount, currentSigils, pool, current, proposed, result, elapsed, abilities } =
    calculateBuild(session, options);

  console.log(R.heading(`${character.name} — билд «${role.label}»`));
  console.log(R.table([
    ['Уровень', String(character.level)],
    ['База', `ATK ${character.base.atk} · HP ${character.base.hp} · Crit ${character.base.crit}%`],
    ['Слотов', String(slotCount)],
    ['Пул сигил', `${pool.length} ${c.dim(exclusive ? '(занятые другими исключены)' : '(включая занятые другими)')}`],
  ]));

  console.log(R.heading('Предлагаемый набор'));
  console.log(R.loadoutTable(result.sigils));
  if (abilities.selected.length) {
    console.log(c.dim('  Способности для этого билда — ' + abilities.selected.map(({ name }) => name).join(', ')));
  }

  const plan = R.changePlan(currentSigils, result.sigils);
  console.log(R.heading('Что поменять'));
  if (plan.remove.length === 0 && plan.add.length === 0) {
    console.log(c.green('  Уже стоит оптимальный набор — менять нечего.'));
  } else {
    if (plan.remove.length) {
      console.log(c.red('  Снять:'));
      for (const s of plan.remove) console.log(`    − ${s.name} ${c.dim(`lv${s.level}`)}`);
    }
    if (plan.add.length) {
      console.log(c.green('  Надеть:'));
      for (const s of plan.add) {
        const from = s.equipped ? c.dim(` (снять с ${s.wornBy?.name ?? '?'})`) : '';
        console.log(`    + ${s.name} ${c.dim(`lv${s.level}`)}${from}`);
      }
    }
    if (plan.kept.length) console.log(c.dim(`  Остаётся на месте: ${plan.kept.length}`));
  }

  console.log(R.heading('Эффект'));
  console.log(R.metricsTable(current, proposed));
  console.log(c.dim('  Метрики — относительные индексы модели (1.000x = персонаж без сигил),'));
  console.log(c.dim('  а не урон в игре. Для сравнения наборов между собой.'));
  console.log();
  console.log(R.statsTable(current, proposed));

  if (detail) {
    console.log(R.heading('Трейты в предлагаемом наборе'));
    console.log(R.traitBreakdown(proposed.traits, 40));
  }

  const wasted = proposed.traits.filter((t) => t.overCap);
  if (wasted.length) {
    console.log(c.yellow(`\nПеребор по капу: ${wasted.map((t) => `${t.name} +${t.wasted}`).join(', ')}`));
  }
  if (proposed.unmodelled.length) {
    console.log(c.yellow(`\nНе оцифрованы (в счёт не вошли): ${proposed.unmodelled.map((u) => u.name).join(', ')}`));
  }

  console.log(c.dim(`\n${result.evaluations.toLocaleString('ru-RU')} вариантов перебрано за ${elapsed} с`));
  return { current, proposed, result };
}

// ---- saves ----------------------------------------------------------------

export function listSaves() {
  return findSaves().map((s) => ({ ...s, size: fs.statSync(s.path).size }));
}

export function renderSaves(activePath = null) {
  const saves = listSaves();
  if (saves.length === 0) { console.log(`Сейвы не найдены в ${defaultSaveDir()}`); return saves; }
  console.log(R.heading('Найденные сейвы'));
  console.log(R.table([
    [c.dim('#'), c.dim('файл'), c.dim('изменён'), c.dim('размер'), ''],
    ...saves.map((s, i) => [
      c.dim(String(i + 1)), s.name, s.mtime.toLocaleString('ru-RU'),
      `${(s.size / 1048576).toFixed(1)} МБ`,
      s.path === activePath ? c.green('← открыт') : '',
    ]),
  ]));
  return saves;
}

// ---- applying a loadout to the save ---------------------------------------

const BACKUP_SUFFIX = /\.bak-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:\.\d{3})?)$/;

/**
 * The creation time is taken from the file name, not from mtime: Windows
 * preserves the source timestamp when copying, so mtime would show when the
 * save was written, not when the backup was made.
 */
function backupTimestamp(name) {
  const m = BACKUP_SUFFIX.exec(name);
  if (!m) return null;
  // The name is built from toISOString(), so it is UTC - mark it as such or it
  // would be read back as local time and shown shifted by the offset.
  const iso = m[1].replace(/T(\d{2})-(\d{2})-(\d{2})/, 'T$1:$2:$3') + 'Z';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Show exactly what would be written, without touching anything. */
export function renderApplyPlan(session, { target, chosen }) {
  const plan = planEquip({ save: session.save, sigils: session.sigils, target, chosen });
  const writes = describeWrites(plan);

  console.log(R.heading('Что будет записано в сейв'));
  console.log(R.table([
    [c.dim('поле'), c.dim('юнит'), c.dim('изменение')],
    ...writes.map((w) => [String(w.field), String(w.unit), w.what]),
  ]));

  const losing = plan.loadouts.filter((l) => !l.isTarget);
  if (losing.length) {
    console.log(c.yellow('\n  Сигилы будут сняты с других персонажей:'));
    for (const l of losing) {
      const ch = session.characters.find((x) => x.hash === l.hash);
      console.log(`    ${ch?.name ?? l.hash}: останется ${l.slotIds.length} сигил`);
    }
  }

  console.log(c.dim(`\n  Всего изменений: ${writes.length}. Размер файла не меняется — ` +
    `правятся только значения на своих местах, плюс контрольная сумма.`));
  return plan;
}

/** Pre-flight checks that have nothing to do with the plan itself. */
export function applyPreflight(session) {
  const problems = [];
  const warnings = [];

  const running = isGameRunning();
  if (running === true) {
    problems.push('Granblue Fantasy: Relink сейчас запущена — она перезапишет сейв при выходе. Закрой игру.');
  } else if (running === null) {
    warnings.push('Не удалось проверить, запущена ли игра. Убедись, что она закрыта.');
  }

  const hashOk = verifyActiveHash(session.save);
  if (hashOk === false) {
    warnings.push(`Контрольная сумма сейва (секция ${activeHashIndex(session.save)}) не сходится ещё до правок — ` +
      'файл, возможно, уже редактировали.');
  } else if (hashOk === null) {
    warnings.push('Не удалось проверить контрольную сумму сейва.');
  }

  return { problems, warnings, ok: problems.length === 0 };
}

/**
 * Write the loadout. Caller is responsible for having confirmed with the user.
 * Returns the backup path; the session must be reopened afterwards.
 */
export function applyLoadout(session, { target, chosen, backupDir = null }) {
  const plan = planEquip({ save: session.save, sigils: session.sigils, target, chosen });
  return applyPlan({ save: session.save, plan, savePath: session.savePath, backupDir });
}

export function listBackups(savePath) {
  const dir = path.dirname(savePath);
  const base = path.basename(savePath);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.startsWith(`${base}.bak-`))
    .map((f) => {
      const full = path.join(dir, f);
      const stat = fs.statSync(full);
      return {
        name: f,
        path: full,
        created: backupTimestamp(f) ?? stat.mtime,
        size: stat.size,
      };
    })
    .sort((a, b) => b.created - a.created);
}

export function renderBackups(savePath) {
  const backups = listBackups(savePath);
  console.log(R.heading(`Резервные копии ${path.basename(savePath)}`));
  if (backups.length === 0) {
    console.log(c.dim('  нет ни одной — сейв ещё не менялся этой программой'));
    return backups;
  }
  console.log(R.table([
    [c.dim('#'), c.dim('файл'), c.dim('создан'), c.dim('размер')],
    ...backups.map((b, i) => [
      c.dim(String(i + 1)), b.name, b.created.toLocaleString("ru-RU"), `${(b.size / 1048576).toFixed(1)} МБ`,
    ]),
  ]));
  return backups;
}

/** Put a backup back in place, after backing up the current state too. */
export function restoreBackup(savePath, backupPath) {
  if (!fs.existsSync(backupPath)) throw new ApplyError(`Нет файла ${backupPath}`);
  if (!BACKUP_SUFFIX.test(backupPath)) throw new ApplyError('Это не похоже на резервную копию, созданную программой.');
  const backup = SaveFile.open(backupPath);
  const safety = makeBackup(savePath, null, 'before-restore');
  backup.writeTo(savePath);
  return { restoredFrom: backupPath, previousSavedAs: safety };
}

// ---- levelling sigils up --------------------------------------------------

/**
 * Plan and print how far the player's materials can push a set of sigils.
 * `scope` is either a character (their equipped sigils) or 'all'.
 */
export function renderUpgradePlan(session, { sigils, title }) {
  const plan = planUpgrades({ sigils, save: session.save, gameData: session.ctx.gameData });

  console.log(R.heading(title));
  if (plan.upgrades.length === 0) {
    console.log(c.dim('  Нечего улучшать — все сигилы уже на потолке своей редкости.'));
    return plan;
  }

  const rows = [[c.dim('сигил'), c.dim('было'), c.dim('станет'), c.dim('потолок'), c.dim('не хватает')]];
  for (const u of plan.upgrades) {
    const arrow = u.gained > 0 ? c.green(`→ ${u.to}`) : c.dim('—');
    const blocked = u.atCeiling
      ? c.dim('потолок редкости')
      : (u.blockedBy?.length ? c.yellow(u.blockedBy.join(', ')) : '');
    rows.push([u.sigil.name, String(u.from), arrow, String(u.max), blocked]);
  }
  console.log(R.table(rows, { align: [null, 'right', 'right', 'right'] }));

  if (plan.totalLevels === 0) {
    console.log(c.yellow('\n  Ресурсов не хватает ни на одно улучшение.'));
    return plan;
  }

  console.log(R.heading('Стоимость'));
  console.log(R.table([
    ['Уровней всего', c.green(`+${plan.totalLevels}`)],
    ['Рупии', `${plan.spentRupies.toLocaleString('ru-RU')}  ` +
      c.dim(`(останется ${plan.rupiesAfter.toLocaleString('ru-RU')})`)],
    ['Материалов видов', String(plan.spentItems.length)],
  ]));

  console.log(R.heading('Расход материалов'));
  console.log(R.table([
    [c.dim('материал'), c.dim('нужно'), c.dim('есть'), c.dim('останется')],
    ...plan.spentItems.map((s) => {
      const hash = session.ctx.gameData.items?.[s.key]?.hash;
      const have = plan.inventory.get(hash >>> 0)?.count ?? 0;
      return [s.name, String(s.count), String(have), String(have - s.count)];
    }),
  ], { align: [null, 'right', 'right', 'right'] }));

  return plan;
}

/** Sigils worn by one character, or everything the player owns. */
export function upgradeScope(session, character) {
  if (!character) return { sigils: session.sigils, title: 'Прокачка всех сигил' };
  const worn = session.sigils.filter((s) => s.wornByHash === character.hash);
  return { sigils: worn, title: `Прокачка сигил: ${character.name} (${worn.length} шт.)` };
}

export function applyUpgradePlan(session, plan, { backupDir = null } = {}) {
  return applyUpgrades({
    save: session.save,
    plan,
    gameData: session.ctx.gameData,
    savePath: session.savePath,
    backupDir,
  });
}

export { R, c, ApplyError, planUpgrades };
