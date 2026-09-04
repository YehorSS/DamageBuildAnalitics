// The interactive terminal: one program, one prompt, everything reachable.

import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import {
  openSession, pickDefaultSave, renderScan, renderSigils, renderRoles,
  renderDoctor, renderBuild, renderSaves, renderApplyPlan, applyPreflight,
  applyLoadout, renderBackups, restoreBackup, renderUpgradePlan, upgradeScope,
  applyUpgradePlan, R, c,
} from './commands.mjs';
import { MissingGameDataError } from './context.mjs';
import { runSetup, detectGameDir, LANGUAGES } from '../tools/setup.mjs';

// Created only when the menu actually starts. Building it at import time would
// attach a stdin reader and keep one-shot commands from ever exiting.
let rl = null;
let closed = false;
let closedSignal = null;

const CLOSED = Symbol('input-closed');

/**
 * Returns null when input has ended (Ctrl+D, closed pipe) so callers can quit.
 * readline's question() never settles once the stream closes, so it is raced
 * against the close event - otherwise the process just hangs.
 */
const ask = async (question, fallback = '') => {
  if (closed) return null;
  const answer = await Promise.race([
    rl.question(question).catch(() => CLOSED),
    closedSignal,
  ]);
  if (answer === CLOSED || answer === undefined) { closed = true; return null; }
  const text = String(answer).trim();
  return text === '' ? fallback : text;
};

const pause = () => ask(c.dim('\n  Enter — назад в меню '));

/** Yes/no prompt that treats end-of-input as the default. */
const confirm = async (question, defaultYes = false) => {
  const hint = defaultYes ? '[Y/n]' : '[y/N]';
  const answer = await ask(`${question} ${hint}: `);
  if (answer === null) return defaultYes;
  const first = answer.toLowerCase()[0];
  if (first === 'y' || first === 'д') return true;
  if (first === 'n' || first === 'н') return false;
  return defaultYes;
};

function banner(session) {
  const line = '─'.repeat(52);
  console.log(`\n${c.blue(line)}`);
  console.log(` ${c.bold('GBFR Build Analyzer')}`);
  if (session) {
    const save = session.savePath.split(/[\\/]/).pop();
    const equipped = session.sigils.filter((s) => s.equipped).length;
    console.log(c.dim(` ${save} · ${session.sigils.length} сигил (${equipped} надето) · ` +
      `данные игры ${session.ctx.gameData.gameVersion}`));
  } else {
    console.log(c.dim(' данные игры ещё не собраны'));
  }
  console.log(c.blue(line));
}

const MENU = [
  ['1', 'Обзор сейва'],
  ['2', 'Подобрать билд  (и применить его)'],
  ['3', 'Прокачать сигилы до максимума из своих ресурсов'],
  ['4', 'Сигилы'],
  ['5', 'Роли и допущения'],
  ['6', 'Диагностика модели'],
  ['7', 'Выбрать другой сейв'],
  ['8', 'Резервные копии и откат'],
  ['9', 'Пересобрать данные игры'],
  ['0', 'Выход'],
];

function showMenu() {
  console.log();
  for (const [key, label] of MENU) console.log(`  ${c.bold(key)}  ${label}`);
}

/** Numbered picker laid out in columns. Returns the chosen item or null. */
async function pick(title, items, render, { columns = 2 } = {}) {
  console.log(R.heading(title));
  const labels = items.map((item, i) => `${c.dim(String(i + 1).padStart(3))}  ${render(item)}`);
  const rows = Math.ceil(labels.length / columns);
  const widths = [];
  for (let col = 0; col < columns; col++) {
    let w = 0;
    for (let r = 0; r < rows; r++) {
      const idx = col * rows + r;
      if (idx < labels.length) w = Math.max(w, stripLen(labels[idx]));
    }
    widths.push(w);
  }
  for (let r = 0; r < rows; r++) {
    let line = '';
    for (let col = 0; col < columns; col++) {
      const idx = col * rows + r;
      if (idx >= labels.length) continue;
      line += labels[idx] + ' '.repeat(Math.max(2, widths[col] - stripLen(labels[idx]) + 3));
    }
    console.log('  ' + line.trimEnd());
  }
  const answer = await ask(`\n  номер (Enter — отмена): `);
  if (!answer) return null;
  const index = Number(answer);
  if (!Number.isInteger(index) || index < 1 || index > items.length) {
    console.log(c.red('  Нет такого номера.'));
    return null;
  }
  return items[index - 1];
}

