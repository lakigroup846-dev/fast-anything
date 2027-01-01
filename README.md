# Fast Anything × River Pilot

**English (default)** · **[Русский](README.ru.md)**

[Overview](#overview) · [Capabilities](#what-is-available) · [Quick start](#quick-start) · [Comparison](#open-source-comparison) · [Roadmap](#roadmap) · **[CLI reports](https://lakigroup846-dev.github.io/fast-anything/reports/)**

> **Verified code optimizations in River Pilot:** measure a command, find a hot spot, test a patch in a private copy, prove the improvement, and review the diff.

We develop **Fast Anything integration for River Pilot**. Instead of just receiving a “this might be slow” suggestion, you can see a measured result: what changed, how much faster it became, how much memory was saved, and whether its behavior was preserved. This gives Kimi, DeepSeek, and other agents a safe working cycle: **propose → verify → present → apply only with user approval**.

## Overview

The foundation is [Fast Anything](https://github.com/EL4CTEO/fast-anything): a local profiler and optimizer with real-call replay, behavior checks, and fault detectors. Our layer integrates it with River Pilot in a single workflow:

![River Pilot integration cycle: invoke the CLI, measure, trial in a private copy, verify, diff and report, obtain user approval, and only then apply.](integration/diagrams/workflow.en.svg)

[Open the diagram](integration/diagrams/workflow.en.svg) · [Open the program reports →](https://lakigroup846-dev.github.io/fast-anything/reports/)

**Want measured results rather than just a description? [Open the original HTML reports →](https://lakigroup846-dev.github.io/fast-anything/reports/)**

Your working project remains unchanged without a separate `apply` command. Measurement state lives outside the project, in `~/.fast-anything`.

<details>
<summary>What does “verified optimization” mean?</summary>

The tool checks tests and output, replays real function calls, tests detectors against deliberately introduced faults (“mutants”), and evaluates confidence intervals and measurement noise. The result may be `verified`, `rejected`, or `inconclusive`: an absence of demonstrated improvement is reported honestly.

This is verification for a specific workload, not a mathematical proof of correctness or a replacement for review. Always review the diff and project tests before applying a patch.

</details>

## What is available

| Available | Benefit |
|---|---|
| River Pilot integration | Four skills in `~/.agents/skills/`: `fast-anything`, `fast-optimize`, `fast-resources`, `fast-verify` |
| CLI instead of MCP | `fast-anything ... --json --compact` commands work without an MCP client |
| Linux x64 installation | A script installs Node 24, the CLI, and skills into user directories |
| Model workflows — **CLI 4.0.1** | The complete cycle was verified separately with **Kimi K3.1-Pro** and **DeepSeek V4.1-Flash**; it has not been repeated on 4.5.0 |
| Six demos — **CLI 4.0.1** | Previously passed `speed`, `cpu`, `memory`, `resources`, `leaks`, and `matrix`; these results do not carry over to 4.5.0 automatically |
| Keeping development separate from the base | Upstream is pinned to an exact commit; our materials live in [`integration/`](integration/README.md) |

In the reference runs of the standard `ts-invoices` example, both models independently completed `inspect → scan → context → plan → go` and achieved `verified`: **4.234×** for Kimi and **4.253×** for DeepSeek. This is the result for one example, not a promise of the same improvement on every project.

This branch imports **Fast Anything 4.5.0 and subsequent upstream fixes**: child-process diagnostics, `compare`, `scale`, `noise`, a separate `--confirm` for the selected patch, and updated language capabilities. [Migration guide](docs/migrating-from-v4.md) · [4.5.0 changes](CHANGELOG.md). Node **24.14+** is required.

The Kimi and DeepSeek measurements below belong to **CLI 4.0.1**; they are historical results, not a repeat verification of 4.5.0.

### One example, two measured results

![Execution-time medians before and after optimization: Kimi improved from 1661.1 ms to 392.3 ms, 4.234x; DeepSeek from 1688.6 ms to 397.1 ms, 4.253x.](integration/diagrams/results.en.svg)

[Open the chart](integration/diagrams/results.en.svg)

The `formatTotals` optimization reuses `Intl.NumberFormat`. Each run includes five executions per series; exact values, CPU, memory, and behavior checks are in the [original Fast Anything HTML reports](https://lakigroup846-dev.github.io/fast-anything/reports/) and their [source JSON](integration/evidence/).

## Quick start

```sh
git clone https://github.com/lakigroup846-dev/fast-anything.git
cd fast-anything
bash integration/scripts/install-host.sh

fast-anything doctor
fast-anything demo speed
```

For your own project:

```sh
cd /path/to/project
fast-anything                         # interactive menu
fast-anything scan --script bench     # or another repeatable command
```

Or ask a River Pilot agent to “find hot spots and propose a verified optimization” without dealing with terminal details. See [`integration/README.md`](integration/README.md) for installation and directory principles.

## Program report examples

[Open GitHub Pages](https://lakigroup846-dev.github.io/fast-anything/) for original HTML generated by Fast Anything itself: interactive flame graphs, source JSON, and SHA-256 checks. The site includes an [integration wiki](https://lakigroup846-dev.github.io/fast-anything/wiki/) and works without `htmlpreview.github.io`. Stored program HTML reports are not replaced by our curated `integration/report.html` summary.

## Open-source comparison

Most alternatives address one layer: profiling, benchmarking, or automatic rewriting. Our aim is a **measurable, verifiable cycle for an agent**, covering speed, memory, CPU, build size, leaks, and local services.

| Alternatives | Their strength | Our difference | Useful to borrow |
|---|---|---|---|
| **hyperfine**, **criterion.rs** | Precise repeated measurements | Plus hot-spot discovery and verified trial patches | Result history and regression detection |
| **CodSpeed**, **Bencher** | CI benchmarking and regression protection | Local operation in a project copy, without mandatory SaaS | Less noisy CI measurements and regression thresholds |
| **py-spy**, **Scalene**, **memray** | Python profiling, memory, and allocations | A verified diff, not just a report | Live process attach, line-level allocations and GC |
| **Clinic.js**, **samply**, **heaptrack** | Node.js and native profiling and leaks | One CLI across languages and task types | Event-loop/GC diagnosis and leak call paths |
| **Codeflash** | LLM-driven Python rewriting with test checks | Multiple languages, call replay, mutants, and measured improvement | Tests for affected functions and editor integration |
| **PGO**, **BOLT**, **AutoFDO**, **Polly** | Binary and loop optimization | Source changes undergo explicit review/apply | CPU-cache metrics and profile-guided rewriting |
| **Cython**, **Numba** | Python acceleration | Hot-function selection and verified porting | Automatic ports for numerical routines |

**In short:** our combination is “measure → private trial → call replay → mutants → measured result → diff” in an agent workflow, rather than another standalone profiler. We have not found an exact open-source twin of this combination.

## Roadmap

These are directions for our integration, not already implemented capabilities.

| Priority | Direction | Why |
|---|---|---|
| **P0** | Attach to a running process (`py-spy` approach) | Measure a live service without restarting it |
| **P0** | Selectively run affected tests | Check large projects faster and return diffs sooner |
| **P0** | Less noisy CI measurements (`CodSpeed` approach) | Make `verified` less sensitive to machine load |
| **P1** | Event-loop, GC, and runtime-resource diagnosis | Explain performance loss, not just show a number |
| **P1** | Measurement history and regression budgets | Detect degradation between versions and in CI |
| **P2** | Line-level memory/GC, leak call paths, CPU-cache metrics | Select patches and ports more precisely |

The next useful step is **less noisy measurements and better memory/CPU attribution**, reinforcing the project's emphasis on evidence.

## Supported languages

This upstream CLI reference is intentionally preserved: `fast doctor` and `fast languages` describe the same support matrix. It is separate from the integration comparison above.

<p align="center">
  <img src="docs/assets/languages/python.svg" alt="Python" title="Python" width="36" height="36">
  <img src="docs/assets/languages/javascript.svg" alt="JavaScript" title="JavaScript" width="36" height="36">
  <img src="docs/assets/languages/typescript.svg" alt="TypeScript" title="TypeScript" width="36" height="36">
  <img src="docs/assets/languages/go.svg" alt="Go" title="Go" width="36" height="36">
  <img src="docs/assets/languages/c.svg" alt="C" title="C" width="36" height="36">
  <img src="docs/assets/languages/cplusplus.svg" alt="C++" title="C++" width="36" height="36">
  <img src="docs/assets/languages/csharp.svg" alt="C#" title="C#" width="36" height="36">
  <img src="docs/assets/languages/java.svg" alt="Java" title="Java" width="36" height="36">
  <img src="docs/assets/languages/kotlin.svg" alt="Kotlin" title="Kotlin" width="36" height="36">
  <img src="docs/assets/languages/php.svg" alt="PHP" title="PHP" width="36" height="36">
  <img src="docs/assets/languages/ruby.svg" alt="Ruby" title="Ruby" width="36" height="36">
  <img src="docs/assets/languages/swift.svg" alt="Swift" title="Swift" width="36" height="36">
</p>

Fast Anything recognizes **62 source families**. It includes **function profiling for 21** and can check calls in **50**, including Vue and Svelte components rendered on Node.js.

| Languages and runtimes | Function profiling | Call verification |
| --- | --- | --- |
| **3** · Python, JavaScript and TypeScript (Node.js for JS/TS) | Built in | Replay, generated inputs and checks for observed writes |
| **18** · Blood, C, C++, C#, CUDA (host code), Dart, Go, Java, Kotlin/JVM, Lua, PHP, PowerShell, R, Ruby, Rust, Scala, Shell (Bash 5+) and Swift | Built in | Automatic probes for eligible functions |
| **2** · Vue and Svelte | Node.js profiles the generated JavaScript | Automatic probes in eligible component scripts during server-side rendering |
| **27** · Includes GDScript, Julia, Luau and Zig | Custom profiler | Automatic probes for eligible functions |
| **12** · Includes SQL, Solidity and WebAssembly | Custom profiler | Supply a driver for calls or use stdin cases for the whole command |

Built-in profilers use your local runtime or compiler. A scan can capture a call even when it only measures the whole command. For any language, you can compare a repeatable command with observable results. Automatic edits vary by language.

Run `fast languages --language rust` for one language or `fast doctor --details` to check local tools. [Language requirements and examples](docs/languages.md)

## Source and attribution

Our development lives in [`integration/`](integration/README.md). The Fast Anything source is imported from an exact upstream commit; the internal Git diagnostic locale has a small tested local fix. Integration materials are maintained separately on top of it.

- Original project and author: **[EL4CTEO / Fast Anything](https://github.com/EL4CTEO/fast-anything)**.
- Updated **January 1, 2027** to **4.5.0**, including subsequent upstream Node 24 test fixes.
- Exact upstream commit: [`9016825`](https://github.com/EL4CTEO/fast-anything/tree/90168251c8e7bf06770513b8223fdf5a50fb9150); metadata: [`integration/FROZEN.json`](integration/FROZEN.json).
- The earlier **4.0.1** base at [`36630542`](https://github.com/EL4CTEO/fast-anything/tree/36630542c4b1325336e7cb7f14457fc0bec46750) remains in Git history.

Author, contributor, sponsor, and license details remain in their original upstream files rather than being duplicated on this page.
