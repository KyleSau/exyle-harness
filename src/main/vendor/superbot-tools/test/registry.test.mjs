import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { TOOLS, CATEGORIES, findTool } from '../src/registry.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('registry lists all 113 tools with unique names and six categories', () => {
  assert.equal(TOOLS.length, 113);
  assert.equal(new Set(TOOLS.map((t) => t.name)).size, 113);
  assert.equal(CATEGORIES.length, 6);
  for (const tool of TOOLS) {
    assert.ok(tool.category && tool.status && tool.description, 'missing fields on ' + tool.name);
    assert.ok(['implemented', 'partial', 'hosted'].includes(tool.status), 'bad status on ' + tool.name);
    assert.ok(tool.command, 'missing command on ' + tool.name);
  }
});

test('findTool matches case-insensitively', () => {
  assert.equal(findTool('WEB_SEARCH').name, 'web_search');
  assert.equal(findTool('nope'), undefined);
});

test('sbt list --json returns the registry', () => {
  const output = execFileSync(process.execPath, [join(root, 'bin', 'sbt.mjs'), 'list', '--json'], { encoding: 'utf8' });
  const list = JSON.parse(output);
  assert.equal(list.length, 113);
  assert.ok(list.some((t) => t.name === 'fetch_or_scrape' && t.status === 'implemented'));
});

test('sbt list --status implemented filters the registry', () => {
  const output = execFileSync(process.execPath, [join(root, 'bin', 'sbt.mjs'), 'list', '--status', 'implemented'], { encoding: 'utf8' });
  assert.match(output, /web_search/);
  assert.match(output, /browser_open/);
  assert.doesNotMatch(output, /mcp_sign_in\s/);
});

test('sbt info prints one tool', () => {
  const output = execFileSync(process.execPath, [join(root, 'bin', 'sbt.mjs'), 'info', 'cdx_index'], { encoding: 'utf8' });
  const tool = JSON.parse(output);
  assert.equal(tool.name, 'cdx_index');
  assert.match(tool.command, /sbt cdx/);
});
