import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import {
  openSession, listSaves, calculateBuild, applyPreflight, applyLoadout,
  listBackups, restoreBackup, upgradeScope, planUpgrades, applyUpgradePlan, R,
} from './commands.mjs';
import { planEquip, isGameRunning, LOADOUT_FIELD } from './apply.mjs';
import { CONFIG_PATH, GAMEDATA_PATH, ROOT, loadContext } from './context.mjs';
import { defaultSaveDir } from './save.mjs';
import { detectGameDir, LANGUAGES } from '../tools/setup.mjs';
import { catalogCandidates } from './catalog-build.mjs';
import { planCatalogGrant, applyCatalogGrant, planCatalogBatch, applyCatalogBatch } from './catalog-grant.mjs';
import { evaluateLoadout } from './model.mjs';
import { buildObjective, damageBase } from './damage-profile.mjs';
import { chooseAbilities } from './abilities.mjs';
import { partyRoster, rankParties } from './party.mjs';

const execFileAsync = promisify(execFile);
const host = '127.0.0.1';
const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
]);
const hash = (buffer) => createHash('sha256').update(buffer).digest('hex');
const fileHash = (file) => hash(fs.readFileSync(file));
const rollsPath = path.join(ROOT, 'data', 'sigil-rolls.json');
const readPartyRoster = () => partyRoster(JSON.parse(fs.readFileSync(GAMEDATA_PATH, 'utf8')));

function sigilInfo(sigil) {
  return {
    name: sigil.name,
    level: sigil.level,
    equipped: sigil.equipped,
    wornBy: sigil.wornBy?.name,
    grant: !!sigil.grant,
    traits: sigil.traitNames.map(({ name, level }) => ({ name, level })),
  };
}

function describeSession(session) {
  const { ctx, save, savePath, sigils, playableCharacters } = session;
  const party = save.party();
  return {
    path: savePath,
    name: path.basename(savePath),
    version: ctx.gameData.gameVersion,
    rupies: Number(save.rupies()),
    weapons: save.weapons().length,
    party: party.map((id) => ctx.characterByHash.get(id)?.name ?? id.toString(16)),
    partyKeys: party.map((id) => playableCharacters.find((hero) => hero.hash === id)?.key).filter(Boolean),
    characters: playableCharacters.map(({ key, name, hash, level, base, abilities }) => ({
      key, name, level, base, abilities,
      equipped: sigils.filter((sigil) => sigil.wornByHash === hash).length,
    })),
    roles: Object.entries(ctx.config.roles).map(([key, role]) => ({ key, label: role.label })),
    slots: ctx.config.optimizer.sigilSlots,
    sigils: sigils.map(sigilInfo),
  };
}

function getCharacter(session, key) {
  const character = session.playableCharacters.find((entry) => entry.key === key);
  if (!character) throw new Error('Выбери персонажа из списка.');
  return character;
}

function boundedInteger(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(label + ' должно быть целым числом от ' + min + ' до ' + max + '.');
  }
  return value;
}

function readDamageScenario(options) {
  if (options == null) return {};
  if (typeof options !== 'object' || Array.isArray(options)) throw new Error('Неверные параметры урона.');
  const { attack, capBonus, crit } = options;
  return {
    attack: attack == null ? undefined : boundedInteger(attack, 1, 1_000_000, 'ATK без сигилов'),
    capBonus: capBonus == null ? undefined : boundedInteger(capBonus, 0, 10_000, 'Бонус капа'),
    crit: crit == null ? undefined : boundedInteger(crit, 0, 100, 'Шанс крита'),
  };
}

async function pickSave() {
  if (process.platform !== 'win32') throw new Error('Введи полный путь к файлу сейва.');
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dialog = New-Object Windows.Forms.OpenFileDialog',
    "$dialog.Title = 'Granblue Fantasy: Relink'",
    "$dialog.Filter = 'Relink save (*.dat)|*.dat'",
    "$folder = Join-Path $env:LOCALAPPDATA 'GBFR\\Saved\\SaveGames'",
    'if (Test-Path -LiteralPath $folder) { $dialog.InitialDirectory = $folder }',
    'if ($dialog.ShowDialog() -eq [Windows.Forms.DialogResult]::OK) { $dialog.FileName }',
    '$dialog.Dispose()',
  ].join('\n');
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
  ], { windowsHide: true });
  return stdout.trim();
}

