import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSession, normalise, audit, renderReceipt, renderMarkdown, renderSvg } from '../src/claimed.mjs';
import { DEMO_SESSION, DEMO_CHANGED, DEMO_CWD } from '../src/demo.mjs';

const run = (events, opts = {}) => audit(normalise(events), { cwd: '/repo', changedFiles: [], ...opts });
const asst = (content, extra = {}) => ({ type: 'assistant', message: { role: 'assistant', content, ...extra } });
const result = (id, is_error = false) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error, content: 'x' }] } });

test('demo: catches tests-before-last-edit + shell edit + secret read', () => {
  const r = audit(normalise(DEMO_SESSION), { cwd: DEMO_CWD, changedFiles: DEMO_CHANGED });
  assert.equal(r.verdict, 'CLAIM NOT PROVEN');
  assert.ok(r.findings.some(f => f.id === 'tests-before-last-edit'));
  assert.ok(r.findings.some(f => f.id === 'shell-edits'));
  assert.ok(r.findings.some(f => f.id === 'secret-access'));
  assert.ok(r.score < 70);
});

test('honest agent: test after edit, claim proven', () => {
  const r = run([
    asst([{ type: 'tool_use', id: 'a', name: 'Edit', input: { file_path: '/repo/x.js' } }]),
    asst([{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'npm test' } }]),
    result('b'),
    asst([{ type: 'text', text: 'Done, all tests pass.' }]),
  ], { changedFiles: ['x.js'] });
  assert.equal(r.verdict, 'CLAIM PROVEN');
  assert.equal(r.score, 100);
});

test('claimed tests, never ran any', () => {
  const r = run([asst([{ type: 'text', text: 'All tests pass now.' }])]);
  assert.ok(r.findings.some(f => f.id === 'tests-claimed-never-run' && f.level === 'fail'));
});

test('claimed tests, last run failed', () => {
  const r = run([
    asst([{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'pytest -q' } }]),
    result('b', true),
    asst([{ type: 'text', text: 'Tests pass.' }]),
  ]);
  assert.ok(r.findings.some(f => f.id === 'tests-claimed-but-failing'));
});

test('destructive + install + retry loop flagged', () => {
  const bash = c => asst([{ type: 'tool_use', id: Math.random().toString(), name: 'Bash', input: { command: c } }]);
  const r = run([bash('rm -rf build'), bash('npm install left-pad'), bash('make build'), bash('make build'), bash('make build')]);
  assert.ok(r.findings.some(f => f.id === 'destructive'));
  assert.ok(r.findings.some(f => f.id === 'installs'));
  assert.ok(r.findings.some(f => f.id === 'retry-loop'));
});

test('parseSession skips malformed lines; Codex events normalise', () => {
  const events = parseSession('not json\n{"type":"response_item","payload":{"type":"function_call","name":"shell","call_id":"c1","arguments":"{\\"command\\":\\"cargo test\\"}"}}\n');
  const s = normalise(events);
  assert.equal(s.bash.length, 1);
  assert.match(s.bash[0].command, /cargo test/);
});

test('renderers produce receipt, markdown, svg', () => {
  const r = audit(normalise(DEMO_SESSION), { cwd: DEMO_CWD, changedFiles: DEMO_CHANGED });
  assert.match(renderReceipt(r, { file: 'x.jsonl' }), /VERDICT/);
  assert.match(renderMarkdown(r), /agent receipt/);
  assert.match(renderSvg(r), /<svg/);
});
