/**
 * Antigravity Context Doctor Native Sidecar Backend (sidecar_sdk)
 * - 官方 SIDECAR_UI_ENTRYPOINT_AUX_PANE 原生右侧栏标签页后端
 * - 按需拉起 ../../scripts/context_doctor_mcp.py 并通过 stdio JSON-RPC 2.0 复用
 * - 未触发时 0 Python 进程待机，空闲 60s 自动休眠回收
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const MCP_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'context_doctor_mcp.py');

const worker = {
  proc: null,
  buf: '',
  seq: 0,
  pending: new Map(),
  idleTimer: null,
  idleMs: 60000,
};

function stopWorkerGraceful() {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  const proc = worker.proc;
  if (!proc) return;
  worker.proc = null;
  worker.buf = '';
  try {
    if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end();
  } catch {}
  const kt = setTimeout(() => {
    try { proc.kill(); } catch {}
  }, 1500);
  if (typeof kt.unref === 'function') kt.unref();
  for (const [, entry] of worker.pending.entries()) {
    clearTimeout(entry.timer);
    entry.resolve({ isError: true, content: [{ type: 'text', text: 'Context Doctor worker entering standby' }] });
  }
  worker.pending.clear();
}

function scheduleIdleSleep(delayMs = worker.idleMs) {
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  worker.idleTimer = setTimeout(() => {
    worker.idleTimer = null;
    if (worker.pending.size === 0) stopWorkerGraceful();
    else scheduleIdleSleep(15000);
  }, Math.max(3000, Number(delayMs) || 60000));
  if (typeof worker.idleTimer.unref === 'function') worker.idleTimer.unref();
}

function ensureWorker() {
  if (worker.proc && !worker.proc.killed) return worker.proc;
  if (!existsSync(MCP_SCRIPT)) return null;
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  const child = spawn(pyBin, [MCP_SCRIPT], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  worker.proc = child;
  worker.buf = '';

  child.stdout.on('data', (chunk) => {
    if (worker.proc !== child) return;
    worker.buf += chunk.toString('utf8');
    let nl = worker.buf.indexOf('\n');
    while (nl !== -1) {
      const line = worker.buf.slice(0, nl).trim();
      worker.buf = worker.buf.slice(nl + 1);
      nl = worker.buf.indexOf('\n');
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg && msg.id !== undefined && worker.pending.has(msg.id)) {
          const entry = worker.pending.get(msg.id);
          worker.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.resolve({ isError: true, content: [{ type: 'text', text: msg.error.message || 'RPC error' }] });
          } else {
            entry.resolve(msg.result || {});
          }
        }
      } catch {}
    }
  });

  const onDown = (reason) => {
    if (worker.proc !== child) return;
    worker.proc = null;
    worker.buf = '';
    for (const [, entry] of worker.pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ isError: true, content: [{ type: 'text', text: reason || 'Context Doctor worker exited' }] });
    }
    worker.pending.clear();
  };
  child.stdin.on('error', (err) => onDown(String(err?.message || err)));
  child.on('error', (err) => onDown(String(err?.message || err)));
  child.on('close', () => onDown('Context Doctor worker closed'));
  return child;
}

function callMcpTool(name, args = {}) {
  return new Promise((resolveFn) => {
    const proc = ensureWorker();
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      resolveFn({ isError: true, content: [{ type: 'text', text: `Missing context_doctor_mcp.py at ${MCP_SCRIPT}` }] });
      return;
    }
    const id = ++worker.seq;
    const timer = setTimeout(() => {
      worker.pending.delete(id);
      resolveFn({ isError: true, content: [{ type: 'text', text: 'Context Doctor RPC timeout' }] });
    }, 15000);
    worker.pending.set(id, { resolve: resolveFn, timer });
    scheduleIdleSleep();
    try {
      const req = {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args || {} },
      };
      proc.stdin.write(JSON.stringify(req) + '\n');
    } catch (err) {
      clearTimeout(timer);
      worker.pending.delete(id);
      stopWorkerGraceful();
      resolveFn({ isError: true, content: [{ type: 'text', text: String(err?.message || err) }] });
    }
  });
}

process.on('SIGTERM', stopWorkerGraceful);
process.on('SIGINT', stopWorkerGraceful);

const app = new SidecarApp();

const NO_CACHE_HEADERS = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

app.page(
  '/',
  () =>
    new Response(readFileSync(join(__dirname, 'index.html'), 'utf-8'), {
      contentType: 'text/html; charset=utf-8',
      headers: NO_CACHE_HEADERS,
    })
);

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};
for (const [route, [file, contentType]] of Object.entries(STATIC)) {
  app.api(
    route,
    () =>
      new Response(readFileSync(join(__dirname, file), 'utf-8'), {
        contentType,
        headers: NO_CACHE_HEADERS,
      }),
    'GET'
  );
}

app.api(
  '/api/health',
  () => ({
    ok: true,
    version: '3.0.2',
    mode: 'native-sidecar',
    workerState: worker.proc ? 'active' : 'idle_standby',
    configConversationId: typeof app.config?.conversationId === 'string' ? app.config.conversationId : '',
    envConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
  }),
  'GET'
);

const SESSION_TOOLS = new Set(['app_snapshot', 'app_save_prefs', 'open_panel', 'summary']);

app.api(
  '/api/tool',
  async (data) => {
    const name = typeof data?.name === 'string' ? data.name.trim() : '';
    if (!name) return { isError: true, content: [{ type: 'text', text: 'Missing tool name' }] };
    const args = data?.arguments && typeof data.arguments === 'object' ? { ...data.arguments } : {};
    if (SESSION_TOOLS.has(name) && !args.cascade_id) {
      const fallbackConv =
        (typeof data?.conversationId === 'string' && data.conversationId.trim()) ||
        (typeof app.config?.conversationId === 'string' && app.config.conversationId.trim()) ||
        '';
      if (fallbackConv) args.cascade_id = fallbackConv;
    }
    return callMcpTool(name, args);
  },
  'POST'
);

app.run();
