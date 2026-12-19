import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';

const card = `## Council review

Rounds: 2

| Delegate | Round 1 | Round 2 |
| --- | --- | --- |
| model/name | 7/10 | no score |
| provider/models/v1.2 | 0/10 | 10.0/10 |`;

function run({ body = '', state = 'OPEN', input = card, args = ['42'] } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'council-'));
  try {
    // Only the fake gh is on PATH, even if the command or its arguments change.
    writeFileSync(
      join(cwd, 'gh'),
      `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const command = process.argv.slice(2).join(' ');
appendFileSync('calls', command + '\\n');
if (command === 'pr view 42 --json state,body') console.log(process.env.PR);
else if (command === 'pr edit 42 --body-file -') writeFileSync('edited', readFileSync(0));
else process.exit(1);
`,
      { mode: 0o755 },
    );
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'update-pr.mjs'), ...args], {
      cwd,
      input,
      encoding: 'utf8',
      env: { PATH: cwd, PR: JSON.stringify({ body, state }) },
    });
    const read = (name) => (existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8') : '');
    return { ...result, calls: read('calls'), edited: read('edited') };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const view = 'pr view 42 --json state,body\n';

test('appends to an open PR and skips an identical edit', () => {
  const result = run({ body: 'Summary  ', input: card + '\n' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls, view + 'pr edit 42 --body-file -\n');
  assert.equal(result.edited, `Summary  \n\n${card}`);
  const repeat = run({ body: result.edited });
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(repeat.calls, view);
  assert.equal(run().edited, card);
});

test('accepts namespaced models and leaves closed examples and comments intact', () => {
  const input = card.replace('model/name', 'workers-ai/@cf/zai-org/glm-5.3');
  const body = ['<!-- note -->', '````md', '```', '<!--', '````', 'Summary'].join('\n');
  assert.equal(run({ body, input }).edited, body + '\n\n' + input);
});

test('inserts before final attribution, preserving CRLF and trailing whitespace', () => {
  for (const footer of ['🤖 Generated with [Tool](url)', 'Co-authored-by: A <a@example.org>']) {
    const body = `Summary\r\n\r\n${footer}  \r\n\r\n`;
    assert.equal(run({ body }).edited, body.replace(footer, card.replaceAll('\n', '\r\n') + '\r\n\r\n' + footer));
  }
});

test('replaces only the generated lines, even with a different round count', () => {
  const old = '## Council review\n\nRounds: 1\n\n| Delegate | Round 1 |\n| --- | --- |\n| a/b | 8.5/10 |';
  const body = `Generated with care\n\n${old}\n\nNotes  \n\n## More\nKeep me\n`;
  assert.equal(run({ body }).edited, body.replace(old, card));
});

test('rejects bad arguments or non-scorecard content before calling gh', () => {
  for (const options of [
    { args: ['--help'] },
    { args: ['42', '43'] },
    { input: card + '\nnotes' },
    { input: card.replace('Rounds: 2', 'Rounds: 3') },
    { input: card.replace('Round 2', 'Round 3') },
    { input: card.replace('7/10', '10.1/10') },
    { input: card.replace(' | no score', '') },
    { input: card.replace('model/name', '<!-- text -->') },
    { input: card.split('\n').slice(0, 6).join('\n') },
  ]) {
    const result = run(options);
    assert.equal(result.status, 1);
    assert.equal(result.calls, '');
  }
});

test.each([
  '<!--\n' + card + '\n-->',
  '````md\n```\n' + card + '\n````',
  '~~~\n```\n' + card + '\n~~~',
  'Summary\n\n```md\nexample',
  'Summary\n<!-- unfinished',
  '~~~md\nGenerated with [Tool](url)',
])('refuses to insert or replace a hidden scorecard (case %#)', (body) => {
  const result = run({ body });
  assert.equal(result.status, 1);
  assert.equal(result.calls, view);
});

test('never edits closed, malformed or ambiguous PRs', () => {
  for (const options of [
    { state: 'CLOSED' },
    { state: 'MERGED' },
    { body: null },
    { body: `${card}\n\n${card}` },
    { body: '## Council review\n\nHuman notes' },
    { body: `${card}\n| unrelated |` },
    { body: '```md\n' + card + '\n```' },
  ]) {
    const result = run(options);
    assert.equal(result.status, 1);
    assert.equal(result.calls, view);
  }
});
