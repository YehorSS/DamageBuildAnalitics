// AI reliability is an editorial estimate. Utility values describe each kit
// on a 0–3 scale, using the character pages and AI guides as references:
// https://relink.gbf.wiki/Skills
// https://relink.martyw.dev/
// https://grindnstrat.com/granblue-fantasy-relink-endless-ragnarok-best-ai-party-guide/
// https://endlessragnarok.wiki/guides/ai-party-guide/

const captain = {
  damage: 2, utility: { buff: 2, debuff: 3, heal: 2, protect: 2, stun: 1 },
  note: 'Rage усиливает атаку. Miserable Mist ослабляет врага, Panacea лечит.',
};

const profiles = {
  PL0000: captain,
  PL0100: captain,
  PL0200: { damage: 2, utility: { heal: 1, protect: 3, control: 2 }, note: 'Light Wall защищает команду, Frozen Blade даёт заморозку.' },
  PL0300: { damage: 2, ranged: true, utility: { debuff: 1, stun: 1 }, note: 'Держит дистанцию и продолжает стрелять, когда босс уходит из ближнего боя.' },
  PL0400: { damage: 2, ranged: true, needs: 'control', utility: { control: 2, heal: 1, stun: 2 }, note: 'Stargaze наносит урон с дистанции. Lightning даёт паралич.' },
  PL0500: { damage: 3.4, ranged: true, utility: { control: 3, heal: 1, stun: 3 }, note: 'Стреляет с дистанции, ловит босса Paralyzing Bullet и помогает заполнить шкалу оглушения.' },
  PL0600: { damage: 1.8, ranged: true, utility: { buff: 2, heal: 2, protect: 2 }, note: 'Розы усиливают союзников в своей зоне. Rose Barrier помогает держать оборону.' },
  PL0700: { damage: 1.9, ranged: true, utility: { debuff: 2, heal: 1, control: 2, stun: 2 }, note: 'Blaues Gespenst снижает защиту, а Purge Spirits помогает оглушить цель.' },
  PL0800: { damage: 2.9, utility: { control: 3, stun: 1 }, note: 'Kaltzwinger замораживает цель. Быстрые атаки поддерживают давление вблизи.' },
  PL0900: { damage: 1.8, utility: { protect: 3, stun: 2 }, note: 'Rampart даёт окно неуязвимости. Vane полезен, когда отряду нужна защита.' },
  PL1000: { damage: 2.8, needs: 'control', utility: { buff: 2, control: 1, stun: 2 }, note: 'Flammenmarsch усиливает команду, а заряженный Schlacht помогает наказывать босса в открытое окно.' },
  PL1100: { damage: 2.9, utility: { debuff: 2, heal: 1, protect: 3, stun: 3 }, note: 'Mirage снижает входящий урон команды, Salvator даёт иммунитет к дебаффам и Drain.' },
  PL1200: { damage: 3, utility: { stun: 2 }, note: 'Быстрый ближний DPS. Освобождает слоты отряда для героев с баффами и лечением.' },
  PL1300: { damage: 2.8, utility: { protect: 2 }, note: 'Hymn of the Hundreds помогает защитить отряд, если накоплены метки Triple Shroud.' },
  PL1400: { damage: 2.5, needs: 'control', utility: { stun: 1 }, note: 'Давит в ближнем бою. Лучше реализует комбо, пока босс обездвижен.' },
  PL1500: { damage: 1.6, needs: 'control', utility: { stun: 2 }, note: 'Силен, когда цель стоит на месте и есть время зарядить удар.' },
  PL1600: { damage: 3.4, utility: { buff: 2, control: 2, stun: 1 }, note: 'Надёжный ближний DPS. Signo Drive усиливает атаку команды, Wingclipper даёт паралич.' },
  PL1700: { damage: 2, needs: 'control', utility: { stun: 2 }, note: 'Тяжёлые заряженные атаки. Лучше всего попадает в длинные окна урона.' },
  PL1800: { damage: 2.7, ranged: true, utility: { buff: 3, debuff: 2, heal: 3, protect: 1 }, note: 'Phantasmagoria баффает группу, Reinforce лечит, Rhizomata поднимает союзника.' },
  PL1900: { damage: 2.6, utility: { stun: 2 }, note: 'Добавляет ближний урон и оглушение, особенно в форме дракона.' },
  PL2100: { damage: 3.5, utility: { stun: 1 }, note: 'Надёжный DPS с сильными окнами урона. Подходит отряду, где поддержка уже закрыта.' },
  PL2200: { damage: 2.3, utility: { buff: 1, stun: 2 }, note: 'Атакует вместе с аватаром и помогает оглушать босса.' },
  PL2300: { damage: 2.9, ranged: true, needs: 'debuff', utility: { debuff: 3, control: 1 }, note: 'Держит дальний бой и накладывает дебаффы. Clincher выигрывает от нескольких дебаффов на цели.' },
  PL2400: { damage: 2.9, utility: { stun: 3 }, note: 'Тяжёлые удары и контратаки помогают быстро оглушить босса.' },
  PL2500: { damage: 3, ranged: true, utility: { debuff: 2, heal: 2, protect: 2, stun: 2 }, note: 'Spear of Legends снижает защиту. Stave of Divinity лечит, Paeanic Aegis даёт окно защиты.' },
  PL2600: { damage: 3, utility: { stun: 1 }, note: 'Ближний DPS. Её урон помогает группе, где уже есть лечение и контроль.' },
  PL2700: { damage: 3, ranged: true, utility: { control: 2, stun: 2 }, note: 'Держит давление огнестрельными атаками с дистанции и помогает контролировать цель.' },
  PL2800: { damage: 2.5, needs: 'control', utility: { stun: 2 }, note: 'Усиливает умения через Strength Gains. Контроль цели даёт время разыграть комбо.' },
  PL2900: { damage: 2.8, utility: { stun: 2 }, note: 'Быстро возвращается к цели через телепорт и добавляет урон в ближнем бою.' },
};

