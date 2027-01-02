//! A program that ends after a few samples. A function that does most of the work can have none of
//! them, and is then missing from the scan. How often a sampler wakes up in a short run is up to the
//! runtime and the machine, and nothing here changes that: the program is profiled again until there
//! are enough samples, and the profile is the mean of the runs. The collectors for native Windows
//! programs and for Dart run a short program again for the same reason.

use fa_core::profile::{IoKind, RunSample};
use fa_core::protocol::ProbeReport;
use std::time::{Duration, Instant};

/// With this many samples no other run is needed.
const ENOUGH: u64 = 20;
/// Profiling runs in all, the first one included.
const RUNS: usize = 5;
/// No other run starts this long after the first one did.
const LONG: Duration = Duration::from_secs(10);

/// What is kept of one profiling run: its sample, reports and problems.
pub(super) type Profiled = (RunSample, Vec<ProbeReport>, Vec<String>);

/// The samples of a run that may be taken again: of one process, whose probe counts them, and which
/// asked nothing of a database, a server or another program. Those would be asked once more.
fn samples(reports: &[ProbeReport]) -> Option<u64> {
    let [report] = reports else { return None };
    let asks = |kind| matches!(kind, IoKind::Sql | IoKind::Http | IoKind::Subprocess);
    report.samples.filter(|_| !report.io.iter().any(|io| asks(io.kind)))
}

/// Calls `again` with the samples there are, until they are enough or a limit is met, and makes `run`
/// the mean of all runs. `again` gives `None` for a run that says nothing about the first one. Returns
/// what to tell about it when there was more than one run.
pub(super) fn fill(
    run: &mut Profiled,
    began: Instant,
    mut again: impl FnMut(u64) -> anyhow::Result<Option<Profiled>>,
) -> anyhow::Result<Option<String>> {
    let Some(mut total) = samples(&run.1) else { return Ok(None) };
    let mut more = Vec::new();
    while total < ENOUGH && 1 + more.len() < RUNS && began.elapsed() < LONG {
        let Some(next) = again(total)? else { break };
        let Some(found) = samples(&next.1) else { break };
        total += found;
        more.push(next);
    }
    if more.is_empty() {
        return Ok(None);
    }
    let runs = 1 + more.len();
    average(run, more);
    let few = if total < ENOUGH { " That is too few to see every function. Give the command more work." } else { "" };
    Ok(Some(format!(
        "The program ends after few samples, so {runs} profiling runs were averaged, with {total} samples in all.{few}"
    )))
}

