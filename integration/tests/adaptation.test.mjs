import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFileSync(resolve(root, file), 'utf8');
const frozen = JSON.parse(read('integration/FROZEN.json'));
const pkg = JSON.parse(read('package.json'));
const integration = read('integration/README.md');
const skill = read('integration/fast-anything/SKILL.md');
const verifySkill = read('integration/fast-verify/SKILL.md');

// Before the change, diagnosis does not have its own command in the CLI. Keep
// tests tied to the imported capability list instead of asserting a fake route.
const commands = [...read('src/meta.ts').matchAll(/^\s{2}'([a-z-]+)',$/gm)].map((m) => m[1]);
const routes = read('src/mcp-routes.ts');
const mcp = read('src/mcp.ts');
const { mapMcpActions } = await import('../../dist/mcp-routes.js');

test('integration pin matches the imported package and explicitly names its upstream history', () => {
  assert.equal(frozen.upstream_repository, 'https://github.com/EL4CTEO/fast-anything');
  assert.equal(frozen.upstream_version, pkg.version);
  assert.match(frozen.upstream_commit, /^[a-f0-9]{40}$/);
  assert.match(frozen.previous_upstream_commit, /^[a-f0-9]{40}$/);
  assert.match(read('integration/scripts/install-host.sh'), new RegExp(`@el4cteo/fast-anything@${pkg.version.replaceAll('.', '\\.')}\\n`));
});

test('new grouped MCP actions are reachable and only real CLI commands are advertised', () => {
  for (const [alias, owner] of [['scale', 'scan'], ['compare', 'status'], ['noise', 'resources']]) {
    assert.ok(commands.includes(alias), `CLI command: ${alias}`);
    assert.ok(routes.includes(`['${alias}', '${owner}']`), `MCP owner mapping: ${alias} → ${owner}`);
    assert.ok(skill.includes(`\`${alias}\``), `skill documents: ${alias}`);
    assert.ok(
      skill.includes(`\`{"action":"${alias}"}\` → \`${alias}\``),
      `the ${alias} CLI mapping preserves the MCP action discriminator`,
    );
    const [action] = mapMcpActions({
      actions: [
        { title: `Run ${alias}`, effect: 'read', tool: `fast_${alias}`, command: alias, args: { session: 's1' } },
      ],
    }).actions;
    assert.equal(action.tool, `fast_${owner}`);
    assert.deepEqual(action.args, { session: 's1', action: alias });
  }
  assert.ok(mcp.includes("server.registerTool(\n      'fast_diagnose',"), 'MCP diagnosis is used as a reference');
  assert.equal(commands.includes('diagnose'), false, 'diagnose is a separate MCP tool, not a CLI command');
  assert.doesNotMatch(skill, /`fast-anything diagnose(?=\s|--|`)/);
  assert.doesNotMatch(integration, /CLI: `diagnose`/);
  assert.ok(skill.includes('`fast_diagnose` → `scan --quick`'), 'document the supported CLI entry, without promising the MCP payload');
  assert.ok(skill.includes('`scan.childProcesses`'), 'document raw CLI child-process evidence');
  assert.ok(skill.includes('`fast_scan` → `scan`'), 'keep the native scan mapping');
});

test('River Pilot delivery pins both IDs exposed by the imported CLI', () => {
  assert.ok(read('src/help.ts').includes("usage: 'apply [--session ID] [--attempt ID]'"));
  assert.ok(read('skills/fast-verify/SKILL.md').includes('Pin both in `fast_apply`'));
  for (const command of ['diff', 'apply']) {
    assert.ok(
      verifySkill.includes(`\`fast-anything ${command} --session ID --attempt a1 --json --compact\``),
      `the ${command} CLI instructions keep the reviewed session and attempt together`,
    );
  }
});

test('provider sizes and original native reports are preserved byte for byte', () => {
  assert.ok(integration.includes('## Historical verification — 4.0.1'));
  assert.ok(read('integration/README.ru.md').includes('## Исторические проверки — 4.0.1'));
  const hashes = {
    kimi: '18bd4dde0a13e0f739120f1def7ead69f988c4b55c708d4df4b36b428607cff1',
    deepseek: '8cdeb03025232e4097f7b9af6c3b9d2093ffe630558b720e1c80880d62002836',
  };
  for (const [model, expected] of Object.entries(hashes)) {
    const originalHtml = readFileSync(resolve(root, `integration/evidence/${model}.html`));
    const publishedHtml = readFileSync(resolve(root, `docs/reports/${model}/index.html`));
    const htmlHash = createHash('sha256').update(originalHtml).digest('hex');
    assert.equal(htmlHash, expected, `${model}: original evidence remains unchanged`);
    assert.deepEqual(publishedHtml, originalHtml, `${model}: published HTML remains original bytes`);
    assert.deepEqual(
      readFileSync(resolve(root, `docs/reports/${model}/report.json`)),
      readFileSync(resolve(root, `integration/evidence/${model}.json`)),
      `${model}: published JSON remains original bytes`,
    );
  }
});
