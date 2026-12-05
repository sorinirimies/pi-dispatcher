# pi-junior

[![npm](https://img.shields.io/npm/v/pi-junior.svg)](https://www.npmjs.com/package/pi-junior)
[![CI](https://github.com/sorinirimies/pi-junior/actions/workflows/ci.yml/badge.svg)](https://github.com/sorinirimies/pi-junior/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Audit](https://github.com/sorinirimies/pi-junior/actions/workflows/security.yml/badge.svg)](https://github.com/sorinirimies/pi-junior/actions/workflows/security.yml)
[![Fuzz](https://github.com/sorinirimies/pi-junior/actions/workflows/fuzz.yml/badge.svg)](https://github.com/sorinirimies/pi-junior/actions/workflows/fuzz.yml)

Gives your coding agent a **junior**: a cheaper model **you choose** that does the grunt work (reading big files, writing boilerplate), so the expensive model keeps its context and its budget for the thinking.

Most of what an agent does is I/O: reading five files to answer a question about one method, writing a test that follows the twenty next to it. That is a lot of tokens and almost no reasoning. pi-junior adds two tools that hand that work to the junior (a worker model), and a hook that makes the agent use them instead of reading big files whole. Inspired by Spotify's [Portal "shunt" plugin](https://engineering.atspotify.com/2026/9/portal-by-spotify-cut-my-claude-code-token-usage-by-90) (about 90% fewer tokens on bulk reads), but it runs inside pi, with any model pi can reach, and needs no extra service.

A [pi](https://github.com/earendil-works/pi-coding-agent) extension.

## Install

```bash
pi install npm:pi-junior
```

Then choose your workers. List what pi can reach, pick a cheap and fast model, and set it:

```
/junior models
/junior model bulk-reader ollama/qwen3.8:latest
/junior model code-writer ollama/deepseek-v4.1-flash:cloud
/junior test
```

`/junior test` asks the worker for one word and tells you how long it took. A worker that needs more than a few seconds for that is too slow to be worth delegating to: choose a faster model or set its `reasoning` to `"off"`.

Until a worker is chosen nothing is redirected: the agent reads files as usual.

## What it does

| Part | What happens |
|---|---|
| `bulk_read` tool | A worker reads the files and answers one question. Only the answer (bullets, no prose) comes back; the files never enter the main context. |
| `code_write` tool | A worker writes a file that follows the patterns in the reference files. The code goes straight to disk and the agent gets one line back. A reference is required: without one the worker would write code that fits nothing. |
| Hook | `read` of a text file longer than `minLines` (default 350) without `offset`/`limit`, and plain `cat`/`less`/`more`/`bat` of one, is blocked with a message that tells the agent exactly how to call `bulk_read`. Targeted reads pass: `offset`/`limit` of at most `minLines` lines, `bat -r`, and piped commands (`cat f \| rg x`). A `limit` over `minLines` counts as a whole read. The enforcement lives in the hook, so it adds no prompt tokens. |

Layered like Spotify's design, so it degrades gracefully: the hook blocks the expensive read, the block message carries the usage, and the tool does the work.

### What is never delegated

- **Editing.** The worker sees every file with line numbers and cites `path:line`, so the agent can go straight to the right place. Those numbers are the worker's, so `bulk_read` tells the agent to read that range with `offset`/`limit` before editing, and such reads always pass.
- **Reasoning.** Questions that match `refuse` (root cause, race conditions, deadlocks, thread safety, vulnerabilities, "why does it fail/crash/hang") are returned to the agent with a note to do them itself. The worker finds surface patterns, not subtle bugs.
- **Secrets.** `.env`, keys, certificates, `.npmrc`, `credentials`, `~/.ssh` and `~/.aws` never go to a worker (many workers are cloud models). Add more with `deny`.
- **Small reads.** Below `minLines` a round trip costs more than it saves.

### Limits (a worker call is a network round trip)

Each profile has a timeout (default 30 s), a token cap and an input cap (`maxInputChars`, `maxFiles`). On a timeout, a cut-off answer or a worker error the tool tells the agent to split the job or read the files itself; a `code_write` whose output was cut off writes nothing.

## Profiles: pick the worker, swap it freely

A profile is a worker: model, `fallback` model, temperature, reasoning, token cap, timeout and instructions. Top-level limits: `minLines`, `minBytes`, `turnBudgetLines`, `maxInputChars`, `maxFiles`. Two ship built in, `bulk-reader` (kind `read`) and `code-writer` (kind `write`). Add your own for other jobs (docs, translation, review summaries) and select it with the tool's `profile` argument.

Configuration is layered, field by field: built-in defaults, then `<agent dir>/junior.json` (user), then `.pi/junior.json` in the project. The extension only ever writes the user file.

```json
{
  "minLines": 350,
  "profiles": {
    "bulk-reader": { "model": "ollama/qwen3.8:latest", "temperature": 0.2 },
    "code-writer": { "model": "ollama/deepseek-v4.1-flash:cloud", "timeoutMs": 60000 },
    "doc-writer": { "kind": "write", "model": "ollama/glm-5.3-flash:cloud", "instructions": "Write concise Markdown docs." }
  },
  "refuse": ["\\b(root cause|race condition|deadlock)\\b"],
  "deny": ["config/prod.*"]
}
```

Where the project file sets a value it wins, and a command that changes that value says so. Commands save only what differs from the defaults, so built-in prompt improvements still reach you. `/junior off` also makes both tools refuse. A model is `provider/id`, exactly as pi lists it. Fork a profile in the project file and it takes precedence over the user's, like a forked mode in Portal.

**Trust:** a project file can choose the worker model, so a repository you clone can send its own files (never secrets) to a model you have credentials for. Review `.pi/junior.json` in repositories you do not trust. A worker's answer is untrusted text: it may repeat instructions found inside the files.

## Commands

- `/junior`: current reader and writer models, profiles and savings
- `/junior [on|off]`: enable or disable
- `/junior min <lines>`: lines above which a read goes to the worker
- `/junior models [filter]`: models pi can reach, current workers marked
- `/junior reasoning [reader|writer] <off|minimal|low|medium|high>`: thinking level of a worker (no profile sets both)
- `/junior set [profile] <reasoning|temperature|tokens|timeout> <value>`: any profile setting without editing the JSON (timeout in seconds)
- `/junior fallback [reader|writer] <model|none>`: a second model tried once when the first fails or times out
- `/junior reset [profile]`: back to the built-in values (no profile: every setting and profile)
- `/junior quiet [on|off]`: silent mode: hides the footer, the working spinner and redirect notices (`showStatus: false` in the config); no argument toggles
- `/junior check <command|none>`: a check run after every `code_write` (`bunx tsc --noEmit`, `prettier --check {file}`); on failure the worker gets one retry with the errors
- `/junior savings`: tokens kept out of context by model, kind and day, with worker cost
- `/junior profile add <name> [read|write]`: a new profile (copies reader or writer); `/junior profile remove <name>`
- `/junior test [profile|all]`: time one worker, or all of them
- `/junior help`: every command with examples
- `/junior model [reader|writer] <model>`: choose a worker. Loose names work (`haiku`), and with no profile it sets both. `none` clears it
- `/junior test [bulk-reader|code-writer]`: check that a worker answers, and how fast
- `/junior allow <path>`: allow one full read of `<path>` this session

## Seeing it work

While a worker runs, the footer shows a spinner, what it does, the model and the elapsed time (`junior ⠹ reading 3 files · ollama/qwen3.8:latest · 4s`), and the tool call itself streams `junior: reading 3 files with …`. Afterwards the footer shows the reader (and the writer when it differs) and the tokens saved.

## Guard limits

Full reads are redirected to `bulk_read` when a file passes `minLines` (350) **or** `minBytes` (40 000, for minified files), and when the whole-file reads of one prompt add up past `turnBudgetLines` (900): five 300-line files are as costly as one 1500-line file. A slice with `offset`/`limit` is never counted.

## Cheaper reads

`bulk_read` takes `path:100-200` to send only those lines, and `grep` (a regex, with `context` lines, default 5) to send only the matching parts. Line numbers stay those of the file. The same files and question asked twice in a session are answered from a cache without a worker call. Set a `fallback` model per profile in the config (or `/junior fallback p/m`) to retry once when the worker fails.

## More in bulk_read and code_write

- **Several questions, one call:** `questions: [...]` sends the files once and the worker answers `Q1:`, `Q2:`...
- **Globs and directories:** `files: ["src/**/*.ts", "docs"]`. Secrets, binaries and huge files are skipped quietly; over `maxFiles` is an error.
- **Auto-chunking:** input over `maxInputChars` is split in up to 6 parts that run in parallel; the answers are joined under `## Part n of m` headings (no extra model call to merge). A part that fails is named so you can read it yourself.
- **Citation check:** every `path:line` in an answer is verified locally against the files the worker saw. A line without the quoted identifier moves to the nearest line that has it (±25), otherwise it is marked `⚠`. Zero tokens. The footer reports how many were fixed.
- **Write check:** set `writeCheck` (user file only, a project file cannot set it) or `/junior check <command|none>`. After `code_write` the command runs with `{file}` replaced; on failure the worker retries once with the errors, and the agent sees only pass or the remaining errors.
- **Benchmark:** `just bench provider/id ...` runs fixed questions over generated files and prints score, speed and cost per worker model, plus what the budget, ranges, grep, cache and multi-question features save. `--fallback provider/id` also tests a broken primary with that fallback.

## Savings

Every delegation appends one line to `<agent dir>/junior-savings.jsonl` (tokens kept out of the main context, the worker model, the tokens the worker used and what they cost). [pi-tokenburn](https://github.com/sorinirimies/pi-tokenburn) shows them next to its other savings, and `/junior` prints the totals.

## Works with

- [pi-read-guard](https://github.com/sorinirimies/pi-read-guard): when `bulk_read` is available its block message points to it too, so the two never give conflicting advice.
- [pi-squeeze](https://github.com/sorinirimies/pi-squeeze) and [pi-context-diet](https://github.com/sorinirimies/pi-context-diet): they shrink what tools return and what stays in history; the junior keeps the bulk out in the first place.

## Development

```bash
just install
just check      # type check, tests with coverage, pack check, dependency policy
```

## Layout

- `extensions/junior.ts`: wiring (hook, tools, command, status line)
- `extensions/tools/delegate.ts`: `bulkRead` and `codeWrite`
- `extensions/core/`: config layers, worker call, guard, secrets, shell parsing, savings log
- `extensions/command/parse.ts`: `/junior` parsing and completion
