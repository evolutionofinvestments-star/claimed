#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { parseSession, normalise, audit, findLatestSession, renderReceipt, renderMarkdown, renderSvg } from '../src/claimed.mjs';
import { DEMO_SESSION, DEMO_CHANGED, DEMO_CWD } from '../src/demo.mjs';

const args = process.argv.slice(2);
const flag = n => args.includes(n);
const value = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };

if (flag('--help') || flag('-h')) {
  console.log(`claimed — did your coding agent actually do what it claimed?

Usage:
  npx claimed                 audit your latest Claude Code / Codex session
  npx claimed <session.jsonl> audit a specific session log
  npx claimed --demo          see it catch a lying agent (built-in sample)

Options:
  --md            markdown receipt (paste into a PR)
  --json          machine-readable report
  --svg <file>    shareable SVG card
  --cwd <dir>     repo to cross-check git changes against (default: cwd)
  --strict        exit 1 when the verdict is CLAIM NOT PROVEN (CI gate)

Local only. No API key, no account, no network, zero dependencies.`);
  process.exit(0);
}

let session, file = null, cwd = value('--cwd') || process.cwd(), changedFiles;
if (flag('--demo')) {
  session = normalise(DEMO_SESSION); cwd = DEMO_CWD; changedFiles = DEMO_CHANGED; file = 'demo-session.jsonl';
} else {
  file = args.find(a => !a.startsWith('--') && a.endsWith('.jsonl')) || findLatestSession();
  if (!file) {
    console.error('No session log found in ~/.claude/projects or ~/.codex/sessions.\nPass one explicitly:  claimed path/to/session.jsonl\nOr see the demo:      claimed --demo');
    process.exit(2);
  }
  session = normalise(parseSession(readFileSync(file, 'utf8')));
  if (session.cwd && !value('--cwd')) cwd = session.cwd;
}
const report = audit(session, { cwd, changedFiles });
if (value('--svg')) writeFileSync(value('--svg'), renderSvg(report));
if (flag('--json')) console.log(JSON.stringify(report, null, 2));
else if (flag('--md')) console.log(renderMarkdown(report));
else console.log(renderReceipt(report, { file }));
if (flag('--strict') && report.verdict === 'CLAIM NOT PROVEN') process.exit(1);
