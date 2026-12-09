(function () {
  'use strict';

  const SNAPSHOT_KEY = 'agy_memory_sidecar_snap_v1';
  const state = {
    tab: 'long_term',
    query: '',
    quickFilter: 'all',
    items: [],
    stats: { total: 0, long_term: 0, mistake: 0, rp: 0, candidate: 0 },
    config: null,
    rpProfiles: [],
    activeRpProfile: '',
    editing: null,
    creatingRp: false,
    agentsDraft: '',
    toast: '',
    toastTimer: null,
    loading: false,
  };

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function parseTags(raw) {
    return String(raw || '')
      .split(/[,，\s]+/)
      .map((s) => s.trim().replace(/^#+/, ''))
      .filter((s, i, a) => s && a.indexOf(s) === i);
  }

  async function rpc(action, args = {}, silent = false) {
    try {
      const fetcher = window.sidecar && typeof window.sidecar.fetch === 'function'
        ? window.sidecar.fetch.bind(window.sidecar)
        : window.fetch.bind(window);
      const resp = await fetcher('/api/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, args }),
      });
      const result = await resp.json();
      if (resp.ok === false || !result?.ok) {
        throw new Error(result?.error || '记忆库请求失败');
      }
      return result;
    } catch (err) {
      if (!silent) showToast(String(err?.message || err));
      return null;
    }
  }

  function updateToast() {
    const toast = document.querySelector('.toast');
    if (!toast) return;
    toast.textContent = state.toast;
    toast.hidden = !state.toast;
  }

  function showToast(msg) {
    state.toast = String(msg || '');
    clearTimeout(state.toastTimer);
    updateToast();
    state.toastTimer = setTimeout(() => {
      state.toast = '';
      updateToast();
    }, 2200);
  }

  function filterItems() {
    const q = state.query.trim().toLowerCase();
    return state.items.filter((m) => {
      if (!m) return false;
      if (state.tab === 'candidate') {
        if (m.status !== 'candidate') return false;
      } else if (state.tab === 'long_term' || state.tab === 'mistake' || state.tab === 'rp') {
        if (m.kind !== state.tab || m.status === 'archived') return false;
        if (state.tab === 'rp' && state.activeRpProfile && m.rp_profile !== state.activeRpProfile) return false;
      }
      if (state.quickFilter === 'pinned' && !m.pinned) return false;
      if (state.quickFilter === 'high' && m.severity !== 'high') return false;
      if (q) {
        const hay = [m.title, m.content, m.error_signature, m.category, (m.tags || []).join(' ')].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function buildBodyHtml() {
    if (state.agentsDraft) {
      return `
        <div class="form">
          <div class="card-top">
            <div class="card-title">AGENTS.md 改进建议草稿（只读）</div>
            <div class="actions">
              <button class="btn primary" data-action="copy-draft">复制草稿</button>
              <button class="btn" data-action="close-draft">返回</button>
            </div>
          </div>
          <textarea class="draft-box" readonly>${esc(state.agentsDraft)}</textarea>
        </div>`;
    }
    if (state.editing) {
      const e = state.editing;
      return `
        <div class="form">
          <div class="card-top">
            <div class="card-title">${e.id ? '编辑记忆' : '新建记忆'}</div>
            <button class="btn" data-action="cancel-edit">返回列表</button>
          </div>
          <div class="row2">
            <label>记忆类型
              <select id="f-kind">
                <option value="long_term" ${e.kind === 'long_term' ? 'selected' : ''}>长期习惯</option>
                <option value="mistake" ${e.kind === 'mistake' ? 'selected' : ''}>犯错避坑</option>
                <option value="rp" ${e.kind === 'rp' ? 'selected' : ''}>RP 剧情</option>
              </select>
            </label>
            <label>子分类
              <input id="f-category" value="${esc(e.category || 'workflow')}" />
            </label>
          </div>
          <label>标题 <input id="f-title" value="${esc(e.title || '')}" /></label>
          <div class="row2">
            <label>严重度
              <select id="f-severity">
                <option value="low" ${e.severity === 'low' ? 'selected' : ''}>low</option>
                <option value="medium" ${e.severity === 'medium' ? 'selected' : ''}>medium</option>
                <option value="high" ${e.severity === 'high' ? 'selected' : ''}>high</option>
              </select>
            </label>
            <label>RP 档案 ID <input id="f-rp" value="${esc(e.kind === 'rp' ? e.rp_profile || state.activeRpProfile : '')}" /></label>
          </div>
          <label>报错指纹 <input id="f-sig" value="${esc(e.error_signature || '')}" /></label>
          <label>标签 <input id="f-tags" value="${esc((e.tags || []).join(', '))}" /></label>
          <label>正文 <textarea id="f-content" rows="7">${esc(e.content || '')}</textarea></label>
          <label style="flex-direction:row;align-items:center;gap:6px;">
            <input type="checkbox" id="f-pinned" ${e.pinned ? 'checked' : ''} /> 置顶（SessionStart 自动加载）
          </label>
          <div class="card-ops"><button class="btn primary" data-action="save-edit">保存记忆</button></div>
        </div>`;
    }
    if (state.tab === 'settings') {
      const cfg = state.config || { recall: {}, embedding: {} };
      const rc = cfg.recall || {};
      const emb = cfg.embedding || {};
      const cands = state.items.filter((m) => m && m.status === 'candidate');
      return `
        <div class="card">
          <div class="card-title">待确认候选记忆 (${cands.length})</div>
          ${
            cands.length === 0
              ? '<div class="meta-row">暂无待确认候选记忆</div>'
              : cands
                  .map(
                    (m) => `
                <div style="border-top:1px solid var(--border);padding-top:6px;">
                  <div class="card-title">${esc(m.title)}</div>
                  <div class="card-body">${esc(m.content)}</div>
                  <div class="card-ops">
                    <button class="btn primary" data-action="approve" data-id="${esc(m.id)}">转正启用</button>
                    <button class="btn danger" data-action="delete" data-id="${esc(m.id)}">归档</button>
                  </div>
                </div>`
                  )
                  .join('')
          }
        </div>
        <div class="card form">
          <div class="card-title">自动唤醒 & Embedding 设置</div>
          <label style="flex-direction:row;align-items:center;gap:6px;">
            <input type="checkbox" id="cfg-recall-enabled" ${rc.enabled !== false ? 'checked' : ''} /> 启用 Hooks 自动关联唤醒
          </label>
          <div class="row2">
            <label>Top-K <input id="cfg-topk" type="number" min="1" max="8" value="${Number(rc.topK || 3)}" /></label>
            <label>冷却轮数 <input id="cfg-cooldown" type="number" min="0" max="30" value="${Number(rc.cooldownTurns ?? 6)}" /></label>
          </div>
          <label style="flex-direction:row;align-items:center;gap:6px;">
            <input type="checkbox" id="cfg-emb-enabled" ${emb.enabled ? 'checked' : ''} /> 启用可选 Embedding API
          </label>
          <label>Endpoint <input id="cfg-emb-endpoint" value="${esc(emb.endpoint || '')}" /></label>
          <div class="row2">
            <label>Model <input id="cfg-emb-model" value="${esc(emb.model || '')}" /></label>
            <label>API Key <input id="cfg-emb-key" type="password" value="${esc(emb.apiKey || '')}" /></label>
          </div>
          <div class="card-ops">
            <button class="btn" data-action="rebuild-index">强制重建索引</button>
            <button class="btn primary" data-action="save-cfg">保存设置</button>
          </div>
        </div>`;
    }

    const rpBar =
      state.tab === 'rp'
        ? `
      <div class="card" style="padding:8px 10px;">
        <div class="row2" style="align-items:center;">
          <select id="rp-select">
            <option value="" ${!state.activeRpProfile ? 'selected' : ''}>关闭 RP 注入（日常开发）</option>
            ${state.rpProfiles
              .map(
                (p) =>
                  `<option value="${esc(p.id)}" ${p.id === state.activeRpProfile ? 'selected' : ''}>${esc(p.name)} (${p.memory_count})</option>`
              )
              .join('')}
          </select>
          <button class="btn" data-action="toggle-new-rp">${state.creatingRp ? '取消新建' : '+ 新建 RP 档案'}</button>
        </div>
        ${
          state.creatingRp
            ? `
          <div class="form" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);">
            <input id="rp-new-name" placeholder="档案名称（如：赛博朋克2099）" />
            <input id="rp-new-desc" placeholder="世界观简介（可选）" />
            <div class="card-ops"><button class="btn primary" data-action="create-rp">创建并激活</button></div>
          </div>`
            : ''
        }
      </div>`
        : '';

    const items = filterItems();
    const cards = items.length
      ? items
          .map(
            (m) => `
        <div class="card">
          <div class="card-top">
            <div class="card-title">${esc(m.title)}</div>
            <div class="actions">
              ${m.pinned ? '<span class="badge pin">置顶</span>' : ''}
              ${m.kind === 'mistake' ? `<span class="badge ${esc(m.severity)}">${esc(m.severity)}</span>` : ''}
            </div>
          </div>
          <div class="meta-row">
            <span class="badge">${esc(m.category)}</span>
            ${(m.tags || []).map((t) => `<span>#${esc(t)}</span>`).join('')}
            <span>唤醒 ${Number(m.hit_count || 0)} 次</span>
          </div>
          ${m.error_signature ? `<div class="sig">指纹: ${esc(m.error_signature)}</div>` : ''}
          <div class="card-body">${esc(m.content)}</div>
          <div class="card-ops">
            <button class="btn" data-action="pin" data-id="${esc(m.id)}">${m.pinned ? '取消置顶' : '置顶'}</button>
            <button class="btn" data-action="edit" data-id="${esc(m.id)}">编辑</button>
            <button class="btn danger" data-action="delete" data-id="${esc(m.id)}">归档</button>
          </div>
        </div>`
          )
          .join('')
      : `<div class="empty">${state.loading ? '正在加载记忆...' : '当前视图暂无记忆。'}</div>`;
    return rpBar + cards;
  }

  function renderBodyOnly() {
    const bodyEl = document.getElementById('mem-body');
    if (!bodyEl) return;
    bodyEl.innerHTML = buildBodyHtml();
    bindBodyEvents(bodyEl);
  }

  function renderShell() {
    const root = document.getElementById('app');
    if (!root) return;
    const s = state.stats || {};
    root.innerHTML = `
      <div class="header">
        <div class="title">记忆库 <span class="badge">${Number(s.total || 0)}</span></div>
        <div class="actions">
          <button class="btn" data-action="suggest-agents">AGENTS 建议</button>
          <button class="btn primary" data-action="new-mem">+ 新建</button>
        </div>
      </div>
      <div class="tabs">
        <button class="tab ${state.tab === 'long_term' ? 'active' : ''}" data-tab="long_term">长期 (${Number(s.long_term || 0)})</button>
        <button class="tab ${state.tab === 'mistake' ? 'active' : ''}" data-tab="mistake">犯错 (${Number(s.mistake || 0)})</button>
        <button class="tab ${state.tab === 'rp' ? 'active' : ''}" data-tab="rp">RP (${Number(s.rp || 0)})</button>
        <button class="tab ${state.tab === 'settings' ? 'active' : ''}" data-tab="settings">设置${s.candidate ? ` (${s.candidate})` : ''}</button>
      </div>
      ${
        state.tab !== 'settings' && !state.editing && !state.agentsDraft
          ? `
      <div class="toolbar">
        <input class="search" id="mem-search" value="${esc(state.query)}" placeholder="搜索标题、正文、标签或报错指纹..." />
        <select id="mem-qfilter">
          <option value="all" ${state.quickFilter === 'all' ? 'selected' : ''}>全部</option>
          <option value="pinned" ${state.quickFilter === 'pinned' ? 'selected' : ''}>仅置顶</option>
          <option value="high" ${state.quickFilter === 'high' ? 'selected' : ''}>仅高危</option>
        </select>
        <button class="btn" data-action="refresh">刷新</button>
      </div>`
          : ''
      }
      <div class="body" id="mem-body">${buildBodyHtml()}</div>
      <div class="toast" ${state.toast ? '' : 'hidden'}>${esc(state.toast)}</div>
    `;

    const searchEl = document.getElementById('mem-search');
    if (searchEl) {
      searchEl.addEventListener('input', (e) => {
        state.query = e.target.value;
        renderBodyOnly();
      });
    }
    const qfEl = document.getElementById('mem-qfilter');
    if (qfEl) {
      qfEl.addEventListener('change', (e) => {
        state.quickFilter = e.target.value;
        renderBodyOnly();
      });
    }
    root.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.tab = btn.getAttribute('data-tab');
        state.editing = null;
        state.creatingRp = false;
        state.agentsDraft = '';
        renderShell();
      });
    });
    const bodyEl = document.getElementById('mem-body');
    root.querySelectorAll('[data-action]').forEach((btn) => {
      if (bodyEl && bodyEl.contains(btn)) return;
      btn.addEventListener('click', () => void onAction(btn.getAttribute('data-action'), btn.getAttribute('data-id')));
    });
    bindBodyEvents(bodyEl);
  }

  function bindBodyEvents(scope) {
    if (!scope) return;
    const kindSelect = scope.querySelector('#f-kind');
    if (kindSelect) {
      kindSelect.addEventListener('change', () => {
        const profile = scope.querySelector('#f-rp');
        profile.value = kindSelect.value === 'rp' ? state.editing.rp_profile || state.activeRpProfile : '';
      });
    }
    const rpSel = scope.querySelector('#rp-select');
    if (rpSel) {
      rpSel.addEventListener('change', async (e) => {
        const val = e.target.value;
        const res = await rpc('rp_profile', { rp_action: val ? 'activate' : 'deactivate', profile_id: val });
        if (res && res.ok) {
          showToast(val ? `已激活 RP 档案: ${val}` : '已关闭 RP 注入');
          await refreshState();
        }
      });
    }
    scope.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => void onAction(btn.getAttribute('data-action'), btn.getAttribute('data-id')));
    });
  }

  async function onAction(act, id) {
    if (act === 'refresh') return refreshState();
    if (act === 'new-mem') {
      state.agentsDraft = '';
      state.editing = {
        kind: state.tab === 'mistake' || state.tab === 'rp' ? state.tab : 'long_term',
        category: state.tab === 'mistake' ? 'bug' : state.tab === 'rp' ? 'event' : 'workflow',
        severity: 'medium',
        rp_profile: state.tab === 'rp' ? state.activeRpProfile : '',
        tags: [],
        pinned: false,
      };
      return renderShell();
    }
    if (act === 'cancel-edit') {
      state.editing = null;
      return renderShell();
    }
    if (act === 'edit') {
      const m = state.items.find((x) => x.id === id);
      if (m) {
        state.editing = { ...m };
        renderShell();
      }
      return;
    }
    if (act === 'save-edit') {
      const kind = document.getElementById('f-kind').value;
      const payload = {
        id: state.editing && state.editing.id,
        kind,
        category: document.getElementById('f-category').value.trim(),
        title: document.getElementById('f-title').value.trim(),
        severity: document.getElementById('f-severity').value,
        rp_profile: kind === 'rp' ? document.getElementById('f-rp').value.trim() : '',
        error_signature: document.getElementById('f-sig').value.trim(),
        tags: parseTags(document.getElementById('f-tags').value),
        content: document.getElementById('f-content').value.trim(),
        pinned: document.getElementById('f-pinned').checked,
      };
      const res = await rpc(payload.id ? 'update' : 'add', payload);
      if (res && res.ok) {
        state.editing = null;
        showToast('记忆已保存');
        await refreshState();
      }
      return;
    }
    if (act === 'pin') {
      const m = state.items.find((x) => x.id === id);
      if (m) {
        const res = await rpc('update', { id, pinned: !m.pinned });
        if (res) await refreshState();
      }
      return;
    }
    if (act === 'approve') {
      const res = await rpc('update', { id, status: 'active' });
      if (!res) return;
      showToast('已转正为正式记忆');
      await refreshState();
      return;
    }
    if (act === 'delete') {
      const res = await rpc('delete', { id, hard_delete: false });
      if (!res) return;
      showToast('已归档');
      await refreshState();
      return;
    }
    if (act === 'suggest-agents') {
      const res = await rpc('suggest_agents', {});
      if (res && res.ok) {
        state.editing = null;
        state.agentsDraft = res.draft_markdown || '';
        renderShell();
      }
      return;
    }
    if (act === 'copy-draft') {
      try {
        await navigator.clipboard.writeText(state.agentsDraft);
        showToast('已复制草稿');
      } catch {
        showToast('请手动复制');
      }
      return;
    }
    if (act === 'close-draft') {
      state.agentsDraft = '';
      return renderShell();
    }
    if (act === 'toggle-new-rp') {
      state.creatingRp = !state.creatingRp;
      return renderBodyOnly();
    }
    if (act === 'create-rp') {
      const name = (document.getElementById('rp-new-name')?.value || '').trim();
      const description = (document.getElementById('rp-new-desc')?.value || '').trim();
      if (!name) return showToast('请输入档案名');
      const res = await rpc('rp_profile', { rp_action: 'create', name, description });
      if (res && res.ok) {
        state.creatingRp = false;
        showToast(`已创建并激活: ${name}`);
        await refreshState();
      }
      return;
    }
    if (act === 'rebuild-index') {
      const res = await rpc('rebuild_index', {});
      if (res && res.ok) {
        showToast('索引已重建');
        await refreshState();
      }
      return;
    }
    if (act === 'save-cfg') {
      const nextCfg = {
        ...(state.config || {}),
        recall: {
          ...((state.config && state.config.recall) || {}),
          enabled: document.getElementById('cfg-recall-enabled').checked,
          topK: Number(document.getElementById('cfg-topk').value) || 3,
          cooldownTurns: Number(document.getElementById('cfg-cooldown').value || 6),
        },
        embedding: {
          ...((state.config && state.config.embedding) || {}),
          enabled: document.getElementById('cfg-emb-enabled').checked,
          endpoint: document.getElementById('cfg-emb-endpoint').value.trim(),
          model: document.getElementById('cfg-emb-model').value.trim(),
          apiKey: document.getElementById('cfg-emb-key').value.trim(),
        },
      };
      const res = await rpc('save_config', { config: nextCfg });
      if (res && res.ok) {
        state.config = res.config;
        showToast('设置已保存');
      }
    }
  }

  function isPaneHidden() {
    return document.hidden || window.innerWidth === 0 || window.innerHeight === 0;
  }

  let wasPaneHidden = isPaneHidden();
  let lastRefreshAt = 0;
  let refreshInFlight = false;

  function stateSignature(items, stats, rpProfiles, activeRp) {
    return JSON.stringify([
      stats || {},
      activeRp || '',
      (rpProfiles || []).length,
      (items || []).map((m) => [m.id, m.updated_at, m.hit_count, m.pinned, m.status]),
    ]);
  }

  async function refreshState(opts = {}) {
    const silent = Boolean(opts && opts.silent);
    if (refreshInFlight) return;
    if (silent && (state.editing || state.creatingRp || state.agentsDraft)) return;
    refreshInFlight = true;
    lastRefreshAt = Date.now();
    if (!silent) {
      state.loading = true;
      renderBodyOnly();
    }
    const prevSig = stateSignature(state.items, state.stats, state.rpProfiles, state.activeRpProfile);
    let changed = !silent;
    try {
      const res = await rpc('get_state', { limit: 300 }, silent);
      if (res && res.ok) {
        const nextItems = res.items || [];
        const nextStats = res.stats || state.stats;
        const nextRpProfiles = (res.rp && res.rp.profiles) || [];
        const nextActiveRp = (res.rp && res.rp.activeRpProfile) || '';
        const nextSig = stateSignature(nextItems, nextStats, nextRpProfiles, nextActiveRp);
        state.items = nextItems;
        state.stats = nextStats;
        state.config = res.config || state.config;
        state.rpProfiles = nextRpProfiles;
        state.activeRpProfile = nextActiveRp;
        if (nextSig !== prevSig) changed = true;
        try {
          sessionStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
            items: state.items.slice(0, 120),
            stats: state.stats,
            rpProfiles: state.rpProfiles,
            activeRpProfile: state.activeRpProfile,
          }));
        } catch {}
      }
    } catch (err) {
      if (!silent) showToast(String(err?.message || err));
    } finally {
      refreshInFlight = false;
      state.loading = false;
      if (changed) renderShell();
    }
  }

  function triggerAutoRefresh(minGapMs = 1500) {
    if (isPaneHidden()) {
      wasPaneHidden = true;
      return;
    }
    const activeTag = document.activeElement && document.activeElement.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
    if (Date.now() - lastRefreshAt < minGapMs) return;
    void refreshState({ silent: true });
  }

  function wakeIfVisible() {
    if (isPaneHidden()) {
      wasPaneHidden = true;
      return;
    }
    const woke = wasPaneHidden;
    wasPaneHidden = false;
    if (woke) triggerAutoRefresh(600);
  }

  // 秒开快照
  try {
    const snap = JSON.parse(sessionStorage.getItem(SNAPSHOT_KEY) || 'null');
    if (snap && Array.isArray(snap.items)) {
      state.items = snap.items;
      state.stats = snap.stats || state.stats;
      state.rpProfiles = snap.rpProfiles || [];
      state.activeRpProfile = snap.activeRpProfile || '';
    }
  } catch {}

  renderShell();
  void refreshState();

  document.addEventListener('visibilitychange', wakeIfVisible);
  window.addEventListener('resize', wakeIfVisible);
  window.addEventListener('focus', () => triggerAutoRefresh(1500));
  setInterval(() => {
    if (isPaneHidden()) {
      wasPaneHidden = true;
      return;
    }
    if (wasPaneHidden) {
      wasPaneHidden = false;
      triggerAutoRefresh(600);
      return;
    }
    triggerAutoRefresh(12000);
  }, 4000);
})();
