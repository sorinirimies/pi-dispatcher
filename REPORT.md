# Report: pi-dispatcher and related plugin changes

Date: 2026-12-04. Author: coding agent (pi). Audience: analysis/review agent.

## 1. Goal

User asked whether pi plugins could reproduce the learnings of Spotify's article "Portal by Spotify cut my Claude Code token usage by 90%" (https://engineering.atspotify.com/2026/9/portal-by-spotify-cut-my-claude-code-token-usage-by-90) so the agent keeps using pi instead of installing Portal. Requirements added during the session:
- The user must be able to choose the cheaper worker models.
- Create a new repo and update the existing plugins so all article points are covered.

## 2. Article points (as understood) and where each lives

| Article point | Implemented in |
|---|---|
| Delegate bulk reads to a cheap worker; only the summary returns | pi-dispatcher `bulk_read` |
| Delegate pattern-based code generation, output straight to disk | pi-dispatcher `code_write` (a reference file is required) |
| Strict worker output (bullets, no prose, no fences) | `core/prompts.ts`, `stripFences` |
| Hooks enforce routing, not advisory rules | `tool_call` hook in `dispatcher.ts`, `core/guard.ts` |
| Piped `cat f \| grep` is a targeted read and passes | `core/shell.ts` `wholeFileReads` |
| Configurable threshold (default 350 lines) | `minLines` config, `/dispatcher min` |
| Targeted reads (offset/limit) pass | `checkToolCall` (also pi-read-guard) |
| Layered hook, tool, instructions; graceful degradation | block message carries usage; fallback text on every failure |
| Per-project config; user over defaults, project over user | `core/config.ts` `readLayers` (defaults < `<agent dir>/dispatcher.json` < `<cwd>/.pi/dispatcher.json`) |
| Reusable, composable modes; swap model/prompt without touching routing | named `profiles` (kind read/write, model, temperature, reasoning, maxTokens, timeoutMs, instructions) |
| Low temperature | profile default 0.2 |
| No delegation for editing (no reliable line numbers) | `bulk_read` footer says so; offset/limit reads always pass |
| No delegation for reasoning (debug, concurrency, security) | `refuse` regex list; tool returns a refusal note |
| 30 s cap; split big jobs | `timeoutMs` default 30000, `maxInputChars`, `maxFiles`, error text says to split |
| Token usage reporting / measuring savings | `dispatcher-savings.jsonl` plus pi-tokenburn aggregation |
| Not in article, added | secret-file denylist, symlink-escape protection, size pre-check |

Not implemented: Portal's hosted server-side "modes" registry (profiles are local files only).

## 3. Repositories changed

### 3.1 pi-dispatcher (new), ~/Projects/pi-dispatcher
- Remotes: origin git@github.com:sorinirimies/pi-dispatcher.git, gitea-starscream, gitea-microlab (added by me, wired into justfile and `scripts/remotes.nu`). A `codeberg` remote created by the scaffold has no repo behind it.
- Scaffolded with `~/.agents/skills/create-typescript-project/scripts/new.nu`.
- Layout (about 980 lines of source):
  - `extensions/dispatcher.ts`: wiring only (`session_start`, `tool_call` hook, tools, `/dispatcher` command, status line).
  - `extensions/tools/delegate.ts`: `bulkRead`, `codeWrite`.
  - `extensions/core/`: `config.ts`, `prompts.ts`, `guard.ts`, `worker.ts`, `files.ts`, `paths.ts`, `deny.ts`, `shell.ts`, `text.ts`, `savings.ts`.
  - `extensions/command/parse.ts`: `/dispatcher` parsing and completions.
- Commands: `/dispatcher [status|on|off|min <n>|models|model <profile> <provider/id|none>|allow <path>]`.
- Worker call: `ctx.modelRegistry.streamSimple(model, {systemPrompt, messages}, {signal, temperature, maxTokens, reasoning}).result()`. Model chosen as `provider/id`. No default model: nothing is redirected until the user picks one (the hook allows when no usable worker).
- Hook design: any unexpected error means "allow" (pi blocks the tool if a handler throws). Disabled when off, when `bulk_read` is not an active tool, or when the reader model cannot be resolved.
- Safety:
  - Secret globs (.env, keys, .npmrc, credentials, ~/.ssh, ~/.aws, `*secret*`) are never sent. `.env.example` and similar are allowed.
  - `code_write` only writes inside cwd, checked lexically and through real paths (symlink escape fixed).
  - It refuses to overwrite without `overwrite=true`.
  - Truncated worker output (`stopReason=length`) writes nothing.
  - Binary files are rejected.
  - Files over `maxInputChars*4` bytes are refused before being read.
  - Paths shown to the agent use forward slashes.
