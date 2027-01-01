---
name: fast-anything
description: Diagnose a slow command, application or local HTTP scenario with Fast Anything. Use to profile a real workload, trace a Git regression or compare likely fixes before editing.
---

> **River Pilot note — use the CLI, not MCP.** River Pilot has no MCP client, so the `fast_*` tool names used below are not available as tools. Run the matching CLI command with Bash instead, adding `--json --compact`, and take exact follow-up commands from the returned `actions[].argv`. Mapping of tool names to CLI commands: `fast_inspect` → `inspect` (actions `doctor`/`languages` → `doctor`, `languages`); `fast_check` → `check`; `fast_diagnose` → `scan --quick` for an initial short scan; use full `scan` for repeated inputs, dependencies or a port decision. There is **no `diagnose` CLI command** and CLI `scan` does not produce the MCP-only `fast_diagnose` payload. Read `scan.childProcesses`, including `seconds`, `cpuSeconds`, `profiled` and `durationBasis`, for child-process evidence; a child time might be caller wait rather than a measured function profile. Concurrent durations can overlap and CPU may exceed wall time. If needed, recover the trusted child argv from the launcher and run `scan` directly on the child; there is no `intake.shims` or `intake.argvReported` CLI field. `context --session ID --focus FILE::FUNCTION` selects a known measured function. Never claim whole-process attribution when only `scan.level: "workload"` is available. `fast_scan` → `scan` (`{"action":"scale"}` → `scale`); `fast_status` → `status`, `history`, `context`, `diff` (`{"action":"compare"}` → `compare`); `fast_plan` → `plan`; `fast_optimize` → `optimize` or `go`; `fast_prepare` → `prepare`; `fast_verify` → `verify`; `fast_resources` → `resources`, `leaks`, `service` (`{"action":"noise"}` → `noise`); `fast_size` → `size`; `fast_guard` → `guard`, `investigate`; `fast_report` → `report`, `studio`; `fast_apply` → `apply`; `fast_undo` → `undo`. JSON arguments become CLI flags (`{"action":"context","session":"ID","focus":"f::g"}` → `context --session ID --focus f::g --json`). Keep the tool's state directory outside the project (the default is `~/.fast-anything`); never set `FAST_ANYTHING_HOME` inside the project root.


# Diagnose a slow workload

## Establish the baseline

- Start at the requested project root. `fast_inspect` discovers configured workloads, scripts, workspaces, scenarios and inferred checks without executing project scripts. Use `{"action":"doctor"}` for missing tools or `{"action":"languages","language":"python"}` for a language's verification support.
- Choose the user's representative command. Run only trusted workloads and checks. A project copy can still reach external services and write data. Use disposable fixtures for jobs with side effects.
- If the task involves a project check plan, preview it with `fast_check` and `{"dryRun":true}`. Inspect `check.results[].config`, the commands and referenced files. Pass `check.planHash` back as `planHash` for a reviewed run. A changed plan requires another preview. The hash covers the plan file alone. Use `only` to select one ID and report its limited scope. Distinguish failures, inconclusive results and errors for each check.
- Run `fast_scan` with one workload selector, such as `{"script":"bench","workspace":"apps/report","compact":true}`, a named `workload` or an `argv` array. The CLI equivalent for a Python command is `fast-anything scan --json -- python app.py`. Record the session ID. For an existing run, use `fast_status` with `{"action":"history"}` and then the selected `session`.

For an initial Python, JavaScript or TypeScript scan, `quick:true` maps only sampled files and skips the argument census. Use a full scan for repeated inputs, dependencies or a port decision. A tiny sample warrants a longer representative workload.

## Trace the measured cost

Read `scan.level` and `scan.callReplay` together. A profile identifies measured functions. A workload-only scan identifies source candidates. Either can include a validated replay target. For required replay, use `calls:true` on a fresh scan. For command replay, supply `inputs` containing stdin cases, an explicit `focus` and `argv`.

Use `fast_status` with `{"action":"context","session":"ID","focus":"src/report.ts::loadCustomers"}`. Omit `focus` for the leading cost or use `attempt` to inspect an earlier target. Check `scan.stdoutChecks` and `scan.stdoutPolicy`. Investigate mismatched output before drawing conclusions. A missing distinct-input count means input diversity is unknown.

- Compare self time, inclusive time, waits and call counts. A slow wrapper may spend most of its time in a callee, database or startup. If samples fall on a module, select a measured named function by `path::function`.
- If a wrapper or child process may be the problem, run the CLI `scan` on the trusted launcher. It records `scan.childProcesses`, but not the MCP-only `fast_diagnose` payload. `durationBasis: "caller-wait"` describes call wait time; `"process"` describes the observed process duration. `profiled` distinguishes a child runtime profile from observed child CPU/wall time. Function detail inside an unprofiled child is unknown. Use `context --session ID` to inspect saved targets. To attribute the child itself, recover its exact trusted input command and run a separate `scan` on that command. A ranked unmeasured file is a lead, not attributed time.
- Follow `opportunity.operation` and architecture suggestions when present. Sampled pairs show calls observed during profiling. Resolved sites show possible paths. Adjacent pairs can come from different invocations and their times overlap. Trace the full operation before attributing repeated work to a particular loop.
- Use `fast_plan` on the saved session to compare experiments. Check the evidence, cautions and proposed validation. Report baseline measurements, likely cause, uncertainty, trade-offs and the next experiment. Stop after the findings for diagnosis alone.

## Choose a narrower comparison

For a trusted local server, use `fast_resources` with `{"action":"service","scenario":"fast-service.json"}`. For resource ceilings, repeated memory growth or built artifacts, use the `fast-resources` workflow. Carry the user's limits through measurements and trials. Every measured run must pass each cap.

For a Git regression, use `fast_guard` with a known good `base`. Set `action` to `investigate` to follow the regression through first-parent history. Both check elapsed time. A `goal` of `memory`, `cpu`, `gpu` or `vram` adds an independent resource check. MCP `growth` and `slowdown` are fractions. CLI `--max-growth 5` and `--max-slowdown 5` each mean 5%.

For narrower questions, `fast_scan` action `scale` is `fast-anything scale --sizes 4000,8000,16000 -- <command with {n}>` and needs input sizes that change the measured workload. `compare` under `fast_status` is `fast-anything compare --json --compact BEFORE AFTER`; it compares saved sessions (including runs joined by commas on one side), not a workload command. `noise` under `fast_resources` is `fast-anything noise --session ID --json --compact`, or use the original trusted workload selector. These report timing distributions/capability caveats, not communal performance guarantees.

When an improvement is requested, inspect the saved `objective` and the returned `outcome` and `actions`. Use the structured `tool` and `args` only when the action's effect fits the request. Continue with `fast_optimize` for built-in trials or `fast_prepare` for a custom edit in the returned workspace, then `fast_verify`. Search and verification leave delivery as a separate step.
