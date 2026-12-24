import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEMO_AGENT_SESSION_JSON } from '../core/demoSession.ts';
import { analyzeSessionEfficiency } from '../core/diagnostics.ts';
import { buildReplaySession } from '../core/parser.ts';
import type { ReplaySession } from '../core/types.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * True when a request's Host header names this loopback server. Rejecting other hosts
 * blocks DNS-rebinding pages from reading /api/session (transcripts can hold source code
 * and secrets) through a hostname that resolves to 127.0.0.1.
 */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(host.trim().toLowerCase());
  if (!m || !LOOPBACK_HOSTS.has(m[1])) return false;
  return m[2] === undefined ? port === 80 : Number(m[2]) === port;
}

const HELP = `Usage: agent-replay <session.jsonl> [options]

Replays a coding agent session: a Claude Code transcript (JSONL, under
~/.claude/projects/) or a JSON list of steps.

Options:
  --json        print the session, its totals and the efficiency report as JSON and exit
  --demo        show a sample session
  --port <n>    port of the local page (default 4323)
  --no-open     do not open the browser
  --help        show this text
  --version     show the version
`;

function fail(message: string, code: number): never {
  console.error(`agent-replay: ${message}`);
  process.exit(code);
}

function parseArgs(argv: string[]) {
  const opts = { logPath: undefined as string | undefined, demo: false, port: 4323, noOpen: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--demo') opts.demo = true;
    else if (arg === '--no-open') opts.noOpen = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (arg === '--version' || arg === '-v') {
      const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
      console.log((JSON.parse(readFileSync(pkg, 'utf8')) as { version: string }).version);
      process.exit(0);
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const raw = arg === '--port' ? argv[++i] ?? '' : arg.slice(7);
      const port = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
      if (port < 1 || port > 65535) fail(`--port must be an integer from 1 to 65535 (got "${raw}")`, 2);
      opts.port = port;
    } else if (arg.startsWith('-')) fail(`unknown option ${arg} (see --help)`, 2);
    else if (opts.logPath) fail('give one session file only', 2);
    else opts.logPath = resolve(arg);
  }
  if (opts.demo === Boolean(opts.logPath)) fail('give a session file, or --demo for the sample (see --help)', 2);
  return opts;
}

function loadSession(logPath: string | undefined): ReplaySession {
  if (!logPath) return buildReplaySession(DEMO_AGENT_SESSION_JSON, { id: 'rate-limiter', isDemo: true });
  let raw: string;
  try {
    if (!statSync(logPath).isFile()) fail(`${logPath} is not a file`, 1);
    raw = readFileSync(logPath, 'utf8');
  } catch (e) {
    fail(`cannot read ${logPath}: ${(e as Error).message}`, 1);
  }
  const session = buildReplaySession(raw, { id: basename(logPath), title: `Session: ${basename(logPath)}` });
  if (session.steps.length === 0) fail(`${logPath} contains no steps in a known format (Claude Code JSONL or a JSON list of steps)`, 1);
  return session;
}

function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => console.log('agent-replay: no browser could be opened; open the address yourself.'));
  child.unref();
}

export async function startCli(argv: string[]) {
  const { logPath, port, noOpen, json } = parseArgs(argv);
  const full = loadSession(logPath);
  // The snapshots repeat every file for every step; the page rebuilds them from the steps.
  const session = { ...full, snapshotsByStep: [] };
  if (json) {
    process.stdout.write(`${JSON.stringify({ session: { ...session, snapshotsByStep: undefined }, efficiency: analyzeSessionEfficiency(full) }, null, 2)}\n`);
    return;
  }
  for (const n of full.notices) console.log(`agent-replay: ${n}`);

  const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), 'client');
  const send = (res: ServerResponse, status: number, type: string, body: string | Buffer) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  };
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!isAllowedHost(req.headers.host, port)) {
      return send(res, 403, 'text/plain; charset=utf-8', 'Forbidden: agent-replay only answers requests for 127.0.0.1 / localhost.\n');
    }
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname);
    } catch {
      return send(res, 400, 'text/plain; charset=utf-8', 'Bad request address\n');
    }
    if (path === '/api/session') return send(res, 200, MIME['.json'], JSON.stringify(session));
    const target = resolve(clientDir, path === '/' ? 'index.html' : path.replace(/^\/+/, ''));
    const inside = !path.includes('\0') && target.startsWith(clientDir + sep) && existsSync(target) && statSync(target).isFile();
    if (!inside) return send(res, 404, 'text/plain; charset=utf-8', 'Not found\n');
    send(res, 200, MIME[extname(target)] ?? 'application/octet-stream', readFileSync(target));
  };

  const server = createServer((req, res) => {
    try {
      handle(req, res);
    } catch (e) {
      console.error(`agent-replay: ${e instanceof Error ? e.message : e}`);
      if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', 'Internal error\n');
      else res.end();
    }
  });
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE') fail(`port ${port} is already in use; choose another with --port`, 1);
    fail(e.message, 1);
  });
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  const listenUrl = `http://127.0.0.1:${port}`;
  console.log(`agent-replay listening at ${listenUrl} (${full.steps.length} steps${full.isDemo ? ', sample session' : ''})`);
  if (!noOpen) openBrowser(listenUrl);
}
