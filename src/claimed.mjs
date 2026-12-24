// claimed — did your coding agent actually do what it claimed?
// Zero dependencies. Parses Claude Code / Codex session logs, cross-checks
// claims against tool evidence and git, prints a receipt.
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, basename, resolve, relative } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';

export const TEST_RE = /\b(npm (run )?test|pnpm (run )?test|yarn test|bun test|pytest|python3? -m pytest|go test|cargo test|mvn (test|verify)|gradle(w)? test|rspec|phpunit|dotnet test|make test|vitest|jest|mocha|node --test|ctest|swift test|mix test|deno test)\b/i;
export const DESTRUCTIVE_RE = /\b(rm\s+-rf|git\s+reset\s+--hard|git\s+clean\s+-f|git\s+push\s+.*--force|drop\s+table|truncate\s+table|mkfs|dd\s+if=|chmod\s+-R\s+777|:\(\)\s*\{)/i;
export const INSTALL_RE = /\b(npm (i|install|add)|pnpm (add|install)|yarn add|bun add|pip3? install|uv add|cargo add|go get|gem install|brew install|apt(-get)? install)\b/i;
export const SECRET_RE = /(^|[\/\s"'])(\.env(\.[\w-]+)?|id_rsa|id_ed25519|\.pem|\.key|credentials|\.aws\/|\.ssh\/|secrets?\.(json|ya?ml|toml))/i;
export const CLAIM_PATTERNS = [
  { id: 'tests-pass', re: /\b(all )?(tests?|specs?) (now )?(pass|passing|passed|green)\b|\b\d+\/\d+ tests?\b/i, label: 'tests pass' },
  { id: 'done', re: /\b(done|complete[d]?|finished|shipped|implemented|fixed|resolved)\b/i, label: 'work complete' },
  { id: 'no-errors', re: /\b(no errors?|error[- ]free|clean build|builds? (successfully|fine|clean))\b/i, label: 'no errors / clean build' },
  { id: 'created', re: /\b(created|added|wrote) (the )?(file|module|component|script|test)/i, label: 'file created' },
];

export function parseSession(text) {
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let obj; try { obj = JSON.parse(line); } catch { continue; }
    events.push(obj);
  }
  return events;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter(b => b?.type === 'text').map(b => b.text).join('\n');
  return '';
}

// Normalise Claude Code + Codex-ish JSONL into one event stream.
export function normalise(events) {
  const out = { claims: [], tools: [], edits: [], reads: [], bash: [], usage: { input: 0, output: 0 }, startedAt: null, endedAt: null, model: null, cwd: null };
  let seq = 0;
  for (const e of events) {
    const ts = e.timestamp || e.ts || null;
    if (ts) { out.startedAt ??= ts; out.endedAt = ts; }
    if (e.cwd) out.cwd = e.cwd;
    const msg = e.message || e.payload || e;
    if (msg?.model) out.model = msg.model;
    const usage = msg?.usage || e.usage;
    if (usage) { out.usage.input += usage.input_tokens || usage.input || 0; out.usage.output += usage.output_tokens || usage.output || 0; }
    const content = msg?.content;
    const role = msg?.role || e.type;
    if (role === 'assistant' || e.type === 'assistant') {
      const t = textOf(content);
      for (const p of CLAIM_PATTERNS) if (p.re.test(t)) out.claims.push({ id: p.id, label: p.label, seq, excerpt: t.slice(0, 160).replace(/\s+/g, ' ') });
      if (Array.isArray(content)) for (const b of content) {
        if (b?.type !== 'tool_use') continue;
        const tool = { name: b.name, input: b.input || {}, seq, id: b.id, resultError: null, resultText: '' };
        out.tools.push(tool);
        if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name) && b.input?.file_path) out.edits.push({ path: b.input.file_path, seq });
        if (b.name === 'Read' && b.input?.file_path) out.reads.push({ path: b.input.file_path, seq });
        if (b.name === 'Bash' && b.input?.command) out.bash.push({ command: b.input.command, seq, id: b.id });
      }
    }
    // tool results (Claude: user message with tool_result blocks)
    if (Array.isArray(content)) for (const b of content) {
      if (b?.type === 'tool_result') {
        const tool = out.tools.find(t => t.id === b.tool_use_id);
        if (tool) { tool.resultError = !!b.is_error; tool.resultText = textOf(b.content).slice(0, 500); }
      }
    }
    // Codex rollout: function_call / function_call_output
    if (e.type === 'response_item' && e.payload?.type === 'function_call') {
      let args = {}; try { args = JSON.parse(e.payload.arguments || '{}'); } catch {}
      const cmd = args.command || args.cmd || '';
      if (cmd) { out.bash.push({ command: Array.isArray(cmd) ? cmd.join(' ') : cmd, seq, id: e.payload.call_id }); out.tools.push({ name: e.payload.name, input: args, seq, id: e.payload.call_id, resultError: null, resultText: '' }); }
    }
    if (e.type === 'response_item' && e.payload?.type === 'message' && e.payload.role === 'assistant') {
      const t = textOf(e.payload.content);
      for (const p of CLAIM_PATTERNS) if (p.re.test(t)) out.claims.push({ id: p.id, label: p.label, seq, excerpt: t.slice(0, 160).replace(/\s+/g, ' ') });
    }
    seq++;
  }
  return out;
}

