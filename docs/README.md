# Static GitHub Pages site

**English (default)** · **[Русский](README.ru.md)**

Published at <https://lakigroup846-dev.github.io/fast-anything/>.

The project site is static: no JavaScript build, external libraries, CDN, or HTML-preview service is required. GitHub Pages publishes `/docs`; `.nojekyll` disables extra Jekyll processing.

## Languages and sections

- English is the default at `/`, `/wiki/`, and `/reports/`.
- Russian is available by explicit navigation links at `/ru/`, `/ru/wiki/`, and `/ru/reports/`.
- Static `<a>` links provide language switching without JavaScript. Each language links back to its counterpart.
- `wiki/index.html` explains the workflow, report export, language support, candidate selection, evidence limits, and provenance.
- `reports/index.html` is the catalog of examples, source links, and hashes.
- `assets/site.css` styles only our navigation pages.

## Original CLI reports

`reports/<model>/index.html` contains byte-for-byte copies of HTML produced by Fast Anything 4.0.1, beside the original `report.json`. Before publishing, both are compared with `integration/evidence/<model>.html` and `.json` using SHA-256.

**Do not edit a report's interface, styling, values, CSP, or script when changing this site.** Keep navigation on the report-catalog page; never manually substitute generated report content. A new publication requires an actual saved `fast-anything report` run, followed by a byte-for-byte copy and identity check.

`integration/report.html` is a separate curated document, not a program-generated report. It is not listed as generated HTML under `reports/`.

Publishing a site branch does not merge it into `main` or change the configured Pages source. Keep upstream documentation and the stated Pages deployment policy intact.
