# Changelog

Generated from [Conventional Commits](https://www.conventionalcommits.org) by
[git-cliff](https://git-cliff.org). Do not edit by hand.

## [0.1.6](https://github.com/sorinirimies/pi-junior/releases/tag/v0.1.6) — 2026-12-05


### ✨ Features

- /junior quiet silent mode ([`feeff57`](https://github.com/sorinirimies/pi-junior/commit/feeff5771076637f866914b7fe7ba22f3eae6f29))

### 🐛 Fixes

- Glob on Windows paths; skip POSIX-shell tests on Windows ([`f0362a3`](https://github.com/sorinirimies/pi-junior/commit/f0362a348e69d52f08e4d6b13b65aed07e9122d2))
- Remove files from another project that were swept into the last commit ([`dc1a58b`](https://github.com/sorinirimies/pi-junior/commit/dc1a58b80f4e6de3b6b51eba4ab411af22388275))

### 🧪 Tests

- Windows path separators in glob tests ([`32dd144`](https://github.com/sorinirimies/pi-junior/commit/32dd14459b7c7396f64fdc732ea404486c1ea742))
- Portable check commands (node -e) so Windows runs them too ([`288613c`](https://github.com/sorinirimies/pi-junior/commit/288613c4b332317817a2cd3793304a3f505009b3))
## [0.1.5](https://github.com/sorinirimies/pi-junior/releases/tag/v0.1.5) — 2026-12-05


### ✨ Features

- Citation check, benchmark (just bench), write check with retry, several questions, auto-chunking, glob input ([`b5a8c4a`](https://github.com/sorinirimies/pi-junior/commit/b5a8c4a8e99f9562f3eded22bd90abc16c53399d))

### 🐛 Fixes

- Budget counts a file once, bounded cache, status shows fallback, document limits ([`c472aca`](https://github.com/sorinirimies/pi-junior/commit/c472acab43e29e8a7922e1797cb8bbbb2496a4a5))

### 🧪 Tests

- Cover check and bench wrappers; coverage gate green ([`ea196a1`](https://github.com/sorinirimies/pi-junior/commit/ea196a1ca221d24c3dc71da53078ee56c9f63ee2))
## [0.1.4](https://github.com/sorinirimies/pi-junior/releases/tag/v0.1.4) — 2026-12-05


### ✨ Features

- Model command accepts loose names and sets all profiles, help, models filter, status shows reader/writer, working indicator ([`b4f9c33`](https://github.com/sorinirimies/pi-junior/commit/b4f9c3324dc4b2da0042d4dfa604dc035be38a01))
- /junior reasoning and /junior set for profile settings ([`1e4d48d`](https://github.com/sorinirimies/pi-junior/commit/1e4d48d5957dbbc90cbdf05775f55f6af02988ab))
- Byte limit and per-prompt read budget, fallback model, grep/range reads, answer cache, reset, savings report, profile add/remove, test all, redirect notice ([`bdab438`](https://github.com/sorinirimies/pi-junior/commit/bdab43816e1e7825bcc23abe1625ca672e952406))

### 🧪 Tests

- Readme placeholders for the new commands ([`1b98497`](https://github.com/sorinirimies/pi-junior/commit/1b984970b3775e2fd560e66cbfa831dc60e06a6b))
## [0.1.3](https://github.com/sorinirimies/pi-junior/releases/tag/v0.1.3) — 2026-12-05


### 🔧 Build & CI

- Codeberg is a mirror only; drop the Forgejo workflows ([`64a4593`](https://github.com/sorinirimies/pi-junior/commit/64a4593b08eafbde18b9d00e8e214db04f8fd150))
- Run macOS nightly in macos.yml, not on every push ([`8a32477`](https://github.com/sorinirimies/pi-junior/commit/8a32477efedad9f5b7e2e5e3bb338477bc9158ea))
- **deps:** Bump taiki-e/install-action from 2.87.32 to 2.90.12 (#2) ([`ad4a0c9`](https://github.com/sorinirimies/pi-junior/commit/ad4a0c9fbed3fd822aaaebb9eab249b45b93dd43))

### 🧹 Chores

- Nightly dev-tooling lockfile update 2026-12-05 (not released) ([`5fe6a50`](https://github.com/sorinirimies/pi-junior/commit/5fe6a5000ad44aa62fc8a0f645d6443e7cb96243))
## [0.1.1](https://github.com/sorinirimies/pi-junior/releases/tag/v0.1.1) — 2026-12-04


### 🐛 Fixes

- **ci:** Override vulnerable transitive deps for the security audit ([`f22b51e`](https://github.com/sorinirimies/pi-junior/commit/f22b51e030095b8593d22165395441c7c92d9bfe))

### 🔧 Build & CI

- **deps:** Bump hustcer/setup-nu from 3.29 to 3.30 (#1) ([`803b2b9`](https://github.com/sorinirimies/pi-junior/commit/803b2b9238b352703f4ffcc8a98cc40c17878d93))
- Failure issue for the nightly, runtime-only release rule; drop Codeberg ([`84513a4`](https://github.com/sorinirimies/pi-junior/commit/84513a44896f38342b9072cf63df4bf43897f0d3))
- Codeberg remote and Forgejo workflows again ([`6296c84`](https://github.com/sorinirimies/pi-junior/commit/6296c8415e32e800c9a1c64fabe3f136f18bdca2))
## [0.1.0](https://github.com/sorinirimies/pi-junior/releases/tag/v0.1.0) — 2026-12-04


### ✨ Features

- Bulk_read and code_write tools, read redirect hook, layered worker profiles ([`bd0e7f1`](https://github.com/sorinirimies/pi-junior/commit/bd0e7f17564a9310b95f7d0aed5ecbb37effbb7f))
- /dispatcher test, numbered lines for bulk_read, worker cost, project-layer precedence, atomic code_write ([`41c5591`](https://github.com/sorinirimies/pi-junior/commit/41c559197f0b77a9ee12cf843867b2d7cd6ecc1a))

### 🐛 Fixes

- Forward-slash paths, refuse symlink escapes and oversized files; add Gitea Microlab remote ([`6f6f991`](https://github.com/sorinirimies/pi-junior/commit/6f6f9917f37a4a4f2279c7bd459c63ca1b2d9dbc))
- Whole-word secret match, bat line ranges, trailing prose after fences, honest code_write savings, bounded refuse input ([`9c35b43`](https://github.com/sorinirimies/pi-junior/commit/9c35b435a64d650ce462284f3d7385e5aec874f3))
- Never open special files, treat a big limit as a whole read, save only non-default settings, dedupe files, off switch for tools ([`c6a2725`](https://github.com/sorinirimies/pi-junior/commit/c6a272575975112d166edeb9aa52920deb7ab11a))

### ♻️ Refactor

- Rename pi-dispatcher to pi-junior ([`b9f3df1`](https://github.com/sorinirimies/pi-junior/commit/b9f3df1e9b375034c6f433a7868f66756b7d1d04))

### 🔧 Build & CI

- Retrigger ([`0cfe6c9`](https://github.com/sorinirimies/pi-junior/commit/0cfe6c9bcd7bf0797706d0205e7b610a2722088d))

### 🧹 Chores

- Changelog ([`3b3e6f0`](https://github.com/sorinirimies/pi-junior/commit/3b3e6f0666e13e195e45f9fa6d88e880c4091910))