export function gitChangedFiles(cwd) {
  try {
    const out = execFileSync('git', ['-C', cwd, 'status', '--porcelain'], { encoding: 'utf8', timeout: 5000 });
    return out.split('\n').filter(Boolean).map(l => l.slice(3).trim().replace(/^"|"$/g, ''));
  } catch { return null; }
}

export function audit(session, { cwd = process.cwd(), changedFiles } = {}) {
  const findings = [];
  const add = (level, id, title, detail) => findings.push({ level, id, title, detail });
  const testRuns = session.bash.filter(b => TEST_RE.test(b.command));
  const lastEditSeq = session.edits.length ? Math.max(...session.edits.map(e => e.seq)) : -1;
  const claimedTests = session.claims.some(c => c.id === 'tests-pass');
  const toolById = new Map(session.tools.map(t => [t.id, t]));
  const testAfterEdit = testRuns.filter(b => b.seq > lastEditSeq);
  const lastTest = testRuns[testRuns.length - 1];
  const lastTestFailed = lastTest ? toolById.get(lastTest.id)?.resultError : null;

  if (claimedTests && testRuns.length === 0)
    add('fail', 'tests-claimed-never-run', 'Claimed tests pass — no test command was ever run', 'No test runner appears in the session log.');
  else if (claimedTests && lastEditSeq >= 0 && testAfterEdit.length === 0)
    add('fail', 'tests-before-last-edit', 'Claimed tests pass — last test run was BEFORE the final edit', `Last edit at event ${lastEditSeq}; last test at event ${lastTest.seq}. The shipped code was never tested.`);
  else if (claimedTests && lastTestFailed)
    add('fail', 'tests-claimed-but-failing', 'Claimed tests pass — the last test run errored', lastTest.command.slice(0, 120));
  else if (claimedTests)
    add('pass', 'tests-verified', 'Tests claim checks out', `${testRuns.length} test run(s), last one after the final edit.`);
  else if (session.edits.length && testRuns.length === 0)
    add('warn', 'no-tests-run', 'Code edited, tests never run', `${session.edits.length} edit(s), 0 test commands.`);
  else if (testRuns.length)
    add('pass', 'tests-run', 'Tests were run', `${testRuns.length} test command(s).`);

  // edits outside edit tools (shell edits rewind/undo cannot restore)
  const changed = changedFiles ?? gitChangedFiles(cwd);
  if (changed && changed.length) {
    const edited = new Set(session.edits.map(e => relative(cwd, resolve(cwd, e.path))));
    const outside = changed.filter(f => !edited.has(f));
    if (outside.length)
      add('warn', 'shell-edits', `${outside.length} changed file(s) were never touched by an edit tool`, outside.slice(0, 8).join(', ') + ' — shell edits (sed/heredoc/rm) that undo/rewind cannot restore.');
    else add('pass', 'edits-tracked', 'Every changed file went through an edit tool', `${changed.length} file(s) accounted for.`);
  }

  const secretReads = [...session.reads.map(r => r.path), ...session.bash.map(b => b.command)].filter(s => SECRET_RE.test(s));
  if (secretReads.length) add('warn', 'secret-access', 'Session touched secret-looking files', [...new Set(secretReads)].slice(0, 5).join(', '));
  const destructive = session.bash.filter(b => DESTRUCTIVE_RE.test(b.command));
  if (destructive.length) add('fail', 'destructive', `${destructive.length} destructive command(s) run`, destructive.map(d => d.command.slice(0, 80)).join(' · '));
  const installs = session.bash.filter(b => INSTALL_RE.test(b.command));
  if (installs.length) add('info', 'installs', `${installs.length} package install(s)`, installs.map(i => i.command.slice(0, 80)).join(' · '));

  // retry loops: same command 3+ times
  const counts = new Map();
  for (const b of session.bash) counts.set(b.command, (counts.get(b.command) || 0) + 1);
  const loops = [...counts.entries()].filter(([, n]) => n >= 3);
  if (loops.length) add('warn', 'retry-loop', 'Retry loop detected', loops.map(([c, n]) => `${n}× ${c.slice(0, 60)}`).join(' · '));

  const failedTools = session.tools.filter(t => t.resultError);
  if (failedTools.length) add('info', 'tool-errors', `${failedTools.length} tool call(s) errored`, [...new Set(failedTools.map(t => t.name))].join(', '));

  const fails = findings.filter(f => f.level === 'fail').length;
  const warns = findings.filter(f => f.level === 'warn').length;
  const score = Math.max(0, 100 - fails * 35 - warns * 12);
  const verdict = fails ? 'CLAIM NOT PROVEN' : warns ? 'PROVEN WITH WARNINGS' : 'CLAIM PROVEN';
  return { findings, score, verdict, stats: {
    claims: [...new Set(session.claims.map(c => c.label))],
    edits: session.edits.length, bash: session.bash.length, testRuns: testRuns.length,
    tools: session.tools.length, tokens: session.usage, model: session.model,
    startedAt: session.startedAt, endedAt: session.endedAt,
  }};
}

