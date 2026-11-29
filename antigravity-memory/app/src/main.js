import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Antigravity Memory', version: '1.0.0' }, {});

const state = {
  items: [],
  stats: { total: 0, long_term: 0, mistake: 0, rp: 0, candidate: 0 },
  activeRpProfile: '',
  tab: 'long_term',
  query: '',
  draft: '',
  statusText: '就绪',
};

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderListOnly() {
  const listEl = document.getElementById('mem-list');
  if (!listEl) return;
  const q = state.query.trim().toLowerCase();
  const visible = state.items.filter((m) => {
    if (state.tab === 'candidate') {
      if (m.status !== 'candidate') return false;
    } else if (m.kind !== state.tab || m.status === 'archived') {
      return false;
    }
    if (!q) return true;
    return [m.title, m.content, m.error_signature, (m.tags || []).join(' ')]
      .join(' ')
      .toLowerCase()
      .includes(q);
  });
  listEl.innerHTML = visible.length
    ? visible
        .map(
          (m) => `
      <article class="card">
        <div class="card-head">
          <strong>${esc(m.title)}</strong>
          <span class="pill">${esc(m.category)}</span>
        </div>
        ${m.error_signature ? `<div class="sig">指纹: ${esc(m.error_signature)}</div>` : ''}
        <p class="content">${esc(m.content)}</p>
        <div class="meta">
          ${(m.tags || []).map((t) => `<span>#${esc(t)}</span>`).join(' ')}
          <span>唤醒 ${m.hit_count || 0} 次</span>
        </div>
      </article>
    `
        )
        .join('')
    : '<div class="empty">当前分类暂无记忆。</div>';
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  root.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">Antigravity 记忆库 <span class="pill">${state.stats.total || 0}</span></div>
        <div class="ops">
          <button id="btn-agents" class="btn">AGENTS.md 建议</button>
          <button id="btn-refresh" class="btn primary">刷新</button>
        </div>
      </header>
      <nav class="tabs">
        <button class="tab ${state.tab === 'long_term' ? 'active' : ''}" data-tab="long_term">长期 (${state.stats.long_term || 0})</button>
        <button class="tab ${state.tab === 'mistake' ? 'active' : ''}" data-tab="mistake">犯错 (${state.stats.mistake || 0})</button>
        <button class="tab ${state.tab === 'rp' ? 'active' : ''}" data-tab="rp">RP (${state.stats.rp || 0})</button>
        <button class="tab ${state.tab === 'candidate' ? 'active' : ''}" data-tab="candidate">待确认 (${state.stats.candidate || 0})</button>
      </nav>
      <div class="searchbar">
        <input id="q" value="${esc(state.query)}" placeholder="搜索记忆标题、正文、标签或报错指纹..." />
      </div>
      ${
        state.draft
          ? `<section class="draft">
               <div class="draft-head"><span>AGENTS.md 改进建议草稿</span><button id="btn-close-draft" class="btn">关闭</button></div>
               <textarea readonly rows="10">${esc(state.draft)}</textarea>
             </section>`
          : ''
      }
      <main id="mem-list" class="list"></main>
      <footer class="foot">${esc(state.statusText)}</footer>
    </div>
  `;

  renderListOnly();

  root.querySelectorAll('[data-tab]').forEach((el) => {
    el.addEventListener('click', () => {
      state.tab = el.getAttribute('data-tab');
      render();
    });
  });
  const qEl = document.getElementById('q');
  if (qEl) {
    qEl.addEventListener('input', (e) => {
      state.query = e.target.value;
      renderListOnly();
    });
  }
  const refBtn = document.getElementById('btn-refresh');
  if (refBtn) refBtn.addEventListener('click', () => void loadState());
  const agBtn = document.getElementById('btn-agents');
  if (agBtn) agBtn.addEventListener('click', () => void loadAgentsDraft());
  const closeDraft = document.getElementById('btn-close-draft');
  if (closeDraft) {
    closeDraft.addEventListener('click', () => {
      state.draft = '';
      render();
    });
  }
}

async function loadState() {
  state.statusText = '正在同步记忆...';
  render();
  try {
    const res = await app.callServerTool({ name: 'mem_app_state', arguments: {} });
    const data = res && res.structuredContent ? res.structuredContent : null;
    if (data && data.ok) {
      state.items = data.items || [];
      state.stats = data.stats || state.stats;
      state.activeRpProfile = (data.rp && data.rp.activeRpProfile) || '';
      state.statusText = `已加载 ${state.items.length} 条记忆`;
    } else {
      state.statusText = '加载失败';
    }
  } catch (err) {
    state.statusText = `错误: ${err && err.message ? err.message : err}`;
  }
  render();
}

async function loadAgentsDraft() {
  try {
    const res = await app.callServerTool({ name: 'mem_suggest_agents', arguments: {} });
    const data = res && res.structuredContent ? res.structuredContent : null;
    state.draft = (data && data.draft_markdown) || '暂无可生成建议';
    render();
  } catch (err) {
    state.statusText = `生成失败: ${err && err.message ? err.message : err}`;
    render();
  }
}

app.ontoolresult = (result) => {
  const sc = result && result.structuredContent;
  if (sc && Array.isArray(sc.items)) {
    state.items = sc.items;
    if (sc.stats) state.stats = sc.stats;
    state.statusText = `已加载 ${state.items.length} 条记忆`;
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx && ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx && ctx.styles && ctx.styles.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  render();
  try {
    await app.connect();
    await loadState();
  } catch (_) {}
}

void boot();
