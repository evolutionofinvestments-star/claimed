<div align="center">

# claimed
### Did your coding agent actually do what it claimed?

[![tests](https://img.shields.io/badge/tests-7%2F7-brightgreen)](#) [![zero dependencies](https://img.shields.io/badge/dependencies-0-blue)](#) [![license](https://img.shields.io/badge/license-MIT-lightgrey)](#)

![claimed catching an agent whose last test run was before its final edit](assets/demo.svg)

**[Try it](#try-it-in-10-seconds) · [What it checks](#what-it-checks) · [How it works](#how-it-works) · [Limitations](#limitations)**

</div>

Your agent says *"Done! All tests pass."* Sometimes the last test run was **before its final edit**. Sometimes it changed files through the shell that undo can't restore. Sometimes it read your `.env`.

`claimed` reads the session log your agent already wrote, cross-checks every claim against tool evidence and `git status`, and prints a receipt. Local only — no API key, no account, no network, zero dependencies.

## Try it in 10 seconds

```sh
npx claimed --demo     # watch it catch a lying agent
npx claimed            # audit your latest Claude Code / Codex session
```

Real output from the demo:

```
✗ Claimed tests pass — last test run was BEFORE the final edit
    Last edit at event 5; last test at event 3. The shipped code was never tested.
⚠ 1 changed file(s) were never touched by an edit tool
    src/config.js — shell edits (sed/heredoc/rm) that undo/rewind cannot restore.
⚠ Session touched secret-looking files
    /demo/shop/.env

VERDICT  CLAIM NOT PROVEN  ·  score 41/100
```

## What it checks

| Check | Why it matters |
|---|---|
| **Tests claimed vs tests run** | "All tests pass" with no test command, a failing last run, or a run *before* the final edit |
| **Shell edits** | Files changed in git that no edit tool touched — `sed`/heredoc edits that rewind/undo cannot restore |
| **Secret access** | `.env`, keys, credential files read during the session |
| **Destructive commands** | `rm -rf`, `git reset --hard`, force-push, `DROP TABLE`… |
| **Retry loops** | The same command run 3+ times, burning tokens |
| **Installs & tool errors** | Packages added and tool calls that errored, on the record |
| **Token receipt** | Input/output tokens for the session, next to what was actually proven |

Output formats: terminal receipt (default), `--md` for a PR comment, `--json` for scripts, `--svg card.svg` for a shareable card, `--strict` as a CI gate (exit 1 on `CLAIM NOT PROVEN`).

## How it works

1. Finds your latest session log (`~/.claude/projects/**/*.jsonl`, `~/.codex/sessions/**/*.jsonl`) or takes a path you pass.
2. Normalises claims, tool calls, edits, shell commands and token usage into one event stream.
3. Cross-checks claims against evidence order (a test only proves code that existed when it ran) and against `git status --porcelain`.
4. Scores it. Every finding names its evidence — no vibes, no LLM judge.

## Limitations

- Claim detection is pattern-based English ("tests pass", "done", "no errors"). It can miss paraphrases and can flag a claim the agent later corrected.
- It audits the log, not reality: a session that never logged a command can't be proven either way.
- Git cross-check sees uncommitted changes; committed work needs the session's own edit records.
- Token counts are whatever the log recorded; pricing is deliberately not guessed.

Honest limits, stated up front — a verifier you can't trust is worse than none.

## Contributing

`node --test` runs the suite (7 tests, zero dependencies, Node ≥ 18). Good first issues: Cursor/Gemini session parsers, more claim patterns, more test-runner names. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. If this caught your agent once, a star helps other developers find it.
