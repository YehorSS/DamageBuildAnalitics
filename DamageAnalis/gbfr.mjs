#!/usr/bin/env node
// Granblue Fantasy: Relink build analyzer.
//
//   node gbfr.mjs                     interactive menu - everything from here
//   node gbfr.mjs build Eugen --role dps
//
// Read-only unless --apply is given. Writes always take a backup first, verify
// the result, and roll themselves back if anything does not match.

import fs from 'node:fs';
import path from 'node:path';
import {
  openSession, pickDefaultSave, renderScan, renderSigils, renderRoles,
  renderDoctor, renderBuild, renderSaves, renderApplyPlan, applyPreflight,
  applyLoadout, renderBackups, listBackups, restoreBackup,
  renderUpgradePlan, upgradeScope, applyUpgradePlan, c,
} from './src/commands.mjs';
import { resolveCharacter, MissingGameDataError } from './src/context.mjs';
import { runInteractive } from './src/interactive.mjs';
import { runSetup } from './tools/setup.mjs';

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [key, inline] = a.slice(2).split('=');
      const next = argv[i + 1];
      if (inline !== undefined) args.flags[key] = inline;
      else if (next && !next.startsWith('--')) { args.flags[key] = next; i++; }
      else args.flags[key] = true;
    } else args._.push(a);
  }
  return args;
}

function savePathFrom(flags) {
  if (!flags.save || flags.save === true) return pickDefaultSave();
  const p = path.resolve(String(flags.save));
  if (!fs.existsSync(p)) throw new Error(`Файл сейва не найден: ${p}`);
  return p;
}

const session = (flags) => openSession(savePathFrom(flags));

function usage() {
  console.log(`
${c.bold('GBFR Build Analyzer')} — подбор сигил по сейву Granblue Fantasy: Relink

  ${c.bold('node gbfr.mjs')}          запустить интерактивное меню (всё делается оттуда)

${c.bold('Или сразу командой')}
  ui                         открыть графический интерфейс
  scan                       обзор сейва: персонажи, сигилы, пати
  build <персонаж>           подобрать набор сигил
  sigils [фильтр]            список сигил
  roles                      роли, веса и допущения
  saves                      найденные файлы сейвов
  doctor                     насколько полно оцифрованы эффекты
  setup                      пересобрать данные из установленной игры
  upgrade <персонаж>|--all   прокачать сигилы из своих материалов
  backups                    резервные копии сейва
  restore                    откатить сейв к копии (--yes для подтверждения)

${c.bold('Ключи build')}
  --role <dps|tank|healer|support|balanced>   роль (по умолчанию dps)
  --apply                    записать набор в сейв (с бэкапом и проверкой)
  --detail                   разбор по трейтам
  --shared                   разрешить сигилы, надетые на других
  --slots <n>                число слотов (по умолчанию 12)
  --restarts <n>             перезапуски оптимизатора
  --force                    применить, несмотря на предупреждения

${c.bold('Ключи upgrade')}
  --apply                    записать прокачку в сейв
  --all                      все сигилы, а не только надетые

${c.bold('Ключи setup')}
  --game <путь>              путь к установленной игре
  --lang <код>               язык текстов (по умолчанию en)
  --force                    переизвлечь всё заново

${c.bold('Общие ключи')}
  --save <путь>              конкретный файл сейва
  --free                     (для sigils) только свободные

${c.dim('Без --apply программа только читает сейв. Запись всегда делает резервную')}
${c.dim('копию, проверяет результат и откатывается сама, если проверка не прошла.')}
`);
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] ?? ((args.flags.help || args.flags.h) ? 'help' : undefined);

