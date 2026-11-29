/**
 * Antigravity 长期与犯错记忆库 (antigravity-memory) 侧边栏运行时
 * - 接入左侧栏统一插件 Dock（`记忆库` / 快捷键 `Alt+M`），Shadow DOM 样式隔离
 * - 通过 pluginLoader.js 本地 Loopback Bridge (`window.__AGY_MEMORY_BRIDGE__`) 直接调用 memory_core.py
 * - 四视图管理：长期记忆（含 AGENTS.md 建议草稿）/ 犯错记忆 / RP 剧情档案 / 待确认与设置
 */
(function () {
  'use strict';

  const hasWindow = typeof window !== 'undefined';
  const hasDocument = typeof document !== 'undefined';
  const bridgeInfo = hasWindow && window.__AGY_MEMORY_BRIDGE__ ? window.__AGY_MEMORY_BRIDGE__ : null;
  if (hasWindow) {
    try {
      delete window.__AGY_PLUGIN_META__;
    } catch (_) {}
  }

  const HOST_ID = 'agy-memory-host';
  const SNAPSHOT_KEY = 'agy_memory_snapshot_v1';

  // ==================== 纯函数工具（供 UI 与 Node 单元测试复用） ====================

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTagsInput(tags) {
    if (Array.isArray(tags)) return tags.join(', ');
    return String(tags || '');
  }

  function parseTagsInput(raw) {
    return String(raw || '')
      .split(/[,，\s]+/)
      .map((s) => s.trim().replace(/^#+/, ''))
      .filter((s, idx, arr) => s && arr.indexOf(s) === idx);
  }

  function filterMemories(items, opts) {
    const list = Array.isArray(items) ? items : [];
    const tab = (opts && opts.tab) || 'long_term';
    const query = String((opts && opts.query) || '').trim().toLowerCase();
    const category = String((opts && opts.category) || 'all').toLowerCase();
    const rpProfile = String((opts && opts.rpProfile) || '');
    const quickFilter = String((opts && opts.quickFilter) || 'all');

    return list.filter((m) => {
      if (!m) return false;
      if (tab === 'candidate') {
        if (m.status !== 'candidate') return false;
      } else if (tab === 'long_term' || tab === 'mistake' || tab === 'rp') {
        if (m.kind !== tab) return false;
        if (m.status === 'archived') return false;
        if (tab === 'rp' && rpProfile && m.rp_profile !== rpProfile) return false;
      }
      if (quickFilter === 'pinned' && !m.pinned) return false;
      if (quickFilter === 'high' && m.severity !== 'high') return false;
      if (category && category !== 'all' && String(m.category || '').toLowerCase() !== category) {
        return false;
      }
      if (query) {
        const hay = [
          m.title,
          m.content,
          m.error_signature,
          m.category,
          (m.tags || []).join(' '),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }

  function buildQuickExportStats(stats) {
    const s = stats || {};
    return {
      total: Number(s.total || 0),
      longTerm: Number(s.long_term || 0),
      mistake: Number(s.mistake || 0),
      rp: Number(s.rp || 0),
      candidate: Number(s.candidate || 0),
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      escapeHtml,
      formatTagsInput,
      parseTagsInput,
      filterMemories,
      buildQuickExportStats,
    };
  }

  if (!hasWindow || !hasDocument) {
    return;
  }

  // ==================== Bridge 调用封装 ====================

  async function callMemoryRpc(action, args) {
    if (!bridgeInfo || !bridgeInfo.url || !bridgeInfo.token) {
      return { ok: false, error: '未检测到本地 Memory Bridge（请先通过 manage_plugins.py install 接入宿主基座）' };
    }
    const resp = await fetch(`${bridgeInfo.url}/memory/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Agy-Memory-Token': bridgeInfo.token,
      },
      body: JSON.stringify({ action, args: args || {} }),
    });
    const data = await resp.json().catch(() => ({ ok: false, error: '响应解析失败' }));
    return data;
  }

  async function notifyBridgeIdle() {
    if (!bridgeInfo || !bridgeInfo.url || !bridgeInfo.token) return;
    try {
      await fetch(`${bridgeInfo.url}/memory/idle`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Agy-Memory-Token': bridgeInfo.token,
        },
        body: '{}',
      });
    } catch (_) {}
  }

  function loadSnapshot() {
    try {
      const raw = window.sessionStorage && window.sessionStorage.getItem(SNAPSHOT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function saveSnapshot(data) {
    try {
      if (!window.sessionStorage) return;
      window.sessionStorage.setItem(
        SNAPSHOT_KEY,
        JSON.stringify({
          items: (data.items || []).slice(0, 120),
          stats: data.stats || {},
          rpProfiles: data.rpProfiles || [],
          activeRpProfile: data.activeRpProfile || '',
        })
      );
    } catch (_) {}
  }

  // ==================== UI 状态与渲染 ====================

  const state = {
    open: false,
    tab: 'long_term', // long_term | mistake | rp | settings
    query: '',
    category: 'all',
    quickFilter: 'all', // all | pinned | high
    items: [],
    stats: { total: 0, long_term: 0, mistake: 0, rp: 0, candidate: 0 },
    config: null,
    rpProfiles: [],
    activeRpProfile: '',
    selectedId: '',
    editing: null, // null 或表单对象
    creatingRp: false,
    agentsDraft: '',
    toast: '',
    toastTimer: null,
    loading: false,
  };

  let hostEl = null;
  let shadow = null;

  function detectDark() {
    try {
      const bg = window.getComputedStyle(document.body).backgroundColor;
      const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
      if (m) {
        return (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255 < 0.5;
      }
    } catch (_) {}
    return true;
  }

  function showToast(msg) {
    state.toast = String(msg || '');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    render();
    state.toastTimer = setTimeout(() => {
      state.toast = '';
      render();
    }, 2400);
  }

  async function refreshState() {
    state.loading = true;
    render();
    try {
      const res = await callMemoryRpc('get_state', { limit: 300 });
      if (res && res.ok) {
        state.items = Array.isArray(res.items) ? res.items : [];
        state.stats = res.stats || state.stats;
        state.config = res.config || state.config;
        state.rpProfiles = (res.rp && Array.isArray(res.rp.profiles)) ? res.rp.profiles : [];
        state.activeRpProfile = (res.rp && res.rp.activeRpProfile) || '';
        saveSnapshot(state);
      } else if (res && res.error) {
        showToast(res.error);
      }
    } catch (err) {
      showToast(String(err && err.message ? err.message : err));
    } finally {
      state.loading = false;
      render();
    }
  }

  function togglePanel(forceOpen) {
    const next = typeof forceOpen === 'boolean' ? forceOpen : !state.open;
    state.open = next;
    ensureHost();
    if (next && state.items.length === 0) {
      // 快速启动：先 0ms 渲染会话快照，后台静默同步最新数据
      const snap = loadSnapshot();
      if (snap && Array.isArray(snap.items)) {
        state.items = snap.items;
        state.stats = snap.stats || state.stats;
        state.rpProfiles = snap.rpProfiles || [];
        state.activeRpProfile = snap.activeRpProfile || '';
      }
    }
    render();
    if (window.__AGY_SIDEBAR_DOCK__ && typeof window.__AGY_SIDEBAR_DOCK__.refresh === 'function') {
      window.__AGY_SIDEBAR_DOCK__.refresh();
    }
    if (next) {
      void refreshState();
    } else {
      // 关闭面板后通知 Bridge 缩短休眠倒计时，更快进入 0 进程待机低功耗状态
      void notifyBridgeIdle();
    }
  }

  function ensureHost() {
    if (hostEl && shadow) return;
    hostEl = document.getElementById(HOST_ID);
    if (!hostEl) {
      hostEl = document.createElement('div');
      hostEl.id = HOST_ID;
      hostEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
      document.body.appendChild(hostEl);
    }
    shadow = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });
  }

  function getStyles(isDark) {
    const bg = isDark ? '#181a1f' : '#ffffff';
    const bgSub = isDark ? '#20232a' : '#f5f6f8';
    const fg = isDark ? '#e6e8ec' : '#1f2328';
    const muted = isDark ? '#9aa2b1' : '#57606a';
    const border = isDark ? 'rgba(255,255,255,0.1)' : 'rgba(31,35,40,0.12)';
    const accent = '#6366f1';
    const danger = '#ef4444';
    const warn = '#f59e0b';
    return `
      :host { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; }
      * { box-sizing: border-box; }
      .panel {
        position: fixed; top: 38px; right: 12px; bottom: 12px; width: 440px; max-width: calc(100vw - 24px);
        background: ${bg}; color: ${fg}; border: 1px solid ${border}; border-radius: 12px;
        box-shadow: 0 18px 48px rgba(0,0,0,0.35); display: flex; flex-direction: column;
        pointer-events: auto; overflow: hidden;
      }
      .header { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; border-bottom: 1px solid ${border}; background: ${bgSub}; }
      .title { font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 6px; }
      .actions { display: flex; gap: 6px; align-items: center; }
      .btn {
        border: 1px solid ${border}; background: transparent; color: ${fg}; border-radius: 6px;
        padding: 4px 9px; font-size: 12px; cursor: pointer;
      }
      .btn:hover { background: ${isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.05)'}; }
      .btn.primary { background: ${accent}; border-color: ${accent}; color: #fff; }
      .btn.danger { color: ${danger}; border-color: rgba(239,68,68,0.35); }
      .tabs { display: flex; border-bottom: 1px solid ${border}; background: ${bgSub}; padding: 0 8px; gap: 2px; }
      .tab {
        flex: 1; text-align: center; padding: 8px 4px; font-size: 12px; color: ${muted};
        background: transparent; border: none; border-bottom: 2px solid transparent; cursor: pointer;
      }
      .tab.active { color: ${fg}; border-bottom-color: ${accent}; font-weight: 600; }
      .toolbar { display: flex; gap: 6px; padding: 8px 12px; border-bottom: 1px solid ${border}; align-items: center; }
      input, select, textarea {
        background: ${bgSub}; color: ${fg}; border: 1px solid ${border}; border-radius: 6px;
        padding: 6px 8px; font-size: 12px; font-family: inherit;
      }
      input:focus, select:focus, textarea:focus { outline: none; border-color: ${accent}; }
      .search { flex: 1; }
      .body { flex: 1; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
      .card {
        border: 1px solid ${border}; border-radius: 8px; padding: 10px; background: ${bgSub};
        display: flex; flex-direction: column; gap: 6px;
      }
      .card-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
      .card-title { font-size: 13px; font-weight: 600; line-height: 1.35; }
      .meta-row { display: flex; flex-wrap: wrap; gap: 5px; font-size: 11px; color: ${muted}; align-items: center; }
      .badge { padding: 1px 6px; border-radius: 999px; border: 1px solid ${border}; font-size: 10px; }
      .badge.high { color: ${danger}; border-color: rgba(239,68,68,0.45); }
      .badge.medium { color: ${warn}; border-color: rgba(245,158,11,0.45); }
      .badge.pin { color: ${accent}; border-color: rgba(99,102,241,0.5); }
      .card-body { font-size: 12px; color: ${fg}; opacity: 0.9; white-space: pre-wrap; line-height: 1.45; max-height: 96px; overflow: hidden; }
      .sig { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: ${warn}; background: rgba(245,158,11,0.08); padding: 3px 6px; border-radius: 4px; }
      .card-ops { display: flex; gap: 6px; justify-content: flex-end; margin-top: 2px; }
      .empty { text-align: center; color: ${muted}; font-size: 12px; padding: 28px 12px; }
      .form { display: flex; flex-direction: column; gap: 8px; }
      .form label { font-size: 11px; color: ${muted}; display: flex; flex-direction: column; gap: 4px; }
      .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      .draft-box { width: 100%; min-height: 220px; font-family: ui-monospace, Consolas, monospace; font-size: 11px; }
      .toast {
        position: absolute; bottom: 14px; left: 50%; transform: translateX(-50%);
        background: rgba(17,24,39,0.92); color: #fff; font-size: 12px; padding: 6px 12px;
        border-radius: 999px; box-shadow: 0 4px 12px rgba(0,0,0,0.25);
      }
    `;
  }

  function renderEditor() {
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
              <option value="long_term" ${e.kind === 'long_term' ? 'selected' : ''}>长期习惯 (long_term)</option>
              <option value="mistake" ${e.kind === 'mistake' ? 'selected' : ''}>犯错避坑 (mistake)</option>
              <option value="rp" ${e.kind === 'rp' ? 'selected' : ''}>RP 剧情 (rp)</option>
            </select>
          </label>
          <label>子分类
            <input id="f-category" value="${escapeHtml(e.category || 'workflow')}" placeholder="workflow / architecture / bug / event" />
          </label>
        </div>
        <label>标题
          <input id="f-title" value="${escapeHtml(e.title || '')}" placeholder="简明扼要的标题" />
        </label>
        <div class="row2">
          <label>严重度（犯错记忆）
            <select id="f-severity">
              <option value="low" ${e.severity === 'low' ? 'selected' : ''}>低 (low)</option>
              <option value="medium" ${e.severity === 'medium' ? 'selected' : ''}>中 (medium)</option>
              <option value="high" ${e.severity === 'high' ? 'selected' : ''}>高 (high)</option>
            </select>
          </label>
          <label>RP 档案 ID（仅 RP）
            <input id="f-rp" value="${escapeHtml(e.rp_profile || state.activeRpProfile || '')}" placeholder="如 cyberpunk-2099" />
          </label>
        </div>
        <label>报错指纹 / 特征词（仅犯错记忆）
          <input id="f-sig" value="${escapeHtml(e.error_signature || '')}" placeholder="如 EPERM mkdir / KeyError / 403 Forbidden" />
        </label>
        <label>标签（逗号或空格分隔）
          <input id="f-tags" value="${escapeHtml(formatTagsInput(e.tags))}" placeholder="gate, workflow, windows" />
        </label>
        <label>正文内容
          <textarea id="f-content" rows="7" placeholder="记录习惯细则、踩坑根因与正确方案、或 RP 事件详情...">${escapeHtml(e.content || '')}</textarea>
        </label>
        <label style="flex-direction:row;align-items:center;gap:6px;">
          <input type="checkbox" id="f-pinned" ${e.pinned ? 'checked' : ''} /> 置顶（在每次 SessionStart 自动加载摘要）
        </label>
        <div class="card-ops">
          <button class="btn primary" data-action="save-edit">保存记忆</button>
        </div>
      </div>
    `;
  }

  function renderSettingsTab() {
    const cfg = state.config || { recall: {}, embedding: {} };
    const rc = cfg.recall || {};
    const emb = cfg.embedding || {};
    const candidates = filterMemories(state.items, { tab: 'candidate' });
    return `
      <div class="card">
        <div class="card-title">待确认候选记忆 (${candidates.length})</div>
        ${
          candidates.length === 0
            ? '<div class="meta-row">暂无待确认的候选记忆</div>'
            : candidates
                .map(
                  (m) => `
              <div style="border-top:1px solid rgba(128,128,128,0.18);padding-top:6px;">
                <div class="card-title">${escapeHtml(m.title)}</div>
                <div class="card-body">${escapeHtml(m.content)}</div>
                <div class="card-ops">
                  <button class="btn primary" data-action="approve" data-id="${escapeHtml(m.id)}">转正启用</button>
                  <button class="btn danger" data-action="delete" data-id="${escapeHtml(m.id)}">忽略归档</button>
                </div>
              </div>
            `
                )
                .join('')
        }
      </div>
      <div class="card form">
        <div class="card-title">自动唤醒设置 (Hooks)</div>
        <label style="flex-direction:row;align-items:center;gap:6px;">
          <input type="checkbox" id="cfg-recall-enabled" ${rc.enabled !== false ? 'checked' : ''} /> 启用 SessionStart & PreInvocation 自动关联唤醒
        </label>
        <div class="row2">
          <label>每次最多唤醒条数 (Top-K)
            <input id="cfg-topk" type="number" min="1" max="8" value="${Number(rc.topK || 3)}" />
          </label>
          <label>同会话冷却轮数
            <input id="cfg-cooldown" type="number" min="0" max="30" value="${Number(rc.cooldownTurns || 6)}" />
          </label>
        </div>
        <div class="card-title" style="margin-top:6px;">可选 Embedding API（未来云端/Ollama 扩展）</div>
        <label style="flex-direction:row;align-items:center;gap:6px;">
          <input type="checkbox" id="cfg-emb-enabled" ${emb.enabled ? 'checked' : ''} /> 启用向量混合检索（失败自动降级本地 FTS5）
        </label>
        <label>Endpoint URL
          <input id="cfg-emb-endpoint" value="${escapeHtml(emb.endpoint || '')}" placeholder="如 http://127.0.0.1:11434/v1/embeddings" />
        </label>
        <div class="row2">
          <label>Model
            <input id="cfg-emb-model" value="${escapeHtml(emb.model || '')}" placeholder="nomic-embed-text" />
          </label>
          <label>API Key（可选）
            <input id="cfg-emb-key" type="password" value="${escapeHtml(emb.apiKey || '')}" placeholder="sk-..." />
          </label>
        </div>
        <div class="card-ops">
          <button class="btn" data-action="rebuild-index">强制重建索引</button>
          <button class="btn primary" data-action="save-cfg">保存设置</button>
        </div>
      </div>
    `;
  }

  function buildBodyHtml() {
    const filtered = filterMemories(state.items, {
      tab: state.tab,
      query: state.query,
      category: state.category,
      rpProfile: state.tab === 'rp' ? state.activeRpProfile : '',
      quickFilter: state.quickFilter,
    });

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
          <textarea class="draft-box" readonly>${escapeHtml(state.agentsDraft)}</textarea>
        </div>
      `;
    }
    if (state.editing) {
      return renderEditor();
    }
    if (state.tab === 'settings') {
      return renderSettingsTab();
    }

    const rpBar =
      state.tab === 'rp'
        ? `
      <div class="card" style="padding:8px;">
        <div class="row2" style="align-items:center;">
          <select id="rp-select">
            <option value="" ${!state.activeRpProfile ? 'selected' : ''}>关闭 RP 注入（日常开发）</option>
            ${state.rpProfiles
              .map(
                (p) =>
                  `<option value="${escapeHtml(p.id)}" ${p.id === state.activeRpProfile ? 'selected' : ''}>${escapeHtml(
                    p.name
                  )} (${p.memory_count})</option>`
              )
              .join('')}
          </select>
          <button class="btn" data-action="toggle-new-rp">${state.creatingRp ? '取消新建' : '+ 新建 RP 档案'}</button>
        </div>
        ${
          state.creatingRp
            ? `
          <div class="form" style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(128,128,128,0.2);">
            <input id="rp-new-name" placeholder="档案名称（如：赛博朋克2099）" />
            <input id="rp-new-desc" placeholder="世界观简介（可选）" />
            <div class="card-ops">
              <button class="btn primary" data-action="create-rp">创建并激活</button>
            </div>
          </div>`
            : ''
        }
      </div>
    `
        : '';

    const cards = filtered.length
      ? filtered
          .map(
            (m) => `
        <div class="card">
          <div class="card-top">
            <div class="card-title">${escapeHtml(m.title)}</div>
            <div class="actions">
              ${m.pinned ? '<span class="badge pin">置顶</span>' : ''}
              ${m.kind === 'mistake' ? `<span class="badge ${escapeHtml(m.severity)}">${escapeHtml(m.severity)}</span>` : ''}
            </div>
          </div>
          <div class="meta-row">
            <span class="badge">${escapeHtml(m.category)}</span>
            ${(m.tags || []).map((t) => `<span>#${escapeHtml(t)}</span>`).join('')}
            <span>唤醒 ${Number(m.hit_count || 0)} 次</span>
          </div>
          ${m.error_signature ? `<div class="sig">指纹: ${escapeHtml(m.error_signature)}</div>` : ''}
          <div class="card-body">${escapeHtml(m.content)}</div>
          <div class="card-ops">
            <button class="btn" data-action="pin" data-id="${escapeHtml(m.id)}">${m.pinned ? '取消置顶' : '置顶'}</button>
            <button class="btn" data-action="edit" data-id="${escapeHtml(m.id)}">编辑</button>
            <button class="btn danger" data-action="delete" data-id="${escapeHtml(m.id)}">归档</button>
          </div>
        </div>
      `
          )
          .join('')
      : `<div class="empty">${state.loading ? '正在加载记忆...' : '当前视图暂无记忆，点击右上角「+ 新建」或直接在对话中让 Agent 沉淀。'}</div>`;
    return rpBar + cards;
  }

  function renderBodyOnly() {
    if (!shadow) return;
    const bodyEl = shadow.getElementById('mem-body');
    if (!bodyEl) return;
    bodyEl.innerHTML = buildBodyHtml();
    bindBodyEvents(bodyEl);
  }

  function render() {
    if (!shadow) return;
    if (!state.open) {
      shadow.innerHTML = '';
      return;
    }
    const isDark = detectDark();
    const s = buildQuickExportStats(state.stats);
    const bodyHtml = buildBodyHtml();

    shadow.innerHTML = `
      <style>${getStyles(isDark)}</style>
      <div class="panel">
        <div class="header">
          <div class="title">记忆库 <span class="badge">${s.total}</span></div>
          <div class="actions">
            <button class="btn" data-action="suggest-agents" title="生成 AGENTS.md 改进建议草稿">AGENTS 建议</button>
            <button class="btn primary" data-action="new-mem">+ 新建</button>
            <button class="btn" data-action="close">✕</button>
          </div>
        </div>
        <div class="tabs">
          <button class="tab ${state.tab === 'long_term' ? 'active' : ''}" data-tab="long_term">长期 (${s.longTerm})</button>
          <button class="tab ${state.tab === 'mistake' ? 'active' : ''}" data-tab="mistake">犯错 (${s.mistake})</button>
          <button class="tab ${state.tab === 'rp' ? 'active' : ''}" data-tab="rp">RP (${s.rp})</button>
          <button class="tab ${state.tab === 'settings' ? 'active' : ''}" data-tab="settings">待确认/设置${s.candidate ? ` (${s.candidate})` : ''}</button>
        </div>
        ${
          state.tab !== 'settings' && !state.editing && !state.agentsDraft
            ? `
        <div class="toolbar">
          <input class="search" id="mem-search" value="${escapeHtml(state.query)}" placeholder="搜索标题、正文、标签或报错指纹..." />
          <select id="mem-qfilter" title="快捷筛选">
            <option value="all" ${state.quickFilter === 'all' ? 'selected' : ''}>全部</option>
            <option value="pinned" ${state.quickFilter === 'pinned' ? 'selected' : ''}>仅置顶</option>
            <option value="high" ${state.quickFilter === 'high' ? 'selected' : ''}>仅高危</option>
          </select>
          <button class="btn" data-action="refresh">刷新</button>
        </div>`
            : ''
        }
        <div class="body" id="mem-body">${bodyHtml}</div>
        ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ''}
      </div>
    `;

    bindEvents();
  }

  async function handleActionClick(act, id) {
    if (act === 'close') return togglePanel(false);
    if (act === 'refresh') return refreshState();
    if (act === 'new-mem') {
      state.agentsDraft = '';
      state.creatingRp = false;
      state.editing = {
        kind: state.tab === 'mistake' || state.tab === 'rp' ? state.tab : 'long_term',
        category: state.tab === 'mistake' ? 'bug' : state.tab === 'rp' ? 'event' : 'workflow',
        severity: 'medium',
        rp_profile: state.activeRpProfile,
        tags: [],
        pinned: false,
      };
      return render();
    }
    if (act === 'cancel-edit') {
      state.editing = null;
      return render();
    }
    if (act === 'edit') {
      const found = state.items.find((x) => x.id === id);
      if (found) {
        state.editing = { ...found };
        render();
      }
      return;
    }
    if (act === 'save-edit') {
      const payload = {
        id: state.editing && state.editing.id,
        kind: shadow.getElementById('f-kind').value,
        category: shadow.getElementById('f-category').value.trim(),
        title: shadow.getElementById('f-title').value.trim(),
        severity: shadow.getElementById('f-severity').value,
        rp_profile: shadow.getElementById('f-rp').value.trim(),
        error_signature: shadow.getElementById('f-sig').value.trim(),
        tags: parseTagsInput(shadow.getElementById('f-tags').value),
        content: shadow.getElementById('f-content').value.trim(),
        pinned: shadow.getElementById('f-pinned').checked,
      };
      const res = await callMemoryRpc(payload.id ? 'update' : 'add', payload);
      if (res && res.ok) {
        state.editing = null;
        showToast('记忆已保存');
        await refreshState();
      } else {
        showToast((res && res.error) || '保存失败');
      }
      return;
    }
    if (act === 'pin') {
      const found = state.items.find((x) => x.id === id);
      if (found) {
        await callMemoryRpc('update', { id, pinned: !found.pinned });
        await refreshState();
      }
      return;
    }
    if (act === 'approve') {
      await callMemoryRpc('update', { id, status: 'active' });
      showToast('已转正为正式记忆');
      await refreshState();
      return;
    }
    if (act === 'delete') {
      await callMemoryRpc('delete', { id, hard_delete: false });
      showToast('已移至归档目录 (.archive)');
      await refreshState();
      return;
    }
    if (act === 'suggest-agents') {
      const res = await callMemoryRpc('suggest_agents', {});
      if (res && res.ok) {
        state.editing = null;
        state.agentsDraft = res.draft_markdown || '';
        render();
      } else {
        showToast((res && res.error) || '生成失败');
      }
      return;
    }
    if (act === 'copy-draft') {
      try {
        await navigator.clipboard.writeText(state.agentsDraft);
        showToast('已复制 AGENTS.md 改进建议草稿');
      } catch (_) {
        showToast('复制失败，请手动全选复制');
      }
      return;
    }
    if (act === 'close-draft') {
      state.agentsDraft = '';
      return render();
    }
    if (act === 'toggle-new-rp') {
      state.creatingRp = !state.creatingRp;
      return renderBodyOnly();
    }
    if (act === 'create-rp') {
      const nameEl = shadow.getElementById('rp-new-name');
      const descEl = shadow.getElementById('rp-new-desc');
      const name = nameEl ? nameEl.value.trim() : '';
      const description = descEl ? descEl.value.trim() : '';
      if (!name) {
        showToast('请先输入 RP 档案名称');
        return;
      }
      const res = await callMemoryRpc('rp_profile', { rp_action: 'create', name, description });
      if (res && res.ok) {
        state.creatingRp = false;
        showToast(`已创建并激活 RP 档案: ${name}`);
        await refreshState();
      } else {
        showToast((res && res.error) || '创建失败');
      }
      return;
    }
    if (act === 'rebuild-index') {
      const res = await callMemoryRpc('rebuild_index', {});
      if (res && res.ok) {
        showToast('已完成全量索引重建');
        await refreshState();
      } else {
        showToast((res && res.error) || '重建索引失败');
      }
      return;
    }
    if (act === 'save-cfg') {
      const nextCfg = {
        ...(state.config || {}),
        recall: {
          ...((state.config && state.config.recall) || {}),
          enabled: shadow.getElementById('cfg-recall-enabled').checked,
          topK: Number(shadow.getElementById('cfg-topk').value) || 3,
          cooldownTurns: Number(shadow.getElementById('cfg-cooldown').value) || 6,
        },
        embedding: {
          ...((state.config && state.config.embedding) || {}),
          enabled: shadow.getElementById('cfg-emb-enabled').checked,
          endpoint: shadow.getElementById('cfg-emb-endpoint').value.trim(),
          model: shadow.getElementById('cfg-emb-model').value.trim(),
          apiKey: shadow.getElementById('cfg-emb-key').value.trim(),
        },
      };
      const res = await callMemoryRpc('save_config', { config: nextCfg });
      if (res && res.ok) {
        state.config = res.config;
        showToast('设置已保存');
      } else {
        showToast((res && res.error) || '保存设置失败');
      }
    }
  }

  function bindBodyEvents(scopeEl) {
    if (!scopeEl) return;
    const rpSel = scopeEl.querySelector('#rp-select');
    if (rpSel) {
      rpSel.addEventListener('change', async (ev) => {
        const val = ev.target.value;
        const res = await callMemoryRpc('rp_profile', {
          rp_action: val ? 'activate' : 'deactivate',
          profile_id: val,
        });
        if (res && res.ok) {
          showToast(val ? `已激活 RP 档案: ${val}` : '已关闭 RP 注入');
          await refreshState();
        }
      });
    }
    scopeEl.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void handleActionClick(btn.getAttribute('data-action'), btn.getAttribute('data-id'));
      });
    });
  }

  function bindEvents() {
    if (!shadow) return;
    const searchEl = shadow.getElementById('mem-search');
    if (searchEl) {
      searchEl.addEventListener('input', (ev) => {
        state.query = ev.target.value;
        renderBodyOnly();
      });
    }
    const qfEl = shadow.getElementById('mem-qfilter');
    if (qfEl) {
      qfEl.addEventListener('change', (ev) => {
        state.quickFilter = ev.target.value;
        renderBodyOnly();
      });
    }
    shadow.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.tab = btn.getAttribute('data-tab');
        state.editing = null;
        state.creatingRp = false;
        state.agentsDraft = '';
        render();
      });
    });
    const bodyEl = shadow.getElementById('mem-body');
    shadow.querySelectorAll('[data-action]').forEach((btn) => {
      if (bodyEl && bodyEl.contains(btn)) return;
      btn.addEventListener('click', () => {
        void handleActionClick(btn.getAttribute('data-action'), btn.getAttribute('data-id'));
      });
    });
    bindBodyEvents(bodyEl);
  }

  // ==================== 注册左侧栏 Dock 入口与 Alt+M 快捷键 ====================

  function registerDock() {
    const dock =
      (typeof window.__AGY_ENSURE_SIDEBAR_DOCK__ === 'function' ? window.__AGY_ENSURE_SIDEBAR_DOCK__() : null) ||
      window.__AGY_SIDEBAR_DOCK__;
    if (dock && typeof dock.register === 'function') {
      dock.register({
        id: 'antigravity-memory',
        label: '记忆库',
        icon: 'brain',
        order: 25,
        shortcut: 'Alt+M',
        isActive: () => Boolean(state.open),
        onClick: () => togglePanel(),
      });
      return true;
    }
    return false;
  }

  if (!registerDock()) {
    let retries = 0;
    const timer = setInterval(() => {
      retries += 1;
      if (registerDock() || retries >= 10) {
        clearInterval(timer);
      }
    }, 500);
  }

  window.addEventListener('keydown', (ev) => {
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.key === 'm' || ev.key === 'M')) {
      ev.preventDefault();
      togglePanel();
    }
  });
})();