- Savings log: `<agent dir>/dispatcher-savings.jsonl` with fields `ts, tokens, kind, model, files, workerIn, workerOut, session`. Tokens saved are estimated as chars/3.5, which is approximate.
- Tests: 90 passing, bun coverage gate at 95%. Fake pi and fake registry helpers, a fuzz suite with a seeded RNG, and a README-commands-parse test. `just check` passes (tsc, bun test, npm pack check, dependency policy, nu tests).
- Commits (main): bd0e7f1 feat, 3b3e6f0 changelog, 0cfe6c9 ci retrigger (empty), 6f6f991 fix.

### 3.2 pi-read-guard (existing), ~/Projects/pi-read-guard
- `extensions/read-guard.ts`: new exported `hasBulkRead(pi)` and `blockReason(...)`. When `bulk_read` is active, the block message tells the agent to call it to understand a file and to use offset/limit to edit. Otherwise the message is unchanged. Tests added.
- README section "With pi-dispatcher".
- Commit f73e228, pushed to GitHub only (no Gitea remotes configured here).

### 3.3 pi-tokenburn (existing), ~/Projects/pi-tokenburn
- Reads `dispatcher-savings.jsonl` and adds `dispatchTokens`, `dispatchCalls` and `dispatchUsd` to `PeriodStats`.
- Dollar value is priced like pi-squeeze (as fresh input), shown as "before worker cost".
- Included in `statSavings`, the report line "pi dispatcher: ~Nk tokens kept out of context by N delegations", the completions text and the README. Tests updated.
- Fixed the stale `test_remotes.nu` (it did not list `gitea-microlab`).
- Commits 5ce67f2 and f913814. Rebased onto GitHub's newer main, then pushed to origin and gitea-microlab (no starscream remote configured).

### 3.4 Shared tooling fix (npm 12)
- `npm pack --dry-run --json` now returns a record keyed by package name instead of a list. The template gate crashed on `get 0.files`.
- Added `pack_files` (accepts both shapes) plus a test to: skill template `~/.agents/skills/create-typescript-project/templates/scripts/ci/quality_gate.nu`, pi-dispatcher, pi-read-guard, pi-tokenburn. pi-squeeze already had it.
- The skills directory is not a git repo from this working directory, so that change is uncommitted there.

## 4. Verification performed
- Local: `just check` is green in all three repos.
- Live end-to-end: pi 1.8 with the extension loaded and the worker set to local Ollama `qwen3.8:latest` (via `.pi/dispatcher.json` in a scratch dir, /tmp/dsmoke). A whole-file `read` of a 120-line file with minLines=50 was blocked. The agent called `bulk_read`, the worker answered, and a log line was written (tokens 1821, workerIn 2586, workerOut 360). Took about 100 s on the local model.
- The first smoke run timed out at 120 s with reasoning on. This led to the `reasoning` profile field (default "minimal").
- GitHub CI for pi-dispatcher on main: CI (ubuntu gate, macOS, Windows), Secrets and Fuzz all green after the fixes. Earlier runs failed because of a GitHub billing block ("recent account payments have failed"), unrelated to code. The user then made the repo public. After that, one Windows run failed on real path-separator issues, since fixed.

## 5. Issues found during review and their status
- Fixed: Windows backslash paths in tool output, and Windows test path assumptions.
- Fixed: symlink escape in `code_write`.
- Fixed: large file read into memory before the size check.
- Fixed: shared defaults mutated through the layered config (profiles are now copied).
- Fixed: stale `test_remotes.nu` in pi-tokenburn, npm 12 gate break, missing Microlab wiring in pi-dispatcher.
- Open / known limits:
  - pi-read-guard blocks at 200 lines while the dispatcher threshold is 350. read-guard fires first, and its message mentions `bulk_read` even if no worker is chosen (the tool then returns an error telling the agent to read normally).
  - The dispatcher hook checks only `read` and plain `cat/less/more/bat`. `head`, `tail`, `sed -n`, `rg` and other readers are not covered. `bash` commands with pipes, redirects or `$()` are ignored on purpose.
  - Savings tokens are a char-based estimate and ignore the worker's own cost. The tokenburn dollar figure assumes the delegated read would have been fresh input.
  - Worker quality is unmeasured. There is no benchmark comparing delegated answers against direct reads.
  - The `refuse` list is a keyword regex, so it is easy to bypass or to over-trigger on words like "debug".
  - There is a small TOCTOU window between the path checks and the write in `code_write`.
  - Provider credentials are checked with `hasConfiguredAuth` only. The extension never validates that the model supports the `reasoning` option.
  - `getArgumentCompletions` model list is cached at `session_start` and `/dispatcher models` only.
  - An empty commit "ci: retrigger" is in the dispatcher history.
  - The `codeberg` remote has no repository, so `just push-all` reports a failure for it.

