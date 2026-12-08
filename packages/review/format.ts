import type { Finding, Result } from './types.js';

const RANK = { P0: 0, P1: 1, P2: 2 } as const;

const ordered = (findings: readonly Finding[]): Finding[] =>
  [...findings].sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.path.localeCompare(b.path) || a.line - b.line);

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;

// A full commit hash is cut for the terminal. The comment keeps it whole, for tools that match on it.
/** A full commit id cut to 12 characters. What follows it, such as `-dirty`, stays. */
const short = (head: string): string => head.replace(/^([0-9a-f]{12})[0-9a-f]{28}(?![0-9a-f])/i, '$1');

// Finding text is written by a model that read the code under review, so it is untrusted: keep it to one line with no control characters.
const oneLine = (text: string): string =>
  text
    .replace(/\s+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();

// For a Markdown table cell: no HTML, no table breaks, no hidden link targets, no @mentions or #references.
// shortcut: bare URLs still become links, defang them if a comment is ever seen carrying one that matters.
const cell = (text: string): string =>
  oneLine(text)
    .replace(/[\\`*_[\]<>|~]/g, '\\$&')
    .replace(/[@#]/g, '$&\u200b');

/** Why the score is what it is. Follows score(): an incomplete review with nothing blocking is capped at 3. */
function reason(result: Result): string {
  const { coverage, findings } = result;
  const blocking = findings.filter((finding) => finding.priority !== 'P2').length;
  const incomplete = coverage.failed.length > 0 || coverage.reviewed + coverage.cached < coverage.files;
  if (blocking > 0)
    return `${plural(blocking, 'blocking finding')}${incomplete ? ', and the review is incomplete' : ''}`;
  if (incomplete) return 'capped at 3: the review is incomplete';
  return findings.length >= 2 ? `nothing blocking, ${findings.length} smaller findings` : 'nothing blocking';
}

function covered(result: Result): string {
  const { files, reviewed, cached } = result.coverage;
  if (files === 0) return 'no files to review: every changed file is ignored';
  return `${reviewed + cached} of ${plural(files, 'file')} reviewed${cached > 0 ? ` (${cached} carried over unchanged)` : ''}`;
}

/** A Result as plain text, for a terminal. */
export function toText(result: Result): string {
  const lines = [`Confidence  ${result.score}/5  ${reason(result)}`, `${short(result.head)}  ${covered(result)}`, ''];
  for (const finding of ordered(result.findings)) {
    lines.push(
      `  ${finding.priority}  ${oneLine(finding.path)}:${finding.line}${finding.was ? `  was ${finding.was}` : ''}`,
      `      ${oneLine(finding.title)}`,
      `      ${oneLine(finding.why)}`,
    );
    if (finding.check) lines.push(`      second look: ${oneLine(finding.check)}`);
  }
  if (result.findings.length === 0) lines.push('  no findings');
  lines.push('');
  for (const failed of result.coverage.failed) {
    lines.push(`session "${oneLine(failed.lens)}" failed: ${oneLine(failed.error)}`);
  }
  for (const { finding, reason: why } of result.dropped) {
    lines.push(`set aside: ${oneLine(finding.path)}:${finding.line} ${oneLine(finding.title)} (${oneLine(why)})`);
  }
  const { ms, runs, usd } = result.usage;
  lines.push(`${plural(runs, 'session')}  ${Math.round(ms / 1000)}s${usd > 0 ? `  $${usd.toFixed(2)}` : ''}`);
  return lines.join('\n');
}

/**
 * A Result as a pull request comment. The first line is `Confidence Score: N/5` and the second names the commit,
 * the two things tools that read Greptile's summary comment look for. Both come before any model-written text,
 * so a finding can't pose as either.
 */
export function toComment(result: Result): string {
  const parts = [
    `## Confidence Score: ${result.score}/5\n<sub>Last reviewed commit: ${result.head}</sub>`,
    `${reason(result).replace(/^./, (first) => first.toUpperCase())}. ${covered(result).replace(/^./, (first) => first.toUpperCase())}.`,
  ];
  if (result.findings.length === 0) parts.push('No findings.');
  else {
    const rows = ordered(result.findings).map((finding) => {
      const priority = finding.priority === 'P2' ? 'P2' : `**${finding.priority}**`;
      const was = finding.was ? ` (was ${finding.was})` : '';
      const check = finding.check ? `<br>Second look: ${cell(finding.check)}` : '';
      return `| ${priority} | ${cell(finding.path)}:${finding.line} | **${cell(finding.title)}**${was}<br>${cell(finding.why)}${check} |`;
    });
    parts.push(['| | Where | Finding |', '| --- | --- | --- |', ...rows].join('\n'));
  }
  if (result.coverage.failed.length > 0) {
    parts.push(
      result.coverage.failed.map((failed) => `Session "${cell(failed.lens)}" failed: ${cell(failed.error)}`).join('\n'),
    );
  }
  if (result.dropped.length > 0) {
    const items = result.dropped.map(
      ({ finding, reason: why }) => `- ${cell(finding.path)}:${finding.line} ${cell(finding.title)}: ${cell(why)}`,
    );
    parts.push(
      `<details><summary>${plural(result.dropped.length, 'finding')} set aside</summary>\n\n${items.join('\n')}\n\n</details>`,
    );
  }
  return parts.join('\n\n');
}
