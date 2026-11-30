export function describeAbilities(save, gameData, character, states) {
  const definitions = (gameData.abilities ?? []).filter((ability) => ability.character === character.key);
  const known = new Set(definitions.map(({ hash }) => hash));
  const equipped = new Set(save.equippedAbilityIds(character.unit, known));
  return definitions.map((ability) => ({
    ...ability,
    equipped: equipped.has(ability.hash),
    state: equipped.has(ability.hash) || ability.starter || states.get(ability.hash) === true
      ? 'open' : states.get(ability.hash) === false ? 'locked' : 'unknown',
  }));
}

export function chooseAbilities(abilities = [], weights, confirmed = []) {
  if (!Array.isArray(confirmed) || confirmed.some((key) => typeof key !== 'string' ||
      !abilities.some((ability) => ability.key === key && ability.state !== 'locked'))) {
    throw new Error('Указана закрытая или неизвестная способность героя.');
  }
  const available = abilities.filter(({ state, key }) => state === 'open' || (state === 'unknown' && confirmed.includes(key)));
  const damage = (weights.offense ?? 0) + (weights.capSkill ?? 0);
  const defence = weights.survivability ?? 0;
  const sustain = weights.sustain ?? 0;
  const support = weights.support ?? 0;
  const selected = available.map((ability) => {
    const teamEffects = ability.teamEffects ?? [];
    const teamValue = teamEffects.reduce((value, effect) => value + (teamEffectWeights[effect] ?? 0), 0);
    return {
      ability,
      score: Number(Boolean(ability.damage)) * (0.15 + damage) +
        Number(Boolean(ability.buff)) * damage * 0.25 +
        Number(Boolean(ability.heal)) * (sustain + defence * 0.35) +
        Number(Boolean(ability.protect)) * defence +
        Number(Boolean(ability.aggro)) * (weights.aggro ?? 0) +
        Number(Boolean(ability.control)) * defence * 0.35 +
        teamValue * support,
    };
  }).sort((a, b) => b.score - a.score || Number(b.ability.equipped) - Number(a.ability.equipped))
    .slice(0, 4).map(({ ability }) => ability);
  const counts = {
    attack: selected.filter((ability) => ability.damage).length,
    heal: selected.filter((ability) => ability.heal).length,
    team: selected.filter((ability) => ability.teamEffects?.length).length,
  };
  const effects = new Set(selected.flatMap((ability) => ability.teamEffects ?? []));
  const unknown = abilities.filter((ability) => ability.state === 'unknown' && !confirmed.includes(ability.key)).length;
  return {
    selected, available: available.length,
    teamEffects: [...effects].map((effect) => teamEffectLabels[effect]),
    unknown,
    profile: selected.length ? {
      skillShare: counts.attack * 0.10,
      healingSkills: counts.heal > 0 || effects.has('heal'),
      team: {
        cooldown: counts.team * 0.35,
        healing: effects.has('heal') ? 0.6 : 0,
        sba: effects.has('sba') ? 0.95 : 0.6,
      },
    } : null,
  };
}
const teamEffectLabels = {
  buff: 'Усиление отряда', protection: 'Защита отряда', heal: 'Лечение союзников',
  revive: 'Спасение союзников', debuff: 'Ослабление врагов', dispel: 'Снятие бафов с врагов',
  control: 'Контроль', stun: 'Оглушение', sba: 'Передача шкалы SBA',
};

const teamEffectWeights = {
  buff: 1.2, protection: 1.1, heal: 1, revive: 0.9, debuff: 1.1,
  dispel: 0.7, control: 1.1, stun: 0.55, sba: 0.9,
};

const defaultSupportFactors = { cooldown: 0.8, healing: 0, sba: 0.6 };
export const supportFactors = (profile) => profile?.team ?? defaultSupportFactors;