### 5.1 Second quality pass (after the first report)
- Fixed: the `*secret*` glob blocked innocent files such as `secretary.ts`. It is now a whole-word match on the file name (`secrets.yml`, `app.secret.json`).
- Fixed: `bat -r 1:5 f` and `--line-range` are slices, so they are no longer blocked. A trailing `# comment` and `less +G` flags no longer pollute the file list.
- Fixed: a worker answer with prose after the closing fence kept the prose in the written file. Only the fenced block is kept now.
- Fixed: `code_write` savings counted the reference files as saved. It now counts only the code the main model did not have to write.
- Changed: the `refuse` regexes only see the first 4000 characters of the question, which bounds the cost of a bad user pattern.
### 5.2 Third quality pass
- Fixed: `cat /dev/zero` (or any FIFO or special file) could make the guard count lines forever. Only regular files are opened now.
- Fixed: `read` with `limit=100000` bypassed the guard. A `limit` over `minLines` now counts as a whole read, and the message says the maximum.
- Fixed: saving a setting wrote the whole default worker prompts into the user file, freezing them. Only differences from the defaults are saved (`compactConfig`).
- Fixed: the same file listed twice was sent twice. A directory as `outPath` gave a raw error. With `/dispatcher off` the tools still ran. Both tools now refuse when off.
- Documented: a cloned repository's `.pi/dispatcher.json` can pick the worker model (trust note in README), and worker answers are untrusted text (prompt injection through file content).
### 5.3 Fourth pass (refactoring, utility, coverage)
- New: `/dispatcher test [profile]` asks a worker for one word and reports latency, tokens and cost; warns over 15 s.
- New: `bulk_read` sends files with line numbers and the worker cites `path:line`, so the agent can read just that range. References for `code_write` stay unnumbered.
- New: the worker's dollar cost (`usage.cost.total`) is logged as `workerUsd` and shown in `/dispatcher` (session and all time).
- Fixed: after `/dispatcher model|min|on|off` the project file was ignored for the rest of the session, then won again after a restart. The project layer is now laid over the change at once, and the message says when it overrides. A profile defined only by the project is no longer reported as unknown.
- Fixed: a read of a file too large even for the worker was redirected to `bulk_read`, which then refused it. The block message now sends the agent to rg and slices.
- Fixed: `code_write` checks and writes in one step (`wx`), closing the race where a file appearing in between was overwritten; a failing write gives a clear message.
- Changed: the default `refuse` list no longer matches every "debug" (it refused "which debug flags exist?"); it matches "why … fail/crash/break/hang/leak" instead.
- Tests: 107, coverage 100% lines and functions; new fuzz properties (saved config reads back unchanged, numbering keeps every line).
- Still open: the 200 vs 350 threshold mismatch and unmeasured worker quality.

## 6. Not done
- No release or publish: nothing is tagged, nothing is on npm. The user said they added NPM_TOKEN to all three hosts. The next step is `just release-initial-all` in pi-dispatcher and `just release-all patch` in read-guard and tokenburn.
- pi-squeeze, pi-context-diet, pi-edit-first and pi-graphnav were inspected but not changed.
- No skill/doc update describing the new plugin.
- The CHANGELOG for pi-dispatcher was generated once. read-guard and tokenburn changelogs are untouched (they are generated at release).

## 7. Suggested review focus
1. `core/guard.ts` and `dispatcher.ts` hook: false-positive blocking, and whether "allow on any error" hides real bugs.
2. `core/deny.ts`: secret-pattern coverage and the `*secret*` over-match.
3. `tools/delegate.ts`: path handling (`resolvePath`, `isInside`, `realish`), TOCTOU between the check and the write.
4. `core/worker.ts`: abort/timeout handling and error text.
5. `core/config.ts` sanitising: especially the regex `refuse` list (ReDoS is limited only by length 300).
6. Whether the 350 vs 200 threshold mismatch should be unified.
7. Quality of the worker prompts in `core/prompts.ts`.
