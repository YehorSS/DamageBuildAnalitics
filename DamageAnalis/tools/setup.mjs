#!/usr/bin/env node
// Data build: pulls the sigil, trait and character tables straight out of your
// own game install so the numbers always match the version you are playing.
//
// Nothing is written anywhere except this project's .cache/ and data/ folders,
// and the game files are only ever read.
//
// Usually invoked from the main program's menu; also runs standalone:
//   node tools/setup.mjs
//   node tools/setup.mjs --game "D:\SteamGames\steamapps\common\Granblue Fantasy Relink"
//   node tools/setup.mjs --lang en --force

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildGameData, buildSigilRolls } from './build-gamedata.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache');
const GAMEDATA_OUT = path.join(ROOT, 'data', 'gamedata.json');

const TOOLS_RELEASE_API = 'https://api.github.com/repos/Nenkai/GBFRDataTools/releases/latest';
const DOTNET_CHANNEL = (major) =>
  `https://builds.dotnet.microsoft.com/dotnet/release-metadata/${major}.0/releases.json`;

const GAME_SUFFIX = path.join('steamapps', 'common', 'Granblue Fantasy Relink');
export const LANGUAGES = ['bp', 'cs', 'ct', 'en', 'es', 'fr', 'ge', 'it', 'jp', 'ko'];

// ---- small helpers --------------------------------------------------------

function powershell(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function unzip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  powershell(`Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${destDir}' -Force`);
}

async function download(url, destPath) {
  const res = await fetch(url, { headers: { 'User-Agent': 'gbfr-build-analyzer' } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
  return buf;
}

function findExe(dir) {
  if (!fs.existsSync(dir)) return null;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.toLowerCase() === 'gbfrdatatools.exe') return full;
    }
  }
  return null;
}

// ---- locating the game ----------------------------------------------------

/** Best-effort guess at the install directory, or null. */
export function detectGameDir() {
  const roots = [];
  for (const letter of 'CDEFGHIJ') {
    roots.push(
      `${letter}:\\Program Files (x86)\\Steam`, `${letter}:\\Steam`,
      `${letter}:\\SteamGames`, `${letter}:\\SteamLibrary`, `${letter}:\\Games\\Steam`,
    );
  }
  for (const root of roots) {
    const candidate = path.join(root, GAME_SUFFIX);
    if (fs.existsSync(path.join(candidate, 'data.i'))) return candidate;
  }
  return null;
}

function resolveGameDir(explicit) {
  if (explicit) {
    const dir = path.resolve(String(explicit));
    if (!fs.existsSync(path.join(dir, 'data.i'))) throw new Error(`Нет data.i в ${dir}`);
    return dir;
  }
  const found = detectGameDir();
  if (found) return found;
  throw new Error(
    'Не нашёл установленную игру.\n' +
    '  Укажи путь вручную — в меню «Пересобрать данные» или ключом --game'
  );
}