try {
  switch (command) {
    case 'ui': {
      const { runUi } = await import('./src/ui-server.mjs');
      await runUi({
        savePath: typeof args.flags.save === 'string' ? path.resolve(args.flags.save) : null,
        openBrowser: !args.flags['no-open'],
      });
      break;
    }

    case undefined:
      process.exitCode = await runInteractive(
        args.flags.save && args.flags.save !== true ? savePathFrom(args.flags) : null,
      );
      break;

    case 'scan':
      renderScan(session(args.flags));
      break;

    case 'sigils':
      renderSigils(session(args.flags), {
        filter: args._[1] ?? '',
        free: !!args.flags.free,
        limit: Number(args.flags.limit ?? 40),
      });
      break;

    case 'roles':
      renderRoles(session(args.flags).ctx);
      break;

    case 'doctor':
      renderDoctor(session(args.flags).ctx);
      break;

    case 'saves':
      renderSaves();
      break;

    case 'setup':
      console.log(c.bold('GBFR Build Analyzer — сборка данных игры'));
      await runSetup({
        game: args.flags.game === true ? null : args.flags.game,
        lang: String(args.flags.lang ?? 'en'),
        force: !!args.flags.force,
      });
      console.log(c.green('\nГотово.') + ' Папку .cache/ можно удалить — она нужна только для пересборки.');
      break;

    case 'build': {
      const s = session(args.flags);
      const query = args._[1];
      if (!query) throw new Error('Укажи персонажа:  node gbfr.mjs build <персонаж> --role dps');
      const character = resolveCharacter(s.characters, query);
      if (!character) {
        throw new Error(`Персонаж «${query}» не найден.\nДоступны: ` +
          s.playableCharacters.map((ch) => ch.name).join(', '));
      }
      const outcome = renderBuild(s, {
        character,
        roleKey: String(args.flags.role ?? 'dps').toLowerCase(),
        detail: !!args.flags.detail,
        exclusive: !args.flags.shared,
        slots: args.flags.slots ?? null,
        restarts: args.flags.restarts ?? null,
      });

      if (args.flags.apply) {
        console.log();
        renderApplyPlan(s, { target: character, chosen: outcome.result.sigils });

        const { problems, warnings, ok } = applyPreflight(s);
        for (const w of warnings) console.log(c.yellow(`\n! ${w}`));
        if (!ok && !args.flags.force) {
          for (const p of problems) console.error(c.red(`\n✗ ${p}`));
          console.error(c.dim('\nПроигнорировать проверки:  --force  (не рекомендую)'));
          process.exitCode = 1;
          break;
        }
        const result = applyLoadout(s, { target: character, chosen: outcome.result.sigils });
        console.log(c.green('\nЗаписано и проверено.'));
        console.log(`Резервная копия: ${result.backupPath}`);
        console.log(c.dim(`Откат:  node gbfr.mjs restore`));
      } else {
        console.log(c.dim('Сейв не изменялся.'));
        if (!args.flags.detail) console.log(c.dim('Разбор по трейтам:  --detail'));
        console.log(c.dim('Применить к сейву:  --apply'));
      }
      break;
    }

    case 'restore': {
      const savePath = savePathFrom(args.flags);
      const backups = renderBackups(savePath);
      if (backups.length === 0) break;
      const which = args.flags.backup
        ? backups.find((b) => b.name === args.flags.backup || b.path === args.flags.backup)
        : backups[0];
      if (!which) throw new Error(`Копия «${args.flags.backup}» не найдена.`);
      if (!args.flags.yes) {
        console.log(c.yellow(`\nБудет восстановлена: ${which.name}`));
        console.log(c.dim('Подтвердить:  node gbfr.mjs restore --yes'));
        break;
      }
      const { previousSavedAs } = restoreBackup(savePath, which.path);
      console.log(c.green(`\nСейв восстановлен из ${which.name}`));
      console.log(c.dim(`Состояние до отката сохранено как ${previousSavedAs}`));
      break;
    }

    case 'backups':
      renderBackups(savePathFrom(args.flags));
      break;

    case 'upgrade': {
      const s = session(args.flags);
      let character = null;
      if (args._[1]) {
        character = resolveCharacter(s.characters, args._[1]);
        if (!character) {
          throw new Error(`Персонаж «${args._[1]}» не найден.\nДоступны: ` +
            s.playableCharacters.map((ch) => ch.name).join(', '));
        }
      } else if (!args.flags.all) {
        throw new Error('Укажи персонажа или --all:\n  node gbfr.mjs upgrade Percival\n  node gbfr.mjs upgrade --all');
      }

      const plan = renderUpgradePlan(s, upgradeScope(s, character));
      if (plan.totalLevels === 0) break;

      if (args.flags.apply) {
        const { problems, warnings, ok } = applyPreflight(s);
        for (const w of warnings) console.log(c.yellow(`\n! ${w}`));
        if (!ok && !args.flags.force) {
          for (const p of problems) console.error(c.red(`\n✗ ${p}`));
          process.exitCode = 1;
          break;
        }
        const result = applyUpgradePlan(s, plan);
        console.log(c.green(`\nЗаписано и проверено: +${result.levels} уровней.`));
        console.log(`Резервная копия: ${result.backupPath}`);
      } else {
        console.log(c.dim('\nСейв не изменялся.'));
        console.log(c.dim('Применить:  --apply'));
      }
      break;
    }

    case 'help':
    case '--help':
      usage();
      break;

    default:
      console.error(c.red(`Неизвестная команда: ${command}`));
      usage();
      process.exitCode = 2;
  }
} catch (err) {
  if (err instanceof MissingGameDataError) console.error(c.yellow(err.message));
  else console.error(c.red(`Ошибка: ${err.message}`));
  if (process.env.DEBUG) console.error(err.stack);
  process.exitCode = 1;
}
