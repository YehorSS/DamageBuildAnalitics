const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
const labels = {
  overview: ['Обзор отряда', 'Персонажи и снаряжение из твоего сохранения'],
  build: ['Подбор билда', 'Сравни текущий набор сигил с предложенным для выбранной роли'],
  party: ['Подбор отряда', 'Найди трёх ИИ-напарников, которые дополняют твоего героя'],
  catalog: ['Чит-мод', 'Подбор по каталогу игры с добавлением недостающих сигилов в сейв'],
  sigils: ['Инвентарь сигил', 'Найди сигилы по названию, трейту или владельцу'],
  upgrade: ['Прокачка сигил', 'Посмотри, на какие улучшения хватит рупий и материалов'],
  backups: ['Резервные копии', 'Восстанови предыдущую версию сохранения'],
  data: ['Данные игры', 'Таблицы, роли и допущения модели'],
};
const metrics = {
  offense: 'Атака', survivability: 'Выживаемость', sustain: 'Восстановление',
  support: 'Поддержка', aggro: 'Агрессия',
};
const capLabels = { capNormal: 'Кап обычных атак', capSkill: 'Кап умений', capSba: 'Кап SBA' };
const capOptions = [['cap-normal', capLabels.capNormal], ['cap-skill', capLabels.capSkill], ['cap-sba', capLabels.capSba]];
const batchRows = Array.from({ length: 4 }, (_, index) => ({
  hero: 'catalog-hero-' + index, goal: 'catalog-goal-' + index,
  cap: 'catalog-cap-' + index, damage: 'catalog-damage-' + index,
}));
const damageInputs = [
  ['attack', 'ATK без сигилов', 1, 1000000],
  ['crit', 'Крит без сигилов (%)', 0, 100],
  ['capBonus', 'Общий бонус к капу без сигилов (%)', 0, 10000],
];
const numeric = (value) => value == null ? '—' : number.format(value);
const timestamp = (value) => date.format(new Date(value));
const state = { page: 'overview', info: null, session: null, busy: false, setup: false };
const confirmedByHero = new Map();

