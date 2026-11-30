// Console rendering. Kept separate so the analysis code stays free of layout.

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code) => (s) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : String(s));

export const c = {
  bold: wrap(1),
  dim: wrap(2),
  red: wrap(31),
  green: wrap(32),
  yellow: wrap(33),
  blue: wrap(36),
  magenta: wrap(35),
  plain: (s) => String(s),
};

/** Visible width, ignoring ANSI escapes. */
const width = (s) => String(s).replace(/\u001b\[[0-9;]*m/g, '').length;
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));
const padStart = (s, n) => ' '.repeat(Math.max(0, n - width(s))) + String(s);

export function heading(title) {
  return `\n${c.bold(title)}\n${c.dim('─'.repeat(Math.max(8, width(title))))}`;
}

export function table(rows, { align = [] } = {}) {
  if (rows.length === 0) return '';
  const cols = Math.max(...rows.map((r) => r.length));
  const widths = new Array(cols).fill(0);
  for (const row of rows) {
    for (let i = 0; i < cols; i++) widths[i] = Math.max(widths[i], width(row[i] ?? ''));
  }
  return rows
    .map((row) =>
      row
        .map((cell, i) => (align[i] === 'right' ? padStart(cell ?? '', widths[i]) : pad(cell ?? '', widths[i])))
        .join('  ')
        .trimEnd()
    )
    .join('\n');
}

const pct = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
const mult = (v) => `${v.toFixed(3)}x`;

/** `lowerIsBetter` flips the colouring for stats like damage taken. */
export function formatDelta(before, after, lowerIsBetter = false) {
  if (!Number.isFinite(before) || before === 0) return c.dim('—');
  const change = after / before - 1;
  if (Math.abs(change) < 0.0005) return c.dim('без изменений');
  const good = lowerIsBetter ? change < 0 : change > 0;
  return good ? c.green(pct(change)) : c.red(pct(change));
}

const ROLE_METRIC_LABEL = {
  offense: 'Урон',
  survivability: 'Выживаемость',
  sustain: 'Восстановление',
  support: 'Поддержка',
  aggro: 'Агро',
};

export function metricsTable(current, proposed) {
  const rows = [[c.dim('метрика'), c.dim('сейчас'), c.dim('предложено'), c.dim('разница')]];
  for (const [key, label] of Object.entries(ROLE_METRIC_LABEL)) {
    rows.push([
      label,
      mult(current.metrics[key]),
      mult(proposed.metrics[key]),
      formatDelta(current.metrics[key], proposed.metrics[key]),
    ]);
  }
  return table(rows, { align: [] });
}

export function statsTable(current, proposed) {
  const rows = [[c.dim('стат'), c.dim('сейчас'), c.dim('предложено'), c.dim('разница')]];
  const add = (label, a, b, fmt = (x) => Math.round(x).toLocaleString('ru-RU')) => {
    rows.push([label, fmt(a), fmt(b), formatDelta(a, b)]);
  };
  add('ATK', current.metrics.detail.atk, proposed.metrics.detail.atk);
  add('HP', current.metrics.detail.hp, proposed.metrics.detail.hp);
  for (const [key, label] of [['normal', 'Обычная атака'], ['skill', 'Умение'], ['sba', 'SBA']]) {
    const before = current.metrics.detail.damage[key];
    const after = proposed.metrics.detail.damage[key];
    add(label + ' до капа', before.raw, after.raw);
    add(label + ' после капа', before.main, after.main);
  }
  rows.push([
    'Crit',
    `${current.metrics.detail.crit.toFixed(1)}%`,
    `${proposed.metrics.detail.crit.toFixed(1)}%`,
    formatDelta(1 + current.metrics.detail.crit / 100, 1 + proposed.metrics.detail.crit / 100),
  ]);
  rows.push([
    'DMG Cap',
    `+${current.metrics.detail.capEffective.toFixed(0)}%`,
    `+${proposed.metrics.detail.capEffective.toFixed(0)}%`,
    formatDelta(1 + current.metrics.detail.capEffective / 100, 1 + proposed.metrics.detail.capEffective / 100),
  ]);
  // `mitigation` is an effective-HP multiplier; damage taken is its inverse.
  const takenNow = 1 / current.metrics.detail.mitigation;
  const takenNew = 1 / proposed.metrics.detail.mitigation;
  rows.push([
    'Урон получаемый',
    `x${takenNow.toFixed(3)}`,
    `x${takenNew.toFixed(3)}`,
    formatDelta(takenNow, takenNew, true),
  ]);
  return table(rows);
}

export function sigilLine(sigil) {
  const traits = sigil.traitNames
    .map((t) => `${t.name} ${c.dim(`lv${t.level}`)}`)
    .join(c.dim(' + '));
  return { name: sigil.name, level: `lv${sigil.level}`, traits };
}

export function loadoutTable(sigils) {
  const rows = [[c.dim('#'), c.dim('сигил'), c.dim('ур.'), c.dim('трейты')]];
  sigils.forEach((s, i) => {
    const l = sigilLine(s);
    rows.push([c.dim(String(i + 1).padStart(2)), l.name, l.level, l.traits]);
  });
  return table(rows);
}

/** What the player has to physically change in the menu. */
export function changePlan(currentSigils, proposedSigils) {
  const currentUnits = new Set(currentSigils.map((s) => s.unit));
  const proposedUnits = new Set(proposedSigils.map((s) => s.unit));
  const remove = currentSigils.filter((s) => !proposedUnits.has(s.unit));
  const addSigils = proposedSigils.filter((s) => !currentUnits.has(s.unit));
  const kept = proposedSigils.filter((s) => currentUnits.has(s.unit));
  return { remove, add: addSigils, kept };
}

export function traitBreakdown(traits, limit = 20) {
  const rows = [[c.dim('трейт'), c.dim('ур.'), c.dim('кап'), c.dim('эффект')]];
  for (const t of traits.slice(0, limit)) {
    const effect = Object.entries(t.contribution)
      .filter(([, v]) => Math.abs(v) > 0.0001)
      .map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${Number(v.toFixed(2))}`)
      .join(', ');
    const level = t.overCap
      ? `${c.yellow(String(t.level))}${c.dim(`(+${t.wasted} впустую)`)}`
      : String(t.level);
    rows.push([t.name, level, c.dim(String(t.cap)), effect || c.dim('не оцифрован')]);
  }
  return table(rows);
}
