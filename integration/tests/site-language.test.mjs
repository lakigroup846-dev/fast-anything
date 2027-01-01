import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pages = [
  ['docs/index.html', 'en', '../ru/', './ru/'],
  ['docs/wiki/index.html', 'en', '../../ru/wiki/', '../ru/wiki/'],
  ['docs/reports/index.html', 'en', '../../ru/reports/', '../ru/reports/'],
  ['docs/ru/index.html', 'ru', '../', '../'],
  ['docs/ru/wiki/index.html', 'ru', '../../wiki/', '../../wiki/'],
  ['docs/ru/reports/index.html', 'ru', '../../reports/', '../../reports/'],
];

function localTarget(file, href) {
  const target = href.split('#')[0].split('?')[0];
  return path.resolve(path.dirname(file), decodeURIComponent(target));
}

function validate(root) {
  const problems = [];
  for (const [name, language, wrongDefault, alternate] of pages) {
    const file = path.join(root, name);
    const html = fs.readFileSync(file, 'utf8');
    if (!html.includes(`<html lang="${language}">`)) problems.push(`${name}: wrong html language`);
    if (name === 'docs/index.html' && html.includes('href="./ru/"')) {
      if (!html.includes('<span aria-current="page">English</span>')) problems.push('English is not the active default');
    }
    if (!html.includes(`href="${alternate}"`)) problems.push(`${name}: missing language counterpart ${alternate}`);
    if (html.includes(`href="${wrongDefault}"`) && language === 'en') problems.push(`${name}: looks like the nested Russian source`);
    if (!html.includes('class="language-switch"')) problems.push(`${name}: missing visible language switch`);
    if (/<script\b/i.test(html)) problems.push(`${name}: navigation unexpectedly depends on JavaScript`);
    for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const href = match[1];
      if (!(href.startsWith('./') || href.startsWith('../') || (name.startsWith('integration/report') && !/^(?:#|[a-z]+:|\/\/)/i.test(href)))) continue;
      const target = localTarget(file, href);
      if (!fs.existsSync(target)) problems.push(`${name}: broken local link ${href}`);
    }
  }
  for (const [name, language, alternate] of [['integration/report.html', 'en', 'report.ru.html'], ['integration/report.ru.html', 'ru', 'report.html']]) {
    const html = fs.readFileSync(path.join(root, name), 'utf8');
    if (!html.includes(`<html lang="${language}">`)) problems.push(`${name}: wrong curated report language`);
    if (!html.includes(`href="${alternate}"`)) problems.push(`${name}: missing curated report counterpart`);
    if (/<script\b/i.test(html)) problems.push(`${name}: navigation unexpectedly depends on JavaScript`);
    for (const match of html.matchAll(/href="([^"]+)"/g)) {
      const href = match[1];
      if (/^(?:#|[a-z]+:|\/\/)/i.test(href)) continue;
      if (!fs.existsSync(localTarget(path.join(root, name), href))) problems.push(`${name}: broken local link ${href}`);
    }
  }
  for (const folder of ['docs/reports/kimi', 'docs/reports/deepseek']) {
    if (!fs.existsSync(path.join(root, folder, 'index.html'))) problems.push(`Missing immutable report ${folder}`);
  }
  for (const pair of [['README.md', 'README.ru.md'], ['integration/README.md', 'integration/README.ru.md'], ['integration/evidence/README.md', 'integration/evidence/README.ru.md'], ['docs/README.md', 'docs/README.ru.md']]) {
    const [english, russian] = pair.map((name) => fs.readFileSync(path.join(root, name), 'utf8'));
    if (!english.includes('**English (default)**')) problems.push(`${pair[0]}: English is not first`);
    if (!english.includes('Русский')) problems.push(`${pair[0]}: no Russian switch`);
    if (!russian.includes('**[English]')) problems.push(`${pair[1]}: no English switch`);
  }
  for (const name of ['README.md', 'README.ru.md', 'integration/README.md', 'integration/README.ru.md', 'integration/evidence/README.md', 'integration/evidence/README.ru.md', 'docs/README.md', 'docs/README.ru.md']) {
    const file = path.join(root, name);
    for (const match of fs.readFileSync(file, 'utf8').matchAll(/!?\[[^\]]+\]\(([^)]+)\)/g)) {
      const href = match[1];
      if (/^(?:#|[a-z]+:|\/\/)/i.test(href)) continue;
      if (!fs.existsSync(localTarget(file, href))) problems.push(`${name}: broken local link ${href}`);
    }
  }
  return problems;
}

test('English-first navigation and complete Russian alternatives work without JavaScript', () => {
  assert.deepEqual(validate(repository), []);
});

test('the English evidence guide identifies the matching curated report', () => {
  assert.ok(fs.readFileSync(path.join(repository, 'integration/report.html'), 'utf8').includes('<html lang="en">'));
  assert.ok(
    fs.readFileSync(path.join(repository, 'integration/evidence/README.md'), 'utf8').includes('separately curated English summary'),
  );
});

test('negative control detects a broken language switch and local resource links', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-anything-language-red-'));
  try {
    fs.cpSync(repository, sandbox, {
      recursive: true,
      filter(source) {
        const relative = path.relative(repository, source);
        return !relative || (!relative.startsWith('.git') && !relative.startsWith('node_modules') && !relative.startsWith('target'));
      },
    });
    const home = path.join(sandbox, 'docs/index.html');
    fs.writeFileSync(home, fs.readFileSync(home, 'utf8').replace('href="./ru/"', 'href="./missing/"'));
    assert.ok(validate(sandbox).some((entry) => entry.includes('missing')));
    const readme = path.join(sandbox, 'README.md');
    fs.writeFileSync(readme, fs.readFileSync(readme, 'utf8').replace('integration/diagrams/workflow.en.svg', 'integration/diagrams/workflow.missing.svg'));
    assert.ok(validate(sandbox).some((entry) => entry === 'README.md: broken local link integration/diagrams/workflow.missing.svg'));
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
