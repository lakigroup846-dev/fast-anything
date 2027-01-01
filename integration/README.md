# Fast Anything integration for River Pilot

**English (default)** · **[Русский](README.ru.md)**

This directory is separate from the pinned upstream source. The `fast-anything`, `fast-optimize`, `fast-resources`, and `fast-verify` skills are adapted copies from EL4CTEO/fast-anything 4.5.0, including subsequent fixes through `9016825`.

River Pilot uses the CLI, with `fast-anything ... --json --compact` commands instead of `fast_*` MCP calls. The upstream commit is recorded in `FROZEN.json`. Update the base in separate branches and keep integration materials here.

## Install on Linux x64

From this directory:

```sh
bash scripts/install-host.sh
```

The installer:

- places Node 24.24.0 in `~/.local/lib/nodejs` and links `node`, `npm`, and `npx` into `~/.local/bin`;
- globally installs exactly **@el4cteo/fast-anything 4.5.0** using the `~/.local` prefix;
- uses the prebuilt native Linux x64 package, so Rust is not required for this installation;
- places four skills in `~/.agents/skills/`, without replacing existing skills unless `REPLACE_SKILLS=1` is set;
- adds a `python` link to `python3` if necessary;
- verifies the installation with `fast-anything doctor`.

It does not modify the user's project or the pinned upstream source. By default, Fast Anything state is stored outside the project in `~/.fast-anything`.

## Upgrading 4.0.1 → 4.5.0

- Node **24.14+** is required; the script installs **24.24.0**.
- Read [`docs/migrating-from-v4.md`](../docs/migrating-from-v4.md) before starting: rerun `scan` after the upgrade.
- `--confirm` repeats checks and measurements for the selected patch in fresh copies. Do not switch back to 4.0.1 to `apply` or `undo` these sessions: the old client cannot see them. Revert ordinary sessions by explicit ID.
- New CLI commands: `compare`, `scale`, and `noise`. The revised `scan` measures `childProcesses`.
- The separate `fast_diagnose` MCP tool uses a 300-second budget and returns verification promises. CLI `scan --quick` only starts a short profile; it does not return the MCP diagnostic aggregation or all of its checks. River Pilot retains the CLI integration; no nonexistent `diagnose` CLI command is invented.

## Historical verification — 4.0.1

- Node 24.24.0, Fast Anything 4.0.1, Ubuntu Linux x64.
- Kimi K3.1-Pro and DeepSeek V4.1-Flash each completed `inspect → scan → context → plan → go` on `ts-invoices`, achieving `verified` at approximately 4.2×.
- All six demos (`speed`, `cpu`, `memory`, `resources`, `leaks`, `matrix`) passed.
- A fresh River Pilot thread saw all four skills; the CLI was available without changing PATH.

## Verify our integration

```sh
# Run at the repository root after npm ci.
node --test integration/tests/adaptation.test.mjs
```

These three focused checks verify that the 4.5.0 pin and documentation match real CLI/MCP commands and that the original HTML and JSON reports remain byte-identical. They do **not** belong to upstream `npm test`, which selects `tests/*.test.mjs`.

Full upstream verification additionally requires `npm run build && npm test` and `cargo test --workspace`. The focused integration test does not replace those commands.
