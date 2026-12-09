/**
 * Antigravity Memory Native Sidecar Backend (sidecar_sdk)
 * - 官方 SIDECAR_UI_ENTRYPOINT_AUX_PANE 原生右侧栏标签页后端
 * - 复用 ../../scripts/memory_core.py --daemon 长连接 Worker
 * - 未触发时 0 Python 进程待机，首次请求热启动复用，空闲 60s 自动休眠回收
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const CORE_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'memory_core.py');

const workerState = {
  proc: null,
  buf: '',
  seq: 0,
  pending: new Map(),
  idleTimer: null,
  idleMs: 60000,
};

function stopWorkerGraceful() {
  if (workerState.idleTimer) {
    clearTimeout(workerState.idleTimer);
    workerState.idleTimer = null;
  }
  const proc = workerState.proc;
  if (!proc) return;
  workerState.proc = null;
  workerState.buf = '';
  try {
    if (proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.write(JSON.stringify({ action: 'shutdown', args: {} }) + '\n');
      proc.stdin.end();
    }
  } catch {}
  const killTimer = setTimeout(() => {
    try { proc.kill(); } catch {}
  }, 1500);
  if (typeof killTimer.unref === 'function') killTimer.unref();
  for (const [, entry] of workerState.pending.entries()) {
    clearTimeout(entry.timer);
    entry.resolve({ ok: false, error: 'Memory worker entering standby' });
  }
  workerState.pending.clear();
}

function scheduleIdleSleep(delayMs = workerState.idleMs) {
  if (workerState.idleTimer) clearTimeout(workerState.idleTimer);
  workerState.idleTimer = setTimeout(() => {
    workerState.idleTimer = null;
    if (workerState.pending.size === 0) stopWorkerGraceful();
    else scheduleIdleSleep(15000);
  }, Math.max(3000, Number(delayMs) || 60000));
  if (typeof workerState.idleTimer.unref === 'function') workerState.idleTimer.unref();
}

function ensureWorker() {
  if (workerState.proc && !workerState.proc.killed) return workerState.proc;
  if (!existsSync(CORE_SCRIPT)) return null;
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  const child = spawn(pyBin, [CORE_SCRIPT, '--daemon'], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  workerState.proc = child;
  workerState.buf = '';

  child.stdout.on('data', (chunk) => {
    if (workerState.proc !== child) return;
    workerState.buf += chunk.toString('utf8');
    let nl = workerState.buf.indexOf('\n');
    while (nl !== -1) {
      const line = workerState.buf.slice(0, nl).trim();
      workerState.buf = workerState.buf.slice(nl + 1);
      nl = workerState.buf.indexOf('\n');
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        const reqId = parsed && parsed._req_id;
        if (reqId !== undefined && workerState.pending.has(reqId)) {
          const entry = workerState.pending.get(reqId);
          workerState.pending.delete(reqId);
          clearTimeout(entry.timer);
          delete parsed._req_id;
          entry.resolve(parsed);
        }
      } catch {}
    }
  });

  const onDown = (reason) => {
    if (workerState.proc !== child) return;
    workerState.proc = null;
    workerState.buf = '';
    for (const [, entry] of workerState.pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: reason || 'Memory worker exited' });
    }
    workerState.pending.clear();
  };
  child.stdin.on('error', (err) => onDown(String(err?.message || err)));
  child.on('error', (err) => onDown(String(err?.message || err)));
  child.on('close', () => onDown('Memory worker closed'));
  return child;
}

function callCoreRpc(action, args = {}) {
  return new Promise((resolveFn) => {
    const proc = ensureWorker();
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      resolveFn({ ok: false, error: `Missing memory_core.py at ${CORE_SCRIPT}` });
      return;
    }
    const id = ++workerState.seq;
    const timer = setTimeout(() => {
      workerState.pending.delete(id);
      resolveFn({ ok: false, error: 'Memory RPC timeout' });
    }, 12000);
    workerState.pending.set(id, { resolve: resolveFn, timer });
    scheduleIdleSleep();
    try {
      proc.stdin.write(JSON.stringify({ id, action, args }) + '\n');
    } catch (err) {
      clearTimeout(timer);
      workerState.pending.delete(id);
      stopWorkerGraceful();
      resolveFn({ ok: false, error: String(err?.message || err) });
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
    mode: 'native-sidecar',
    workerState: workerState.proc ? 'active' : 'idle_standby',
    pluginRoot: PLUGIN_ROOT,
  }),
  'GET'
);

app.api(
  '/api/rpc',
  async (data) => {
    const action = typeof data?.action === 'string' ? data.action.trim() : '';
    if (!action) return { ok: false, error: 'Missing action' };
    return callCoreRpc(action, data.args || {});
  },
  'POST'
);

app.run();
