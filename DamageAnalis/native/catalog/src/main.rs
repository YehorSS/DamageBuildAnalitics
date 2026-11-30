mod model;

use model::{Model, STAT_COUNT};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::{self, BufRead, Read, Write},
    sync::atomic::{AtomicBool, Ordering::Relaxed},
};

#[derive(Deserialize)]
struct Group {
    traits: Vec<(usize, u32)>,
    limit: usize,
    owned: usize,
    unique: Option<usize>,
}

#[derive(Deserialize)]
struct Input {
    groups: Vec<Group>,
    tables: Vec<Vec<Vec<(usize, f64)>>>,
    model: Model,
    slots: usize,
}

#[derive(Serialize)]
struct Report<'a> {
    chosen: &'a [usize],
    score: f64,
    grants: usize,
    evaluations: u64,
    done: bool,
    complete: bool,
}

// Index + capped level pairs are sorted, so equality compares full states.
#[derive(Hash, PartialEq, Eq)]
struct State {
    start: usize,
    repeated: usize,
    length: usize,
    uniques: Vec<usize>,
    levels: Vec<(usize, u32)>,
}

struct Search<'a> {
    input: Input,
    stopped: &'a AtomicBool,
    levels: Vec<u32>,
    active: Vec<usize>,
    uniques: Vec<usize>,
    chosen: Vec<usize>,
    counts: Vec<usize>,
    order: Vec<usize>,
    grants: usize,
    evaluations: u64,
    best: Vec<usize>,
    best_score: f64,
    best_grants: usize,
    seen: HashMap<State, usize>,
    output: io::StdoutLock<'a>,
}