/// Gives every report its part of the mean, so that the reports add up to one run when they are merged.
/// Only sampled times are spread over the runs. What the probe counts and times exactly (outside calls,
/// imports, allocations, tests) stays as the first run had it.
fn average(run: &mut Profiled, more: Vec<Profiled>) {
    let runs = (1 + more.len()) as f64;
    let (sample, reports, problems) = run;
    for (other, found, noted) in more {
        sample.wall_s += other.wall_s;
        sample.cpu_s = sample.cpu_s.zip(other.cpu_s).map(|(a, b)| a + b);
        sample.peak_rss_bytes = sample.peak_rss_bytes.max(other.peak_rss_bytes);
        reports.extend(found);
        problems.extend(noted);
    }
    sample.wall_s /= runs;
    sample.cpu_s = sample.cpu_s.map(|cpu| cpu / runs);

    // The merge takes the longest of these: with the mean in every report that is the mean.
    let watched = reports.iter().map(|r| r.watched_s).sum::<f64>() / runs;
    let ran = reports.iter().map(|r| r.ran_s).sum::<Option<f64>>().map(|ran| ran / runs);
    let pid = reports[0].pid;
    for (n, report) in reports.iter_mut().enumerate() {
        report.watched_s = watched;
        report.ran_s = ran;
        for f in &mut report.functions {
            f.self_s /= runs;
            f.total_s /= runs;
            f.lines.iter_mut().for_each(|(_, spent)| *spent /= runs);
        }
        report.edges.iter_mut().for_each(|edge| edge.total_s /= runs);
        report.stacks.iter_mut().for_each(|stack| stack.self_s /= runs);
        if n > 0 {
            // The same process as far as the scan is concerned.
            report.pid = pid;
            report.io.clear();
            report.imports.clear();
            report.allocs.clear();
            report.tests.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::{ProfileMeta, assemble};
    use fa_core::profile::{Edge, Stack};
    use fa_core::protocol::{ProbeFunction, ProbeImport, ProbeIo};

    fn f(name: &str, self_s: f64, total_s: f64) -> ProbeFunction {
        ProbeFunction {
            file: "app.js".into(),
            name: name.into(),
            line: 1,
            project: true,
            self_s,
            total_s,
            lines: vec![(2, self_s)],
            ..ProbeFunction::default()
        }
    }

    /// One run of `wall` seconds with these samples and functions, the second called by the first. The
    /// program itself ran for half of that, and the sampler for a quarter.
    fn run(samples: u64, wall: f64, functions: Vec<ProbeFunction>) -> Profiled {
        let stacks =
            vec![Stack { frames: (0..functions.len() as u32).collect(), self_s: functions.last().unwrap().self_s }];
        let edges = if functions.len() > 1 {
            vec![Edge { caller: 0, callee: 1, total_s: functions[1].total_s, calls: None }]
        } else {
            Vec::new()
        };
        let report = ProbeReport {
            pid: samples as u32,
            samples: Some(samples),
            watched_s: wall / 4.0,
            ran_s: Some(wall / 2.0),
            functions,
            edges,
            stacks,
            io: vec![ProbeIo {
                kind: IoKind::FileRead,
                key: "a.txt".into(),
                count: 3,
                total_s: 0.01,
                ..ProbeIo::default()
            }],
            imports: vec![ProbeImport { module: "lib".into(), self_s: 0.02, total_s: 0.02, ..ProbeImport::default() }],
            ..ProbeReport::default()
        };
        let sample =
            RunSample { wall_s: wall, cpu_s: Some(wall), peak_rss_bytes: Some(samples), ..RunSample::default() };
        (sample, vec![report], Vec::new())
    }

    /// Fills `first` from `others` and says how often another run was asked for.
    fn filled(first: &mut Profiled, others: Vec<Option<Profiled>>) -> (usize, Option<String>) {
        let (mut asked, mut others) = (0, others.into_iter());
        let note = fill(first, Instant::now(), |_| {
            asked += 1;
            Ok(others.next().expect("a run too many"))
        });
        (asked, note.unwrap())
    }

    #[test]
    fn several_runs_give_the_mean_of_one_and_nothing_twice() {
        // `work` has no sample in the first run. By hand, over three runs: main 0.3 + 0.1 + 0.2 and work
        // 0 + 0.5 + 0.1 of its own, main 0.3 + 0.6 + 0.3 in all. The runs took 1, 2 and 3 seconds.
        let mut all = run(6, 1.0, vec![f("main", 0.3, 0.3)]);
        let second = run(8, 2.0, vec![f("main", 0.1, 0.6), f("work", 0.5, 0.5)]);
        let third = run(7, 3.0, vec![f("main", 0.2, 0.3), f("work", 0.1, 0.1)]);
        let (asked, note) = filled(&mut all, vec![Some(second), Some(third)]);
        assert_eq!(asked, 2);
        assert_eq!(
            note.unwrap(),
            "The program ends after few samples, so 3 profiling runs were averaged, with 21 samples in all."
        );
        assert!(all.1.iter().all(|r| r.pid == 6));

        let (sample, reports, _) = all;
        assert_eq!((sample.wall_s, sample.cpu_s, sample.peak_rss_bytes), (2.0, Some(2.0), Some(8)));
        let meta = ProfileMeta { sample, clean_wall_s: Some(0.1), ..ProfileMeta::default() };
        let p = assemble(&reports, &[], None, meta.clone());
        let near = |a: f64, b: f64| assert!((a - b).abs() < 1e-12, "{a} is not {b}");
        let (main, work) = (p.function("app.js::main").unwrap(), p.function("app.js::work").unwrap());
        near(main.self_s, 0.2);
        near(main.total_s, 0.4);
        near(main.lines[&2], 0.2);
        near(work.self_s, 0.2);
        near(work.total_s, 0.2);
        assert_eq!(p.edges.len(), 1);
        near(p.edges[0].total_s, 0.2);
        near(p.stacks.iter().map(|s| s.self_s).sum(), 0.3);
        near(p.wall(), 1.0);
        // A process that does not know when it was started has only the time the sampler saw.
        let unknown: Vec<_> = reports.iter().map(|r| ProbeReport { ran_s: None, ..r.clone() }).collect();
        near(assemble(&unknown, &[], None, meta).wall(), 0.5);
        assert_eq!((p.io.len(), p.io[0].count, p.io[0].total_s), (1, 3, 0.01));
        assert_eq!((p.imports.len(), p.imports[0].total_s), (1, 0.02));
    }

    #[test]
    fn only_a_short_profile_is_taken_again_and_only_up_to_the_limits() {
        let short = || run(4, 0.1, vec![f("main", 0.1, 0.1)]);
        let asked = |samples: u64| {
            let mut first = run(samples, 0.1, vec![f("main", 0.1, 0.1)]);
            filled(&mut first, vec![Some(short()); 9]).0
        };
        assert_eq!([asked(0), asked(3), asked(12), asked(16), asked(19)], [4, 4, 2, 1, 1]);
        assert_eq!([asked(20), asked(500)], [0, 0]);

        let (_, note) = filled(&mut short(), vec![Some(run(1, 0.1, vec![f("main", 0.1, 0.1)])); 4]);
        assert!(
            note.unwrap()
                .ends_with("8 samples in all. That is too few to see every function. Give the command more work.")
        );

        let began = Instant::now().checked_sub(LONG).unwrap();
        let note = fill(&mut short(), began, |_| panic!("the first run took too long for another")).unwrap();
        assert_eq!(note, None);
    }

    #[test]
    fn a_run_that_cannot_be_compared_ends_it_and_changes_nothing() {
        let first = run(4, 0.1, vec![f("main", 0.1, 0.1)]);
        let several = (first.0.clone(), vec![first.1[0].clone(), first.1[0].clone()], Vec::new());
        for other in [None, Some(several)] {
            let mut all = first.clone();
            assert_eq!(filled(&mut all, vec![other]), (1, None));
            assert_eq!(all, first);
        }
    }

    #[test]
    fn what_cannot_be_run_again_freely_is_run_once() {
        let with = |change: &dyn Fn(&mut ProbeReport)| {
            let mut first = run(4, 0.1, vec![f("main", 0.1, 0.1)]);
            change(&mut first.1[0]);
            samples(&first.1)
        };
        assert_eq!(with(&|_| {}), Some(4), "reading a file is no reason");
        assert_eq!(with(&|r| r.samples = None), None, "a probe that does not count");
        for kind in [IoKind::Sql, IoKind::Http, IoKind::Subprocess] {
            assert_eq!(with(&|r| r.io.push(ProbeIo { kind, ..ProbeIo::default() })), None, "{kind:?}");
        }
        let report = run(4, 0.1, vec![f("main", 0.1, 0.1)]).1.remove(0);
        assert_eq!(samples(&[report.clone(), report]), None, "several processes");
        assert_eq!(samples(&[]), None);
    }
}
