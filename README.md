# agent-replay

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%3E%3D20.19-10b981.svg)
![Local First](https://img.shields.io/badge/privacy-100%25%20local-a78bfa.svg)

> Local-first visual session debugger and time-travel explorer for AI coding agent transcripts, file touch heatmaps, token/cost telemetry, and 1-click revert patches.

## Quickstart

```bash
npm install && npm run build
npx agent-replay --demo                    # Explore built-in 14-step rate-limiter debugging session
npx agent-replay ./path/to/session.jsonl   # Inspect a Claude Code JSONL or universal JSON transcript
```

## Highlights

- **Codebase Touch Heatmap:** Proportional file grid highlighting read/edit thrashing hotspots so you spot where an agent spun its wheels.
- **Scrubbable Timeline & Cost Strip:** Step forward/back or scrub across edits, reads, and failed test runs alongside per-step input/cache/output token cost telemetry.
- **State Reconstruction & Rollback:** Inspect reconstructed file snapshots at any historical step and copy/download a ready-to-apply `git apply` revert or full post-step rollback `.patch`.

## Transcript Support

- Claude Code JSONL: `Write`, `Edit` (including `replace_all`) and `MultiEdit` tool calls rebuild file contents step by step, and `new_string` text is inserted literally. A file whose first touch is an `Edit` starts from its `old_string`. Tool results containing `FAIL`, `Error:` or `Command exited with code N` (any non-zero `N`) mark the step as failed.
- Universal JSON: an array of steps, or `{ "title", "model", "steps": [...] }`. Non-object entries are skipped.

## Cost Model

Step costs use Anthropic's published Claude API prices (USD per million tokens, standard global rates, retrieved 2026-12-22 from https://platform.claude.com/docs/en/about-claude/pricing; see `src/core/pricing.ts`). Input, cache reads, 5-minute and 1-hour cache writes and output are each priced, and Claude Haiku 5.5 requests whose prompt is over 100,000 tokens use its higher tier. Transcript model IDs are matched after dropping cloud prefixes (`global.anthropic.`, `us.anthropic.`), `[1m]`, `-v1:0` and snapshot dates (`-20250929`, `@20250929`), so dated and Bedrock/Vertex IDs map to the same row. Unknown models (including Claude 3.x, no longer listed) fall back to a flat $3 in / $0.30 cache read / $3.75 cache write / $15 out estimate. Batch, fast mode and US-only inference multipliers are not applied. The cost comparator shows Claude Fable 5.2, Opus 5.6, Sonnet 5.6 and Haiku 5.5 first; its Gemini and OpenAI rows were not re-verified.

## Patches

Revert and rollback patches are standard unified diffs with 3 lines of context per hunk, `/dev/null` headers for created or emptied files, and `\ No newline at end of file` markers, so they apply with `git apply`. Line diffs use prefix/suffix trimming plus a Myers shortest-edit-script diff, so a one-line change in a 2000-line file shows as one changed line instead of a full rewrite.

## Local Server

`agent-replay` listens on `127.0.0.1` only and answers requests whose `Host` header is `127.0.0.1`, `localhost` or `[::1]` on its port; anything else gets `403`. This stops DNS-rebinding pages from reading the transcript at `/api/session`.

## Verify

```bash
npm test
npm run build
```