function getDiagnostics() {
  const { effects, config } = loadContext();
  const coverage = { full: 0, partial: 0, none: 0 };
  const issues = [];
  for (const entry of effects.values()) {
    if (!entry.template) continue;
    const status = !entry.effects.length ? 'none' : entry.unparsed.length ? 'partial' : 'full';
    coverage[status]++;
    if (status !== 'full') {
      issues.push({ status, name: entry.name, key: entry.key, text: entry.template.split('\n')[0] });
    }
  }
  return {
    coverage, issues, roles: config.roles, assumptions: config.assumptions,
    uptimes: Object.entries(config.uptimes).filter(([key]) => !key.startsWith('_'))
      .map(([key, value]) => [effects.get(key)?.name ?? key, value]),
  };
}

function createActions(initialPath) {
  const plans = new Map();
  let setup = { running: false, output: '' };
  let catalogJob;

  function validateCatalogSnapshot(job) {
    if (fileHash(job.session.savePath) !== hash(job.session.save.buf) || fileHash(rollsPath) !== job.rollsHash ||
        fileHash(GAMEDATA_PATH) !== job.gameHash || fileHash(CONFIG_PATH) !== job.configHash) {
      throw new Error('Сейв или данные изменились. Запусти поиск заново.');
    }
  }

  function catalogPreview(job, individual = true) {
    const { session, character, roleLabel, weights, result, capGoal, fatebreaker, modelCtx, base } = job;
    const currentSigils = session.sigils.filter((sigil) => sigil.wornByHash === character.hash);
    const changes = R.changePlan(currentSigils, result.sigils);
    const current = evaluateLoadout(currentSigils, modelCtx, base, weights);
    const proposed = evaluateLoadout(result.sigils, modelCtx, base, weights);
    let id = null;
    let issue = '';
    if (individual && result.sigils.length && (changes.add.length || changes.remove.length)) {
      try {
        validateCatalogSnapshot(job);
        planCatalogGrant(session, character, result.sigils);
        id = remember(session, 'catalog', { character, chosen: result.sigils, rollsHash: job.rollsHash });
      } catch (error) {
        issue = error.message;
      }
    }
    return {
      id, issue, current, proposed, hero: character.name, poolSize: job.catalogSize,
      elapsed: (((job.finished ?? Date.now()) - job.started) / 1000).toFixed(1),
      evaluations: result.evaluations, chosen: result.sigils.map(sigilInfo),
      add: changes.add.map(sigilInfo), remove: changes.remove.map(sigilInfo),
      catalog: true, complete: result.complete, engine: result.engine, capGoal, roleLabel, fatebreaker, abilities: job.abilities,
    };
  }

  function remember(session, action, payload) {
    const now = Date.now();
    for (const [id, plan] of plans) {
      if (now > plan.expires) plans.delete(id);
    }
    if (plans.size >= 32) plans.delete(plans.keys().next().value);
    const id = randomUUID();
    plans.set(id, {
      action, payload, path: session.savePath, saveHash: hash(session.save.buf),
      gameHash: fileHash(GAMEDATA_PATH), configHash: fileHash(CONFIG_PATH),
      expires: now + 30 * 60 * 1000,
    });
    return id;
  }

  function readSession(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.dat$/i.test(file)) {
      throw new Error('Укажи полный путь к сейву с расширением .dat.');
    }
    const resolved = fs.realpathSync(file);
    if (!fs.statSync(resolved).isFile()) throw new Error('Выбери файл сейва.');
    if (!fs.existsSync(GAMEDATA_PATH)) throw new Error('Сначала собери данные на вкладке «Данные игры».');
    return openSession(resolved);
  }

  function readCatalog(file) {
    if (setup.running) throw new Error('Дождись окончания сборки данных игры.');
    const session = readSession(file);
    if (!fs.existsSync(rollsPath)) throw new Error('Пересобери данные игры, чтобы загрузить варианты сигил.');
    const raw = fs.readFileSync(rollsPath);
    const rolls = JSON.parse(raw);
    if (rolls.gameVersion !== session.ctx.gameData.gameVersion) {
      throw new Error('Каталог сигил и данные игры от разных версий. Пересобери данные.');
    }
    return { session, rolls, rollsHash: hash(raw), gameHash: fileHash(GAMEDATA_PATH), configHash: fileHash(CONFIG_PATH) };
  }

  function catalogOptions(session, { key, roleKey, slots, fatebreaker, damageScenario, capPriority, confirmedAbilities }) {
    const character = getCharacter(session, key);
    const { role, capGoal, weights } = buildObjective(session.ctx.config, roleKey, capPriority, { allowCapOnly: true });
    const modelCtx = { ...session.modelCtx };
    const fatebreakerKey = session.ctx.skillByHash.get(0xD029FE08);
    if (fatebreakerKey) {
      modelCtx.config = {
        ...modelCtx.config,
        uptimes: { ...modelCtx.config.uptimes, [fatebreakerKey]: fatebreaker === true ? 1 : 0 },
      };
    }
    const maxSlots = Math.min(12, session.save.capacity(LOADOUT_FIELD, character.unit) - 1);
    if (maxSlots < 1) throw new Error('В сейве нет слотов экипировки для ' + character.name + '.');
    const slotCount = slots == null ? Math.min(maxSlots, session.ctx.config.optimizer.sigilSlots)
      : boundedInteger(slots, 1, maxSlots, 'Число слотов');
    const abilities = chooseAbilities(character.abilities, weights, confirmedAbilities);
    return {
      character, capGoal, roleLabel: role?.label, fatebreaker: fatebreaker === true, slots: slotCount, modelCtx,
      base: { ...damageBase(character, readDamageScenario(damageScenario)), abilityProfile: abilities.profile },
      weights, abilities,
    };
  }

  function runCatalog(job, reserved, onProgress = () => {}) {
    const { character, weights, slots, stop, modelCtx, base } = job;
    const { groups, catalogSize } = catalogCandidates(job.session, character, job.rolls, slots, reserved);
    Object.assign(job, { catalogSize, started: Date.now(), progress: { evaluations: 0, count: 0 } });
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./catalog-worker.mjs', import.meta.url), {
        workerData: { groups, ctx: modelCtx, base, weights, slots, stop }, execArgv: [],
      });
      worker.on('message', (message) => {
        if (message.result) {
          Object.assign(job, { result: message.result, finished: Date.now() });
          resolve();
        } else {
          job.progress = message;
          onProgress(message);
        }
      });
      worker.on('error', reject);
      worker.on('exit', () => {
        if (!job.result) reject(new Error('Поиск прервался до получения результата.'));
      });
      worker.unref();
    });
  }

  const stopSearch = (job) => Atomics.store(new Int32Array(job.stop), 0, 1);
  function replaceCatalogJob(job) {
    if (catalogJob?.running) {
      catalogJob.cancelled = true;
      for (const entry of catalogJob.jobs ?? [catalogJob]) stopSearch(entry);
      if (catalogJob.repair) stopSearch(catalogJob.repair);
    }
    catalogJob = job;
  }

  async function runCatalogBatch(batch) {
    try {
      await Promise.all(batch.jobs.map(async (job) => {
        let timer;
        try {
          await runCatalog(job, null, () => {
            if (batch.finishEarly) stopSearch(job);
            else if (batch.seconds !== null && !timer) {
              timer = setTimeout(() => stopSearch(job), batch.seconds * 1000);
            }
          });
        } finally {
          clearTimeout(timer);
        }
      }));
    } catch (error) {
      for (const job of batch.jobs) stopSearch(job);
      throw error;
    }

    // Independent searches can pick the same physical item. Keep the earlier
    // result and get a conflict-free seed only for the affected hero.
    const reserved = { units: new Set(), uniqueHashes: new Set() };
    for (const job of batch.jobs) {
      if (batch.cancelled) return;
      const conflict = job.result.sigils.some((sigil) => sigil.grant
        ? sigil.def?.onlyOne && reserved.uniqueHashes.has(sigil.gemHash)
        : reserved.units.has(sigil.unit));
      if (conflict) {
        const repair = { ...job, result: null, stop: new SharedArrayBuffer(4) };
        batch.repair = repair;
        try {
          await runCatalog(repair, reserved, () => stopSearch(repair));
        } finally {
          batch.repair = null;
        }
        repair.result.evaluations += job.result.evaluations;
        Object.assign(job, { result: repair.result, finished: repair.finished });
      }
      for (const sigil of job.result.sigils) {
        if (!sigil.grant) reserved.units.add(sigil.unit);
        else if (sigil.def?.onlyOne) reserved.uniqueHashes.add(sigil.gemHash);
      }
    }
  }

  return {
    init() {
      const hasData = fs.existsSync(GAMEDATA_PATH);
      return {
        saves: listSaves(), initialPath, saveDir: defaultSaveDir(),
        hasData, canBrowse: process.platform === 'win32',
        languages: LANGUAGES, partyRoster: hasData ? readPartyRoster() : [],
      };
    },
    async browse() { return { path: await pickSave() }; },
    open({ file }) { return describeSession(readSession(file)); },
    diagnostics: getDiagnostics,
    party({ key, priority = 'balanced' }) {
      return rankParties(readPartyRoster(), key, priority);
    },
    catalogStart({ file, ...options }) {
      const data = readCatalog(file);
      const job = {
        ...data, ...catalogOptions(data.session, options),
        id: randomUUID(), running: true, stop: new SharedArrayBuffer(4),
      };
      const run = runCatalog(job);
      replaceCatalogJob(job);
      run.catch((error) => { job.error = error.message; }).finally(() => { job.running = false; });
      return { id: job.id, catalogSize: job.catalogSize };
    },
    catalogBatchStart({ file, heroes, seconds = 2, slots, fatebreaker }) {
      if (!Array.isArray(heroes) || heroes.length !== 4 ||
          heroes.some((hero) => !hero || typeof hero.key !== 'string')) {
        throw new Error('Выбери четырёх героев.');
      }
      const keys = heroes.map(({ key }) => key === 'PL0100' ? 'PL0000' : key);
      if (new Set(keys).size !== 4) throw new Error('Выбери четырёх разных героев.');
      const data = readCatalog(file);
      const batch = {
        ...data, id: randomUUID(), running: true,
        seconds: seconds === null ? null : boundedInteger(seconds, 1, 60, 'Время на героя'),
        jobs: heroes.map((hero) => ({
          ...data, ...catalogOptions(data.session, { ...hero, slots, fatebreaker }),
          stop: new SharedArrayBuffer(4),
        })),
      };
      replaceCatalogJob(batch);
      runCatalogBatch(batch).catch((error) => { batch.error = error.message; })
        .finally(() => { batch.running = false; });
      return { id: batch.id, batch: true };
    },
    catalogStatus({ id, stop }) {
      const job = catalogJob;
      if (job?.id !== id) throw new Error('Поиск больше недоступен.');
      if (job.error) throw new Error(job.error);
      if (job.running && stop === true) {
        if (job.jobs) {
          job.finishEarly = true;
          for (const entry of job.jobs) {
            if (!entry.result && entry.progress?.count) stopSearch(entry);
          }
        } else stopSearch(job);
      }
      if (job.jobs) {
        if (job.running) return {
          running: true, batch: true, repair: job.repair?.character.name,
          heroes: job.jobs.map((entry) => ({
            name: entry.character.name, done: Boolean(entry.result),
            evaluations: entry.result?.evaluations ?? entry.progress?.evaluations ?? 0,
          })),
        };
        if (!job.preview) {
          const previews = job.jobs.map((entry) => catalogPreview(entry, false));
          const builds = job.jobs.map(({ character, result }) => ({ character, chosen: result.sigils }));
          let planId = null;
          let issue = '';
          if (builds.every(({ chosen }) => chosen.length) && previews.some(({ add, remove }) => add.length || remove.length)) {
            try {
              validateCatalogSnapshot(job);
              planCatalogBatch(job.session, builds);
              planId = remember(job.session, 'catalog-batch', { builds, rollsHash: job.rollsHash });
            } catch (error) {
              issue = error.message;
            }
          }
          job.preview = { previews, id: planId, issue, complete: previews.every((entry) => entry.complete) };
        }
        return { running: false, batch: true, preview: job.preview };
      }
      if (job.running) return { running: true, ...job.progress };
      job.preview ??= catalogPreview(job);
      return { running: false, preview: job.preview };
    },
    build({ file, key, roleKey, shared, slots, restarts, damageScenario, capPriority, confirmedAbilities }) {
      const session = readSession(file);
      const character = getCharacter(session, key);
      if (!Object.hasOwn(session.ctx.config.roles, roleKey)) throw new Error('Выбери роль из списка.');
      if (slots != null) boundedInteger(slots, 1, 12, 'Число слотов');
      if (restarts != null) boundedInteger(restarts, 1, 100, 'Число перезапусков');
      const { current, proposed, currentSigils, pool, result, elapsed, role, capGoal, abilities } = calculateBuild(session, {
        character, roleKey, exclusive: shared !== true, slots, restarts, capPriority, confirmedAbilities,
        damageScenario: readDamageScenario(damageScenario),
      });
      const changes = R.changePlan(currentSigils, result.sigils);
      let id = null;
      let issue = '';
      if (changes.add.length || changes.remove.length) {
        try {
          planEquip({ save: session.save, sigils: session.sigils, target: character, chosen: result.sigils });
          id = remember(session, 'build', { character, chosen: result.sigils });
        } catch (error) {
          issue = error.message;
        }
      }
      return {
        id, issue, current, proposed, poolSize: pool.length, elapsed, evaluations: result.evaluations,
        capGoal, roleLabel: role.label, abilities,
        chosen: result.sigils.map(sigilInfo),
        add: changes.add.map(sigilInfo), remove: changes.remove.map(sigilInfo),
      };
    },
    upgrade({ file, key }) {
      const session = readSession(file);
      const character = key === 'all' ? null : getCharacter(session, key);
      const { sigils } = upgradeScope(session, character);
      const plan = planUpgrades({ sigils, save: session.save, gameData: session.ctx.gameData });
      return {
        id: plan.totalLevels ? remember(session, 'upgrade', plan) : null,
        totalLevels: plan.totalLevels, spentRupies: plan.spentRupies, rupiesAfter: plan.rupiesAfter,
        upgrades: plan.upgrades.map(({ sigil, from, to, max, gained, blockedBy }) =>
          ({ name: sigil.name, from, to, max, gained, blockedBy })),
        materials: plan.spentItems.map(({ key: item, name, count }) => ({
          name, count, have: plan.inventory.get(session.ctx.gameData.items[item]?.hash >>> 0)?.count ?? 0,
        })),
      };
    },
    backups({ file }) {
      return listBackups(readSession(file).savePath).map(({ name, created, size }) => ({ name, created, size }));
    },
    restorePreview({ file, name }) {
      const session = readSession(file);
      const backup = listBackups(session.savePath).find((item) => item.name === name);
      if (!backup) throw new Error('Копия больше недоступна.');
      return { id: remember(session, 'restore', { backup, digest: fileHash(backup.path) }) };
    },
    preflight({ id }) {
      const plan = plans.get(id);
      if (!plan || Date.now() > plan.expires) throw new Error('Рассчитай изменения заново.');
      return applyPreflight(readSession(plan.path));
    },
    commit({ id }) {
      if (setup.running) throw new Error('Дождись окончания сборки данных игры.');
      const plan = plans.get(id);
      if (!plan || Date.now() > plan.expires) throw new Error('Рассчитай изменения заново.');
      const session = readSession(plan.path);
      if (hash(session.save.buf) !== plan.saveHash || fileHash(GAMEDATA_PATH) !== plan.gameHash ||
          fileHash(CONFIG_PATH) !== plan.configHash ||
          (plan.payload.rollsHash && fileHash(rollsPath) !== plan.payload.rollsHash)) {
        plans.delete(id);
        throw new Error('Сейв или данные изменились. Открой сейв заново и повтори расчёт.');
      }
      if (plan.action === 'restore') {
        if (isGameRunning()) throw new Error('Закрой игру перед восстановлением сейва.');
        const { backup, digest } = plan.payload;
        if (fileHash(backup.path) !== digest) throw new Error('Копия изменилась. Выбери её заново.');
        plans.delete(id);
        const result = restoreBackup(session.savePath, backup.path);
        return { backup: result.previousSavedAs };
      }
      const check = applyPreflight(session);
      if (!check.ok) throw new Error(check.problems.join('\n'));
      plans.delete(id);
      let result;
      if (plan.action === 'catalog') {
        result = applyCatalogGrant(session, plan.payload.character, plan.payload.chosen);
      } else if (plan.action === 'catalog-batch') {
        result = applyCatalogBatch(session, plan.payload.builds);
      } else if (plan.action === 'build') {
        result = applyLoadout(session, { target: plan.payload.character, chosen: plan.payload.chosen });
      } else result = applyUpgradePlan(session, plan.payload);
      return { backup: result.backupPath };
    },
    setupInfo() { return { ...setup, detected: detectGameDir() }; },
    setupStatus() { return setup; },
    setupStart({ game, lang, force }) {
      if (setup.running) throw new Error('Данные игры уже собираются.');
      if (!LANGUAGES.includes(lang)) throw new Error('Выбери язык из списка.');
      const args = [path.join(ROOT, 'tools', 'setup.mjs'), '--lang', lang];
      if (typeof game === 'string' && game.trim()) {
        if (!path.isAbsolute(game.trim())) {
          throw new Error('Укажи полный путь к папке с игрой.');
        }
        args.push('--game', path.normalize(game.trim()));
      }
      if (force === true) args.push('--force');

      setup = { running: true, output: '', ok: false };
      const child = spawn(process.execPath, args, { cwd: ROOT, windowsHide: true });
      const append = (chunk) => {
        setup.output = (setup.output + chunk.replace(/\x1b\[[0-9;]*m/g, '')).slice(-16000);
      };
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8').on('data', append);
      }
      child.once('error', (error) => append(error.message + '\n'));
      child.once('close', (code) => {
        setup.running = false;
        setup.ok = code === 0;
        if (setup.ok) plans.clear();
      });
      return setup;
    },
  };
}

