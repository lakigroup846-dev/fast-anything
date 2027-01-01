# Integration verification evidence

**English (default)** · **[Русский](README.ru.md)**

The original results of two Fast Anything 4.0.1 runs are preserved **unchanged**. They are measurements of the standard `ts-invoices` example, not of a user's production code.

| Model | Workload command | Function | Result |
|---|---|---|---|
| Kimi K3.1-Pro | `node report.ts` | `formatTotals` | 4.234×, `winner`, `status: keep` |
| DeepSeek V4.1-Flash | `node report.ts` | `formatTotals` | 4.253×, `winner`, `status: keep` |

Both runs selected the same built-in `reuse-constructor` patch, with the same patch hash. This is one verified scenario, not a comparison of model quality or a universal speedup guarantee.

## Files

- `kimi.html` / `kimi.json`: session `my2bg9zo-4af9a2f1fc`, December 25, 2026.
- `deepseek.html` / `deepseek.json`: session `my2bfjft-8c6e59206b`, December 25, 2026.
- [`../report.html`](../report.html): a separately curated English summary of the architecture, chart, and methodology. It does not replace the original files.

JSON records exact values in seconds and bytes; HTML displays readable units. The curated summary shows `recheck.low/high`, the exact median-bootstrap 95% speedup interval.

## Integrity checks

SHA-256 of the copies:

```text
18bd4dde0a13e0f739120f1def7ead69f988c4b55c708d4df4b36b428607cff1  kimi.html
c5391401a8a1e80cdf7f2362b9646429fa0e62e95a6a162182d6bf9b81f5d1d3  kimi.json
8cdeb03025232e4097f7b9af6c3b9d2093ffe630558b720e1c80880d62002836  deepseek.html
dc99d0bd21110cd2d3b789144dee4cde84e0eb9c01ae4f5b830cf9de236cc395  deepseek.json
```

Open the original HTML through [the project's GitHub Pages](https://lakigroup846-dev.github.io/fast-anything/reports/), without an HTML preview service. GitHub displays `.html` in `blob/` as source code; that is not page hosting.

The Fast Anything HTML and JSON are published there byte for byte: their content, styling, and interactivity are unchanged. Site navigation lives on separate pages and is not embedded into the program's HTML.

These results apply only to the stated workload and inputs. Replay and detected mutants do not prove universal equivalence and cannot replace review of the diff and project tests.