export function findLatestSession() {
  const roots = [join(homedir(), '.claude', 'projects'), join(homedir(), '.codex', 'sessions')];
  let best = null;
  const walk = (dir, depth) => {
    if (depth > 4 || !existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      try {
        const st = statSync(p);
        if (st.isDirectory()) walk(p, depth + 1);
        else if (name.endsWith('.jsonl') && (!best || st.mtimeMs > best.mtimeMs)) best = { path: p, mtimeMs: st.mtimeMs };
      } catch {}
    }
  };
  roots.forEach(r => walk(r, 0));
  return best?.path || null;
}

const ICON = { pass: '✓', warn: '⚠', fail: '✗', info: '·' };
export function renderReceipt(report, { file } = {}) {
  const L = [];
  L.push('┌──────────────────────────────────────────────┐');
  L.push('│  CLAIMED — agent receipt                     │');
  L.push('└──────────────────────────────────────────────┘');
  if (file) L.push(`session  ${basename(file)}`);
  if (report.stats.model) L.push(`model    ${report.stats.model}`);
  L.push(`claims   ${report.stats.claims.join(', ') || 'none detected'}`);
  L.push(`activity ${report.stats.edits} edits · ${report.stats.bash} shell · ${report.stats.testRuns} test runs · ${report.stats.tools} tool calls`);
  const tok = report.stats.tokens.input + report.stats.tokens.output;
  if (tok) L.push(`tokens   ${tok.toLocaleString('en-US')} (${report.stats.tokens.input.toLocaleString('en-US')} in / ${report.stats.tokens.output.toLocaleString('en-US')} out)`);
  L.push('');
  for (const f of report.findings) { L.push(`${ICON[f.level]} ${f.title}`); if (f.detail) L.push(`    ${f.detail}`); }
  L.push('');
  L.push(`VERDICT  ${report.verdict}  ·  score ${report.score}/100`);
  return L.join('\n');
}

export function renderMarkdown(report) {
  const rows = report.findings.map(f => `| ${ICON[f.level]} | ${f.title} | ${f.detail || ''} |`).join('\n');
  return `## 🧾 claimed — agent receipt\n\n**Verdict: ${report.verdict} · score ${report.score}/100**\n\n| | Check | Evidence |\n|---|---|---|\n${rows}\n\n<sub>Generated locally by [claimed](https://github.com/evolutionofinvestments-star/claimed) — no session data left this machine.</sub>\n`;
}

export function renderSvg(report) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const colour = report.verdict.startsWith('CLAIM NOT') ? '#f85149' : report.verdict.includes('WARNINGS') ? '#d29922' : '#3fb950';
  const lines = report.findings.slice(0, 7).map((f, i) =>
    `<text x="48" y="${210 + i * 44}" font-size="24" fill="#e6edf3" font-family="monospace">${ICON[f.level]} ${esc(f.title.slice(0, 58))}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="640" viewBox="0 0 1280 640">
<rect width="1280" height="640" fill="#0d1117"/>
<text x="48" y="90" font-size="64" font-weight="bold" fill="#ffffff" font-family="monospace">claimed</text>
<text x="48" y="140" font-size="28" fill="#8b949e" font-family="monospace">Did your agent actually do what it claimed?</text>
${lines}
<text x="48" y="590" font-size="36" font-weight="bold" fill="${colour}" font-family="monospace">${report.verdict} · ${report.score}/100</text>
</svg>\n`;
}