impl Search<'_> {
    fn score(&mut self) -> f64 {
        self.evaluations += 1;
        let mut stats = [0.0; STAT_COUNT];
        for &index in &self.active {
            let rows = &self.input.tables[index];
            let row = &rows[(self.levels[index] as usize).min(rows.len() - 1)];
            for &(stat, value) in row {
                stats[stat] += value;
            }
        }
        self.input.model.score(stats)
    }

    fn push(&mut self, index: usize) {
        let group = &self.input.groups[index];
        self.grants += usize::from(self.counts[index] >= group.owned);
        self.counts[index] += 1;
        self.chosen.push(index);
        if let Some(unique) = group.unique {
            self.uniques.insert(
                self.uniques.partition_point(|&value| value < unique),
                unique,
            );
        }
        for &(trait_id, level) in &group.traits {
            if level == 0 {
                continue;
            }
            if self.levels[trait_id] == 0 {
                self.active.insert(
                    self.active.partition_point(|&value| value < trait_id),
                    trait_id,
                );
            }
            self.levels[trait_id] += level;
        }
    }

    fn pop(&mut self) {
        let index = self.chosen.pop().unwrap();
        let group = &self.input.groups[index];
        self.counts[index] -= 1;
        self.grants -= usize::from(self.counts[index] >= group.owned);
        if let Some(unique) = group.unique {
            self.uniques
                .remove(self.uniques.binary_search(&unique).unwrap());
        }
        for &(trait_id, level) in &group.traits {
            if level == 0 {
                continue;
            }
            self.levels[trait_id] -= level;
            if self.levels[trait_id] == 0 {
                self.active
                    .remove(self.active.binary_search(&trait_id).unwrap());
            }
        }
    }

    fn eligible(&self, index: usize) -> bool {
        let group = &self.input.groups[index];
        self.counts[index] < group.limit
            && group
                .unique
                .is_none_or(|unique| self.uniques.binary_search(&unique).is_err())
    }

    fn consider(&mut self, score: f64) {
        if score > self.best_score
            || score == self.best_score
                && (self.chosen.len() > self.best.len()
                    || self.chosen.len() == self.best.len() && self.grants < self.best_grants)
        {
            self.best.clone_from(&self.chosen);
            self.best_score = score;
            self.best_grants = self.grants;
        }
    }

    fn report(&mut self, done: bool) -> io::Result<()> {
        serde_json::to_writer(
            &mut self.output,
            &Report {
                chosen: &self.best,
                score: self.best_score,
                grants: self.best_grants,
                evaluations: self.evaluations,
                done,
                complete: done && !self.stopped.load(Relaxed),
            },
        )?;
        writeln!(self.output)?;
        self.output.flush()
    }

    fn seed(&mut self) -> io::Result<()> {
        let mut ranked = Vec::new();
        for index in 0..self.input.groups.len() {
            self.push(index);
            ranked.push((index, self.score()));
            self.pop();
        }
        ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
        self.order = ranked.into_iter().map(|(index, _)| index).collect();
        let baseline = self.score();
        self.consider(baseline);
        while self.chosen.len() < self.input.slots && !self.stopped.load(Relaxed) {
            let mut next = None;
            let mut highest = f64::NEG_INFINITY;
            let mut prefer_owned = false;
            for position in 0..self.order.len() {
                let index = self.order[position];
                if !self.eligible(index) {
                    continue;
                }
                let owned = self.counts[index] < self.input.groups[index].owned;
                self.push(index);
                let value = self.score();
                self.pop();
                if value > highest || value == highest && owned && !prefer_owned {
                    next = Some(index);
                    highest = value;
                    prefer_owned = owned;
                }
            }
            let Some(index) = next else { break };
            self.push(index);
            self.consider(highest);
        }
        let mut seed = self.chosen.clone();
        while !self.chosen.is_empty() {
            self.pop();
        }
        self.report(false)?;

        for _ in 0..2 {
            let mut improved = false;
            for slot in 0..seed.len() {
                if self.stopped.load(Relaxed) {
                    return Ok(());
                }
                for (position, &index) in seed.iter().enumerate() {
                    if position != slot {
                        self.push(index);
                    }
                }
                let mut replacement = seed[slot];
                let mut highest = f64::NEG_INFINITY;
                for position in 0..self.order.len() {
                    let index = self.order[position];
                    if !self.eligible(index) {
                        continue;
                    }
                    self.push(index);
                    let value = self.score();
                    self.consider(value);
                    self.pop();
                    if value > highest {
                        highest = value;
                        replacement = index;
                    }
                }
                improved |= seed[slot] != replacement;
                seed[slot] = replacement;
                while !self.chosen.is_empty() {
                    self.pop();
                }
            }
            self.report(false)?;
            if !improved {
                break;
            }
        }
        Ok(())
    }

    fn visit(&mut self, start: usize) -> io::Result<()> {
        if self.stopped.load(Relaxed) {
            return Ok(());
        }
        // Once the memo table is full, omit new keys. Exact enumeration is preserved.
        if self.seen.len() < 60_000 {
            let state = State {
                start,
                repeated: self.order.get(start).map_or(0, |&index| self.counts[index]),
                length: self.chosen.len(),
                uniques: self.uniques.clone(),
                levels: self
                    .active
                    .iter()
                    .map(|&id| {
                        (
                            id,
                            self.levels[id].min((self.input.tables[id].len() - 1) as u32),
                        )
                    })
                    .collect(),
            };
            if self
                .seen
                .get(&state)
                .is_some_and(|&grants| grants <= self.grants)
            {
                return Ok(());
            }
            self.seen.insert(state, self.grants);
        }
        let value = self.score();
        self.consider(value);
        if self.evaluations.is_multiple_of(65_536) {
            self.report(false)?;
        }
        if self.chosen.len() == self.input.slots {
            return Ok(());
        }
        for position in start..self.order.len() {
            if self.stopped.load(Relaxed) {
                break;
            }
            let index = self.order[position];
            if !self.eligible(index) {
                continue;
            }
            self.push(index);
            self.visit(position)?;
            self.pop();
        }
        Ok(())
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut line = String::new();
    io::stdin().lock().read_line(&mut line)?;
    let input: Input = serde_json::from_str(&line)?;
    static STOPPED: AtomicBool = AtomicBool::new(false);
    std::thread::spawn(|| {
        let _ = io::stdin().lock().read(&mut [0]);
        STOPPED.store(true, Relaxed);
    });
    let mut search = Search {
        levels: vec![0; input.tables.len()],
        counts: vec![0; input.groups.len()],
        active: Vec::new(),
        uniques: Vec::new(),
        chosen: Vec::new(),
        order: Vec::new(),
        grants: 0,
        evaluations: 0,
        best: Vec::new(),
        best_score: f64::NEG_INFINITY,
        best_grants: 0,
        seen: HashMap::new(),
        output: io::stdout().lock(),
        stopped: &STOPPED,
        input,
    };
    search.seed()?;
    search.visit(0)?;
    search.report(true)?;
    Ok(())
}
