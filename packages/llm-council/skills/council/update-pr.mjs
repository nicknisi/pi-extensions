import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const heading = '## Council review';
const model = /^\w[\w.:-]*(?:\/\w[\w.:-]*)+$/;
const score = /^(?:no score|(?:\d(?:\.\d+)?|10(?:\.0+)?)\/10)$/;

function validCard(lines) {
  const [title, blank, rounds, gap, header, separator, ...rows] = lines;
  if (title !== heading || blank !== '' || gap !== '' || !rows.length) return false;
  const columns = header.split(' | ').slice(1);
  if (!columns.length || rounds !== `Rounds: ${columns.length}`) return false;
  if (header !== `| Delegate | ${columns.map((_, i) => `Round ${i + 1}`).join(' | ')} |`) return false;
  if (separator !== `|${' --- |'.repeat(columns.length + 1)}`) return false;
  return rows.every((row) => {
    if (!row.startsWith('| ') || !row.endsWith(' |')) return false;
    const [name, ...scores] = row.slice(2, -2).split(' | ');
    return model.test(name) && scores.length === columns.length && scores.every((s) => score.test(s));
  });
}

function updateBody(body, card) {
  const newline = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.split(/(?<=\n)/);
  const text = lines.map((line) => line.replace(/\r?\n$/, ''));
  const report = card.join(newline);
  const isHeading = (line) => /^##\s+Council review(?:\s+#+)?$/i.test(line.trim());
  const start = text.findIndex(isHeading);
  if (start !== -1) {
    let end = start + 6;
    while (text[end]?.startsWith('|')) end++;
    const fences = text.slice(0, start).filter((line) => /^\s*(?:```|~~~)/.test(line));
    if (fences.length % 2 || start !== text.findLastIndex(isHeading) || !validCard(text.slice(start, end))) {
      throw new Error('Ambiguous existing Council review; refusing to overwrite it');
    }
    const ending = lines[end - 1].slice(text[end - 1].length);
    lines.splice(start, end - start, report + ending);
    return lines.join('');
  }

  const last = text.findLastIndex((line) => line.trim());
  const attribution = /^\s*(?:🤖\s*)?(?:Generated with\s+|Co-authored-by:?\s+)/i;
  const at = attribution.test(text[last]) ? last : lines.length;
  const before = lines.slice(0, at).join('');
  const after = lines.slice(at).join('');
  const gap = !before || /\n\r?\n$/.test(before) ? '' : before.endsWith('\n') ? newline : newline + newline;
  return before + gap + report + (after ? newline + newline + after : '');
}

try {
  const [number, ...extra] = process.argv.slice(2);
  if (!/^[1-9]\d*$/.test(number) || extra.length) throw new Error('Usage: node update-pr.mjs <PR number>');
  const card = readFileSync(0, 'utf8').replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');
  if (!validCard(card)) throw new Error('Expected only a Council scorecard on stdin');
  const result = execFileSync('gh', ['pr', 'view', number, '--json', 'state,body'], { encoding: 'utf8' });
  const { state, body } = JSON.parse(result);
  if (state !== 'OPEN' || typeof body !== 'string') throw new Error('Expected an open PR with a body');
  const updated = updateBody(body, card);
  if (updated !== body) execFileSync('gh', ['pr', 'edit', number, '--body-file', '-'], { input: updated });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
