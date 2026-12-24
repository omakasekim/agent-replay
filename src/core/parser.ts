import type { FileHeatmapEntry, ReplaySession, SessionStep, StepKind } from './types.ts';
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
const count = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

function cacheWrites(usage: Record<string, unknown>): { cacheWrite5mTokens: number; cacheWrite1hTokens: number } {
  const split = usage.cache_creation;
  if (isRecord(split)) {
    return {
      cacheWrite5mTokens: count(split.ephemeral_5m_input_tokens),
      cacheWrite1hTokens: count(split.ephemeral_1h_input_tokens),
    };
  }
  return { cacheWrite5mTokens: count(usage.cache_creation_input_tokens), cacheWrite1hTokens: 0 };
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

/** File name as git writes it: quoted when it holds a quote, a backslash or a control character. */
function gitPath(prefix: string, path: string): string {
  const full = prefix + path;
  if (!/["\\\u0000-\u001f\u007f]/.test(full)) return full;
  const escaped = full.replace(/["\\]/g, '\\$&').replace(/[\u0000-\u001f\u007f]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`);
  return `"${escaped}"`;
}

/**
 * Builds a `git apply`-compatible unified diff (3 lines of context per hunk, correct
 * line counts, and "\ No newline at end of file" markers). `null` stands for a file
 * that does not exist. Returns '' when nothing changes.
 */
function buildFilePatch(path: string, oldContent: string | null, newContent: string | null, note: string): string {
  if (oldContent === newContent) return '';
  const oldText = oldContent ?? '';
  const newText = newContent ?? '';
  const header = [`diff --git ${gitPath('a/', path)} ${gitPath('b/', path)}`];
  if (oldContent === null) header.push('new file mode 100644');
  if (newContent === null) header.push('deleted file mode 100644');
  if (oldText === newText) return header.join('\n') + '\n';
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

  // git ends a name that contains a space with a tab.
  const side = (prefix: string) => gitPath(prefix, path) + (path.includes(' ') && !gitPath(prefix, path).startsWith('"') ? '\t' : '');
  const out: string[] = [
    ...header,
    `--- ${oldContent === null ? '/dev/null' : side('a/')}`,
    `+++ ${newContent === null ? '/dev/null' : side('b/')}`,
  ];
  const cleanNote = note.replace(/[\r\n]+/g, ' ').trim();
  // Lines before the current hunk on each side, for start positions of empty sides.
  let oldBefore = 0;
  let newBefore = 0;
  let seen = 0;
  groups.forEach(([first, last], g) => {
    const from = Math.max(0, first - PATCH_CONTEXT);
    const to = Math.min(ops.length - 1, last + PATCH_CONTEXT);
    const slice = ops.slice(from, to + 1);
    let oldStart = 0;
    let newStart = 0;
    let oldCount = 0;
    let newCount = 0;
    for (; seen < from; seen++) {
      if (ops[seen].type !== 'add') oldBefore++;
      if (ops[seen].type !== 'del') newBefore++;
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

const isAbsolute = (path: string) => /^(\/|[A-Za-z]:[\\/])/.test(path);
/** Comment text on one line, so that it cannot be read as part of a patch. */
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
const isChange = (s: SessionStep) => (s.kind === 'edit' || s.kind === 'write') && s.targetFile !== undefined;

const unknownNote = (path: string) => `# The transcript does not say whether ${oneLine(path)} existed before; this patch deletes it.\n`;

export function generateRevertPatch(session: ReplaySession, stepIndex: number): string {
  const step = session.steps[stepIndex];
  if (!step || !step.targetFile || !isChange(step)) return '# Selected step did not modify a file.\n';
  const path = oneLine(step.targetFile);
  if (step.beforeContent === step.afterContent && step.base !== 'absent' && step.base !== 'unknown') {
    return step.afterContent === undefined && step.outcome === 'ok'
      ? `# The transcript does not contain the change to ${path}.\n`
      : `# Step #${step.index + 1} did not change ${path}.\n`;
  }
  if (step.base === 'fragment') {
    return `# No patch: the transcript does not contain the whole file ${path}, only the edited piece.\n`;
  }
  const before = step.base === 'absent' || step.base === 'unknown' ? null : step.beforeContent ?? '';
  const outside = isAbsolute(step.targetFile);
  const patch = buildFilePatch(
    step.targetFile.replace(/^\/+/, ''),
    step.afterContent ?? '',
    before,
    `Revert step #${step.index + 1}: ${step.summary}`,
  );
  return (
    (step.base === 'unknown' ? unknownNote(path) : '') +
    (outside ? `# ${path} is outside the project folder: apply this patch from the root folder.\n` : '') +
    patch
  );
}

export function generateRollbackFromStepPatch(session: ReplaySession, targetStepIndex: number): string {
  const later = new Map<string, SessionStep[]>();
  session.steps.forEach((s, i) => {
    if (i > targetStepIndex && isChange(s) && s.outcome !== 'fail') later.set(s.targetFile!, [...(later.get(s.targetFile!) ?? []), s]);
  });
  const chunks: string[] = [];
  const notes: string[] = [];
  for (const [path, steps] of [...later].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const first = steps[0];
    const last = steps[steps.length - 1];
    if (first.base === 'fragment' || last.base === 'fragment' || last.afterContent === undefined) {
      notes.push(`# Left out: the transcript does not contain the whole file ${oneLine(path)}.\n`);
      continue;
    }
    if (isAbsolute(path)) {
      notes.push(`# Left out: ${oneLine(path)} is outside the project folder.\n`);
      continue;
    }
    if (first.base === 'unknown') notes.push(unknownNote(path));
    const target = first.base === 'absent' || first.base === 'unknown' ? null : first.beforeContent ?? '';
    const patch = buildFilePatch(path, last.afterContent, target, `Rollback to step #${targetStepIndex + 1}`);
    if (patch) chunks.push(patch);
  }
  if (chunks.length === 0 && notes.length === 0) return `# No recorded edit after step #${targetStepIndex + 1}; no rollback needed.\n`;
  return notes.join('') + chunks.join('');
}

export interface SplitRow {
  oldLn: number | null;
  oldText: string;
  oldKind: 'del' | 'context' | 'empty';
  newLn: number | null;
  newText: string;
  newKind: 'add' | 'context' | 'empty';
}

/** Side-by-side rows: the n-th removed line of a block stands next to its n-th added line. */
export function pairSplitLines(lines: DiffOp[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let next = 0; // first row of the current block that has no added line yet
  for (const l of lines) {
    if (l.type === 'context') {
      rows.push({ oldLn: l.oldLn, oldText: l.text, oldKind: 'context', newLn: l.newLn, newText: l.text, newKind: 'context' });
      next = rows.length;
    } else if (l.type === 'del') {
      rows.push({ oldLn: l.oldLn, oldText: l.text, oldKind: 'del', newLn: null, newText: '', newKind: 'empty' });
    } else if (next < rows.length) {
      Object.assign(rows[next++], { newLn: l.newLn, newText: l.text, newKind: 'add' });
    } else {
      rows.push({ oldLn: null, oldText: '', oldKind: 'empty', newLn: l.newLn, newText: l.text, newKind: 'add' });
      next = rows.length;
    }
  }
  return rows;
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
    kindRaw === 'read' || kindRaw === 'edit' || kindRaw === 'write' || kindRaw === 'command' || kindRaw === 'search' || kindRaw === 'other'
      ? kindRaw
      : 'reasoning';
  const inputTokens = count(raw.inputTokens ?? raw.input_tokens);
  const cacheReadTokens = count(raw.cacheReadTokens ?? raw.cache_read_input_tokens);
  const outputTokens = count(raw.outputTokens ?? raw.output_tokens);
  const writes = cacheWrites(raw);
  const cacheWrite5mTokens = count(raw.cacheWriteTokens ?? raw.cacheWrite5mTokens) || writes.cacheWrite5mTokens;
  const cacheWrite1hTokens = count(raw.cacheWrite1hTokens) || writes.cacheWrite1hTokens;
  const model = typeof raw.model === 'string' ? raw.model : sessionModel;
  const costUsd =
    typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd)
      ? raw.costUsd
      : estimateCostUsd(model, {
          inputTokens,
          cacheReadTokens,
          outputTokens,
          cacheWrite5mTokens,
          cacheWrite1hTokens,
        });

  return {
    index: idx,
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : '',
    kind,
    outcome: raw.outcome === 'fail' ? 'fail' : 'ok',
    toolName: String(raw.toolName ?? raw.tool ?? kind),
    targetFile: typeof raw.targetFile === 'string' ? raw.targetFile : typeof raw.file === 'string' ? raw.file : undefined,
    summary: String(raw.summary ?? raw.message ?? `${kind} step`),
    command: typeof raw.command === 'string' ? raw.command : undefined,
    outputPreview: typeof raw.outputPreview === 'string' ? raw.outputPreview : typeof raw.output === 'string' ? raw.output : undefined,
    beforeContent: typeof raw.beforeContent === 'string' ? raw.beforeContent : undefined,
    afterContent: typeof raw.afterContent === 'string' ? raw.afterContent : undefined,
    base: raw.beforeContent ? 'whole' : 'absent',
    inputTokens,
    cacheReadTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    outputTokens,
    costUsd,
  };
}

/** Step kind of a tool, from its own name without an MCP server prefix. */
function toolKind(toolName: string): StepKind {
  const name = toolName.toLowerCase().split('__').pop() ?? '';
  if (/^(read|view|notebookread)/.test(name)) return 'read';
  if (/^(write|create_file)/.test(name)) return 'write';
  if (/^(edit|multi_?edit|notebookedit|str_replace|replace|apply_patch)/.test(name)) return 'edit';
  if (/^(bash|shell|powershell|command|run_command|run_terminal|exec)/.test(name)) return 'command';
  if (/^(grep|glob|ls|list|find|search|web_?search|web_?fetch|toolsearch|codebase_search)/.test(name)) return 'search';
  return 'other';
}

interface ToolResult {
  text: string;
  isError: boolean | undefined;
  /** `originalFile` of Claude Code's own record: the file before the change, null if it did not exist. */
  original: string | null | undefined;
}

const PREVIEW_CHARS = 800;

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (isRecord(c) && typeof c.text === 'string' ? c.text : '')).join('\n');
}

const looksLikeStep = (o: Record<string, unknown>) =>
  ['kind', 'tool', 'toolName', 'summary', 'command', 'targetFile', 'file'].some((k) => typeof o[k] === 'string');

/** Transcripts also hold bookkeeping lines that copy tool calls; only messages count. */
const isMessageLine = (o: Record<string, unknown>) =>
  typeof o.type !== 'string' || typeof o.kind === 'string' || ['assistant', 'user', 'message'].includes(o.type);

function parseEvents(lines: Array<Record<string, unknown>>): { model: string; steps: SessionStep[] } {
  const events = lines.filter(isMessageLine);
  const steps: SessionStep[] = [];
  let model = 'claude-code-transcript';
  const messageOf = (o: Record<string, unknown>) => (isRecord(o.message) ? o.message : o);
  const blocksOf = (msg: Record<string, unknown>) =>
    (Array.isArray(msg.content) ? msg.content : typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : []).filter(isRecord);

  // First pass: tool results, and one usage per API response. Claude Code writes one line
  // per content block and repeats the usage of the response on each of them.
  const results = new Map<string, ToolResult>();
  const responses = new Map<string, { usage: Required<RequestUsage>; hasTool: boolean; text: string; done: boolean }>();
  const keyOf = (o: Record<string, unknown>, i: number) => {
    const id = messageOf(o).id;
    return typeof id === 'string' ? id : `#${i}`;
  };
  let root = '';
  events.forEach((obj, i) => {
    if (!root && typeof obj.cwd === 'string') root = obj.cwd;
    const msg = messageOf(obj);
    const blocks = blocksOf(msg);
    for (const b of blocks) {
      if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
      const record = isRecord(obj.toolUseResult) ? obj.toolUseResult : {};
      results.set(b.tool_use_id, {
        text: resultText(b.content),
        isError: typeof b.is_error === 'boolean' ? b.is_error : undefined,
        original: typeof record.originalFile === 'string' || record.originalFile === null ? record.originalFile : undefined,
      });
    }
    const usage = isRecord(msg.usage) ? msg.usage : {};
    const writes = cacheWrites(usage);
    const key = keyOf(obj, i);
    const r = responses.get(key) ?? {
      usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 },
      hasTool: false,
      text: '',
      done: false,
    };
    const u = r.usage;
    u.inputTokens = Math.max(u.inputTokens, count(usage.input_tokens));
    u.cacheReadTokens = Math.max(u.cacheReadTokens, count(usage.cache_read_input_tokens));
    u.outputTokens = Math.max(u.outputTokens, count(usage.output_tokens));
    u.cacheWrite5mTokens = Math.max(u.cacheWrite5mTokens, writes.cacheWrite5mTokens);
    u.cacheWrite1hTokens = Math.max(u.cacheWrite1hTokens, writes.cacheWrite1hTokens);
    r.hasTool ||= blocks.some((b) => b.type === 'tool_use');
    if (r.text.length < 200) r.text += blocks.map((b) => (b.type === 'text' && typeof b.text === 'string' ? `${b.text} ` : '')).join('');
    responses.set(key, r);
  });
  root = root.replace(/[\\/]+$/, '');
  const relative = (path: string) =>
    root && (path.startsWith(`${root}/`) || path.startsWith(`${root}\\`)) ? path.slice(root.length + 1).replace(/\\/g, root.includes('\\') ? '/' : '\\') : path;

  // Known content per file. `whole` is false when only an edited piece is known.
  const files = new Map<string, { text: string; whole: boolean }>();
  const seenTools = new Set<string>();

  events.forEach((obj, i) => {
    if (typeof obj.kind === 'string' && typeof obj.summary === 'string') {
      steps.push(normalizeStepFromGeneric(obj, steps.length, model));
      return;
    }
    const msg = messageOf(obj);
    if (typeof msg.model === 'string' && msg.model !== '<synthetic>') model = msg.model;
    const response = responses.get(keyOf(obj, i))!;
    const push = (step: Pick<SessionStep, 'kind' | 'outcome' | 'toolName' | 'summary'> & Partial<SessionStep>) => {
      const usage = response.done
        ? { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 }
        : response.usage;
      response.done = true;
      steps.push({
        index: steps.length,
        timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : '',
        ...step,
        ...usage,
        costUsd: estimateCostUsd(typeof msg.model === 'string' ? msg.model : model, usage),
      });
    };

    const fromAssistant = obj.type === 'assistant' || msg.role === 'assistant';
    if (!response.hasTool && fromAssistant && !response.done) {
      const text = response.text.replace(/\s+/g, ' ').trim();
      const spent = Object.values(response.usage).some((n) => n > 0);
      if (text || spent) push({ kind: 'reasoning', outcome: 'ok', toolName: 'Message', summary: text ? clip(text, 160) : 'Response without text' });
      return;
    }

    for (const block of blocksOf(msg)) {
      if (block.type !== 'tool_use') continue;
      if (typeof block.id === 'string') {
        if (seenTools.has(block.id)) continue;
        seenTools.add(block.id);
      }
      const toolName = String(block.name ?? 'tool');
      const input = isRecord(block.input) ? block.input : {};
      const rawPath = [input.file_path, input.notebook_path, input.path].find((p): p is string => typeof p === 'string' && p !== '');
      const path = rawPath === undefined ? undefined : relative(rawPath);
      const kind = toolKind(toolName);
      const command = typeof input.command === 'string' ? input.command : undefined;
      const result = typeof block.id === 'string' ? results.get(block.id) : undefined;
      // The is_error flag decides. Only commands without that flag are judged by their text.
      const failed =
        result !== undefined &&
        (result.isError ?? (kind === 'command' && /\bFAIL\b|\bError:|(?:Command exited with|Exit) code [1-9]\d*\b/.test(result.text)));

      let change: Partial<SessionStep> = {};
      if (path !== undefined && (kind === 'edit' || kind === 'write')) {
        const known = files.get(path);
        // Edit / MultiEdit carry old_string/new_string pairs; MultiEdit nests them in `edits`.
        const edits = (Array.isArray(input.edits) ? input.edits : [input]).filter(
          (e): e is Record<string, unknown> =>
            isRecord(e) && typeof e.old_string === 'string' && typeof e.new_string === 'string',
        );
        if (failed) {
          change = { beforeContent: known?.text, afterContent: known?.text, base: known?.whole ? 'whole' : 'fragment' };
        } else if (kind === 'write' && typeof input.content === 'string') {
          const before = result?.original ?? known?.text;
          change = {
            beforeContent: before ?? '',
            afterContent: input.content,
            base: result?.original === null ? 'absent' : before === undefined ? 'unknown' : result?.original !== undefined || known?.whole ? 'whole' : 'fragment',
          };
          files.set(path, { text: input.content, whole: true });
        } else if (edits.length > 0) {
          const apply = (start: string) => {
            let text = start;
            let found = true;
            for (const e of edits) {
              found &&= e.old_string === '' ? text === '' : text.includes(e.old_string as string);
              text = applyEdit(text, e.old_string as string, e.new_string as string, e.replace_all === true);
            }
            return { text, found };
          };
          const start = result?.original ?? (result?.original === null ? '' : known?.text);
          let whole = result?.original !== undefined || known?.whole === true;
          let before = start;
          let done = start === undefined ? undefined : apply(start);
          if (before === undefined || !done?.found) {
            // Unknown file, or it changed outside the recorded edits: only the edited piece is certain.
            before = edits.map((e) => e.old_string as string).join('\n');
            done = apply(before);
            whole = false;
          }
          change = { beforeContent: before, afterContent: done.text, base: result?.original === null ? 'absent' : whole ? 'whole' : 'fragment' };
          files.set(path, { text: done.text, whole });
        }
      }

      push({
        kind,
        outcome: failed ? 'fail' : 'ok',
        toolName,
        targetFile: path,
        summary: path !== undefined ? `${toolName} ${path.split('/').pop()}` : command !== undefined ? `Run ${clip(command.replace(/\s+/g, ' '), 60)}` : `Invoke ${toolName}`,
        command,
        outputPreview: result === undefined ? undefined : clip(result.text, PREVIEW_CHARS),
        ...change,
      });
    }
  });

  return { model, steps };
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * File contents known after each step. Steps that change no file share the same object,
 * so long sessions stay small in memory; treat the snapshots as read-only.
 */
export function buildSnapshots(steps: SessionStep[]): Array<Record<string, string>> {
  let current: Record<string, string> = {};
  return steps.map((step) => {
    const { targetFile: path, afterContent: text, kind } = step;
    const reads = kind === 'read' || kind === 'search';
    const changes = kind === 'edit' || kind === 'write';
    if (path !== undefined && text !== undefined && (changes || (reads && !Object.hasOwn(current, path))) && current[path] !== text) {
      current = { ...current, [path]: text };
    }
    return current;
  });
}

export function buildReplaySession(
  rawText: string,
  opts: { id?: string; title?: string; isDemo?: boolean } = {},
): ReplaySession {
  let title = opts.title ?? 'Agent Coding Session';
  let model = 'agent-session-v1';
  let steps: SessionStep[] = [];
  const notices: string[] = [];

  const fromItems = (items: unknown[]) => {
    const records = items.filter(isRecord);
    if (records.some((r) => isRecord(r.message))) {
      ({ model, steps } = parseEvents(records));
    } else {
      steps = records.filter(looksLikeStep).map((item, idx) => normalizeStepFromGeneric(item, idx, model));
    }
  };

  const trimmed = rawText.trim();
  let whole: unknown;
  try {
    whole = JSON.parse(trimmed);
  } catch {
    whole = undefined;
  }
  if (Array.isArray(whole)) {
    fromItems(whole);
  } else if (isRecord(whole) && Array.isArray(whole.steps)) {
    if (typeof whole.title === 'string') title = whole.title;
    if (typeof whole.model === 'string') model = whole.model;
    fromItems(whole.steps);
  } else {
    let unreadable = 0;
    const events: Array<Record<string, unknown>> = [];
    for (const line of trimmed.split('\n')) {
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line) as unknown;
        if (isRecord(value)) events.push(value);
      } catch {
        unreadable++;
      }
    }
    ({ model, steps } = parseEvents(events));
    if (unreadable > 0) notices.push(`${unreadable} line${unreadable === 1 ? ' is' : 's are'} not valid JSON and left out.`);
  }

  const snapshotsByStep = buildSnapshots(steps);
  const touchMap = new Map<string, { reads: number; edits: number; steps: number[]; text: string }>();
  steps.forEach((step, i) => {
    const change = step.kind === 'edit' || step.kind === 'write';
    if (!step.targetFile || !(change || step.kind === 'read' || step.kind === 'search')) return;
    const entry = touchMap.get(step.targetFile) ?? { reads: 0, edits: 0, steps: [], text: '' };
    if (change) entry.edits += 1;
    else entry.reads += 1;
    const text = snapshotsByStep[i][step.targetFile] ?? '';
    if (text.length > entry.text.length) entry.text = text;
    entry.steps.push(step.index);
    touchMap.set(step.targetFile, entry);
  });

  const encoder = new TextEncoder();
  const heatmap: FileHeatmapEntry[] = Array.from(touchMap.entries())
    .map(([path, info]) => ({
      path,
      reads: info.reads,
      edits: info.edits,
      thrashScore: thrashScore(info),
      estimatedBytes: encoder.encode(info.text).length,
      touchedAtSteps: info.steps,
    }))
    .sort((a, b) => b.thrashScore - a.thrashScore);

  const totals = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    failedCommands: 0,
    thrashFiles: heatmap.filter((h) => h.edits >= THRASH_EDITS).length,
  };
  for (const s of steps) {
    totals.inputTokens += s.inputTokens;
    totals.cacheReadTokens += s.cacheReadTokens;
    totals.cacheWriteTokens += s.cacheWrite5mTokens + s.cacheWrite1hTokens;
    totals.outputTokens += s.outputTokens;
    totals.totalTokens += stepTokens(s);
    totals.totalCostUsd += s.costUsd;
    if (s.kind === 'command' && s.outcome === 'fail') totals.failedCommands += 1;
  }

  return { id: opts.id ?? 'session-1', title, model, isDemo: Boolean(opts.isDemo), notices, steps, snapshotsByStep, heatmap, totals };
}

/** A file edited this often in one session counts as a thrash hotspot. */
export const THRASH_EDITS = 3;

export const thrashScore = (f: { reads: number; edits: number }) => f.edits * 2 + f.reads + (f.edits >= THRASH_EDITS ? 3 : 0);

/** All tokens of a step: input, cache reads, cache writes and output. */
export const stepTokens = (s: SessionStep) =>
  s.inputTokens + s.cacheReadTokens + s.cacheWrite5mTokens + s.cacheWrite1hTokens + s.outputTokens;
