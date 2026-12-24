# agent-replay

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%3E%3D20.19-10b981.svg)
![Local First](https://img.shields.io/badge/privacy-100%25%20local-a78bfa.svg)

> Local-first visual session debugger and time-travel explorer for AI coding agent transcripts, file touch heatmaps, token and cost figures, and revert patches.

## Quickstart

```bash
npm install && npm run build
node bin/agent-replay.js ~/.claude/projects/<project>/<session>.jsonl   # a Claude Code transcript
node bin/agent-replay.js --json session.jsonl                            # session, totals and report as JSON
node bin/agent-replay.js --demo                                          # built-in 14-step sample session
```

Other options: `--port <n>` (default 4323), `--no-open`, `--help`, `--version`. A missing file or a file without steps is an error; the sample is only shown with `--demo`. The page also takes a file by drop, upload or paste, and reads it in the browser.

## Highlights

- **Codebase Touch Heatmap:** File grid highlighting read/edit thrashing hotspots so you spot where an agent spun its wheels.
- **Scrubbable Timeline & Cost Strip:** Step forward/back or scrub across edits, reads, and failed test runs alongside per-step input/cache/output token cost telemetry.
- **State Reconstruction & Rollback:** Inspect reconstructed file snapshots at any historical step and copy/download a `git apply` patch that undoes one step or every recorded edit after it.
- **Efficiency report:** failed commands, edit-fail-edit loops, files edited three times or more and the cache rate, with a score from this project's own formula (`src/core/diagnostics.ts`), as Markdown or JSON.
- **Context Budget and MCP Radar:** planning views with sample numbers. They are not computed from the loaded session, because a transcript does not record how the prompt is made up. Pasted text is estimated at 3.8 characters per token.

## Transcript Support

- Claude Code JSONL: `Write`, `Edit` (including `replace_all`) and `MultiEdit` calls rebuild file contents step by step. The original file that Claude Code records with a tool result is used when present; otherwise a file first seen in an `Edit` is known only by the edited piece, which is shown but gets no patch. Rejected edits change nothing. Paths are shown relative to the project folder of the session.
- Claude Code writes one line per content block and repeats the token usage on each. Usage is counted once per API response. Responses without a tool call are steps too, so their cost is included.
- A step failed when its tool result has `is_error: true`. Only commands without that flag are judged by their text (`FAIL`, `Error:`, `Command exited with code N`).
- Changes that shell commands make to files are not in a transcript and cannot be shown or rolled back. Subagents have their own transcript files.
- Universal JSON: an array of steps, or `{ "title", "model", "steps": [...] }`. Entries without any step field are skipped. Codex and Cursor logs are not supported.

## Cost Model

Step costs use Anthropic's published Claude API prices (USD per million tokens, standard global rates, retrieved 2026-12-22 from https://platform.claude.com/docs/en/about-claude/pricing; see `src/core/pricing.ts`). Input, cache reads, 5-minute and 1-hour cache writes and output are each priced, and Claude Haiku 5.5 requests whose prompt is over 100,000 tokens use its higher tier. Transcript model IDs are matched after dropping cloud prefixes (`global.anthropic.`, `us.anthropic.`), `[1m]`, `-v1:0` and snapshot dates (`-20250929`, `@20250929`), so dated and Bedrock/Vertex IDs map to the same row. Unknown models (including Claude 3.x, no longer listed) fall back to a flat $3 in / $0.30 cache read / $3.75 cache write / $15 out estimate. Batch, fast mode and US-only inference multipliers are not applied. The cost comparator shows Claude Fable 5.2, Opus 5.6, Sonnet 5.6 and Haiku 5.5 first; its Gemini and OpenAI rows were not re-verified and count cache writes as plain input. It applies the same token counts to every model, although another model would use other counts.

## Patches

Revert and rollback patches are git diffs with 3 lines of context per hunk, new and deleted file headers, and `\ No newline at end of file` markers, so they apply with `git apply` from the project folder as long as the files are as the last recorded edit left them. Files outside the project or known only in part are left out and named in a comment. Line diffs use prefix/suffix trimming plus a Myers shortest-edit-script diff, so a one-line change in a 2000-line file shows as one changed line instead of a full rewrite.

## Local Server

`agent-replay` listens on `127.0.0.1` only and answers requests whose `Host` header is `127.0.0.1`, `localhost` or `[::1]` on its port; anything else gets `403`. This stops DNS-rebinding pages from reading the transcript at `/api/session`.

## Verify

```bash
npm test
npm run build
```
