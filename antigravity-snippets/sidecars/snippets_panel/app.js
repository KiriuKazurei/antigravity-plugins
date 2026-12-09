(function () {
'use strict';

// Native Sidecar App Shim
const app = {
  async callServerTool({ name, arguments: args }) {
    const fetcher = window.sidecar && typeof window.sidecar.fetch === 'function'
      ? window.sidecar.fetch.bind(window.sidecar)
      : window.fetch.bind(window);
    const resp = await fetcher('/api/tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, arguments: args || {} }),
    });
    return resp.json();
  },
  canSendMessage() {
    return Boolean(window.sidecar && window.sidecar.agent && typeof window.sidecar.agent.sendMessage === 'function');
  },
  async sendMessage(text) {
    if (this.canSendMessage()) {
      return window.sidecar.agent.sendMessage(text);
    }
    if (navigator.clipboard && text) {
      await navigator.clipboard.writeText(text);
      return 'copied';
    }
    throw new Error('当前环境不支持直接发送到对话');
  },
};

const state = {
  snippets: [],
  categories: [],
  totalCount: 0,
  query: '',
  activeCategory: '',
  selectedId: '',
  draft: null,
  confirmDelete: false,
  toast: '',
  toastTimer: null,
};

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  state.toast = msg;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    state.toast = '';
    const el = document.getElementById('sn-toast');
    if (el) el.classList.remove('show');
  }, 2200);
  const el = document.getElementById('sn-toast');
  if (el) {
    el.textContent = msg;
    el.classList.add('show');
  }
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) throw new Error(res?.content?.[0]?.text || '调用失败');
  if (res?.structuredContent) return res.structuredContent;
  return JSON.parse(res?.content?.[0]?.text || '{}');
}

function resolveTemplateContent(raw) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return String(raw || '')
    .replace(/\{\{date\}\}/gi, dateStr)
    .replace(/\{\{time\}\}/gi, timeStr)
    .replace(/\{\{\$cursor\}\}/gi, '');
}

function applyPayload(data) {
  if (!data || typeof data !== 'object') return;
  if (Array.isArray(data.snippets)) state.snippets = data.snippets;
  if (Array.isArray(data.categories)) state.categories = data.categories;
  if (typeof data.totalCount === 'number') state.totalCount = data.totalCount;
  renderCats();
  if (state.draft) {
    renderList();
    return;
  }
  selectSnippet(data.savedId || state.selectedId || state.snippets[0]?.id || '');
}

function selectSnippet(id) {
  state.selectedId = id;
  state.confirmDelete = false;
  const found = state.snippets.find((s) => s.id === id);
  state.draft = found ? { ...found, tagsStr: (found.tags || []).join(', ') } : null;
  renderList();
  renderDetail();
}

function startNewSnippet() {
  state.selectedId = '';
  state.confirmDelete = false;
  state.draft = { id: '', title: '', alias: '', category: '自定义', tagsStr: '', content: '', pinned: false };
  renderList();
  renderDetail();
  document.getElementById('sn-f-title')?.focus();
}

function renderCats() {
  const el = document.getElementById('sn-cats');
  if (!el) return;
  el.innerHTML = [
    `<button type="button" class="sn-cat ${!state.activeCategory ? 'active' : ''}" data-cat="">全部 (${state.totalCount})</button>`,
    ...state.categories.map(
      (c) => `<button type="button" class="sn-cat ${state.activeCategory === c ? 'active' : ''}" data-cat="${escapeHtml(c)}">${escapeHtml(c)}</button>`
    ),
  ].join('');
}