async function readBody(req) {
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 16_384) throw new Error('Запрос слишком большой.');
  }
  const object = JSON.parse(body);
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw new Error('Неверный запрос.');
  return object;
}

export async function runUi({ savePath = null, openBrowser = true } = {}) {
  const actions = createActions(savePath);
  const assets = new Map([...files].map(([route, [name, type]]) => [
    route, [fs.readFileSync(path.join(ROOT, 'src', 'ui', name)), type],
  ]));
  const server = createServer(async (req, res) => {
    const authority = host + ':' + server.address().port;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(data));
    if (req.headers.host !== authority) return json(403, { error: 'Неверный адрес.' });
    const asset = assets.get(req.url);
    if (req.method === 'GET' && asset) {
      const [body, type] = asset;
      return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' })
        .end(body);
    }
    const action = req.url.startsWith('/api/') ? req.url.slice(5) : '';
    if (req.method !== 'POST' || !Object.hasOwn(actions, action)) return json(404, { error: 'Страница не найдена.' });
    if (req.headers.origin !== 'http://' + authority || req.headers['content-type'] !== 'application/json') {
      return json(403, { error: 'Открой интерфейс с адреса программы.' });
    }
    try {
      json(200, await actions[action](await readBody(req)));
    } catch (error) {
      json(400, { error: error.message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const url = 'http://' + host + ':' + server.address().port;
  console.log('GBFR Build Analyzer: ' + url);
  if (openBrowser) {
    const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    const browser = spawn(command, args, { stdio: 'ignore', windowsHide: true });
    browser.on('error', () => console.log('Открой адрес в браузере вручную.'));
    browser.unref();
  }
  return server;
}