function gameVersion(gameDir) {
  const exe = path.join(gameDir, 'granblue_fantasy_relink.exe');
  if (!fs.existsSync(exe)) return '0.0.0';
  try {
    return powershell(`(Get-Item '${exe}').VersionInfo.ProductVersion`) || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// ---- GBFRDataTools + .NET -------------------------------------------------

async function ensureDataTools(force, log) {
  const dir = path.join(CACHE, 'gbfrdatatools');
  const existing = findExe(dir);
  if (existing && !force) { log(`уже скачан: ${path.relative(ROOT, existing)}`); return existing; }

  log('ищу последний релиз GBFRDataTools…');
  const res = await fetch(TOOLS_RELEASE_API, { headers: { 'User-Agent': 'gbfr-build-analyzer' } });
  if (!res.ok) throw new Error(`GitHub API: ${res.status} ${res.statusText}`);
  const release = await res.json();
  const asset = release.assets.find((a) => /win-x64.*\.zip$/i.test(a.name)) ?? release.assets[0];
  if (!asset) throw new Error('В релизе GBFRDataTools нет подходящего архива.');

  log(`${release.tag_name} — ${asset.name} (${(asset.size / 1048576).toFixed(1)} МБ)`);
  const zip = path.join(CACHE, asset.name);
  await download(asset.browser_download_url, zip);
  unzip(zip, dir);

  const exe = findExe(dir);
  if (!exe) throw new Error('GBFRDataTools.exe не найден в архиве.');
  return exe;
}

/** Run the tool; on a missing-framework error, return the major version it wants. */
function requiredDotnetMajor(exe, env) {
  try {
    execFileSync(exe, ['--version'], { env, encoding: 'utf8', stdio: 'pipe' });
    return null;
  } catch (err) {
    const text = `${err.stdout ?? ''}${err.stderr ?? ''}`;
    const m = text.match(/Microsoft\.NETCore\.App',\s*version\s*'(\d+)\./);
    return m ? Number(m[1]) : null;
  }
}

async function ensureDotnet(exe, log) {
  const localRoot = path.join(CACHE, 'dotnet');
  const envWithLocal = { ...process.env, DOTNET_ROOT: localRoot };

  if (fs.existsSync(path.join(localRoot, 'dotnet.exe'))) {
    if (requiredDotnetMajor(exe, envWithLocal) === null) { log('локальный .NET уже подходит'); return envWithLocal; }
  }

  const major = requiredDotnetMajor(exe, process.env);
  if (major === null) { log('системного .NET достаточно'); return { ...process.env }; }

  log(`инструменту нужен .NET ${major}, ставлю его локально в .cache (система не затрагивается)`);
  const res = await fetch(DOTNET_CHANNEL(major));
  if (!res.ok) throw new Error(`Не удалось получить список релизов .NET ${major}: ${res.status}`);
  const meta = await res.json();
  const file = meta.releases[0].runtime.files.find((f) => f.name === 'dotnet-runtime-win-x64.zip');
  if (!file) throw new Error(`В канале .NET ${major} нет портативной сборки win-x64.`);

  log(`.NET ${meta['latest-runtime']} — скачиваю ${file.name}`);
  const zip = path.join(CACHE, `dotnet-${meta['latest-runtime']}.zip`);
  const buf = await download(file.url, zip);

  if (file.hash) {
    const actual = crypto.createHash('sha512').update(buf).digest('hex');
    if (actual.toLowerCase() !== file.hash.toLowerCase()) {
      throw new Error('Контрольная сумма .NET не совпала — скачивание отменено.');
    }
    log('SHA512 совпал с опубликованным Microsoft');
  }

  unzip(zip, localRoot);
  if (requiredDotnetMajor(exe, envWithLocal) !== null) {
    throw new Error('Локальный .NET установлен, но инструмент всё равно не запускается.');
  }
  return envWithLocal;
}

function runTool(exe, env, toolArgs) {
  return execFileSync(exe, toolArgs, {
    env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// ---- the pipeline ---------------------------------------------------------

/**
 * Build data/gamedata.json from the installed game.
 * `onStep`/`onInfo` let the caller render progress however it likes.
 */
export async function runSetup({
  game = null,
  lang = 'en',
  force = false,
  onStep = (msg) => console.log(`\n▸ ${msg}`),
  onInfo = (msg) => console.log(`  ${msg}`),
} = {}) {
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 22) throw new Error(`Нужен Node 22+, а стоит ${process.versions.node}`);
  if (!LANGUAGES.includes(lang)) throw new Error(`Неизвестный язык «${lang}». Доступны: ${LANGUAGES.join(' ')}`);

  onStep('Ищу игру');
  const gameDir = resolveGameDir(game);
  const version = gameVersion(gameDir);
  onInfo(gameDir);
  onInfo(`версия игры: ${version}`);

  onStep('Инструмент распаковки');
  const exe = await ensureDataTools(force, onInfo);

  onStep('Среда выполнения .NET');
  const env = await ensureDotnet(exe, onInfo);

  const extractDir = path.join(CACHE, 'gamedata');
  const tableDir = path.join(extractDir, 'system', 'table');
  const textDir = path.join(tableDir, 'text', lang);
  const dataI = path.join(gameDir, 'data.i');

  onStep('Извлекаю таблицы игры');
  const tablesReady = fs.existsSync(tableDir) && fs.readdirSync(tableDir).some((f) => f.endsWith('.tbl'));
  if (tablesReady && !force) {
    onInfo('уже извлечены (пересобрать принудительно — --force)');
  } else {
    onInfo('system/table/ … это занимает пару минут');
    runTool(exe, env, ['extract-all', '-i', dataI, '-o', extractDir, '-f', 'system/table/', '--overwrite']);
  }

  onStep(`Извлекаю тексты (${lang})`);
  if (fs.existsSync(textDir) && !force) {
    onInfo('уже извлечены');
  } else {
    runTool(exe, env, ['extract-all', '-i', dataI, '-o', extractDir, '-f', `system/table/text/${lang}/`, '--overwrite']);
  }
  if (!fs.existsSync(textDir)) {
    throw new Error(`Нет текстов для языка «${lang}». Доступны: ${LANGUAGES.join(' ')}`);
  }
  if (lang !== 'en' && (force || !fs.existsSync(path.join(tableDir, 'text', 'en', 'text_uskill.msg')))) {
    runTool(exe, env, ['extract-all', '-i', dataI, '-o', extractDir, '-f', 'system/table/text/en/text_uskill.msg', '--overwrite']);
  }

  onStep('Конвертирую таблицы в SQLite');
  const dbPath = path.join(extractDir, 'tables.db');
  if (fs.existsSync(dbPath) && !force) {
    onInfo('база уже собрана');
  } else {
    runTool(exe, env, ['tbl-to-sqlite', '-i', tableDir, '-o', dbPath, '-v', version]);
  }

  onStep('Собираю data/gamedata.json');
  const data = buildGameData({ dbPath, textDir, gameVersion: version });
  const rolls = buildSigilRolls({ dbPath, gameVersion: version });
  fs.mkdirSync(path.dirname(GAMEDATA_OUT), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(GAMEDATA_OUT), 'sigil-rolls.json'), JSON.stringify(rolls) + '\n');
  fs.writeFileSync(GAMEDATA_OUT, JSON.stringify(data));
  onInfo(`${path.relative(ROOT, GAMEDATA_OUT)} — ${(fs.statSync(GAMEDATA_OUT).size / 1048576).toFixed(1)} МБ`);
  onInfo(`сигилы: ${data.counts.sigils} · трейты: ${data.counts.skills} · ` +
         `персонажи: ${data.counts.characters} · оружие: ${data.counts.weapons}`);

  return { gameDir, version, counts: data.counts, cacheDir: CACHE };
}

// ---- standalone entry -----------------------------------------------------

if (process.argv[1] && process.argv[1].endsWith('setup.mjs')) {
  const flags = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { flags[key] = next; i++; } else flags[key] = true;
  }
  console.log('\u001b[1mGBFR Build Analyzer — сборка данных игры\u001b[0m');
  runSetup({ game: flags.game === true ? null : flags.game, lang: String(flags.lang ?? 'en'), force: !!flags.force })
    .then(() => {
      console.log('\n\u001b[32mГотово.\u001b[0m Папку .cache/ можно удалить — она нужна только для пересборки.');
      console.log('Дальше:  node gbfr.mjs');
    })
    .catch((err) => {
      console.error(`\n\u001b[31mОшибка: ${err.message}\u001b[0m`);
      if (process.env.DEBUG) console.error(err.stack);
      process.exit(1);
    });
}
