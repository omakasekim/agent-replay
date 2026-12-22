import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildReplaySession, buildUnifiedDiffLines, generateRevertPatch, generateRollbackFromStepPatch } from '../src/core/parser.ts';
import { isAllowedHost } from '../src/cli/server.ts';

const toolUse = (input: Record<string, unknown>, name = 'Edit', id?: string) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input, ...(id ? { id } : {}) }] } });
const toolResult = (id: string, content: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }] } });

const scratchDirs: string[] = [];
afterAll(() => {
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

/** Writes `current` to a scratch git repo, applies `patch` with git apply, returns the result. */
function gitApply(path: string, current: string, patch: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-replay-'));
  scratchDirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, path), current);
  writeFileSync(join(dir, 'p.patch'), patch);
  execFileSync('git', ['apply', '--whitespace=nowarn', 'p.patch'], { cwd: dir, stdio: 'pipe' });
  return readFileSync(join(dir, path), 'utf8');
}

describe('JSONL edit reconstruction', () => {
  it('keeps $ patterns in new_string literal', () => {
    const s = buildReplaySession([
      toolUse({ file_path: 'a.js', content: 'const p = 1;\n' }, 'Write'),
      toolUse({ file_path: 'a.js', old_string: 'const p = 1;', new_string: 'const p = `$${cost}$&`;' }),
    ].join('\n'));
    expect(s.steps[1].afterContent).toBe('const p = `$${cost}$&`;\n');
  });

  it('honours replace_all and MultiEdit edits', () => {
    const s = buildReplaySession([
      toolUse({ file_path: 'a.txt', content: 'x x x\n' }, 'Write'),
      toolUse({ file_path: 'a.txt', old_string: 'x', new_string: 'y', replace_all: true }),
      toolUse({ file_path: 'a.txt', edits: [{ old_string: 'y y', new_string: 'z' }, { old_string: 'y', new_string: 'w' }] }, 'MultiEdit'),
    ].join('\n'));
    expect(s.steps[1].afterContent).toBe('y y y\n');
    expect(s.steps[2].afterContent).toBe('z w\n');
  });

  it('does not blank a file whose first touch is an Edit', () => {
    const s = buildReplaySession(toolUse({ file_path: 'src/app.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' }));
    expect(s.steps[0].beforeContent).toBe('const a = 1;');
    expect(s.steps[0].afterContent).toBe('const a = 2;');
    expect(s.snapshotsByStep[0]['src/app.ts']).toBe('const a = 2;');
  });

  it('marks "Error: ..." and multi-digit exit codes as failures', () => {
    const s = buildReplaySession([
      toolUse({ command: 'node x.js' }, 'Bash', 't1'),
      toolResult('t1', 'Error: Cannot find module x'),
      toolUse({ command: 'missing' }, 'Bash', 't2'),
      toolResult('t2', 'Command exited with code 127'),
      toolUse({ command: 'ok' }, 'Bash', 't3'),
      toolResult('t3', 'all good, 0 errors'),
    ].join('\n'));
    expect(s.steps.map((x) => x.outcome)).toEqual(['fail', 'fail', 'ok']);
  });

  it('parses a single-line JSONL transcript and skips null array items', () => {
    const one = buildReplaySession(toolUse({ command: 'npm test' }, 'Bash'));
    expect(one.steps).toHaveLength(1);
    const arr = buildReplaySession(JSON.stringify([null, 3, { kind: 'read', summary: 'r', targetFile: 'a' }]));
    expect(arr.steps).toHaveLength(1);
    expect(arr.steps[0].index).toBe(0);
  });
});

