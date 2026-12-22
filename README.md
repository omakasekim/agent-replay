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

## Patches

Revert and rollback patches are standard unified diffs with 3 lines of context per hunk, `/dev/null` headers for created or emptied files, and `\ No newline at end of file` markers, so they apply with `git apply`. Line diffs use prefix/suffix trimming plus a Myers shortest-edit-script diff, so a one-line change in a 2000-line file shows as one changed line instead of a full rewrite.

## Local Server

`agent-replay` listens on `127.0.0.1` only and answers requests whose `Host` header is `127.0.0.1`, `localhost` or `[::1]` on its port; anything else gets `403`. This stops DNS-rebinding pages from reading the transcript at `/api/session`.

## Verify

```bash
npm test
npm run build
```