function renderList() {
  const el = document.getElementById('sn-list');
  if (!el) return;
  el.innerHTML = state.snippets.length
    ? state.snippets
        .map(
          (s) => `<button type="button" class="sn-item ${s.id === state.selectedId ? 'active' : ''}" data-id="${escapeHtml(s.id)}">
            <div class="sn-item-head">
              <span class="sn-item-title">${s.pinned ? '📌 ' : ''}${escapeHtml(s.title)}</span>
              ${s.alias ? `<span class="sn-alias">#${escapeHtml(s.alias)}</span>` : ''}
            </div>
            <div class="sn-item-sub">${escapeHtml(s.category || '未分类')} · ${escapeHtml((s.content || '').slice(0, 48))}</div>
          </button>`
        )
        .join('')
    : '<div style="padding:20px;text-align:center;color:var(--fg-muted)">暂无匹配模板</div>';
}

function renderDetail() {
  const el = document.getElementById('sn-detail');
  if (!el) return;
  const d = state.draft;
  if (!d) {
    el.innerHTML = '<div style="padding:28px;text-align:center;color:var(--fg-muted)">选择左侧模板进行查看或编辑，或点击「+ 新建模板」。</div>';
    return;
  }
  el.innerHTML = `
    <div class="sn-form-row">
      <input class="sn-input" id="sn-f-title" value="${escapeHtml(d.title)}" placeholder="模板标题" />
      <input class="sn-input" id="sn-f-alias" value="${escapeHtml(d.alias)}" placeholder="别名 (如 cr)" />
      <input class="sn-input" id="sn-f-cat" value="${escapeHtml(d.category)}" placeholder="分类" />
    </div>
    <div style="display:flex;gap:8px;align-items:center">
      <input class="sn-input" id="sn-f-tags" style="flex:1" value="${escapeHtml(d.tagsStr || '')}" placeholder="标签（逗号分隔，如 review, debug）" />
      <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;white-space:nowrap">
        <input type="checkbox" id="sn-f-pin" ${d.pinned ? 'checked' : ''} /> 置顶
      </label>
    </div>
    <textarea class="sn-textarea" id="sn-f-content" placeholder="输入 Prompt 模板正文，支持 {{date}}、{{time}} 与 {{$cursor}}…">${escapeHtml(d.content)}</textarea>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button type="button" class="sn-btn primary" id="sn-send-btn">发送到对话</button>
      <button type="button" class="sn-btn" id="sn-copy-btn">复制正文</button>
      <button type="button" class="sn-btn" id="sn-save-btn">保存模板</button>
      <div class="sn-spacer"></div>
      ${
        d.id
          ? state.confirmDelete
            ? '<button type="button" class="sn-btn danger" id="sn-confirm-del">确认删除</button><button type="button" class="sn-btn" id="sn-cancel-del">取消</button>'
            : '<button type="button" class="sn-btn danger" id="sn-del-btn">删除</button>'
          : ''
      }
    </div>
  `;
}

async function refresh() {
  try {
    const data = await callTool('app_get_state', { query: state.query, category: state.activeCategory });
    applyPayload(data);
  } catch (err) {
    showToast(err.message);
  }
}

function mountShellOnce() {
  const root = document.getElementById('app');
  if (!root || root.dataset.mounted === '1') return;
  root.dataset.mounted = '1';
  root.innerHTML = `
    <div class="sn-shell">
      <div class="sn-top">
        <span class="sn-title">Prompt 模板库</span>
        <input class="sn-input" id="sn-search" style="flex:1;min-width:140px;max-width:240px" placeholder="搜索标题、#别名 或内容…" />
        <div class="sn-spacer"></div>
        <button type="button" class="sn-btn primary" id="sn-new-btn">+ 新建</button>
        <button type="button" class="sn-btn" id="sn-refresh-btn" title="刷新">↻</button>
      </div>
      <div class="sn-cats" id="sn-cats"></div>
      <div class="sn-main">
        <div class="sn-list" id="sn-list"></div>
        <div class="sn-detail" id="sn-detail"></div>
      </div>
    </div>
    <div class="sn-toast" id="sn-toast"></div>
  `;

  const detail = document.getElementById('sn-detail');
  const draftFields = {
    'sn-f-title': 'title', 'sn-f-alias': 'alias', 'sn-f-cat': 'category',
    'sn-f-tags': 'tagsStr', 'sn-f-pin': 'pinned', 'sn-f-content': 'content',
  };
  function updateDraft(event) {
    const field = draftFields[event.target.id];
    if (state.draft && field) {
      state.draft[field] = field === 'pinned' ? event.target.checked : event.target.value;
    }
  }
  detail.addEventListener('input', updateDraft);
  detail.addEventListener('change', updateDraft);

  let timer = null;
  document.getElementById('sn-search').addEventListener('input', (e) => {
    state.query = e.target.value;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => refresh(), 160);
  });

  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.id === 'sn-new-btn') return startNewSnippet();
    if (btn.id === 'sn-refresh-btn') return refresh();
    if (btn.hasAttribute('data-cat')) {
      state.activeCategory = btn.getAttribute('data-cat') || '';
      return refresh();
    }
    if (btn.hasAttribute('data-id')) return selectSnippet(btn.getAttribute('data-id'));
    if (btn.id === 'sn-send-btn') {
      const content = resolveTemplateContent(document.getElementById('sn-f-content')?.value || '');
      if (!content.trim()) return showToast('模板正文为空');
      try {
        const res = await app.sendMessage(content);
        showToast(res === 'copied' ? '已复制到剪贴板（直接粘贴发送）' : '已发送到当前对话');
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    if (btn.id === 'sn-save-btn') {
      const draft = state.draft;
      const { title, alias, category, tagsStr, pinned, content } = draft;
      const tags = tagsStr.replace(/，/g, ',').split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean);
      try {
        const data = await callTool('app_save', {
          id: draft.id || undefined,
          title,
          alias,
          category,
          tags,
          pinned,
          content,
        });
        if (state.draft === draft) {
          state.selectedId = data.savedId;
          // Keep edits made while the save was in flight on the same snippet.
          if (draft.title === title && draft.alias === alias && draft.category === category &&
              draft.tagsStr === tagsStr && draft.pinned === pinned && draft.content === content) {
            state.draft = null;
          } else if (!draft.id) {
            draft.id = data.savedId;
            renderDetail();
          }
        }
        applyPayload(data);
        showToast('模板已保存');
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    if (btn.id === 'sn-copy-btn') {
      const content = resolveTemplateContent(document.getElementById('sn-f-content')?.value || '');
      try {
        await navigator.clipboard.writeText(content);
        showToast('已复制到剪贴板');
      } catch {
        showToast('复制失败，请手动全选复制');
      }
      return;
    }
    if (btn.id === 'sn-del-btn') {
      state.confirmDelete = true;
      return renderDetail();
    }
    if (btn.id === 'sn-cancel-del') {
      state.confirmDelete = false;
      return renderDetail();
    }
    if (btn.id === 'sn-confirm-del') {
      try {
        const draft = state.draft;
        const data = await callTool('app_delete', { id: draft.id });
        if (state.draft === draft) {
          state.selectedId = '';
          state.draft = null;
          state.confirmDelete = false;
        }
        applyPayload(data);
        showToast('已删除模板');
      } catch (err) {
        showToast(err.message);
      }
    }
  });
}

async function bootstrap() {
  mountShellOnce();
  renderDetail();
  await refresh();
}

bootstrap();
})();