describe('patches apply with git apply', () => {
  const session = (before: string, after: string, summary = 'edit') =>
    buildReplaySession(JSON.stringify({ steps: [{ kind: 'edit', summary, targetFile: 'f.txt', beforeContent: before, afterContent: after }] }));

  it('reverts a step on files with a trailing newline', () => {
    const patch = generateRevertPatch(session('a\nb\nc\n', 'a\nB\nc\n'), 0);
    expect(gitApply('f.txt', 'a\nB\nc\n', patch)).toBe('a\nb\nc\n');
  });

  it('reverts a step that changed the final newline', () => {
    const patch = generateRevertPatch(session('a\nb', 'a\nb\n'), 0);
    expect(gitApply('f.txt', 'a\nb\n', patch)).toBe('a\nb');
  });

  it('keeps a multi-line summary out of the patch structure', () => {
    const patch = generateRevertPatch(session('a\n', 'b\n', 'line one\nline two'), 0);
    expect(gitApply('f.txt', 'b\n', patch)).toBe('a\n');
  });

  it('rolls back a large file with a one-line change using a small hunk', () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    const before = lines.join('\n') + '\n';
    const after = lines.map((l, i) => (i === 1000 ? 'changed' : l)).join('\n') + '\n';
    const s = buildReplaySession(JSON.stringify({ steps: [
      { kind: 'write', summary: 'w', targetFile: 'f.txt', afterContent: before },
      { kind: 'edit', summary: 'e', targetFile: 'f.txt', beforeContent: before, afterContent: after },
    ] }));
    const patch = generateRollbackFromStepPatch(s, 0);
    expect(patch.split('\n').length).toBeLessThan(20);
    expect(gitApply('f.txt', after, patch)).toBe(before);
  });
});

describe('diff', () => {
  it('finds the minimal change in a 2000-line file', () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    const ops = buildUnifiedDiffLines('f', lines.join('\n') + '\n', lines.map((l, i) => (i === 1000 ? 'x' : l)).join('\n') + '\n');
    expect(ops.filter((o) => o.type !== 'context')).toHaveLength(2);
  });
});

describe('local server host check', () => {
  it('only accepts loopback Host headers on the bound port', () => {
    expect(isAllowedHost('127.0.0.1:4323', 4323)).toBe(true);
    expect(isAllowedHost('localhost:4323', 4323)).toBe(true);
    expect(isAllowedHost('[::1]:4323', 4323)).toBe(true);
    expect(isAllowedHost('evil.example:4323', 4323)).toBe(false);
    expect(isAllowedHost('127.0.0.1:9999', 4323)).toBe(false);
    expect(isAllowedHost(undefined, 4323)).toBe(false);
  });
});

describe('diff property check', () => {
  const lcsLen = (a: string[], b: string[]) => {
    const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    return dp[0][0];
  };

  it('produces a minimal edit script that rebuilds both sides (300 random cases)', () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let c = 0; c < 300; c++) {
      const gen = () => Array.from({ length: Math.floor(rand() * 30) }, () => 'abcde'[Math.floor(rand() * 5)]);
      const a = gen();
      const b = gen();
      const ops = buildUnifiedDiffLines('f', a.length ? a.join('\n') + '\n' : '', b.length ? b.join('\n') + '\n' : '');
      expect(ops.filter((o) => o.type !== 'add').map((o) => o.text)).toEqual(a);
      expect(ops.filter((o) => o.type !== 'del').map((o) => o.text)).toEqual(b);
      expect(ops.filter((o) => o.type === 'context')).toHaveLength(lcsLen(a, b));
      ops.forEach((o) => {
        if (o.oldLn !== null) expect(a[o.oldLn - 1]).toBe(o.text);
        if (o.newLn !== null) expect(b[o.newLn - 1]).toBe(o.text);
      });
    }
  });

  it('generated patches round-trip through git apply (40 random cases)', () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let c = 0; c < 40; c++) {
      const gen = () => {
        const lines = Array.from({ length: 1 + Math.floor(rand() * 40) }, () => `l${Math.floor(rand() * 6)}`);
        return lines.join('\n') + (rand() < 0.8 ? '\n' : '');
      };
      const before = gen();
      const after = gen();
      if (before === after) continue;
      const s = buildReplaySession(JSON.stringify({ steps: [{ kind: 'edit', summary: 's', targetFile: 'f.txt', beforeContent: before, afterContent: after }] }));
      expect(gitApply('f.txt', after, generateRevertPatch(s, 0))).toBe(before);
    }
  });
});
