use serde::Deserialize;

// Order shared with src/catalog-native.mjs. Keep formulas in sync with
// deriveMetrics and scoreMetrics in src/model.mjs.
pub const STAT_COUNT: usize = 39;
pub type Stats = [f64; STAT_COUNT];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Assumptions {
    crit_damage_multiplier: f64,
    weak_point_uptime: f64,
    back_attack_uptime: f64,
    supplementary_value: f64,
    war_elemental_bonus: f64,
    link_uptime: f64,
    sba_uptime: f64,
    defence_efficiency: f64,
}

#[derive(Deserialize)]
struct SupportFactors {
    cooldown: f64,
    healing: f64,
    sba: f64,
}

#[derive(Deserialize)]
pub struct Model {
    atk: f64,
    hp: f64,
    crit: f64,
    external_cap: f64,
    samples: [(f64, f64, f64); 3],
    healing_skills: bool,
    team: SupportFactors,
    assumptions: Assumptions,
    weights: Vec<(usize, f64)>,
}

impl Model {
    pub fn score(&self, stats: Stats) -> f64 {
        let [
            atk_flat,
            atk_pct,
            hp_flat,
            hp_pct,
            crit_rate,
            cap_all,
            cap_normal,
            cap_skill,
            cap_sba,
            dmg_dealt,
            weak,
            back,
            supplementary,
            elemental,
            attack_speed,
            charge_time,
            link_dmg,
            chain_dmg,
            sba_dmg,
            dmg_taken,
            def_pct,
            revive,
            stout,
            invincible,
            guard,
            debuff,
            regen,
            drain,
            healing,
            heal_cap,
            sba_gain,
            cooldown,
            link_gain,
            stun,
            hostility,
            crit_dmg,
            skill_dmg,
            supplementary_flat,
            post_cap_dmg,
        ] = stats;
        let a = &self.assumptions;
        let atk = (self.atk + atk_flat) * (1.0 + atk_pct / 100.0);
        let hp = (self.hp + hp_flat) * (1.0 + hp_pct / 100.0);
        let crit = (self.crit + crit_rate).clamp(0.0, 100.0);
        let raw = atk
            * (1.0 + dmg_dealt / 100.0)
            * (1.0 + (weak / 100.0) * a.weak_point_uptime + (back / 100.0) * a.back_attack_uptime);
        let crit_bonus = a.crit_damage_multiplier + crit_dmg / 100.0;
        let elemental = 1.0 + elemental * a.war_elemental_bonus;
        let echo =
            1.0 + (supplementary / 100.0) * a.supplementary_value + supplementary_flat / 100.0;
        let enhanced = 1.0 + post_cap_dmg / 100.0;
        let caps =
            [cap_normal, cap_skill, cap_sba].map(|specific| 1.0 + (cap_all + specific) / 100.0);
        let raw_bonuses = [1.0, 1.0 + skill_dmg / 100.0, 1.0 + sba_dmg / 100.0];
        let hit_rates = [
            1.0 + attack_speed / 100.0 + charge_time / 200.0,
            1.0 + cooldown / 100.0,
            1.0 + (sba_gain / 100.0) * a.sba_uptime,
        ];
        let average_hit = |normal: f64, critical: f64, cap: f64, chance: f64| {
            normal.min(cap) * (1.0 - chance / 100.0) + critical.min(cap) * (chance / 100.0)
        };
        let mut offense = 0.0;
        for (index, &(rate, base_cap, share)) in self.samples.iter().enumerate() {
            let normal = (raw * rate * raw_bonuses[index]).max(0.0);
            let cap = (base_cap * (caps[index] + self.external_cap)).max(0.0);
            let main = average_hit(normal, normal * (1.0 + crit_bonus), cap, crit);
            let average = main * elemental * enhanced * if index == 2 { 1.0 } else { echo };
            let reference = average_hit(
                self.atk * rate,
                self.atk * rate * (1.0 + a.crit_damage_multiplier),
                base_cap * (1.0 + self.external_cap),
                self.crit,
            );
            offense += share * average / reference.max(1.0) * hit_rates[index];
        }
        offense *= 1.0 + ((link_dmg + chain_dmg) / 100.0) * a.link_uptime;
        let mitigation = 1.0 / (1.0 - dmg_taken.clamp(0.0, 80.0) / 100.0);
        let survivability = (hp / self.hp)
            * mitigation
            * (1.0 + (def_pct / 100.0) * a.defence_efficiency)
            * (1.0
                + revive * 0.15
                + stout * 0.05
                + invincible * 0.03
                + (guard / 100.0) * 0.10
                + (debuff / 100.0) * 0.05);
        let healing_bonus = if self.healing_skills {
            (healing + heal_cap * 0.5) / 100.0
        } else {
            0.0
        };
        let sustain = 1.0 + (regen / 100.0) * 3.0 + (drain / 100.0) * 4.0 + healing_bonus;
        let support = 1.0
            + (sba_gain / 100.0) * self.team.sba
            + (cooldown / 100.0) * self.team.cooldown
            + healing_bonus * self.team.healing
            + (link_gain / 100.0) * 0.4
            + stun / 400.0;
        let aggro = (1.0 + hostility / 25.0).clamp(0.3, 3.0);
        let metrics = [
            offense,
            survivability,
            sustain,
            support,
            aggro,
            1.0 + (cap_all + cap_normal) / 100.0,
            1.0 + (cap_all + cap_skill) / 100.0,
            1.0 + (cap_all + cap_sba) / 100.0,
        ];
        self.weights
            .iter()
            .filter(|&&(index, _)| metrics[index].is_finite())
            .map(|&(index, weight)| weight * metrics[index].max(0.01).ln())
            .sum()
    }
}
