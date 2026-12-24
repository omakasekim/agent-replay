---
name: agent-replay
description: >
  Replays a Claude Code session transcript step by step: tokens and cost per response, files touched, failed steps, edit loops, model cost comparison and git patches that undo edits.
license: MIT
---

# agent-replay

Scrubs through a coding agent session with token and cost figures, a file-touch heatmap and revert patches.

- **Live Interactive Workbench:** https://omakasekim.github.io/agent-replay/
- **Repository:** https://github.com/omakasekim/agent-replay
- **Category:** AI & Agents · **Deliverable:** Node CLI + Web
- **Ecosystems:** `claude-code`
- **Stack:** React, TypeScript, JSONL

## When to Use This Skill
Use it when the user wants to know what a Claude Code session did, what it cost, where it looped, or wants to undo its edits.

## Modes & Capabilities
- **Session Time-Travel**: works on the loaded session.
- **Context Budget X-Ray** and **MCP Tool Radar**: planning views with sample numbers, not measurements of the session.

## Operating Workflow
1. Build once: `npm install && npm run build` in the repository.
2. Read the facts: `node bin/agent-replay.js --json <session.jsonl>` prints the session, its totals and the efficiency report. Transcripts are under `~/.claude/projects/`.
3. For a visual look: `node bin/agent-replay.js <session.jsonl>` serves the page on 127.0.0.1, or drop the file on https://omakasekim.github.io/agent-replay/ (it is read in the browser).
4. Report the findings. Costs are list prices; the Gemini and OpenAI rows are not re-verified, and changes made by shell commands are not in a transcript.
