# Changelog

All notable changes to agent-replay are documented in this file.

## [0.4.0] - 2026-12-24

### Fixed
- **Tokens and costs were counted several times.** Claude Code repeats the usage of a response on every line it writes for it; each line with a tool call was charged again. Usage is now counted once per response. Responses without a tool call were left out and are now steps.
- Cache writes were missing from token totals, the cache rate and the model comparison.
- Internal transcript lines that copy tool calls were read as steps.
- A missing, unreadable or unknown file silently showed the sample session. It is now an error, and the page says when a dropped or pasted file has no steps.
- A request for `//` stopped the local server. A used port, a missing browser opener and a bad `--port` gave a stack trace or were ignored.
- Patches used absolute paths and pieces of files, so `git apply` refused them. They now use the original file from the tool result and paths relative to the project.
- A rollback deleted files that existed before their first recorded edit. File names with spaces, quotes or control characters now work.
- An edit that the tool rejected changed the shown file.
- Reading a file that contains `Error:` or `FAIL` counted as a failed step.
- Tool names were matched by substring: `TodoWrite` was a file write and `create_thread` a read.
- Files that were only read often counted as thrash hotspots, and the advice could name a file with no edits.
- Split view paired removed and added lines wrongly. Bars had a minimum height and files a minimum size. Missing times were filled in.
- `null` lines crashed the parser. Patches with thousands of hunks took quadratic time.

### Added
- `--json`, `--help` and `--version`.

### Changed
- Context Budget and MCP Radar say that their numbers are samples.
- The local page answers unknown addresses with 404 and cannot be framed.

## [0.3.0] - 2026-12-22

### Added
- **Per-model Claude pricing** (`src/core/pricing.ts`): 23 price rows from Anthropic's pricing page (https://platform.claude.com/docs/en/about-claude/pricing, retrieved 2026-12-22): Fable 5.2 / 5.1 / 5, Mythos 5.2 / 5.1 / 5, Opus 5.6 / 5.5 / 5 / 4.8 / 4.7 / 4.6 / 4.5 / 4.1 / 4, Sonnet 5.6 / 5.5 / 5 / 4.6 / 4.5 / 4, Haiku 5.5 (both prompt-length tiers) and Haiku 4.5, each with input, 5-minute and 1-hour cache write, cache read and output prices. Retired models whose prices are still listed stay in, so old transcripts keep pricing correctly.
- `resolveClaudePricing` maps transcript model IDs to rows: `claude-opus-5-5`, `claude-opus-5-5[1m]`, `global.anthropic.claude-fable-5-2`, `claude-sonnet-4-5-20250929`, `us.anthropic.claude-sonnet-4-5-20250929-v1:0`, `claude-sonnet-4-5@20250929` and so on.

### Changed
- **Step costs follow the transcript model.** Every step used to be priced at a flat $3 / $0.30 / $15 per MTok whatever the model, so an Opus 4.1 session showed 5x too cheap and a Haiku 5.5 session 30x too expensive. Steps are now priced with the model's row, including cache writes (`cache_creation.ephemeral_5m/1h_input_tokens`, or `cache_creation_input_tokens` as 5-minute writes), which were ignored before. Unknown models keep the flat estimate, now also charging cache writes at $3.75.
- **Cost comparator**: Claude Sonnet 4.5 ($3 / $15) and Opus 4.1 ($15 / $75) are replaced by the current lineup, Claude Fable 5.2 ($8 / $40), Opus 5.6 ($4 / $20), Sonnet 5.6 ($2 / $10) and Haiku 5.5 (from $0.10 / $0.50), so it compares 8 models instead of 6. Claude rows are priced per step, so Haiku 5.5's long-prompt tier applies. Gemini and OpenAI rows are unchanged and were not re-verified.

### Tests
- 20 -> 46 tests: model ID mapping (current, dated, Bedrock/Vertex and `[1m]` IDs, prefix collisions such as `claude-opus-4` vs `claude-opus-4-1`, unknown IDs), cache write multipliers for every row, Haiku 5.5 tiering, and JSONL / step-array costs by model.

## [0.2.0] - 2026-12-22

### Security
- **Local server Host check**: the CLI server answered any `Host`, so a web page using DNS rebinding could read `/api/session` (the full transcript, including file contents) from `127.0.0.1`. Requests whose `Host` is not `127.0.0.1`, `localhost` or `[::1]` on the bound port now get `403`. Static file serving also checks the client directory with a path separator (`client/` instead of the bare `client` prefix) and sends `X-Content-Type-Options: nosniff`.
- Dev toolchain: `vitest` 2.1 -> 5.1, `vite` 5.4 (transitive) -> 8.4 (now a direct dev dependency, since `build:client` uses it), `@vitejs/plugin-react` 4.7 -> 6.3, `esbuild` 0.24 -> 0.28. `npm audit`: 6 findings (3 critical: tinypool GHSA-5gmw-xhrv-c9v3 / GHSA-85c8-ppgw-ccpr) -> 0.

### Fixed
- **Revert and rollback patches did not apply with `git apply`**: files ending in a newline were counted one line too long and got a phantom empty context line, newline-at-end-of-file changes were lost, and a multi-line step summary broke the hunk header. Patches now have correct counts, 3-line-context hunks, `/dev/null` headers for created or emptied files, and `\ No newline at end of file` markers. Tests apply them with real `git apply`, including 40 random round-trips.
- **`$` patterns in edits**: `new_string` went through `String.replace`, so `$&`, `$$` or `$1` in the new code were expanded (`$${cost}` became `${cost}`). Edits are now literal.
- **`replace_all` and `MultiEdit` were ignored**: only the first occurrence of a single `old_string` was replaced. Both are now applied.
- **Files first touched by an `Edit` came out empty**: the unknown prior content defaulted to `''`, so the edit matched nothing and the snapshot was blank. The file now starts from its `old_string`.
- **Failure detection missed `Error: ...` and exit codes above 9**: `\bError:\b` never matched `Error: x`, and `code [1-9]\b` missed `code 127`.
- **Single-line JSONL transcripts parsed as 0 steps** (the line is valid JSON, so it took the JSON branch and the CLI silently fell back to the demo), and **`null` entries in a step array crashed the parser**.

### Performance
- The line diff now trims the common prefix/suffix and runs a Myers O((N+M)D) diff on the middle. It replaces a full LCS table that gave up above 40,000 cells (about 200 x 200 lines) and then showed the whole file as deleted and re-added. 2000-line file with one changed line: 4002 changed lines -> 2 (0.19 ms -> 0.15 ms). 5000-line file with 10 changed lines: 10002 changed lines -> 20 (0.39 ms -> 0.44 ms). Demo session parse: 0.060 ms -> 0.030 ms.
- Client bundle: JS 223.88 kB -> 217.03 kB (gzip 67.21 -> 67.08 kB), CSS 20.34 kB -> 18.70 kB; client build 778 ms -> 488 ms.

### Changed
- Node.js 20.19+ or 22.12+ is required for development (Vite 8).
- Tests: 7 -> 20.

## [0.1.0] - 2026-11-25

- Initial release: session parser, touch heatmap, cost timeline, revert/rollback patches, context budget and MCP views.