const utilityNames = {
  buff: 'Баффы', debuff: 'Дебаффы', heal: 'Лечение и спасение', protect: 'Защита',
  control: 'Контроль', stun: 'Оглушение',
};
const priorities = {
  balanced: { damage: 1, buff: 0.55, debuff: 0.65, heal: 0.65, protect: 0.45, control: 0.65, stun: 0.35 },
  damage: { damage: 1.35, buff: 0.75, debuff: 0.9, heal: 0.22, protect: 0.16, control: 0.65, stun: 0.45 },
  survival: { damage: 0.7, buff: 0.32, debuff: 0.4, heal: 1.05, protect: 1.05, control: 0.75, stun: 0.35 },
};
const rosterGroup = (key) => key === 'PL0100' ? 'PL0000' : key;

export function partyRoster(gameData) {
  return Object.values(gameData.characters)
    .filter(({ key }) => Object.hasOwn(profiles, key))
    .map(({ key, name }) => ({ key, name: name || key }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function coverage(power) {
  return power.sort((a, b) => b - a).reduce((sum, value, index) => sum + value * 0.28 ** index, 0);
}

export function rankParties(roster, key, priority) {
  const hero = roster.find((character) => character.key === key);
  if (!hero) throw new Error('Выбери героя из списка.');
  if (!Object.hasOwn(priorities, priority)) throw new Error('Выбери приоритет отряда.');
  const heroProfile = profiles[hero.key];
  const weights = priorities[priority];
  // Gran and Djeeta share a kit and occupy one Captain slot.
  const allies = [...new Map(roster.filter((character) => rosterGroup(character.key) !== rosterGroup(key))
    .map((character) => [rosterGroup(character.key), character])).values()];
  const teams = [];

  function assess(selected) {
    const companions = selected.map((character) => profiles[character.key]);
    const ranged = companions.filter((profile) => profile.ranged).length;
    const damage = weights.damage * companions.reduce((sum, profile) => sum + profile.damage, 0);
    const utility = Object.entries(utilityNames).map(([kind, label]) => {
      const leader = heroProfile.utility[kind] ?? 0;
      const fit = kind === heroProfile.needs ? 1.45 : 1;
      const added = coverage([leader, ...companions.map((profile) => profile.utility[kind] ?? 0)]) - leader;
      return { label, value: added * weights[kind] * fit };
    });
    // A melee leader benefits more from coverage when a boss moves out of reach.
    const rangeBonus = (heroProfile.ranged ? 0.25 : 0.85) * Math.min(1, ranged);
    return {
      members: selected.map((character, index) => ({
        ...character, note: companions[index].note,
        utility: Object.entries(utilityNames).filter(([type]) => companions[index].utility[type] >= 2)
          .map(([, label]) => label),
      })),
      score: damage + rangeBonus + utility.reduce((sum, item) => sum + item.value, 0),
      strengths: utility.filter((item) => item.value > 0.5).sort((a, b) => b.value - a.value)
        .slice(0, 3).map((item) => item.label),
    };
  }

  for (let first = 0; first < allies.length - 2; first++) {
    for (let second = first + 1; second < allies.length - 1; second++) {
      for (let third = second + 1; third < allies.length; third++) {
        teams.push(assess([allies[first], allies[second], allies[third]]));
      }
    }
  }
  teams.sort((a, b) => b.score - a.score);
  return { hero, checked: teams.length, teams: teams.slice(0, 5) };
}
