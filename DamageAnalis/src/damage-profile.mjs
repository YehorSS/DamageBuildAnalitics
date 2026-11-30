// Representative hit coefficients. The curves provide caps for coefficients,
// not the motion values of the fully equipped character's actual rotation.
export const damageSamples = [
  { key: 'normal', rate: 1, cap: 9999, share: 0.6 },
  { key: 'skill', rate: 5, cap: 59999, share: 0.3 },
  { key: 'sba', rate: 10, cap: 299999, share: 0.1 },
];

export function damageShares(base) {
  if (!base.abilityProfile) return damageSamples.map(({ share }) => share);
  const { skillShare } = base.abilityProfile;
  return [0.9 - skillShare, skillShare, 0.1];
}

export function damageBase(character, { attack, capBonus, crit } = {}) {
  return {
    ...character.base,
    atk: attack ?? character.base.atk,
    crit: crit ?? character.base.crit,
    externalCap: capBonus ?? 0,
    damageCaps: character.def?.damageCaps,
  };
}

const capGoals = { 'cap-normal': 'capNormal', 'cap-skill': 'capSkill', 'cap-sba': 'capSba' };

export function buildObjective(config, roleKey, capPriority, { allowCapOnly = false } = {}) {
  if (capPriority != null && capPriority !== '' && !Object.hasOwn(capGoals, capPriority)) {
    throw new Error('Выбери известный тип капа.');
  }
  if (allowCapOnly && Object.hasOwn(capGoals, roleKey)) {
    if (capPriority) throw new Error('Для сочетания с капом сначала выбери роль.');
    const capGoal = capGoals[roleKey];
    return { role: null, capGoal, weights: { [capGoal]: 1 } };
  }
  if (!Object.hasOwn(config.roles, roleKey)) throw new Error('Выбери роль из списка.');
  const role = config.roles[roleKey];
  if (!capPriority) return { role, capGoal: null, weights: role.weights };
  const capGoal = capGoals[capPriority];
  const weight = config.optimizer.capPriorityWeight ?? 0.5;
  const weights = { ...role.weights, [capGoal]: (role.weights[capGoal] ?? 0) + weight };
  return { role, capGoal, weights };
}
