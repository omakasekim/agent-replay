import type { FileHeatmapEntry, ReplaySession, SessionStep, StepKind, StepOutcome } from './types.ts';
import { priceRequest, resolveClaudePricing, type RequestUsage } from './pricing.ts';

/**
 * Cost of one request: the model's published Claude API price when the model ID is in
 * the price table (see pricing.ts), otherwise a flat $3 in / $0.30 cache read /
 * $3.75 cache write / $15 out per MTok estimate.
 */
function estimateCostUsd(model: string | undefined, usage: RequestUsage): number {
  const pricing = resolveClaudePricing(model);
  if (pricing) return priceRequest(pricing, usage);
  const writes = (usage.cacheWrite5mTokens ?? 0) + (usage.cacheWrite1hTokens ?? 0);
  return (usage.inputTokens * 3 + usage.cacheReadTokens * 0.3 + writes * 3.75 + usage.outputTokens * 15) / 1_000_000;
}

/** Cache-write token counts from an API `usage` object (5-minute and 1-hour TTLs). */
function cacheWrites(usage: Record<string, unknown>): { cacheWrite5mTokens: number; cacheWrite1hTokens: number } {
  const split = usage.cache_creation;
  if (isRecord(split)) {
    return {
      cacheWrite5mTokens: Number(split.ephemeral_5m_input_tokens ?? 0) || 0,
      cacheWrite1hTokens: Number(split.ephemeral_1h_input_tokens ?? 0) || 0,
    };
  }
  return { cacheWrite5mTokens: Number(usage.cache_creation_input_tokens ?? 0) || 0, cacheWrite1hTokens: 0 };
}

type DiffOp = { type: 'context' | 'add' | 'del'; text: string; oldLn: number | null; newLn: number | null };

/** Edit distances above this fall back to delete-all/add-all for the changed region. */
const MAX_EDIT_DISTANCE = 2_000;

/**
 * Myers O((N+M)·D) shortest edit script for a[a0..a1) -> b[b0..b1). Returns ops in order,
 * or null when the edit distance exceeds MAX_EDIT_DISTANCE.
 */
function myersDiff(a: string[], a0: number, a1: number, b: string[], b0: number, b1: number): DiffOp[] | null {
  const n = a1 - a0;
  const m = b1 - b0;
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    // Snapshot of the furthest-reaching x per diagonal before step d, window [-d, d].
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return null;

  const rev: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const snap = trace[d];
    const at = (k: number) => snap[k + d];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      rev.push({ type: 'context', text: a[a0 + x - 1], oldLn: a0 + x, newLn: b0 + y });
      x--;
      y--;
    }
    if (x === prevX) {
      rev.push({ type: 'add', text: b[b0 + y - 1], oldLn: null, newLn: b0 + y });
      y--;
    } else {
      rev.push({ type: 'del', text: a[a0 + x - 1], oldLn: a0 + x, newLn: null });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    rev.push({ type: 'context', text: a[a0 + x - 1], oldLn: a0 + x, newLn: b0 + y });
    x--;
    y--;
  }
  return rev.reverse();
}

/**
 * Line diff of two arrays: trims the common prefix and suffix, then runs a Myers
 * shortest-edit-script diff on the middle. Agent edits usually touch a few lines of a
 * large file, so the diff stays exact and fast for files with thousands of lines.
 */
function diffLineArrays(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  let pre = 0;
  while (pre < n && pre < m && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < n - pre && suf < m - pre && a[n - 1 - suf] === b[m - 1 - suf]) suf++;

  const ops: DiffOp[] = [];
  for (let k = 0; k < pre; k++) ops.push({ type: 'context', text: a[k], oldLn: k + 1, newLn: k + 1 });

  const aEnd = n - suf;
  const bEnd = m - suf;
  const middle = myersDiff(a, pre, aEnd, b, pre, bEnd);
  if (middle) {
    for (const op of middle) ops.push(op);
  } else {
    for (let k = pre; k < aEnd; k++) ops.push({ type: 'del', text: a[k], oldLn: k + 1, newLn: null });
    for (let k = pre; k < bEnd; k++) ops.push({ type: 'add', text: b[k], oldLn: null, newLn: k + 1 });
  }

  for (let k = 0; k < suf; k++) {
    ops.push({ type: 'context', text: a[aEnd + k], oldLn: aEnd + k + 1, newLn: bEnd + k + 1 });
  }
  return ops;
}

