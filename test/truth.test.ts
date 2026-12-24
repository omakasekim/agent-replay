import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { analyzeSessionEfficiency, formatSessionAuditMarkdown } from '../src/core/diagnostics.ts';
import { buildReplaySession, buildSnapshots, generateRevertPatch, generateRollbackFromStepPatch, pairSplitLines, buildUnifiedDiffLines } from '../src/core/parser.ts';

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'agent-replay-'));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

type Json = Record<string, unknown>;
const use = (id: string, name: string, input: Json, extra: Json = {}) =>
  JSON.stringify({ type: 'assistant', cwd: '/work/app', ...extra, message: { id: `m-${id}`, model: 'claude-opus-5-6', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, content: unknown, block: Json = {}, toolUseResult?: unknown) =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...block }] }, toolUseResult });
const parse = (...lines: string[]) => buildReplaySession(lines.join('\n'));

/** Applies a patch with real git in a scratch folder and returns the folder. */
function applyIn(files: Record<string, string>, patch: string): string {
  const dir = scratch();
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  execFileSync('git', ['apply', '--whitespace=nowarn', '-'], { cwd: dir, input: patch, stdio: ['pipe', 'pipe', 'pipe'] });
  return dir;
}

describe('usage is counted once per API response', () => {
  const usage = { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100, output_tokens: 50 };
  const block = (id: string, content: Json, u: Json = usage) =>
    JSON.stringify({ type: 'assistant', message: { id, model: 'claude-opus-5-6', usage: u, content: [content] } });

  it('one line per content block repeats the usage of the same response', () => {
    const s = parse(
      block('r1', { type: 'thinking', thinking: 'hm' }, { ...usage, output_tokens: 3 }),
      block('r1', { type: 'text', text: 'I will look' }),
      block('r1', { type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } }),
      block('r1', { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'pwd' } }),
    );
    expect(s.steps).toHaveLength(2);
    expect(s.totals).toMatchObject({ inputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 100, outputTokens: 50, totalTokens: 1160 });
    expect(s.totals.totalCostUsd).toBeCloseTo((10 * 4 + 1000 * 0.2 + 100 * 5 + 50 * 20) / 1e6, 12);
  });

  it('ignores bookkeeping lines that copy a tool call', () => {
    const tool = { type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } };
    const s = parse(JSON.stringify({ type: 'api-request-blob', message: { role: 'assistant', content: [tool] } }), block('r1', tool));
    expect(s.steps).toHaveLength(1);
    expect(s.totals.outputTokens).toBe(50);
  });

  it('a response without a tool call keeps its cost', () => {
    const s = parse(block('r1', { type: 'text', text: 'Done.\nAll tests pass.' }));
    expect(s.steps).toHaveLength(1);
    expect(s.steps[0]).toMatchObject({ kind: 'reasoning', summary: 'Done. All tests pass.', outputTokens: 50 });
  });

  it('the comparison on the same model equals the session cost, cache writes included', () => {
    const s = parse(block('r1', { type: 'tool_use', id: 'a', name: 'Bash', input: {} }, { input_tokens: 0, output_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 1e6 } }));
    const eff = analyzeSessionEfficiency(s);
    const opus = eff.modelComparisons.find((m) => m.id === 'claude-opus-5-6')!;
    expect(opus.totalUsd).toBeCloseTo(13, 10);
    expect(opus.deltaVsBasePct).toBe(0);
    expect(eff.modelComparisons.find((m) => m.id === 'gpt-4.1')!.totalUsd).toBeCloseTo(4, 10);
  });
});