const stripLen = (s) => String(s).replace(/\u001b\[[0-9;]*m/g, '').length;

// ---- actions --------------------------------------------------------------

async function actionBuild(session) {
  const character = await pick(
    'Кому подбираем',
    session.playableCharacters,
    (ch) => {
      const worn = session.sigils.filter((s) => s.wornByHash === ch.hash).length;
      return `${ch.name} ${c.dim(`ур.${ch.level}`)}${worn ? c.dim(` · ${worn} сиг.`) : ''}`;
    },
    { columns: 3 },
  );
  if (!character) return session;

  let exclusive = true;
  let detail = false;
  let roleKey = null;
  let outcome = null;

  for (;;) {
    if (!roleKey) {
      const chosen = await pick(
        `Роль для «${character.name}»`,
        Object.entries(session.ctx.config.roles),
        ([key, role]) => `${role.label} ${c.dim(key)}`,
        { columns: 2 },
      );
      if (!chosen) return session;
      roleKey = chosen[0];
    }

    console.log();
    outcome = renderBuild(session, { character, roleKey, detail, exclusive });

    console.log();
    console.log(`  ${c.bold('1')}  другая роль для «${character.name}»`);
    console.log(`  ${c.bold('2')}  ${detail ? 'скрыть' : 'показать'} разбор по трейтам`);
    console.log(`  ${c.bold('3')}  ${exclusive ? 'разрешить' : 'запретить'} сигилы с других персонажей`);
    console.log(`  ${c.bold('4')}  другой персонаж`);
    console.log(`  ${c.green(c.bold('5'))}  ${c.bold('применить этот набор к сейву')}`);
    console.log(`  ${c.bold('6')}  прокачать сигилы этого персонажа`);
    console.log(`  ${c.bold('0')}  назад в меню`);

    switch (await ask('\n  > ', '0')) {
      case '1': roleKey = null; break;
      case '2': detail = !detail; break;
      case '3': exclusive = !exclusive; break;
      case '4': return actionBuild(session);
      case '5': {
        const next = await actionApply(session, character, outcome.result.sigils);
        if (next !== session) return next; // save changed - reopen everything
        break;
      }
      case '6': {
        const next = await actionUpgrade(session, character);
        if (next !== session) return next;
        break;
      }
      default: return session;
    }
  }
}

/** Confirm and write a loadout. Returns a fresh session when the save changed. */
async function actionApply(session, character, chosen) {
  console.log();
  let plan;
  try {
    plan = renderApplyPlan(session, { target: character, chosen });
  } catch (err) {
    console.log(c.red(`\n  Применить не получится: ${err.message}`));
    await pause();
    return session;
  }

  const { problems, warnings, ok } = applyPreflight(session);
  for (const w of warnings) console.log(c.yellow(`\n  ! ${w}`));
  if (!ok) {
    for (const p of problems) console.log(c.red(`\n  ✗ ${p}`));
    await pause();
    return session;
  }

  console.log(c.dim(`\n  Перед записью будет создана резервная копия рядом с сейвом.`));
  const answer = await ask(`\n  Записать изменения в ${session.savePath.split(/[\\/]/).pop()}? ` +
    `Напиши ${c.bold('да')} для подтверждения: `);
  if (String(answer ?? '').toLowerCase() !== 'да') {
    console.log(c.dim('  Отменено, сейв не тронут.'));
    await pause();
    return session;
  }

  try {
    const result = applyLoadout(session, { target: character, chosen });
    console.log(c.green('\n  Записано и проверено.'));
    console.log(`  Резервная копия: ${c.dim(result.backupPath.split(/[\\/]/).pop())}`);
    console.log(c.dim(`  Обновлена контрольная сумма секции ${result.hashIndex}.`));
    console.log(c.dim('  Откатить можно в меню «Резервные копии».'));
    await pause();
    return openSession(session.savePath);
  } catch (err) {
    console.log(c.red(`\n  Запись не удалась: ${err.message}`));
    await pause();
    return openSession(session.savePath);
  }
}

/** Plan (and optionally write) sigil levelling. */
async function actionUpgrade(session, preselected = null) {
  let character = preselected;
  if (!character) {
    console.log(R.heading('Что прокачиваем'));
    console.log(`  ${c.bold('1')}  сигилы одного персонажа`);
    console.log(`  ${c.bold('2')}  вообще все сигилы в инвентаре`);
    console.log(`  ${c.bold('0')}  назад`);
    const what = await ask('\n  > ', '0');
    if (what === '0' || what === null) return session;
    if (what === '1') {
      character = await pick(
        'Чьи сигилы',
        session.playableCharacters.filter((ch) => session.sigils.some((s) => s.wornByHash === ch.hash)),
        (ch) => {
          const worn = session.sigils.filter((s) => s.wornByHash === ch.hash).length;
          return `${ch.name} ${c.dim(`${worn} сиг.`)}`;
        },
        { columns: 3 },
      );
      if (!character) return session;
    }
  }

  const scope = upgradeScope(session, character);
  console.log();
  const plan = renderUpgradePlan(session, scope);

  if (plan.totalLevels === 0) { await pause(); return session; }

  console.log();
  console.log(`  ${c.green(c.bold('1'))}  ${c.bold('применить прокачку к сейву')}`);
  console.log(`  ${c.bold('0')}  назад в меню`);
  if (await ask('\n  > ', '0') !== '1') return session;

  const { problems, warnings, ok } = applyPreflight(session);
  for (const w of warnings) console.log(c.yellow(`\n  ! ${w}`));
  if (!ok) {
    for (const p of problems) console.log(c.red(`\n  ✗ ${p}`));
    await pause();
    return session;
  }

  console.log(c.yellow(`\n  Будет списано ${plan.spentRupies.toLocaleString('ru-RU')} рупий ` +
    `и ${plan.spentItems.length} видов материалов. Это необратимо, кроме отката к копии.`));
  const answer = await ask(`\n  Записать? Напиши ${c.bold('да')} для подтверждения: `);
  if (String(answer ?? '').toLowerCase() !== 'да') {
    console.log(c.dim('  Отменено, сейв не тронут.'));
    await pause();
    return session;
  }

  try {
    const result = applyUpgradePlan(session, plan);
    console.log(c.green(`\n  Записано и проверено: +${result.levels} уровней.`));
    console.log(`  Резервная копия: ${c.dim(result.backupPath.split(/[\\/]/).pop())}`);
    await pause();
    return openSession(session.savePath);
  } catch (err) {
    console.log(c.red(`\n  Запись не удалась: ${err.message}`));
    await pause();
    return openSession(session.savePath);
  }
}

async function actionBackups(session) {
  const backups = renderBackups(session.savePath);
  if (backups.length === 0) return session;

  const chosen = await pick(
    'Откатить сейв к копии',
    backups,
    (b) => `${b.name} ${c.dim(b.created.toLocaleString("ru-RU"))}`,
    { columns: 1 },
  );
  if (!chosen) return session;

  if (!(await confirm(`\n  Заменить текущий сейв копией от ${chosen.created.toLocaleString("ru-RU")}?`))) {
    console.log(c.dim('  Отменено.'));
    return session;
  }
  const { previousSavedAs } = restoreBackup(session.savePath, chosen.path);
  console.log(c.green('\n  Сейв восстановлен.'));
  console.log(c.dim(`  Состояние до отката сохранено как ${previousSavedAs.split(/[\\/]/).pop()}`));
  return openSession(session.savePath);
}

async function actionSigils(session) {
  const filter = await ask('  Фильтр по имени сигила или трейта (Enter — все): ');
  const onlyFree = await confirm('  Только свободные?');
  console.log();
  renderSigils(session, { filter: filter ?? '', free: onlyFree, limit: 200 });
}

async function actionSwitchSave(session) {
  const saves = renderSaves(session?.savePath);
  if (saves.length === 0) return session;
  const chosen = await pick('Открыть сейв', saves, (s) => `${s.name} ${c.dim(s.mtime.toLocaleString('ru-RU'))}`, { columns: 1 });
  if (!chosen) return session;
  const next = openSession(chosen.path);
  console.log(c.green(`\n  Открыт ${chosen.name}`));
  return next;
}

async function actionSetup(session) {
  console.log(R.heading('Пересборка данных игры'));
  const detected = detectGameDir();
  console.log(detected
    ? `  Найдена установка: ${detected}`
    : c.yellow('  Установка игры не найдена автоматически.'));

  const game = await ask(`  Путь к игре (Enter — ${detected ? 'использовать найденную' : 'отмена'}): `);
  if (!game && !detected) { console.log(c.dim('  Отменено.')); return session; }

  const lang = (await ask(`  Язык текстов [${LANGUAGES.join(' ')}] (Enter — en): `, 'en')) ?? 'en';
  const force = await confirm('  Переизвлечь всё заново? Дольше, но чинит битый кэш');

  console.log();
  try {
    await runSetup({
      game: game || null,
      lang,
      force,
      onStep: (msg) => console.log(`\n  ${c.bold('▸ ' + msg)}`),
      onInfo: (msg) => console.log(`    ${c.dim(msg)}`),
    });
    console.log(c.green('\n  Готово. Данные пересобраны.'));
    return openSession(session?.savePath ?? pickDefaultSave());
  } catch (err) {
    console.log(c.red(`\n  Не получилось: ${err.message}`));
    return session;
  }
}

/** Offer to build the game data when it is missing entirely. */
async function bootstrap(savePath) {
  try {
    return openSession(savePath ?? pickDefaultSave());
  } catch (err) {
    if (!(err instanceof MissingGameDataError)) throw err;
    banner(null);
    console.log(c.yellow('\n  Данные игры ещё не собраны — без них подбор невозможен.'));
    console.log(c.dim('  Нужно один раз извлечь таблицы из установленной игры (пара минут).'));
    if (!(await confirm('\n  Собрать сейчас?', true))) return null;
    return actionSetup(null);
  }
}

// ---- loop -----------------------------------------------------------------

export async function runInteractive(savePath = null) {
  rl = readline.createInterface({ input: stdin, output: stdout });
  closedSignal = new Promise((resolve) => rl.once('close', () => { closed = true; resolve(CLOSED); }));

  let session;
  try {
    session = await bootstrap(savePath);
  } catch (err) {
    console.error(c.red(`Ошибка: ${err.message}`));
    rl.close();
    return 1;
  }

  for (;;) {
    banner(session);
    showMenu();
    const choice = await ask('\n  > ');

    if (choice === null || choice === '0' || choice.toLowerCase() === 'q') break;

    if (!session && !['9', '7'].includes(choice)) {
      console.log(c.yellow('\n  Сначала собери данные игры — пункт 9.'));
      continue;
    }

    try {
      switch (choice) {
        case '1': renderScan(session); await pause(); break;
        case '2': session = await actionBuild(session); break;
        case '3': session = await actionUpgrade(session); break;
        case '4': await actionSigils(session); await pause(); break;
        case '5': renderRoles(session.ctx); await pause(); break;
        case '6': renderDoctor(session.ctx); await pause(); break;
        case '7': session = await actionSwitchSave(session); break;
        case '8': session = await actionBackups(session); await pause(); break;
        case '9': session = await actionSetup(session); break;
        case '': break;
        default: console.log(c.dim('  Не понял. Введи номер пункта.'));
      }
    } catch (err) {
      console.log(c.red(`\n  Ошибка: ${err.message}`));
      if (process.env.DEBUG) console.log(err.stack);
      await pause();
    }
  }

  rl.close();
  console.log(c.dim('\nПока.\n'));
  return 0;
}