/** Splits text into lines without the phantom empty line after a trailing newline. */
function splitLines(text: string): { lines: string[]; missingFinalNewline: boolean } {
  if (text === '') return { lines: [], missingFinalNewline: false };
  const endsWithNewline = text.endsWith('\n');
  const lines = (endsWithNewline ? text.slice(0, -1) : text).split('\n');
  return { lines, missingFinalNewline: !endsWithNewline };
}

export function buildUnifiedDiffLines(filePath: string, beforeText: string, afterText: string): DiffOp[] {
  void filePath;
  return diffLineArrays(splitLines(beforeText).lines, splitLines(afterText).lines);
}

const NO_EOL = '\u0000no-eol';
const PATCH_CONTEXT = 3;

/**
 * Builds a `git apply`-compatible unified diff (3 lines of context per hunk, correct
 * line counts, and "\ No newline at end of file" markers). Returns '' when equal.
 */
function buildFilePatch(path: string, oldText: string, newText: string, note: string): string {
  if (oldText === newText) return '';
  const oldSplit = splitLines(oldText);
  const newSplit = splitLines(newText);
  // Tag a last line that has no newline so "x" and "x\n" compare as different lines.
  const tag = (s: { lines: string[]; missingFinalNewline: boolean }) =>
    s.missingFinalNewline ? [...s.lines.slice(0, -1), s.lines[s.lines.length - 1] + NO_EOL] : s.lines;
  const ops = diffLineArrays(tag(oldSplit), tag(newSplit));

  const changeIdx: number[] = [];
  ops.forEach((op, k) => {
    if (op.type !== 'context') changeIdx.push(k);
  });
  if (changeIdx.length === 0) return '';

  // Group changes whose context windows touch into hunks.
  const groups: Array<[number, number]> = [];
  for (const k of changeIdx) {
    const last = groups[groups.length - 1];
    if (last && k - last[1] <= PATCH_CONTEXT * 2) last[1] = k;
    else groups.push([k, k]);
  }

  const out: string[] = [
    `--- ${oldText === '' ? '/dev/null' : `a/${path}`}`,
    `+++ ${newText === '' ? '/dev/null' : `b/${path}`}`,
  ];
  const cleanNote = note.replace(/[\r\n]+/g, ' ').trim();
  groups.forEach(([first, last], g) => {
    const from = Math.max(0, first - PATCH_CONTEXT);
    const to = Math.min(ops.length - 1, last + PATCH_CONTEXT);
    const slice = ops.slice(from, to + 1);
    let oldStart = 0;
    let newStart = 0;
    let oldCount = 0;
    let newCount = 0;
    // Line before the hunk on each side, for start positions of empty sides.
    let oldBefore = 0;
    let newBefore = 0;
    for (let k = 0; k < from; k++) {
      if (ops[k].type !== 'add') oldBefore++;
      if (ops[k].type !== 'del') newBefore++;
    }
    for (const op of slice) {
      if (op.type !== 'add') {
        if (!oldStart) oldStart = op.oldLn ?? 0;
        oldCount++;
      }
      if (op.type !== 'del') {
        if (!newStart) newStart = op.newLn ?? 0;
        newCount++;
      }
    }
    if (oldCount === 0) oldStart = oldBefore;
    if (newCount === 0) newStart = newBefore;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${g === 0 && cleanNote ? ` ${cleanNote}` : ''}`);
    for (const op of slice) {
      const prefix = op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' ';
      if (op.text.endsWith(NO_EOL)) {
        out.push(prefix + op.text.slice(0, -NO_EOL.length), '\\ No newline at end of file');
      } else {
        out.push(prefix + op.text);
      }
    }
  });
  return out.join('\n') + '\n';
}

export function generateRevertPatch(session: ReplaySession, stepIndex: number): string {
  const step = session.steps[stepIndex];
  if (!step || !step.targetFile) return '# Selected step did not modify a file.';
  const before = step.afterContent ?? '';
  const after = step.beforeContent ?? '';
  const patch = buildFilePatch(step.targetFile, before, after, `Revert step #${step.index + 1}: ${step.summary}`);
  return patch || `# Step #${step.index + 1} did not change ${step.targetFile}.\n`;
}

export function generateRollbackFromStepPatch(session: ReplaySession, targetStepIndex: number): string {
  const targetSnap = session.snapshotsByStep[targetStepIndex] ?? {};
  const finalSnap = session.snapshotsByStep[session.snapshotsByStep.length - 1] ?? {};
  const allPaths = Array.from(new Set([...Object.keys(targetSnap), ...Object.keys(finalSnap)])).sort();

  const chunks: string[] = [];
  for (const p of allPaths) {
    const patch = buildFilePatch(p, finalSnap[p] ?? '', targetSnap[p] ?? '', `Rollback to step #${targetStepIndex + 1}`);
    if (patch) chunks.push(patch);
  }
  return chunks.length > 0 ? chunks.join('') : `# Working tree matches step #${targetStepIndex + 1}; no rollback needed.\n`;
}

/** Literal (non-regex, no `$` patterns) replacement of the first or every occurrence. */
function applyEdit(text: string, oldString: string, newString: string, replaceAll: boolean): string {
  if (oldString === '') return text;
  if (replaceAll) return text.split(oldString).join(newString);
  const at = text.indexOf(oldString);
  return at === -1 ? text : text.slice(0, at) + newString + text.slice(at + oldString.length);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function normalizeStepFromGeneric(raw: Record<string, unknown>, idx: number, sessionModel?: string): SessionStep {
  const kindRaw = String(raw.kind ?? raw.type ?? 'reasoning').toLowerCase();
  const kind: StepKind =
    kindRaw === 'read' || kindRaw === 'edit' || kindRaw === 'write' || kindRaw === 'command' || kindRaw === 'search'
      ? kindRaw
      : 'reasoning';
  const inputTokens = Number(raw.inputTokens ?? raw.input_tokens ?? 0) || 0;
  const cacheReadTokens = Number(raw.cacheReadTokens ?? raw.cache_read_input_tokens ?? 0) || 0;
  const outputTokens = Number(raw.outputTokens ?? raw.output_tokens ?? 0) || 0;
  const writes = cacheWrites(raw);
  const cacheWrite5mTokens = Number(raw.cacheWriteTokens ?? 0) || writes.cacheWrite5mTokens;
  const model = typeof raw.model === 'string' ? raw.model : sessionModel;
  const costUsd =
    typeof raw.costUsd === 'number'
      ? raw.costUsd
      : estimateCostUsd(model, {
          inputTokens,
          cacheReadTokens,
          outputTokens,
          cacheWrite5mTokens,
          cacheWrite1hTokens: writes.cacheWrite1hTokens,
        });

  return {
    index: idx,
    timestamp: String(raw.timestamp ?? new Date(Date.UTC(2026, 10, 25, 10, idx)).toISOString()),
    kind,
    outcome: raw.outcome === 'fail' ? 'fail' : 'ok',
    toolName: String(raw.toolName ?? raw.tool ?? kind),
    targetFile: typeof raw.targetFile === 'string' ? raw.targetFile : typeof raw.file === 'string' ? raw.file : undefined,
    summary: String(raw.summary ?? raw.message ?? `${kind} step`),
    command: typeof raw.command === 'string' ? raw.command : undefined,
    outputPreview: typeof raw.outputPreview === 'string' ? raw.outputPreview : typeof raw.output === 'string' ? raw.output : undefined,
    beforeContent: typeof raw.beforeContent === 'string' ? raw.beforeContent : undefined,
    afterContent: typeof raw.afterContent === 'string' ? raw.afterContent : undefined,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    costUsd,
  };
}

function parseJsonlEvents(lines: string[]): { model: string; steps: SessionStep[] } {
  const steps: SessionStep[] = [];
  let model = 'claude-code-transcript';
  const liveFiles = new Map<string, string>();
  const toolUseById = new Map<string, number>();

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    // Handle direct step-array JSONL
    if (typeof obj.kind === 'string' && typeof obj.summary === 'string') {
      steps.push(normalizeStepFromGeneric(obj, steps.length, model));
      continue;
    }

    const ts = String(obj.timestamp ?? new Date().toISOString());
    const msg = (obj.message ?? obj) as Record<string, unknown>;
    if (typeof msg.model === 'string') model = msg.model;
    const usage = (msg.usage ?? {}) as Record<string, unknown>;
    const inTok = Number(usage.input_tokens ?? 0) || 0;
    const cacheTok = Number(usage.cache_read_input_tokens ?? 0) || 0;
    const outTok = Number(usage.output_tokens ?? 0) || 0;
    const writeTok = cacheWrites(usage);
    const msgModel = typeof msg.model === 'string' ? msg.model : model;

    const content = Array.isArray(msg.content) ? msg.content : [];
    let usageAttributed = false;

    for (const block of content as Array<Record<string, unknown>>) {
      if (block?.type === 'tool_use') {
        const toolName = String(block.name ?? 'tool');
        const input = (block.input ?? {}) as Record<string, unknown>;
        const filePath =
          typeof input.file_path === 'string'
            ? input.file_path
            : typeof input.path === 'string'
              ? input.path
              : undefined;
        const lower = toolName.toLowerCase();
        const kind: StepKind =
          lower.includes('read')
            ? 'read'
            : lower.includes('write')
              ? 'write'
              : lower.includes('edit') || lower.includes('replace')
                ? 'edit'
                : lower.includes('bash') || lower.includes('command')
                  ? 'command'
                  : 'search';

        // Edit / MultiEdit carry old_string/new_string pairs; MultiEdit nests them in `edits`.
        const edits = (Array.isArray(input.edits) ? input.edits : [input]).filter(
          (e): e is Record<string, unknown> =>
            isRecord(e) && typeof e.old_string === 'string' && typeof e.new_string === 'string',
        );
        const known = filePath !== undefined && liveFiles.has(filePath);
        // A file first seen in an Edit is only known through its old_string(s).
        let prevContent = filePath
          ? known
            ? liveFiles.get(filePath)
            : kind === 'edit' && edits.length > 0
              ? edits.map((e) => e.old_string as string).join('\n')
              : ''
          : undefined;
        let nextContent = prevContent;
        if (filePath && kind === 'write' && typeof input.content === 'string') {
          nextContent = input.content;
          liveFiles.set(filePath, nextContent);
        } else if (filePath && kind === 'edit' && edits.length > 0) {
          let text = prevContent ?? '';
          for (const e of edits) {
            text = applyEdit(text, e.old_string as string, e.new_string as string, e.replace_all === true);
          }
          nextContent = text;
          liveFiles.set(filePath, nextContent);
        } else if (!known) {
          prevContent = filePath ? '' : undefined;
          nextContent = prevContent;
        }

        const stepIdx = steps.length;
        const iTok = usageAttributed ? 0 : inTok;
        const cTok = usageAttributed ? 0 : cacheTok;
        const oTok = usageAttributed ? 0 : outTok;
        const w5Tok = usageAttributed ? 0 : writeTok.cacheWrite5mTokens;
        const w1Tok = usageAttributed ? 0 : writeTok.cacheWrite1hTokens;
        usageAttributed = true;

        steps.push({
          index: stepIdx,
          timestamp: ts,
          kind,
          outcome: 'ok',
          toolName,
          targetFile: filePath,
          summary: filePath
            ? `${toolName} ${filePath.split('/').pop()}`
            : typeof input.command === 'string'
              ? `Run ${input.command.slice(0, 60)}`
              : `Invoke ${toolName}`,
          command: typeof input.command === 'string' ? input.command : undefined,
          beforeContent: kind === 'edit' || kind === 'write' ? prevContent : undefined,
          afterContent: kind === 'edit' || kind === 'write' ? nextContent : undefined,
          inputTokens: iTok,
          cacheReadTokens: cTok,
          outputTokens: oTok,
          costUsd: estimateCostUsd(msgModel, {
            inputTokens: iTok,
            cacheReadTokens: cTok,
            outputTokens: oTok,
            cacheWrite5mTokens: w5Tok,
            cacheWrite1hTokens: w1Tok,
          }),
        });
        if (typeof block.id === 'string') {
          toolUseById.set(block.id, stepIdx);
        }
      } else if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const idx = toolUseById.get(block.tool_use_id);
        if (idx !== undefined && steps[idx]) {
          const textOut =
            typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n')
                : '';
          steps[idx].outputPreview = textOut.slice(0, 800);
          if (block.is_error === true || /\bFAIL\b|\bError:|Command exited with code [1-9]\d*\b/.test(textOut)) {
            steps[idx].outcome = 'fail';
          }
        }
      }
    }
  }

  return { model, steps };
}

export function buildReplaySession(
  rawText: string,
  opts: { id?: string; title?: string; isDemo?: boolean } = {},
): ReplaySession {
  let title = opts.title ?? 'Agent Coding Session';
  let model = 'agent-session-v1';
  let steps: SessionStep[] = [];

  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const fromItems = (items: unknown[]) =>
        items.filter(isRecord).map((item, idx) => normalizeStepFromGeneric(item, idx, model));
      if (Array.isArray(parsed)) {
        steps = fromItems(parsed);
      } else if (isRecord(parsed)) {
        if (typeof parsed.title === 'string') title = parsed.title;
        if (typeof parsed.model === 'string') model = parsed.model;
        if (Array.isArray(parsed.steps)) {
          steps = fromItems(parsed.steps);
        } else {
          // A one-line JSONL transcript parses as a single event object.
          const jsonl = parseJsonlEvents([trimmed]);
          if (jsonl.steps.length > 0) {
            model = jsonl.model;
            steps = jsonl.steps;
          }
        }
      }
    } catch {
      const jsonl = parseJsonlEvents(trimmed.split('\n'));
      model = jsonl.model;
      steps = jsonl.steps;
    }
  } else {
    const jsonl = parseJsonlEvents(trimmed.split('\n'));
    model = jsonl.model;
    steps = jsonl.steps;
  }

  // Reconstruct per-step file snapshots + cumulative touch heatmap
  const snapshotsByStep: Array<Record<string, string>> = [];
  const workingSnap: Record<string, string> = {};
  const touchMap = new Map<string, { reads: number; edits: number; steps: number[]; bytes: number }>();

  for (const step of steps) {
    if (step.targetFile) {
      const entry = touchMap.get(step.targetFile) ?? { reads: 0, edits: 0, steps: [], bytes: 180 };
      if (step.kind === 'read' || step.kind === 'search') {
        entry.reads += 1;
        if (step.afterContent && !(step.targetFile in workingSnap)) {
          workingSnap[step.targetFile] = step.afterContent;
        }
      } else if (step.kind === 'edit' || step.kind === 'write') {
        entry.edits += 1;
        if (step.beforeContent !== undefined && !(step.targetFile in workingSnap)) {
          // Initialize pre-step baseline cleanly if this is the first touch
        }
        if (step.afterContent !== undefined) {
          workingSnap[step.targetFile] = step.afterContent;
        }
      }
      const snapContent = workingSnap[step.targetFile] ?? step.afterContent ?? step.beforeContent ?? '';
      entry.bytes = Math.max(entry.bytes, snapContent.length);
      if (!entry.steps.includes(step.index)) entry.steps.push(step.index);
      touchMap.set(step.targetFile, entry);
    }
    snapshotsByStep.push({ ...workingSnap });
  }

  const heatmap: FileHeatmapEntry[] = Array.from(touchMap.entries())
    .map(([path, info]) => {
      const thrashScore = info.edits * 2 + info.reads + (info.edits >= 3 ? 3 : 0);
      return {
        path,
        reads: info.reads,
        edits: info.edits,
        thrashScore,
        estimatedBytes: info.bytes,
        touchedAtSteps: info.steps,
      };
    })
    .sort((a, b) => b.thrashScore - a.thrashScore);

  const totals = steps.reduce(
    (acc, s) => {
      acc.inputTokens += s.inputTokens;
      acc.cacheReadTokens += s.cacheReadTokens;
      acc.outputTokens += s.outputTokens;
      acc.totalTokens += s.inputTokens + s.cacheReadTokens + s.outputTokens;
      acc.totalCostUsd += s.costUsd;
      if (s.kind === 'command' && s.outcome === 'fail') acc.failedCommands += 1;
      return acc;
    },
    {
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      failedCommands: 0,
      thrashFiles: heatmap.filter((h) => h.edits >= 3 || h.thrashScore >= 6).length,
    },
  );

  return {
    id: opts.id ?? 'session-1',
    title,
    model,
    isDemo: Boolean(opts.isDemo),
    steps,
    snapshotsByStep,
    heatmap,
    totals,
  };
}