describe('what the tool result says', () => {
  it('a file or a search hit that contains "Error:" is not a failure', () => {
    const s = parse(
      use('1', 'Read', { file_path: '/work/app/a.ts' }), result('1', 'throw new Error: FAIL'),
      use('2', 'Bash', { command: 'grep -r FAIL .' }), result('2', 'x: FAIL Error: y', { is_error: false }),
      use('3', 'Read', { file_path: '/work/app/none' }), result('3', 'File does not exist', { is_error: true }),
    );
    expect(s.steps.map((x) => x.outcome)).toEqual(['ok', 'ok', 'fail']);
  });

  it('a rejected edit does not change the file', () => {
    const s = parse(
      use('1', 'Write', { file_path: '/work/app/a.txt', content: 'one\n' }), result('1', 'ok', {}, { type: 'create', originalFile: null }),
      use('2', 'Edit', { file_path: '/work/app/a.txt', old_string: 'one', new_string: 'two' }), result('2', 'File has been modified', { is_error: true }),
    );
    expect(s.steps[1].outcome).toBe('fail');
    expect(s.snapshotsByStep[1]['a.txt']).toBe('one\n');
    expect(generateRevertPatch(s, 1)).toMatch(/^# /);
  });

  it('does not take tool names apart: TodoWrite writes no file, create_thread reads none', () => {
    const s = parse(use('1', 'TodoWrite', { todos: [] }), use('2', 'mcp__chat__create_thread', { path: 'x' }), use('3', 'mcp__fs__read_file', { path: 'x' }), use('4', 'Grep', { path: 'x' }));
    expect(s.steps.map((x) => x.kind)).toEqual(['other', 'other', 'read', 'search']);
    expect(s.heatmap[0]).toMatchObject({ path: 'x', reads: 2, edits: 0 });
  });
});

describe('patches from real transcripts', () => {
  const original = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') + '\n';

  it('uses the original file of the tool result, with paths relative to the project', () => {
    const s = parse(
      use('1', 'Edit', { file_path: '/work/app/src/a b.txt', old_string: 'line 20\n', new_string: 'LINE\n' }),
      result('1', 'ok', {}, { originalFile: original, filePath: '/work/app/src/a b.txt' }),
    );
    expect(s.steps[0].targetFile).toBe('src/a b.txt');
    const now = original.replace('line 20\n', 'LINE\n');
    const dir = applyIn({ 'src/a b.txt': now }, generateRevertPatch(s, 0));
    expect(readFileSync(join(dir, 'src/a b.txt'), 'utf8')).toBe(original);
  });

  it('makes no patch from a fragment', () => {
    const s = parse(use('1', 'Edit', { file_path: '/work/app/a.txt', old_string: 'x', new_string: 'y' }));
    for (const p of [generateRevertPatch(s, 0), generateRollbackFromStepPatch(s, 0)]) expect(p).not.toContain('@@');
    expect(generateRevertPatch(s, 0)).toContain('does not contain the whole file');
  });

  it('rollback restores a file that is first edited later and deletes only created ones', () => {
    const s = parse(
      use('0', 'Bash', { command: 'ls' }),
      use('1', 'Edit', { file_path: '/work/app/old.txt', old_string: 'line 3\n', new_string: '' }), result('1', 'ok', {}, { originalFile: original }),
      use('2', 'Write', { file_path: '/work/app/new.txt', content: 'n\n' }), result('2', 'ok', {}, { type: 'create', originalFile: null }),
      use('3', 'Write', { file_path: '/work/app/empty.txt', content: 'e\n' }), result('3', 'ok', {}, { type: 'update', originalFile: '' }),
      use('4', 'Write', { file_path: '/work/app/blank.txt', content: '' }), result('4', 'ok', {}, { type: 'create', originalFile: null }),
    );
    const dir = applyIn({ 'old.txt': original.replace('line 3\n', ''), 'new.txt': 'n\n', 'empty.txt': 'e\n', 'blank.txt': '' }, generateRollbackFromStepPatch(s, 0));
    expect(readFileSync(join(dir, 'old.txt'), 'utf8')).toBe(original);
    expect(existsSync(join(dir, 'new.txt'))).toBe(false);
    expect(existsSync(join(dir, 'blank.txt'))).toBe(false);
    expect(readFileSync(join(dir, 'empty.txt'), 'utf8')).toBe('');
  });

  it('says so when it is unknown whether a written file existed', () => {
    const s = parse(use('1', 'Write', { file_path: '/work/app/a.txt', content: 'x\n' }));
    expect(generateRevertPatch(s, 0)).toContain('does not say whether a.txt existed');
  });

  it('quotes odd file names so that git reads them back', () => {
    for (const name of ['a"b.txt', 'tab\there.txt', 'back\\slash.txt', '한글.txt', 'new\nline.txt']) {
      const s = buildReplaySession(JSON.stringify([{ kind: 'edit', summary: 's', targetFile: name, beforeContent: 'a\n', afterContent: 'b\n' }]));
      const dir = applyIn({ [name]: 'b\n' }, generateRevertPatch(s, 0));
      expect(readFileSync(join(dir, name), 'utf8')).toBe('a\n');
    }
  });

  it('builds a patch with many hunks quickly', () => {
    const before = Array.from({ length: 80_000 }, (_, i) => `l${i}`);
    const after = before.map((l, i) => (i % 80 === 0 ? 'x' : l));
    const s = buildReplaySession(JSON.stringify([{ kind: 'edit', summary: 's', targetFile: 'f', beforeContent: before.join('\n'), afterContent: after.join('\n') }]));
    const t = performance.now();
    generateRevertPatch(s, 0);
    expect(performance.now() - t).toBeLessThan(3000);
  });
});

describe('damaged and odd input', () => {
  it('survives null, numbers and broken lines and reports the unreadable ones', () => {
    const s = parse('null', '5', '{"message":null}', '{"message":"x"}', '{"message":{"content":[null,1,{"type":"tool_use","input":null}]}}', '{broken', use('1', 'Bash', { command: 'ls' }));
    expect(s.steps.at(-1)!.command).toBe('ls');
    expect(s.notices.join(' ')).toContain('1 line');
  });

  it('invents no steps, times or sizes', () => {
    expect(buildReplaySession('[{"a":1}]').steps).toHaveLength(0);
    const s = buildReplaySession('[{"kind":"read","summary":"r","targetFile":"a","inputTokens":-5,"outputTokens":1e999}]');
    expect(s.steps[0].timestamp).toBe('');
    expect(s.steps[0].inputTokens).toBe(0);
    expect(s.heatmap[0].estimatedBytes).toBe(0);
    expect(parse('{"message":{"content":[{"type":"tool_use","name":"Bash","input":{}}]}}').steps[0].timestamp).toBe('');
  });

  it('counts bytes, not characters', () => {
    const s = buildReplaySession(JSON.stringify([{ kind: 'write', summary: 'w', targetFile: 'a', afterContent: '한글' }]));
    expect(s.heatmap[0].estimatedBytes).toBe(6);
  });

  it('shares unchanged snapshots and rebuilds them from the steps', () => {
    const s = parse(use('1', 'Write', { file_path: '/work/app/a', content: 'x' }), use('2', 'Bash', { command: 'ls' }));
    expect(s.snapshotsByStep[0]).toBe(s.snapshotsByStep[1]);
    expect(buildSnapshots(s.steps)).toEqual(s.snapshotsByStep);
  });
});

describe('efficiency report', () => {
  it('many reads are no thrash and the advice names an edited file', () => {
    const read = { kind: 'read', summary: 'r', targetFile: 'r.ts' };
    const edit = { kind: 'edit', summary: 'e', targetFile: 'e.ts', beforeContent: 'a', afterContent: 'b' };
    const s = buildReplaySession(JSON.stringify([...Array(12).fill(read), edit, edit, edit]));
    expect(s.totals.thrashFiles).toBe(1);
    expect(analyzeSessionEfficiency(s).recommendations.join(' ')).toContain('"e.ts" was edited 3');
  });

  it('a session without tokens has no cache rate and no cost change', () => {
    const eff = analyzeSessionEfficiency(buildReplaySession('[{"kind":"command","summary":"x"}]'));
    expect(eff.cacheHitPct).toBeNull();
    expect(eff.modelComparisons.every((m) => m.deltaVsBasePct === null)).toBe(true);
    expect(eff.recommendations.join(' ')).not.toMatch(/cache/i);
  });

  it('keeps table and heading structure with hostile titles', () => {
    const s = buildReplaySession(JSON.stringify({ title: 'a\n# b', model: 'x`y', steps: [{ kind: 'read', summary: 'r' }] }));
    const md = formatSessionAuditMarkdown(s, analyzeSessionEfficiency(s));
    expect(md.split('\n').filter((l) => l.startsWith('# '))).toHaveLength(1);
  });
});

it('split view pairs the n-th removed with the n-th added line', () => {
  const rows = pairSplitLines(buildUnifiedDiffLines('f', 'a\nb\n', 'A\nB\nC\n'));
  expect(rows.map((r) => [r.oldText, r.newText])).toEqual([['a', 'A'], ['b', 'B'], ['', 'C']]);
});

describe('command line', () => {
  const dir = scratch();
  const bundle = join(dir, 'dist', 'server.mjs');
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'package.json'), readFileSync('package.json'));
  execFileSync('node_modules/.bin/esbuild', ['src/cli/server.ts', '--bundle', '--platform=node', '--format=esm', `--outfile=${bundle}`, '--log-level=error']);
  const start = (args: string[]) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(bundle)}).then(m=>m.startCli(${JSON.stringify(args)}))`]);
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    return { child, out: () => out, done: new Promise<number | null>((r) => child.on('exit', r)) };
  };
  const run = async (...args: string[]) => {
    const p = start(args);
    return { code: await p.done, out: p.out() };
  };

  it('reports missing, unreadable and wrong input instead of showing the sample', async () => {
    writeFileSync(join(dir, 'bad.jsonl'), 'hello');
    for (const args of [[join(dir, 'none.jsonl')], [dir], [join(dir, 'bad.jsonl')], ['--port', 'x', '--demo'], ['--wat'], []]) {
      const r = await run('--no-open', ...args);
      expect(r.code, args.join(' ')).toBeGreaterThan(0);
      expect(r.out).toMatch(/^agent-replay: /);
    }
  });

  it('prints the session as JSON, help and version', async () => {
    const file = join(dir, 'ok.jsonl');
    writeFileSync(file, use('1', 'Bash', { command: 'ls' }));
    const r = await run('--json', file);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).session.steps[0].command).toBe('ls');
    expect((await run('--help')).out).toContain('Usage: agent-replay');
    expect((await run('--version')).out.trim()).toBe(JSON.parse(readFileSync('package.json', 'utf8')).version);
  });

  it('survives a // request and refuses foreign hosts', async () => {
    const p = start(['--demo', '--no-open', '--port', '43237']);
    try {
      for (let i = 0; i < 100 && !p.out().includes('listening'); i++) await new Promise((r) => setTimeout(r, 50));
      const net = await import('node:net');
      const raw = (path: string, host: string) => new Promise<string>((res, rej) => {
        const c = net.connect(43237, '127.0.0.1', () => c.end(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
        let s = '';
        c.on('data', (d) => (s += d)).on('end', () => res(s)).on('error', rej);
      });
      expect(await raw('//', '127.0.0.1:43237')).toContain(' 400 ');
      expect(await raw('/%', '127.0.0.1:43237')).toContain(' 400 ');
      expect(await raw('/api/session', 'evil.example:43237')).toContain(' 403 ');
      expect(await raw('/api/session', '127.0.0.1:43237')).toContain('"isDemo":true');
      expect((await run('--demo', '--no-open', '--port', '43237')).out).toContain('already in use');
    } finally {
      p.child.kill();
    }
  });
}, 60_000);