function element(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  for (const child of children.flat()) {
    if (child != null) node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

const muted = (message) => element('p', { class: 'muted' }, message);
const option = (value, label) => element('option', { value }, label);

function button(label, handler, appearance = 'secondary') {
  const node = element('button', { type: 'button', class: appearance }, label);
  node.addEventListener('click', handler);
  return node;
}

function panel(title, ...content) {
  return element('div', { class: 'panel' }, element('h2', {}, title), ...content);
}

function table(headers, rows) {
  return element('div', { class: 'table-wrap' },
    element('table', {},
      element('thead', {}, element('tr', {}, headers.map((header) => element('th', { scope: 'col' }, header)))),
      element('tbody', {}, rows.map((row) => element('tr', {}, row.map((value) => element('td', {}, value)))))));
}

function details(title, ...content) {
  return element('details', {}, element('summary', {}, title), ...content);
}

function damageFields(prefix) {
  const inputs = damageInputs.map(([key, label, min, max]) => element('label', { class: 'grow' }, label,
    element('input', { id: prefix + '-' + key, type: 'number', min, max, placeholder: 'Авто' })));
  return details('Уточнить параметры урона', element('div', { class: 'controls' }, inputs),
    element('p', { class: 'muted footer-note' },
      'Для оружия и мастерств укажи ATK и крит без сигилов. В поле капа введи только общий бонус, например 100 для +100%.'));
}

function damageScenario(prefix) {
  return Object.fromEntries(damageInputs.map(([key]) => {
    const value = $(prefix + '-' + key).value;
    return [key, value === '' ? undefined : Number(value)];
  }));
}

const capOnly = (goal) => capOptions.some(([key]) => key === goal);

function confirmedAbilities(key) {
  const confirmed = confirmedByHero.get(key);
  const abilities = state.session?.characters.find((hero) => hero.key === key)?.abilities ?? [];
  return abilities.filter((ability) => ability.state === 'unknown' && confirmed?.has(ability.key))
    .map((ability) => ability.key);
}

function showAbilityChecks(target, key) {
  const container = $(target);
  const unchecked = state.session?.characters.find((hero) => hero.key === key)?.abilities
    ?.filter((ability) => ability.state === 'unknown') ?? [];
  container.replaceChildren();
  if (!unchecked.length) return;
  const options = unchecked.map((ability) => {
    const checkbox = element('input', { type: 'checkbox', 'data-hero': key, 'data-ability': ability.key });
    checkbox.checked = confirmedByHero.get(key)?.has(ability.key) ?? false;
    checkbox.addEventListener('input', () => {
      const latest = confirmedByHero.get(key) ?? new Set();
      if (checkbox.checked) latest.add(ability.key);
      else latest.delete(ability.key);
      confirmedByHero.set(key, latest);
      for (const peer of document.querySelectorAll('[data-ability]')) {
        if (peer.dataset.hero === key && peer.dataset.ability === ability.key) peer.checked = checkbox.checked;
      }
    });
    return element('label', { class: 'check' }, checkbox, ability.name);
  });
  container.append(details('Подтвердить открытые способности',
    muted('Отметь только способности, открытые в игре. Сейв не подтвердил их статус.'),
    element('div', { class: 'ability-checks' }, options)));
}
const selectedCap = (cap, goal) => capOnly($(goal).value) ? '' : $(cap).value;

function stats(entries) {
  return element('div', { class: 'stats' }, entries.map(([label, value]) =>
    element('div', { class: 'stat' }, element('strong', {}, numeric(value)), element('span', {}, label))));
}

function message(text, error = false) {
  const status = $('status');
  status.textContent = text;
  status.classList.toggle('error', error);
  status.hidden = !text;
  if (error) status.scrollIntoView({ block: 'nearest' });
}

async function api(action, data = {}) {
  const response = await fetch('/api/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function updateButtons() {
  const { busy, info, session, setup } = state;
  const searching = Boolean(state.catalog);
  $('saves').disabled = busy || searching || !info?.hasData || !info?.saves.length && !session;
  $('browse').disabled = busy || searching || !info?.hasData;
  $('browse').hidden = !info?.canBrowse;
  $('refresh').disabled = busy || searching;
  $('manual-form').querySelector('button').disabled = busy || searching;
  $('build-run').disabled = busy || !session?.characters.length;
  $('party-run').disabled = busy || setup || !info?.partyRoster?.length;
  $('party-hero').disabled = busy || !info?.partyRoster?.length;
  $('party-priority').disabled = busy;
  $('upgrade-run').disabled = busy || !session?.sigils.length;
  $('setup-run').disabled = busy || setup || searching;
  const batch = $('catalog-batch').checked;
  $('catalog-run').disabled = busy || searching || setup || !session?.characters.length ||
    batch && session.characters.length < 4;
  $('catalog-stop').hidden = !searching;
  $('catalog-stop').disabled = busy || !!state.catalog?.stopping;
  $('catalog-batch').disabled = searching || busy;
  for (const checkbox of document.querySelectorAll('[data-ability]')) checkbox.disabled = searching || busy;
  $('catalog-character').disabled = searching || batch;
  $('catalog-role').disabled = searching || batch;
  $('catalog-cap-priority').disabled = busy || searching || batch || capOnly($('catalog-role').value);
  $('catalog-unlimited').disabled = searching || busy || !batch;
  $('catalog-seconds').disabled = searching || !batch || $('catalog-unlimited').checked;
  for (const id of ['catalog-slots', 'catalog-fatebreaker']) $(id).disabled = searching;
  for (const { hero, goal, cap, damage } of batchRows) {
    $(hero).disabled = searching || !batch;
    $(goal).disabled = searching || !batch;
    $(cap).disabled = busy || searching || !batch || capOnly($(goal).value);
    for (const [key] of damageInputs) $(damage + '-' + key).disabled = busy || searching || !batch;
  }
  for (const [key] of damageInputs) {
    $('build-' + key).disabled = busy;
    $('catalog-' + key).disabled = busy || searching || batch;
  }
}

function showCatalogFields() {
  const batch = $('catalog-batch').checked;
  $('catalog-character-field').hidden = batch;
  $('catalog-role-field').hidden = batch;
  $('catalog-cap-field').hidden = batch;
  $('catalog-heroes').hidden = !batch;
  $('catalog-batch-note').hidden = !batch;
  $('catalog-unlimited-field').hidden = !batch;
  $('catalog-seconds-field').hidden = !batch || $('catalog-unlimited').checked;
  $('catalog-damage-fields').hidden = batch;
  $('catalog-abilities').hidden = batch;
}
async function action(task) {
  if (state.busy) return;
  state.busy = true;
  updateButtons();
  message('');
  try {
    await task();
  } catch (error) {
    message(error.message === 'Failed to fetch' ? 'Связь с программой потеряна. Запусти GBFR Build Analyzer снова.' : error.message, true);
  } finally {
    state.busy = false;
    updateButtons();
  }
}

function refreshSaveOptions() {
  const select = $('saves');
  const saves = state.info?.saves ?? [];
  const session = state.session;
  select.replaceChildren(option('', saves.length ? 'Выбери сохранение' : 'Сейвы не найдены автоматически'),
    ...saves.map((save) => option(save.path, save.name + ' · ' + timestamp(save.mtime))));
  if (session && !saves.some((save) => save.path === session.path)) {
    select.append(option(session.path, session.name));
  }
  select.value = session?.path ?? '';
}

function replaceOptions(id, entries, fallback) {
  const select = $(id);
  const previous = select.value;
  select.replaceChildren(...entries.map(([key, label]) => option(key, label)));
  if (entries.some(([key]) => key === previous)) select.value = previous;
  else if (entries.some(([key]) => key === fallback)) select.value = fallback;
}

function setSession(session) {
  const same = state.session?.path === session.path;
  if (!same) confirmedByHero.clear();
  state.session = session;
  refreshSaveOptions();
  $('connection').textContent = session.name + ' · ' + session.version;
  $('connection-dot').classList.add('active');
  const characters = session.characters.map((ch) => [ch.key, ch.name + ' · ур. ' + ch.level]);
  replaceOptions('build-character', characters);
  replaceOptions('build-role', session.roles.map((role) => [role.key, role.label]), 'dps');
  replaceOptions('catalog-character', characters);
  const goals = [...session.roles.map((role) => [role.key, role.label]), ...capOptions];
  replaceOptions('catalog-role', goals, 'dps');
  const preferredHeroes = [...new Set([...session.partyKeys, ...characters.map(([key]) => key)])];
  batchRows.forEach(({ hero, goal }, index) => {
    replaceOptions(hero, characters, preferredHeroes[index]);
    replaceOptions(goal, goals, 'dps');
  });
  showCatalogFields();
  showAbilityChecks('build-abilities', $('build-character').value);
  showAbilityChecks('catalog-abilities', $('catalog-character').value);
  for (const { hero } of batchRows) showAbilityChecks(hero + '-abilities', $(hero).value);
  replaceOptions('upgrade-character', [['all', 'Все сигилы'], ...characters.filter(([key]) =>
    session.characters.find((ch) => ch.key === key).equipped)]);
  if (!same || !$('build-slots').value) $('build-slots').value = session.slots;
  $('save-path').value = session.path;
  for (const id of ['build-result', 'upgrade-result', 'catalog-result']) $(id).replaceChildren();
  $('catalog-progress').hidden = true;
  renderOverview();
  renderSigils();
  updateButtons();
}

async function openSave(file) {
  try {
    const session = await api('open', { file });
    setSession(session);
  } finally {
    refreshSaveOptions();
  }
  if (state.page === 'backups') await renderBackups();
}

async function refresh() {
  state.info = await api('init');
  const roster = state.info.partyRoster;
  replaceOptions('party-hero', roster.map(({ key, name }) => [key, name]));
  $('party-result').replaceChildren();
  if (!$('language').options.length) {
    replaceOptions('language', state.info.languages.map((code) => [code, code.toUpperCase()]), 'en');
  }
  refreshSaveOptions();
  if (!state.info.hasData) {
    renderOverview();
    return;
  }
  const file = state.session?.path ?? state.info.initialPath ?? state.info.saves[0]?.path;
  if (file) await openSave(file);
  else renderOverview();
}

function renderOverview() {
  const { session, info } = state;
  const content = $('overview-content');
  if (!session) {
    const hasData = info?.hasData;
    const empty = panel(hasData ? 'Открой сохранение Relink' : info ? 'Нужны данные игры' : 'Поиск сохранений…');
    empty.classList.add('empty');
    if (info) {
      empty.append(muted(hasData
        ? 'Выбери .dat в верхней панели. Обычно сейвы находятся в папке ' + info.saveDir + '.'
        : 'Открой «Данные игры» и собери таблицы из установленной Granblue Fantasy: Relink.'));
      if (!hasData) empty.append(element('div', { class: 'controls' },
        button('Открыть данные игры', () => navigate('data'), 'primary')));
    }
    content.replaceChildren(empty);
    return;
  }
  const equipped = session.sigils.filter((sigil) => sigil.equipped).length;
  const party = session.party.length
    ? element('p', { class: 'party' }, element('strong', {}, 'В отряде '), session.party.join(' · '))
    : null;
  const roster = panel('Персонажи', party, session.characters.length
    ? table(['Персонаж', 'Уровень', 'Сигилы', 'Базовая ATK', 'Базовые HP', ''], session.characters.map((ch) => [
      ch.name, numeric(ch.level), numeric(ch.equipped), numeric(ch.base.atk), numeric(ch.base.hp),
      button('Подобрать билд', () => {
        if (state.busy) return;
        $('build-character').value = ch.key;
        showAbilityChecks('build-abilities', ch.key);
        $('build-result').replaceChildren();
        navigate('build');
      }),
    ]))
    : muted('В этом сейве нет персонажей, для которых загружены базовые характеристики.'));
  content.replaceChildren(stats([
    ['Рупии', session.rupies], ['Сигилы', session.sigils.length], ['Свободные', session.sigils.length - equipped],
    ['Оружие', session.weapons],
  ]), roster);
}

function traitList(sigil) {
  return sigil.traits.map((trait) => trait.name + ' ' + trait.level).join(' · ') || '—';
}

function renderParty({ hero, checked, teams }) {
  const output = $('party-result');
  if (!teams.length) {
    output.replaceChildren(panel('Мало героев', muted('Для полного отряда нужны три разных напарника.')));
    return;
  }
  const [best, ...alternatives] = teams;
  const members = element('ul', { class: 'loadout' }, best.members.map(({ name, note, utility }) =>
    element('li', {}, element('strong', {}, name), utility.length ? element('span', {}, utility.join(' · ')) : null,
      element('p', { class: 'muted' }, note))));
  output.replaceChildren(panel('Лучший отряд для ' + hero.name,
    members,
    muted('Проверено составов: ' + numeric(checked) + '. Оценка учитывает урон ИИ, синергию умений и выбранный приоритет.'),
    alternatives.length ? details('Другие сильные отряды', table(['Напарники', 'Сильные стороны', 'Баллы'],
      alternatives.map((team) => [team.members.map(({ name }) => name).join(', '),
        team.strengths.join(' · ') || 'Урон', numeric(team.score)]))) : null));
}

function renderSigils() {
  const query = $('sigil-search').value.trim().toLocaleLowerCase();
  const free = $('sigil-free').checked;
  const body = $('sigil-results');
  if (!state.session) return body.replaceChildren(muted('Открой сохранение, чтобы просмотреть инвентарь.'));
  const sigils = state.session.sigils.filter((sigil) =>
    (!free || !sigil.equipped) &&
    [sigil.name, sigil.wornBy, ...sigil.traits.map((trait) => trait.name)]
      .some((name) => name?.toLocaleLowerCase().includes(query)));
  body.replaceChildren(element('p', { class: 'muted list-heading' }, 'Найдено: ' + numeric(sigils.length)),
    sigils.length ? table(['Сигил', 'Уровень', 'Трейты', 'Владелец'], sigils.map((sigil) =>
      [sigil.name, sigil.level, traitList(sigil), sigil.wornBy ?? (sigil.equipped ? 'Неизвестен' : 'Свободен')]))
      : muted('Сигилы по этому фильтру не найдены.'));
}

async function showConfirmation(id, text, restore = false) {
  const check = await api('preflight', { id });
  if (!check.ok) throw new Error(check.problems.join('\n'));
  const dialog = $('confirmation');
  $('confirm-title').textContent = restore ? 'Восстановить сейв?' : 'Записать изменения в сейв?';
  $('confirm-text').textContent = text;
  $('confirm-warnings').textContent = check.warnings.join('\n');
  $('confirm-warnings').hidden = !check.warnings.length;
  dialog.returnValue = 'cancel';
  const confirmed = new Promise((resolve) => dialog.addEventListener('close', () =>
    resolve(dialog.returnValue === 'apply'), { once: true }));
  dialog.showModal();
  if (!await confirmed) return;
  const file = state.session.path;
  const result = await api('commit', { id });
  message('Готово. Резервная копия: ' + result.backup);
  try {
    await openSave(file);
  } catch (error) {
    message('Запись завершена. Копия: ' + result.backup + '\nНе удалось перечитать сейв: ' + error.message, true);
  }
}

function renderBuild(result, destination = $('build-result')) {
  const { current, proposed, chosen, add, remove, id, issue, catalog, complete, capGoal, roleLabel, fatebreaker } = result;
  if (catalog && !chosen.length) {
    destination.replaceChildren(panel('Набор не выбран', muted('Запусти поиск, чтобы проверить варианты из каталога.')));
    return;
  }
  const newSigils = add.filter((sigil) => sigil.grant);
  const itemList = element('ul', { class: 'loadout' }, chosen.map((sigil) =>
    element('li', {}, element('strong', {}, sigil.name),
      element('span', {}, 'Ур. ' + sigil.level + ' · ' + traitList(sigil) + (sigil.grant ? ' · Будет добавлен' : '')))));
  const compare = Object.entries(metrics).map(([key, label]) =>
    [label, numeric(current.metrics[key]) + '×', numeric(proposed.metrics[key]) + '×']);
  if (capGoal) {
    const capBonus = (value) => (value >= 1 ? '+' : '') + numeric((value - 1) * 100) + '%';
    for (const [key, label] of Object.entries(capLabels)) {
      compare.push([label + (key === capGoal ? ' · цель' : ''), capBonus(current.metrics[key]), capBonus(proposed.metrics[key])]);
    }
  }
  for (const [key, label] of [['atk', 'ATK'], ['hp', 'HP'], ['crit', 'Критический шанс']]) {
    const suffix = key === 'crit' ? '%' : '';
    compare.push([label, numeric(current.metrics.detail[key]) + suffix, numeric(proposed.metrics.detail[key]) + suffix]);
  }
  const changes = [...remove.map((sigil) => ['Снять', sigil.name, sigil.level, '—']),
    ...add.map((sigil) => [sigil.grant ? 'Добавить и надеть' : 'Надеть', sigil.name, sigil.level,
      sigil.grant ? 'Каталог игры' : sigil.wornBy ?? 'Свободен'])];
  const warnings = [
    ...proposed.traits.filter((trait) => trait.overCap).map((trait) => trait.name + ' сверх лимита +' + trait.wasted),
    ...proposed.unmodelled.map((trait) => 'Вне модели: ' + trait.name),
  ];
  const transfers = add.filter((sigil) => sigil.equipped).map((sigil) =>
    sigil.name + ' (с ' + (sigil.wornBy ?? 'другого персонажа') + ')');
  const confirmation = ['Снять сигил: ' + remove.length + '. Надеть: ' + add.length + '.',
    newSigils.length ? 'Добавить в инвентарь: ' + newSigils.length + '.' : null,
    transfers.length ? 'С других персонажей: ' + transfers.join(', ') + '.' : null,
    'Перед записью будет создана копия ' + state.session.name + '.'].filter(Boolean).join('\n');
  const resultPanel = panel(catalog ? complete ? 'Лучший набор по модели' : 'Лучший найденный набор' : 'Предлагаемые сигилы',
    chosen.length ? itemList : muted('Нет подходящих сигил.'),
    newSigils.length ? muted('Будет добавлено в инвентарь: ' + newSigils.length + '.') : null,
    changes.length ? details('Что поменять', table(['Действие', 'Сигил', 'Уровень', 'Откуда взять'], changes))
      : muted('Набор совпадает с текущим.'),
    warnings.length ? element('p', { class: 'notice warning footer-note' }, warnings.join('\n')) : null,
    issue ? element('p', { class: 'notice warning footer-note' }, issue) : null,
    id ? element('div', { class: 'result-actions' }, button(newSigils.length ? 'Добавить и экипировать' : 'Применить к сейву', () => action(() =>
      showConfirmation(id, confirmation)), 'primary')) : null);
  const comparison = panel('Сравнение с текущим билдом', table(['Показатель', 'Сейчас', 'Предложение'], compare),
    capGoal ? muted((roleLabel ? roleLabel + ' + ' + capLabels[capGoal] + '. ' : '') +
      'Проценты капа показывают вклад сигилов.' +
      (catalog ? (fatebreaker ? ' Fatebreaker включён.' : ' Fatebreaker выключен.') : '')) : null,
    element('p', { class: 'muted footer-note' },
      'Индексы модели относительно персонажа без сигил. 1,00× соответствует базовому значению.'),
    details('Сколько урона обрезает кап', table(['Пример удара', 'До капа', 'Лимит', 'Основной урон', 'С доп. уроном'],
      [['normal', 'Обычная атака'], ['skill', 'Умение'], ['sba', 'SBA']].flatMap(([key, label]) =>
        [[current, 'сейчас'], [proposed, 'предложение']].map(([build, heading]) => {
          const { raw, cap, main, average } = build.metrics.detail.damage[key];
          return [label + ' · ' + heading, ...[raw, cap, main, average].map((value) => numeric(Math.round(value)))];
        }))),
    element('p', { class: 'muted footer-note' },
      'Это примеры ударов по игровым таблицам. Основной урон усреднён по критам. В последней колонке учтены моделируемые бонусы поверх капа.')),
    details('Трейты предложенного набора', table(['Трейт', 'Уровень', 'Лимит'], proposed.traits.map((trait) =>
      [trait.name, trait.level, trait.cap || '—']))),
    element('p', { class: 'muted footer-note' }, (catalog ? 'Вариантов в каталоге: ' : 'Сигил в пуле: ') + numeric(result.poolSize) +
      '. Проверено вариантов: ' + numeric(result.evaluations) + ' за ' + result.elapsed + ' с.' +
      (result.engine ? ' Движок: ' + result.engine + '.' : '')));
  const abilities = result.abilities;
  const abilityPanel = abilities && panel('Способности для этого билда',
    abilities.selected.length ? table(['Способность', 'Эффект', 'Статус'], abilities.selected.map((ability) =>
      [ability.name, ability.description, ability.equipped ? 'Установлена' :
        ability.state === 'unknown' ? 'Подтверждена вручную' : 'Открыта'])) :
      muted('Подтверждённых открытых способностей нет. Использована стандартная модель.'),
    abilities.teamEffects?.length ? muted('Польза для отряда — ' + abilities.teamEffects.join(', ').toLowerCase() + '.') : null,
    muted('Открыто: ' + abilities.available + '. Учтено в подборе: ' + abilities.selected.length + '.' +
      (abilities.unknown ? ' Не подтверждено: ' + abilities.unknown + '.' : '') +
      ' Способности можно поставить в игре.'));
  destination.replaceChildren(...[resultPanel, abilityPanel, comparison].filter(Boolean));
}

function renderCatalogBatch({ previews, id, issue, complete }) {
  const sections = previews.map((preview) => {
    const content = element('div', { class: 'footer-note' });
    renderBuild(preview, content);
    return details(preview.hero + ' · ' + preview.chosen.length + ' сигилов', content);
  });
  if (sections[0]) sections[0].open = true;
  const grants = previews.reduce((sum, preview) => sum + preview.add.filter((sigil) => sigil.grant).length, 0);
  const summary = panel('Билды для отряда',
    muted(complete ? 'Перебор завершён для четырёх героев.' : 'Для каждого героя показан лучший из проверенных наборов.'),
    issue ? element('p', { class: 'notice warning footer-note' }, issue) : null,
    id ? element('div', { class: 'result-actions' }, button('Применить четыре билда', () => action(() =>
      showConfirmation(id, 'Будут экипированы четыре героя. Новых сигилов: ' + grants +
        '.\nПеред записью будет создана одна резервная копия.')), 'primary')) : null, sections);
  $('catalog-result').replaceChildren(summary);
}

function showCatalogProgress(text) {
  $('catalog-progress').textContent = text;
  $('catalog-progress').hidden = !text;
}

async function pollCatalog(job) {
  try {
    const status = await api('catalogStatus', { id: job.id, stop: job.stopping });
    if (state.catalog !== job) return;
    if (status.running) {
      if (status.batch) {
        const heroes = status.heroes.map(({ name, done, evaluations }) =>
          name + ' · ' + numeric(evaluations) + (done ? ' ✓' : ''));
        const heading = status.repair ? 'Подбираем замену сигилу для ' + status.repair + '.' :
          job.stopping ? 'Завершаем подбор.' : 'Проверено наборов по героям:';
        showCatalogProgress(heading + ' ' + heroes.join(' / '));
      } else {
        showCatalogProgress((job.stopping ? 'Останавливаем поиск. ' : '') +
          (status.engine ? status.engine + ' · ' : '') + 'Проверено наборов: ' + numeric(status.evaluations) +
          (status.count ? '. Лучший набор: ' + status.count + ' сигил.' : '. Считаем первый набор.'));
      }
      setTimeout(() => pollCatalog(job), 500);
      return;
    }
    state.catalog = null;
    updateButtons();
    showCatalogProgress(status.batch ? 'Расчёт четырёх героев завершён.' : status.preview.complete ?
      'Перебор завершён.' : 'Поиск остановлен. Показан лучший из уже проверенных наборов.');
    if (status.batch) renderCatalogBatch(status.preview);
    else renderBuild(status.preview, $('catalog-result'));
  } catch (error) {
    state.catalog = null;
    updateButtons();
    showCatalogProgress('');
    message(error.message, true);
  }
}

function renderUpgrade(plan) {
  const upgradeRows = plan.upgrades.map((entry) => [
    entry.name, entry.from, entry.to, entry.max, entry.blockedBy?.join(', ') || '—',
  ]);
  $('upgrade-result').replaceChildren(panel('План прокачки',
    stats([['Уровней получишь', plan.totalLevels], ['Рупий потребуется', plan.spentRupies], ['Рупий останется', plan.rupiesAfter]]),
    plan.materials.length ? details('Расход материалов', table(['Материал', 'Потратишь', 'Есть', 'Останется'],
      plan.materials.map((item) => [item.name, item.count, item.have, item.have - item.count]))) : null,
    upgradeRows.length ? table(['Сигил', 'Сейчас', 'После', 'Предел', 'Не хватает'], upgradeRows)
      : muted('В выбранной группе нет сигил, доступных для прокачки.'),
    plan.id ? element('div', { class: 'result-actions' }, button('Применить прокачку', () => action(() =>
      showConfirmation(plan.id, $('upgrade-character').selectedOptions[0].textContent +
        '.\nБудет потрачено ' + numeric(plan.spentRupies) + ' рупий и материалов ' +
        plan.materials.length + ' видов.\nПеред записью будет создана копия ' + state.session.name + '.')), 'primary'))
      : muted('По этому плану уровни не изменятся.')));
}

async function renderBackups() {
  const body = $('backup-results');
  const file = state.session?.path;
  if (!file) return body.replaceChildren(muted('Открой сохранение, чтобы увидеть резервные копии.'));
  body.replaceChildren(muted('Поиск копий…'));
  const backups = await api('backups', { file });
  if (state.session?.path !== file) return;
  body.replaceChildren(backups.length ? table(['Файл', 'Создана', 'Размер', ''], backups.map((backup) => [
    backup.name, timestamp(backup.created), numeric(backup.size / 1048576) + ' МБ',
    button('Восстановить', () => action(async () => {
      const { id } = await api('restorePreview', { file, name: backup.name });
      await showConfirmation(id, 'Сейв будет заменён копией ' + backup.name +
        '.\nТекущее состояние будет сохранено рядом с ним.', true);
    })),
  ])) : muted('Резервных копий для этого сохранения пока нет.'));
}

async function renderData() {
  const { detected, running, output } = await api('setupInfo');
  if (detected && !$('game-path').value) $('game-path').placeholder = detected;
  showSetup({ running, output });
  if (running) scheduleSetupCheck();
  if (!state.info?.hasData || running) return;
  const model = await api('diagnostics');
  $('diagnostics').replaceChildren(panel('Модель эффектов',
    stats([['Распознано', model.coverage.full], ['Частично', model.coverage.partial], ['Вне модели', model.coverage.none]]),
    details('Покрытие трейтов', table(['Статус', 'Трейт', 'Описание'], model.issues.map((issue) =>
      [issue.status === 'none' ? 'Вне модели' : 'Частично', issue.name || issue.key, issue.text]))),
    details('Веса ролей', table(['Роль', 'Вес показателей'], Object.values(model.roles).map((role) =>
      [role.label, Object.entries(role.weights).filter(([, weight]) => weight)
        .map(([key, weight]) => (metrics[key] ?? key) + ' ' + numeric(weight)).join(' · ')]))),
    details('Допущения и время действия', table(['Допущение', 'Значение'], Object.entries(model.assumptions)),
      table(['Трейт', 'Доля времени'], model.uptimes.map(([key, value]) => [key, numeric(value * 100) + '%'])))));
}

function showSetup(progress) {
  state.setup = progress.running;
  const output = $('setup-output');
  output.hidden = !progress.running && !progress.output;
  output.textContent = progress.output || 'Сборка данных запущена…';
  output.scrollTop = output.scrollHeight;
  updateButtons();
}

let setupTimer;
function scheduleSetupCheck() {
  clearTimeout(setupTimer);
  setupTimer = setTimeout(async () => {
    if (state.busy) return scheduleSetupCheck();
    await action(async () => {
      const progress = await api('setupStatus');
      showSetup(progress);
      if (progress.running) scheduleSetupCheck();
      else if (progress.ok) {
        $('build-result').replaceChildren();
        $('upgrade-result').replaceChildren();
        await refresh();
        if (state.page === 'data') await renderData();
        message('Данные игры обновлены.');
      } else message('Сборка завершилась с ошибкой. Подробности в журнале на вкладке «Данные игры».', true);
    });
  }, 1000);
}

function navigate(page) {
  state.page = page;
  document.querySelectorAll('nav button').forEach((entry) => {
    if (entry.dataset.page === page) entry.setAttribute('aria-current', 'page');
    else entry.removeAttribute('aria-current');
  });
  document.querySelectorAll('.page').forEach((entry) => { entry.hidden = entry.id !== page; });
  [$('title').textContent, $('subtitle').textContent] = labels[page];
  if (page === 'backups' || page === 'data') {
    const render = page === 'backups' ? renderBackups : renderData;
    render().catch((error) => message(error.message, true));
  }
}

$('build-damage-fields').append(damageFields('build'));
$('catalog-damage-fields').append(damageFields('catalog'));
$('catalog-heroes').append(...batchRows.map(({ hero, goal, cap, damage }, index) =>
  element('div', { class: 'controls' },
    element('label', { class: 'grow' }, 'Герой ' + (index + 1), element('select', { id: hero, required: '' })),
    element('label', { class: 'grow' }, 'Цель', element('select', { id: goal, required: '' })),
    element('label', { class: 'grow' }, 'Приоритет капа', element('select', { id: cap })),
    damageFields(damage), element('div', { id: hero + '-abilities', class: 'ability-options' }))));
for (const id of ['build-cap-priority', 'catalog-cap-priority', ...batchRows.map(({ cap }) => cap)]) {
  replaceOptions(id, [['', 'Без приоритета'], ...capOptions]);
}
for (const hero of ['build-character', 'catalog-character', ...batchRows.map((row) => row.hero)]) {
  const target = hero.replace(/-character$/, '') + '-abilities';
  $(hero).addEventListener('change', () => showAbilityChecks(target, $(hero).value));
}
document.querySelectorAll('nav button').forEach((entry) =>
  entry.addEventListener('click', () => navigate(entry.dataset.page)));
$('refresh').addEventListener('click', () => action(refresh));
$('saves').addEventListener('change', () => action(async () => {
  if ($('saves').value) await openSave($('saves').value);
  else refreshSaveOptions();
}));
$('browse').addEventListener('click', () => action(async () => {
  const result = await api('browse');
  if (result.path) await openSave(result.path);
}));
$('manual-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (state.catalog) return;
  action(async () => {
    await openSave($('save-path').value.trim().replace(/^"|"$/g, ''));
    $('manual-form').closest('details').open = false;
  });
});
$('sigil-search').addEventListener('input', renderSigils);
$('sigil-free').addEventListener('change', renderSigils);
for (const name of ['build', 'upgrade']) {
  $(name + '-form').addEventListener('input', () => $(name + '-result').replaceChildren());
}
$('party-form').addEventListener('input', () => $('party-result').replaceChildren());
$('party-form').addEventListener('submit', (event) => {
  event.preventDefault();
  action(async () => {
    const key = $('party-hero').value;
    const priority = $('party-priority').value;
    renderParty(await api('party', { key, priority }));
  });
});
$('catalog-form').addEventListener('input', () => {
  showCatalogFields();
  updateButtons();
  $('catalog-result').replaceChildren();
  showCatalogProgress('');
});
$('catalog-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.session || state.catalog) return;
  action(async () => {
    $('catalog-result').replaceChildren();
    const batch = $('catalog-batch').checked;
    const common = {
      file: state.session.path,
      slots: $('catalog-slots').value ? Number($('catalog-slots').value) : null,
      fatebreaker: $('catalog-fatebreaker').checked,
    };
    const { id } = batch ? await api('catalogBatchStart', {
      ...common, seconds: $('catalog-unlimited').checked ? null : Number($('catalog-seconds').value),
      heroes: batchRows.map(({ hero, goal, cap, damage }) => ({
        key: $(hero).value, roleKey: $(goal).value, capPriority: selectedCap(cap, goal), damageScenario: damageScenario(damage),
        confirmedAbilities: confirmedAbilities($(hero).value),
      })),
    }) : await api('catalogStart', {
      ...common, key: $('catalog-character').value, roleKey: $('catalog-role').value, damageScenario: damageScenario('catalog'),
      capPriority: selectedCap('catalog-cap-priority', 'catalog-role'),
      confirmedAbilities: confirmedAbilities($('catalog-character').value),
    });
    state.catalog = { id, stopping: false };
    $('catalog-stop').textContent = batch ? 'Показать четыре результата' : 'Остановить и показать билд';
    showCatalogProgress('Читаем каталог и считаем первый набор…');
    pollCatalog(state.catalog);
  });
});
$('catalog-stop').addEventListener('click', () => {
  if (state.catalog) state.catalog.stopping = true;
  updateButtons();
});
$('build-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.session) return;
  action(async () => {
    const fields = ['build-character', 'build-role', 'build-shared', 'build-slots', 'build-restarts', 'build-cap-priority'].map($);
    const [character, role, shared, slots, restarts, cap] = fields;
    fields.forEach((control) => { control.disabled = true; });
    $('build-result').replaceChildren(panel('Подбор сигил', muted('Оптимизатор сравнивает наборы…')));
    try {
      renderBuild(await api('build', { file: state.session.path, key: character.value, roleKey: role.value,
        shared: shared.checked, slots: slots.value ? Number(slots.value) : null,
        restarts: restarts.value ? Number(restarts.value) : null, capPriority: cap.value,
        confirmedAbilities: confirmedAbilities(character.value),
        damageScenario: damageScenario('build') }));
    } catch (error) {
      $('build-result').replaceChildren();
      throw error;
    } finally {
      fields.forEach((control) => { control.disabled = false; });
    }
  });
});
$('upgrade-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.session) return;
  action(async () => {
    const scope = $('upgrade-character');
    scope.disabled = true;
    try {
      renderUpgrade(await api('upgrade', { file: state.session.path, key: scope.value }));
    } finally {
      scope.disabled = false;
    }
  });
});
$('setup-form').addEventListener('submit', (event) => {
  event.preventDefault();
  action(async () => {
    showSetup(await api('setupStart', {
      game: $('game-path').value, lang: $('language').value, force: $('setup-force').checked,
    }));
    scheduleSetupCheck();
  });
});

renderOverview();
renderSigils();
action(refresh);
