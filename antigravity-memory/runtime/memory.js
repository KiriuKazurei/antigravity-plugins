/**
 * Antigravity 长期与犯错记忆库 (antigravity-memory) 右侧栏原生标签页运行时
 * - 1:1 复刻 antigravity-kb 右侧辅助栏原生标签页（含空右侧栏无缝 vTabBarEl 虚拟顶栏）
 * - 自动同步 Antigravity 原生主题 CSS 变量与右侧栏实测背景色（#141416 / #f7f7f8 中性色系）
 * - 支持 `+ > 插件 > 记忆库`、左侧栏 Dock、`Alt+M` 与多插件互斥协同
 * - 支持 0ms sessionStorage 秒开快照与切走/关闭后 10s 自动低功耗休眠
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
  const AUX_TAB_CONTROLS = 'button, [role="tab"], [role="button"], [draggable="true"]';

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

  // ==================== Bridge & 快照封装 ====================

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
    return resp.json().catch(() => ({ ok: false, error: '响应解析失败' }));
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

  // ==================== UI 状态与 Shadow DOM 持久节点 ====================

  const state = {
    open: false,
    tabOpen: false,
    openedInNativePane: false,
    allowFloatingFallback: false,
    lastAuxRect: null,
    tab: 'long_term', // long_term | mistake | rp | settings
    query: '',
    category: 'all',
    quickFilter: 'all', // all | pinned | high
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

  let hostEl = null;
  let shadowRootRef = null;
  let drawerEl = null;
  let vTabBarEl = null;
  let vTabPillEl = null;
  let vTabLblEl = null;
  let vTabCntEl = null;
  let vTabPlusEl = null;

  // ==================== 原生右侧栏探测（完整对齐 antigravity-kb） ====================

  function isOutsidePluginHosts(el) {
    if (!el || !el.closest) return true;
    return !el.closest(
      `#${HOST_ID}, #agy-sidebar-plugins-dock, #agy-kb-host, #agy-context-doctor-host, #agy-usage-dashboard-host, #agy-snippets-host, #agy-notifier-host`
    );
  }

  function hasLeftSidebarAnchor(container) {
    if (!container || !container.querySelectorAll) return false;
    const btns = container.querySelectorAll('button, a, [role="button"]');
    for (let i = 0; i < btns.length; i++) {
      const b = btns[i];
      if (!b || typeof b.getBoundingClientRect !== 'function') continue;
      const txt = (b.textContent || '').trim();
      const aria = (b.getAttribute && (b.getAttribute('aria-label') || '')) || '';
      if (/^(Settings|设置)$/i.test(txt || aria.trim())) {
        const r = b.getBoundingClientRect();
        if (r.left >= 0 && r.left < 240 && r.bottom > (window.innerHeight || 800) - 140) {
          return true;
        }
      }
    }
    return false;
  }

  function isPlusTabButton(b, r) {
    if (!b) return false;
    const txt = (b.textContent || '').trim();
    const aria = (b.getAttribute && (b.getAttribute('aria-label') || b.getAttribute('title') || '')) || '';
    if (
      txt === '+' ||
      /new\s*tab|add\s*tab|new\s*pane|open\s*tab|新建标签|添加标签|打开新标签/i.test(aria.trim())
    ) {
      return true;
    }
    if (!txt && r && r.width >= 16 && r.width <= 38 && r.height >= 16 && r.height <= 38) {
      if (/^(add|new|plus|新建|添加)$/i.test(aria.trim())) return true;
      const svg = b.querySelector ? b.querySelector('svg') : null;
      const svgCls = svg && svg.getAttribute ? String(svg.getAttribute('class') || '') : '';
      if (/plus/i.test(svgCls)) return true;
    }
    return false;
  }

  function isExcludedTabControl(el) {
    if (!el) return true;
    if (el.tagName === 'A') return true;
    if (
      el.getAttribute &&
      (el.getAttribute('data-agy-mem-tab') === '1' ||
        el.getAttribute('data-agy-kb-tab') === '1' ||
        el.getAttribute('data-agy-cd-tab') === '1')
    ) {
      return true;
    }
    if (
      el.closest &&
      el.closest(
        '[data-agy-mem-tab="1"], [data-agy-kb-tab="1"], [data-agy-cd-tab="1"], [role="menu"], [role="dialog"], article, p, pre, code, .prose, .markdown'
      )
    ) {
      return true;
    }
    return false;
  }

  function findChatComposer() {
    const selectors = ['textarea', 'div[contenteditable="true"]', '[role="textbox"][contenteditable="true"]'];
    let best = null;
    let bestBottom = -1;
    const innerH = window.innerHeight || 800;
    for (const sel of selectors) {
      const nodes = document.querySelectorAll(sel);
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (!isOutsidePluginHosts(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 140 || r.height < 18 || r.bottom <= innerH * 0.35) continue;
        if (r.bottom >= bestBottom) {
          bestBottom = r.bottom;
          best = el;
        }
      }
    }
    return best;
  }

  function isRightPaneRect(rect, innerW, innerH, compRect) {
    if (
      rect.width < 180 ||
      rect.height < innerH * 0.45 ||
      rect.top < -2 ||
      rect.top > innerH * 0.25 ||
      rect.right < innerW - 64 ||
      rect.left < 1 ||
      rect.left >= innerW - 100
    ) {
      return false;
    }
    if (compRect && compRect.width > 0) {
      return rect.left >= compRect.right - 24;
    }
    return rect.left >= Math.min(220, innerW * 0.2) && rect.width <= innerW * 0.82;
  }

  function findAuxPaneByComposerSplit(composer, innerW, innerH) {
    if (!composer || typeof composer.getBoundingClientRect !== 'function') return null;
    const compRect = composer.getBoundingClientRect();
    let cur = composer.parentElement;
    for (let depth = 0; cur && cur !== document.body && cur !== document.documentElement && depth < 14; depth++) {
      const children = cur.children || [];
      if (children.length >= 2) {
        for (let i = 0; i < children.length; i++) {
          const sib = children[i];
          if (!sib || sib === composer || !isOutsidePluginHosts(sib)) continue;
          if (sib.contains && sib.contains(composer)) continue;
          if (hasLeftSidebarAnchor(sib)) continue;
          if (typeof sib.getBoundingClientRect !== 'function') continue;
          const r = sib.getBoundingClientRect();
          if (isRightPaneRect(r, innerW, innerH, compRect)) {
            return sib;
          }
        }
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function locateNativeAuxTabStrip(paneEl) {
    if (!document.querySelectorAll || !paneEl) return { found: false };
    const paneRect = typeof paneEl.getBoundingClientRect === 'function' ? paneEl.getBoundingClientRect() : null;
    if (!paneRect) return { found: false };
    const minLeft = paneRect.left - 4;
    const maxRight = paneRect.right + 4;
    const minTop = paneRect.top - 4;
    const maxTop = paneRect.top + 56;

    const btns = paneEl.querySelectorAll(AUX_TAB_CONTROLS);
    let plusBtn = null;
    let tabAnchor = null;
    const dynamicCandidates = [];

    for (let i = 0; i < btns.length; i++) {
      const b = btns[i];
      if (!isOutsidePluginHosts(b) || typeof b.getBoundingClientRect !== 'function') continue;
      if (isExcludedTabControl(b)) continue;
      const r = b.getBoundingClientRect();
      if (
        r.top < minTop ||
        r.top > maxTop ||
        r.height < 12 ||
        r.height > 56 ||
        r.left < minLeft ||
        r.right > maxRight ||
        r.width <= 0
      ) {
        continue;
      }
      const txt = (b.textContent || '').trim();
      const role = (b.getAttribute && (b.getAttribute('role') || '').trim()) || '';

      if (isPlusTabButton(b, r)) {
        if (!plusBtn || r.left < plusBtn.getBoundingClientRect().left) plusBtn = b;
      } else if (
        role === 'tab' ||
        /^(审查确认|Review Changes?|Open File|终端|Terminal|浏览器|Browser|Swarm|Side Question|New Tab|新建标签页)$/i.test(txt)
      ) {
        if (!tabAnchor) tabAnchor = b;
      } else if (txt && txt.length <= 80 && r.width >= 28 && r.width <= 360) {
        dynamicCandidates.push({ el: b, rect: r });
      }
    }

    if (!tabAnchor && dynamicCandidates.length > 0) {
      dynamicCandidates.sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
      tabAnchor = dynamicCandidates[0].el;
    }

    if (!plusBtn && tabAnchor && tabAnchor.parentElement) {
      const tr = tabAnchor.getBoundingClientRect();
      let searchRoot = tabAnchor.parentElement;
      if (
        searchRoot.parentElement &&
        searchRoot.parentElement !== document.body &&
        searchRoot.parentElement !== paneEl &&
        searchRoot.parentElement.getBoundingClientRect().height <= 68
      ) {
        searchRoot = searchRoot.parentElement;
      }
      const pBtns = searchRoot.querySelectorAll('button, [role="button"]');
      for (let i = 0; i < pBtns.length; i++) {
        const pb = pBtns[i];
        if (pb === tabAnchor || isExcludedTabControl(pb)) continue;
        const pr = pb.getBoundingClientRect();
        const ptxt = (pb.textContent || '').trim();
        if (
          pr.left >= tr.right - 4 &&
          pr.right <= maxRight &&
          pr.width >= 16 &&
          pr.width <= 44 &&
          pr.height >= 16 &&
          pr.height <= 44 &&
          Math.abs(pr.top - tr.top) <= 14 &&
          (!ptxt || ptxt === '+')
        ) {
          plusBtn = pb;
          break;
        }
      }
    }

    if (!tabAnchor && plusBtn) {
      const plusRect = plusBtn.getBoundingClientRect();
      for (let row = plusBtn.parentElement; row && row !== paneEl && row.getBoundingClientRect().height <= 68; row = row.parentElement) {
        tabAnchor = Array.from(row.children).find((peer) => {
          if (isExcludedTabControl(peer)) return false;
          const rect = peer.getBoundingClientRect();
          return (
            !peer.contains(plusBtn) &&
            peer.textContent.trim() &&
            rect.width >= 28 &&
            rect.right <= plusRect.left + 4 &&
            Math.abs(rect.top - plusRect.top) <= 14
          );
        });
        if (tabAnchor) break;
      }
    }

    const refEl = tabAnchor || plusBtn;
    if (!refEl || !refEl.parentElement) return { found: false };
    let stripEl = refEl.parentElement;
    while (stripEl !== paneEl) {
      const needsClimbForSingleChild = stripEl.children && stripEl.children.length === 1;
      const needsClimbForPlus = Boolean(plusBtn && stripEl.contains && !stripEl.contains(plusBtn));
      if (
        (needsClimbForSingleChild || needsClimbForPlus) &&
        stripEl.parentElement &&
        stripEl.parentElement !== document.body &&
        stripEl.parentElement !== paneEl
      ) {
        const pr = stripEl.parentElement.getBoundingClientRect();
        if (pr && pr.height > 0 && pr.height <= 68) {
          stripEl = stripEl.parentElement;
          continue;
        }
      }
      break;
    }
    let headerEl = stripEl;
    while (
      headerEl.parentElement &&
      headerEl.parentElement !== document.body &&
      headerEl.parentElement !== paneEl
    ) {
      const pr = headerEl.parentElement.getBoundingClientRect();
      if (pr && pr.height > 0 && pr.height <= 68) {
        headerEl = headerEl.parentElement;
        continue;
      }
      break;
    }
    const rect = headerEl.getBoundingClientRect();
    if (stripEl === paneEl || rect.height <= 0 || rect.height > 68) return { found: false };
    return {
      found: true,
      stripEl,
      headerEl,
      plusBtn,
      tabAnchor,
      rect: {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        right: Math.round(rect.right),
        bottom: Math.round(rect.bottom),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  }

  function locateNativeAuxPane() {
    if (!document.querySelectorAll) return { found: false };
    const innerW = window.innerWidth || 1280;
    const innerH = window.innerHeight || 800;
    const composer = findChatComposer();
    const compRect = composer && typeof composer.getBoundingClientRect === 'function' ? composer.getBoundingClientRect() : null;
    let best = findAuxPaneByComposerSplit(composer, innerW, innerH);
    let strip = best ? locateNativeAuxTabStrip(best) : { found: false };

    let anchor = null;
    const inputs = best ? [] : document.querySelectorAll('input');
    for (let i = 0; i < inputs.length; i++) {
      const inp = inputs[i];
      if (!isOutsidePluginHosts(inp) || typeof inp.getBoundingClientRect !== 'function') continue;
      if (composer && (inp === composer || (inp.contains && inp.contains(composer)))) continue;
      const ph = (inp.getAttribute && (inp.getAttribute('placeholder') || '').trim()) || '';
      const val = typeof inp.value === 'string' ? inp.value.trim() : '';
      const isUrlInput =
        /Search or enter a URL|搜索或输入网址|Enter URL|Address|网址/i.test(ph) ||
        /^(https?:\/\/|localhost\b|127\.0\.0\.1\b|[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/|$))/i.test(val);
      if (isUrlInput) {
        const r = inp.getBoundingClientRect();
        if (r.width >= 100 && r.height >= 18 && r.right > innerW * 0.4 && r.top >= 16 && r.top <= 120) {
          anchor = inp;
          break;
        }
      }
    }

    if (!best && !anchor) {
      const navBtns = document.querySelectorAll('button, [role="button"]');
      for (let i = 0; i < navBtns.length; i++) {
        const b = navBtns[i];
        if (!isOutsidePluginHosts(b) || typeof b.getBoundingClientRect !== 'function') continue;
        const lbl = (b.getAttribute && (b.getAttribute('aria-label') || b.getAttribute('title') || '').trim()) || '';
        if (/^(Back|Forward|Reload|Refresh|后退|前进|刷新)$/i.test(lbl)) {
          const r = b.getBoundingClientRect();
          if (r.top >= 24 && r.top <= 110 && r.right > innerW * 0.35 && r.width >= 16 && r.width <= 44) {
            anchor = b;
            break;
          }
        }
      }
    }

    if (!best && !anchor) {
      const candidates = document.querySelectorAll('button, [role="button"], [role="menuitem"]');
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        if (!isOutsidePluginHosts(el) || typeof el.getBoundingClientRect !== 'function') continue;
        const txt = (el.textContent || '').trim();
        if (/^(Side Question|Open File|审查确认|Review Changes?|终端|Terminal|浏览器|Browser)$/i.test(txt)) {
          const r = el.getBoundingClientRect();
          if (r.width >= 80 && r.height >= 20 && r.right > innerW * 0.35 && r.top > 36 && r.top < innerH - 60) {
            anchor = el;
            break;
          }
        }
      }
    }

    if (!best && !anchor) {
      const frames = document.querySelectorAll('iframe, webview, .xterm, .monaco-diff-editor, .monaco-editor');
      for (let i = 0; i < frames.length; i++) {
        const f = frames[i];
        if (!isOutsidePluginHosts(f) || typeof f.getBoundingClientRect !== 'function') continue;
        if (composer && (f === composer || (f.contains && f.contains(composer)))) continue;
        const r = f.getBoundingClientRect();
        if (r.width >= 200 && r.height >= 200 && r.right >= innerW - 40 && r.left >= 20) {
          anchor = f;
          break;
        }
      }
    }

    if (!best && anchor) {
      let cur = anchor.parentElement || anchor;
      for (let depth = 0; cur && cur !== document.body && cur !== document.documentElement && depth < 14; depth++) {
        if (typeof cur.getBoundingClientRect === 'function') {
          const r = cur.getBoundingClientRect();
          const containsComposer = composer && cur.contains && cur.contains(composer);
          const containsLeftSettings = hasLeftSidebarAnchor(cur);
          if (containsComposer || containsLeftSettings) break;
          if (isRightPaneRect(r, innerW, innerH, compRect)) {
            best = cur;
            const scoped = locateNativeAuxTabStrip(cur);
            if (scoped.found) {
              strip = scoped;
              break;
            }
          }
        }
        cur = cur.parentElement;
      }
    }

    if (!best) {
      const seen = new Set();
      for (const control of document.querySelectorAll(AUX_TAB_CONTROLS)) {
        if (!isOutsidePluginHosts(control) || isExcludedTabControl(control)) continue;
        const cr = control.getBoundingClientRect();
        if (!cr.width || !cr.height || cr.top < 0 || cr.top > innerH * 0.25) continue;
        if (compRect && compRect.width > 0 && cr.left < compRect.right - 24) continue;
        for (let pane = control.parentElement; pane && pane !== document.body && !seen.has(pane); pane = pane.parentElement) {
          seen.add(pane);
          const pr = pane.getBoundingClientRect();
          if (
            !isRightPaneRect(pr, innerW, innerH, compRect) ||
            cr.top > pr.top + 56 ||
            (composer && pane.contains(composer)) ||
            hasLeftSidebarAnchor(pane)
          ) {
            continue;
          }
          const scoped = locateNativeAuxTabStrip(pane);
          if (scoped.found) {
            best = pane;
            strip = scoped;
            break;
          }
        }
        if (best) break;
      }
    }

    if (best) {
      if (!strip || !strip.found) strip = locateNativeAuxTabStrip(best);
      const r = best.getBoundingClientRect();
      let radius = 10;
      try {
        const br = parseFloat(window.getComputedStyle(best).borderRadius);
        if (Number.isFinite(br) && br >= 0 && br <= 20) radius = br;
      } catch (_) {}
      const contentTop = strip.found
        ? Math.max(Math.round(r.top), Math.round(strip.rect.bottom + 2))
        : Math.round(r.top) + 44;
      let bgColor = '';
      try {
        const bg = window.getComputedStyle(best).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') bgColor = bg;
      } catch (_) {}
      return {
        found: true,
        paneEl: best,
        strip,
        hasNativeTabStrip: strip.found,
        left: Math.round(r.left),
        paneTop: Math.round(r.top),
        top: contentTop,
        width: Math.round(r.width),
        height: Math.max(180, Math.round(r.bottom - contentTop)),
        radius,
        bgColor,
      };
    }
    return { found: false, hasNativeTabStrip: false };
  }

  function findRightPaneToggleButton() {
    const innerW = window.innerWidth || 1280;
    const btns = document.querySelectorAll('button, [role="button"]');
    let fallbackRightmost = null;
    let bestRight = -1;
    for (let i = 0; i < btns.length; i++) {
      const b = btns[i];
      if (!isOutsidePluginHosts(b) || typeof b.getBoundingClientRect !== 'function') continue;
      const r = b.getBoundingClientRect();
      if (r.top >= 0 && r.top <= 80 && r.right >= innerW - 90 && r.width >= 16 && r.width <= 48 && r.height >= 16 && r.height <= 48) {
        const lbl = (b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
        if (/minimi|maximi|restore|close|最小化|最大化|还原|关闭/i.test(lbl)) continue;
        const iconClass = b.querySelector?.('svg')?.getAttribute('class') || '';
        if (
          /side\s*(?:bar|pane|panel)|right\s*(?:side\s?bar|pane|panel)|aux(?:iliary)?\s*pane|secondary\s*side|辅助侧栏|右侧[边栏面板]|侧边[栏面板]/i.test(lbl) ||
          /panel-right(?:-open)?\b/i.test(iconClass)
        ) {
          return b;
        }
        if (r.top >= 22 && r.right >= innerW - 60 && r.right > bestRight) {
          bestRight = r.right;
          fallbackRightmost = b;
        }
      }
    }
    return fallbackRightmost;
  }

  function buildBrainIconSvg(size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 14));
    svg.setAttribute('height', String(size || 14));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.style.flexShrink = '0';
    svg.style.opacity = '0.88';
    const p1 = document.createElementNS(ns, 'path');
    p1.setAttribute('d', 'M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-1.54');
    const p2 = document.createElementNS(ns, 'path');
    p2.setAttribute('d', 'M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-1.54');
    svg.appendChild(p1);
    svg.appendChild(p2);
    return svg;
  }

  function ensureAuxTabStyles() {
    if (!document.head || document.getElementById('agy-mem-aux-style')) return;
    const st = document.createElement('style');
    st.id = 'agy-mem-aux-style';
    st.textContent = `
      .agy-mem-menu-btn {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        width: 100%; padding: 6px 10px; border: none; border-radius: 6px;
        background: transparent; color: inherit; font-family: inherit; font-size: 13px;
        line-height: 1.35; text-align: left; cursor: pointer; transition: background 0.12s ease;
      }
      .agy-mem-menu-btn:hover { background: rgba(127, 127, 127, 0.16); }
      .agy-mem-menu-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
      .agy-mem-menu-badge {
        font-size: 11px; font-weight: 500; padding: 1px 6px; border-radius: 999px;
        background: rgba(127, 127, 127, 0.16); color: inherit; opacity: 0.78;
      }
      .agy-mem-aux-tab {
        display: inline-flex; align-items: center; gap: 6px; height: 28px;
        padding: 0 7px 0 10px; margin: 0 2px; border-radius: 999px;
        border: 1px solid transparent; background: transparent; color: inherit;
        opacity: 0.68; font-family: inherit; font-size: 12.5px; font-weight: 500;
        line-height: 1; cursor: pointer; white-space: nowrap; flex-shrink: 0; user-select: none;
        transition: background 0.12s ease, opacity 0.12s ease, border-color 0.12s ease;
      }
      .agy-mem-aux-tab:hover { opacity: 0.95; background: rgba(127, 127, 127, 0.12); }
      .agy-mem-aux-tab[data-active="true"] {
        opacity: 1; background: rgba(127, 127, 127, 0.18); border-color: rgba(127, 127, 127, 0.22);
      }
      .agy-mem-aux-tab-count { font-size: 11px; opacity: 0.7; font-variant-numeric: tabular-nums; }
      .agy-mem-aux-tab-close {
        display: inline-flex; align-items: center; justify-content: center;
        width: 16px; height: 16px; border-radius: 999px; font-size: 11px; opacity: 0.6;
      }
      .agy-mem-aux-tab-close:hover { opacity: 1; background: rgba(127, 127, 127, 0.24); }
      *:has(> [data-agy-mem-tab="1"][data-active="true"]) > button:not([data-agy-mem-tab="1"]),
      *:has(> [data-agy-mem-tab="1"][data-active="true"]) > [role="tab"]:not([data-agy-mem-tab="1"]) {
        opacity: 0.58 !important;
      }
    `;
    document.head.appendChild(st);
  }

  function removeAuxTabFromStrip() {
    document.querySelectorAll('[data-agy-mem-tab="1"]').forEach((node) => {
      node.parentNode?.removeChild(node);
    });
  }

  function syncAuxTabInStrip(strip) {
    if (!state.tabOpen) {
      removeAuxTabFromStrip();
      return false;
    }
    ensureAuxTabStyles();
    if (!strip || !strip.found) {
      const aux = locateNativeAuxPane();
      strip = aux.found ? aux.strip : { found: false };
    }
    if (!strip || !strip.found || !strip.stripEl) {
      removeAuxTabFromStrip();
      return false;
    }

    let tabEl = strip.stripEl.querySelector('[data-agy-mem-tab="1"]');
    document.querySelectorAll('[data-agy-mem-tab="1"]').forEach((node) => {
      if (node !== tabEl) node.parentNode?.removeChild(node);
    });

    if (!tabEl) {
      tabEl = document.createElement('button');
      tabEl.type = 'button';
      tabEl.setAttribute('data-agy-mem-tab', '1');
      tabEl.setAttribute('role', 'tab');
      tabEl.className = 'agy-mem-aux-tab';

      const icon = buildBrainIconSvg(14);
      const lbl = document.createElement('span');
      lbl.className = 'agy-mem-aux-tab-lbl';
      lbl.textContent = '记忆库';
      const cnt = document.createElement('span');
      cnt.className = 'agy-mem-aux-tab-count';
      const closeX = document.createElement('span');
      closeX.className = 'agy-mem-aux-tab-close';
      closeX.textContent = '✕';
      closeX.title = '关闭标签页';
      closeX.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeMemoryTab();
      });
      tabEl.appendChild(icon);
      tabEl.appendChild(lbl);
      tabEl.appendChild(cnt);
      tabEl.appendChild(closeX);
      tabEl.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openMemoryInPane(false);
      });

      let insertRef = strip.plusBtn;
      while (insertRef && insertRef.parentElement !== strip.stripEl) insertRef = insertRef.parentElement;
      if (insertRef) strip.stripEl.insertBefore(tabEl, insertRef);
      else strip.stripEl.appendChild(tabEl);
    }

    tabEl.setAttribute('data-active', state.open ? 'true' : 'false');
    tabEl.setAttribute('aria-selected', state.open ? 'true' : 'false');
    const cntNode = tabEl.querySelector('.agy-mem-aux-tab-count');
    if (cntNode) cntNode.textContent = state.stats.total > 0 ? String(state.stats.total) : '';
    return true;
  }

  function syncPluginsMenuInjection() {
    if (!document.querySelectorAll) return;
    const containers = document.querySelectorAll('[role="menu"], [data-radix-menu-content], [data-radix-popper-content-wrapper]');
    for (let i = 0; i < containers.length; i++) {
      const c = containers[i];
      if (!isOutsidePluginHosts(c) || c.querySelector('[data-agy-mem-menu-item="1"]')) continue;
      const btns = c.querySelectorAll('button, [role="menuitem"]');
      let anchorBtn = null;
      for (let k = 0; k < btns.length; k++) {
        const t = (btns[k].textContent || '').trim();
        if (/^(Swarm|知识库|Knowledge Base)$/i.test(t)) {
          anchorBtn = btns[k];
        }
      }
      if (!anchorBtn || !anchorBtn.parentElement) continue;
      ensureAuxTabStyles();
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-agy-mem-menu-item', '1');
      btn.setAttribute('role', 'menuitem');
      btn.className = 'agy-mem-menu-btn';
      const left = document.createElement('span');
      left.className = 'agy-mem-menu-left';
      left.appendChild(buildBrainIconSvg(15));
      const lbl = document.createElement('span');
      lbl.textContent = '记忆库';
      left.appendChild(lbl);
      const badge = document.createElement('span');
      badge.className = 'agy-mem-menu-badge';
      badge.textContent = state.stats.total > 0 ? `${state.stats.total} 条` : 'Alt+M';
      btn.appendChild(left);
      btn.appendChild(badge);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        } catch (_) {}
        openMemoryInPane(true);
      });
      if (anchorBtn.nextSibling) anchorBtn.parentElement.insertBefore(btn, anchorBtn.nextSibling);
      else anchorBtn.parentElement.appendChild(btn);
    }
  }

  // ==================== Shadow DOM 宿主、Agy 主题同步与虚拟顶栏 ====================

  function ensureShadowHost() {
    if (hostEl && shadowRootRef) return shadowRootRef;
    hostEl = document.getElementById(HOST_ID);
    if (!hostEl) {
      hostEl = document.createElement('div');
      hostEl.id = HOST_ID;
      hostEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
      document.body.appendChild(hostEl);
    }
    shadowRootRef = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        --bg: var(--host-bg, #141416);
        --bg-elev: var(--host-card, var(--bg));
        --bg-card: color-mix(in srgb, var(--fg) 4.5%, transparent);
        --bg-hover: color-mix(in srgb, var(--fg) 7.5%, transparent);
        --border: color-mix(in srgb, var(--fg) 9%, transparent);
        --border-strong: color-mix(in srgb, var(--fg) 15%, transparent);
        --fg: var(--host-fg, #e8e8ec);
        --fg-muted: var(--host-muted-fg, #8e8e98);
        --fg-dim: color-mix(in srgb, var(--fg-muted) 72%, transparent);
        --accent: var(--host-primary, #4d7cfe);
        --accent-fg: var(--host-primary-fg, #ffffff);
        --accent-soft: color-mix(in srgb, var(--accent) 15%, transparent);
        --green: #7aae66;
        --amber: #cab43e;
        --red: #d95c5c;
        --font: var(--font-family, "Google Sans Flex", "Google Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
        --mono: var(--editor-font-family, "Google Sans Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
        --r-sm: 4px;
        --r-md: 6px;
        --r-lg: 8px;
        --shadow: -8px 0 32px rgba(0, 0, 0, 0.45);
        font-family: var(--font);
        -webkit-font-smoothing: antialiased;
      }
      :host(.is-light) {
        --bg: var(--host-bg, #f7f7f8);
        --bg-elev: var(--host-card, #ffffff);
        --bg-card: color-mix(in srgb, var(--fg) 4%, transparent);
        --bg-hover: color-mix(in srgb, var(--fg) 7%, transparent);
        --border: color-mix(in srgb, var(--fg) 9%, transparent);
        --border-strong: color-mix(in srgb, var(--fg) 15%, transparent);
        --fg: var(--host-fg, #1d1f21);
        --fg-muted: var(--host-muted-fg, #5d676f);
        --fg-dim: #9da5ab;
        --accent: var(--host-primary, #007acc);
        --accent-fg: var(--host-primary-fg, #ffffff);
        --accent-soft: color-mix(in srgb, var(--accent) 12%, transparent);
        --green: #63984f;
        --amber: #bca136;
        --red: #cb3d3d;
        --shadow: -6px 0 24px rgba(15, 23, 42, 0.12);
      }
      *, *::before, *::after { box-sizing: border-box; }
      .mem-drawer {
        position: fixed;
        display: flex;
        flex-direction: column;
        background: var(--bg);
        color: var(--fg);
        border: 1px solid var(--border-strong);
        border-radius: 10px;
        box-shadow: var(--shadow);
        pointer-events: auto;
        overflow: hidden;
        font-family: var(--font);
        font-size: 13px;
        line-height: 1.5;
      }
      .mem-drawer.docked-aux {
        box-shadow: none;
        border-color: transparent;
      }
      .mem-drawer.is-hidden { display: none; }
      .vtab-bar {
        position: fixed;
        z-index: 2147483631;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 28px;
        pointer-events: auto;
      }
      .vtab-bar.hidden { display: none; }
      .vtab-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 28px;
        padding: 0 7px 0 10px;
        border-radius: 999px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--fg);
        opacity: 0.72;
        font-family: var(--font);
        font-size: 12.5px;
        font-weight: 500;
        line-height: 1;
        cursor: pointer;
        white-space: nowrap;
        transition: background 0.12s ease, opacity 0.12s ease, border-color 0.12s ease;
      }
      .vtab-pill:hover {
        opacity: 0.96;
        background: color-mix(in srgb, var(--fg) 8%, transparent);
      }
      .vtab-pill[data-active="true"] {
        opacity: 1;
        background: color-mix(in srgb, var(--fg) 12%, transparent);
        border-color: color-mix(in srgb, var(--fg) 16%, transparent);
      }
      .vtab-cnt {
        font-size: 11px;
        color: var(--fg-muted);
        font-variant-numeric: tabular-nums;
      }
      .vtab-close {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 16px;
        height: 16px;
        border-radius: 999px;
        font-size: 11px;
        line-height: 1;
        opacity: 0.62;
        transition: background 0.12s ease, opacity 0.12s ease;
      }
      .vtab-close:hover {
        opacity: 1;
        background: color-mix(in srgb, var(--fg) 18%, transparent);
      }
      .vtab-plus {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 26px;
        height: 26px;
        border-radius: 999px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--fg-muted);
        font-size: 15px;
        line-height: 1;
        cursor: pointer;
        transition: background 0.12s ease, color 0.12s ease;
      }
      .vtab-plus:hover {
        color: var(--fg);
        background: color-mix(in srgb, var(--fg) 10%, transparent);
      }
      .header {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 10px 14px 8px; border-bottom: 1px solid var(--border); background: var(--bg); flex-shrink: 0;
      }
      .title { font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 6px; }
      .actions { display: flex; gap: 6px; align-items: center; }
      .btn {
        display: inline-flex; align-items: center; justify-content: center; gap: 5px;
        height: 26px; padding: 0 10px; border-radius: var(--r-md);
        border: 1px solid var(--border); background: var(--bg-card); color: var(--fg);
        font-family: var(--font); font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap;
        transition: background 0.12s ease, border-color 0.12s ease, filter 0.12s ease;
      }
      .btn:hover { background: var(--bg-hover); border-color: var(--border-strong); }
      .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
      .btn.primary:hover { filter: brightness(1.08); }
      .btn.danger:hover { border-color: var(--red); color: var(--red); }
      .tabs {
        display: flex; border-bottom: 1px solid var(--border); background: var(--bg); padding: 0 10px; gap: 2px; flex-shrink: 0;
      }
      .tab {
        flex: 1; text-align: center; padding: 8px 4px; font-size: 12px; color: var(--fg-muted);
        background: transparent; border: none; border-bottom: 2px solid transparent; cursor: pointer;
        font-family: var(--font); font-weight: 500;
      }
      .tab:hover { color: var(--fg); }
      .tab.active { color: var(--fg); border-bottom-color: var(--accent); font-weight: 600; }
      .toolbar {
        display: flex; gap: 6px; padding: 8px 14px; border-bottom: 1px solid var(--border);
        background: var(--bg); align-items: center; flex-shrink: 0;
      }
      input, select, textarea {
        background: var(--bg-card); color: var(--fg); border: 1px solid var(--border); border-radius: var(--r-md);
        padding: 5px 8px; font-size: 12px; font-family: var(--font); outline: none;
      }
      input:focus, select:focus, textarea:focus { border-color: var(--border-strong); background: var(--bg-hover); }
      select option { background: var(--bg-elev); color: var(--fg); }
      .search { flex: 1; min-width: 0; height: 28px; }
      .body { flex: 1; overflow-y: auto; padding: 10px 14px; display: flex; flex-direction: column; gap: 8px; background: var(--bg); }
      .card {
        border: 1px solid var(--border); border-radius: var(--r-lg); padding: 10px 12px;
        background: var(--bg-card); display: flex; flex-direction: column; gap: 6px;
      }
      .card-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
      .card-title { font-size: 13px; font-weight: 600; line-height: 1.4; }
      .meta-row { display: flex; flex-wrap: wrap; gap: 6px; font-size: 11px; color: var(--fg-muted); align-items: center; }
      .badge { padding: 1px 6px; border-radius: 999px; border: 1px solid var(--border); font-size: 10.5px; color: var(--fg-muted); }
      .badge.high { color: var(--red); border-color: color-mix(in srgb, var(--red) 45%, transparent); }
      .badge.medium { color: var(--amber); border-color: color-mix(in srgb, var(--amber) 45%, transparent); }
      .badge.pin { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 45%, transparent); background: var(--accent-soft); }
      .card-body { font-size: 12.5px; color: var(--fg); opacity: 0.88; white-space: pre-wrap; line-height: 1.5; max-height: 96px; overflow: hidden; }
      .sig {
        font-family: var(--mono); font-size: 11px; color: var(--amber);
        background: color-mix(in srgb, var(--amber) 10%, transparent); padding: 3px 7px; border-radius: var(--r-sm);
      }
      .card-ops { display: flex; gap: 6px; justify-content: flex-end; margin-top: 2px; }
      .empty { text-align: center; color: var(--fg-muted); font-size: 12.5px; padding: 32px 14px; }
      .form { display: flex; flex-direction: column; gap: 8px; }
      .form label { font-size: 11.5px; color: var(--fg-muted); display: flex; flex-direction: column; gap: 4px; }
      .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      .draft-box { width: 100%; min-height: 240px; font-family: var(--mono); font-size: 11.5px; line-height: 1.5; }
      .toast {
        position: absolute; bottom: 14px; left: 50%; transform: translateX(-50%);
        background: var(--bg-elev); color: var(--fg); border: 1px solid var(--border-strong);
        font-size: 12px; padding: 6px 12px; border-radius: 999px; box-shadow: var(--shadow);
      }
    `;
    shadowRootRef.appendChild(style);

    vTabBarEl = document.createElement('div');
    vTabBarEl.className = 'vtab-bar hidden';
    vTabBarEl.setAttribute('role', 'tablist');

    vTabPillEl = document.createElement('button');
    vTabPillEl.type = 'button';
    vTabPillEl.className = 'vtab-pill';
    vTabPillEl.setAttribute('role', 'tab');
    vTabPillEl.setAttribute('data-active', 'true');
    vTabPillEl.appendChild(buildBrainIconSvg(14));

    vTabLblEl = document.createElement('span');
    vTabLblEl.className = 'vtab-lbl';
    vTabLblEl.textContent = '记忆库';
    vTabPillEl.appendChild(vTabLblEl);

    vTabCntEl = document.createElement('span');
    vTabCntEl.className = 'vtab-cnt';
    vTabPillEl.appendChild(vTabCntEl);

    const vTabCloseEl = document.createElement('span');
    vTabCloseEl.className = 'vtab-close';
    vTabCloseEl.textContent = '✕';
    vTabCloseEl.title = '关闭标签页';
    vTabCloseEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeMemoryTab();
    });
    vTabPillEl.appendChild(vTabCloseEl);
    vTabPillEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openMemoryInPane(false);
    });

    vTabPlusEl = document.createElement('button');
    vTabPlusEl.type = 'button';
    vTabPlusEl.className = 'vtab-plus';
    vTabPlusEl.textContent = '+';
    vTabPlusEl.title = '新建标签页';
    vTabPlusEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      switchAwayFromMemory();
    });

    vTabBarEl.appendChild(vTabPillEl);
    vTabBarEl.appendChild(vTabPlusEl);
    shadowRootRef.appendChild(vTabBarEl);

    drawerEl = document.createElement('div');
    drawerEl.className = 'mem-drawer is-hidden';
    shadowRootRef.appendChild(drawerEl);

    return shadowRootRef;
  }

  function syncHostTheme() {
    if (!hostEl) return;
    let isLight = false;
    try {
      const bg = window.getComputedStyle(document.body).backgroundColor;
      const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
      if (m) {
        isLight = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255 >= 0.5;
      }
      const rootCs = window.getComputedStyle(document.documentElement);
      if (rootCs && typeof rootCs.getPropertyValue === 'function') {
        const colorMap = [
          ['--host-bg', ['--background', '--vscode-sideBar-background']],
          ['--host-card', ['--card', '--vscode-editor-background']],
          ['--host-fg', ['--foreground', '--vscode-foreground']],
          ['--host-muted-fg', ['--muted-foreground']],
          ['--host-primary', ['--primary']],
          ['--host-primary-fg', ['--primary-foreground']],
        ];
        for (const [targetVar, srcVars] of colorMap) {
          let resolved = '';
          for (const sv of srcVars) {
            const val = (rootCs.getPropertyValue(sv) || '').trim();
            if (val) {
              resolved = val;
              break;
            }
          }
          if (resolved) hostEl.style.setProperty(targetVar, resolved);
          else hostEl.style.removeProperty(targetVar);
        }
      }
    } catch (_) {}
    hostEl.classList.toggle('is-light', isLight);
    if (drawerEl && state.lastAuxRect && state.lastAuxRect.bgColor) {
      drawerEl.style.setProperty('--bg', state.lastAuxRect.bgColor);
    } else if (drawerEl) {
      drawerEl.style.removeProperty('--bg');
    }
  }

  function applyPaneGeometry() {
    ensureShadowHost();
    if (!drawerEl) return;
    const aux = state.tabOpen ? locateNativeAuxPane() : { found: false };
    const mounted = aux.found ? syncAuxTabInStrip(aux.strip || { found: false }) : (removeAuxTabFromStrip(), false);
    const isOpen = Boolean(state.open);

    if (aux.found) {
      state.openedInNativePane = true;
      state.allowFloatingFallback = false;
      state.lastAuxRect = aux;
      syncHostTheme();

      const activeOtherAux = Boolean(
        window.__AGY_ACTIVE_AUX_PLUGIN__ && window.__AGY_ACTIVE_AUX_PLUGIN__ !== 'antigravity-memory'
      );
      const useVirtualTab = Boolean(state.tabOpen && !mounted && (isOpen || !activeOtherAux));

      if (vTabBarEl) {
        if (useVirtualTab) {
          const cntText = state.stats.total > 0 ? String(state.stats.total) : '';
          const paneTop = typeof aux.paneTop === 'number' ? aux.paneTop : Math.max(0, aux.top - 44);
          const barH = Math.max(28, aux.top - paneTop);
          const tabTop = Math.max(4, Math.round(paneTop + (barH - 28) / 2));
          vTabBarEl.style.left = `${aux.left + 12}px`;
          vTabBarEl.style.top = `${tabTop}px`;
          vTabBarEl.style.maxWidth = `${Math.max(120, aux.width - 96)}px`;
          vTabBarEl.className = 'vtab-bar';
          vTabPillEl.setAttribute('data-active', isOpen ? 'true' : 'false');
          vTabPillEl.setAttribute('aria-selected', isOpen ? 'true' : 'false');
          vTabLblEl.textContent = '记忆库';
          vTabCntEl.textContent = cntText;
          vTabCntEl.style.display = cntText ? '' : 'none';
        } else {
          vTabBarEl.className = 'vtab-bar hidden';
        }
      }

      drawerEl.classList.toggle('docked-aux', true);
      drawerEl.classList.toggle('is-hidden', !isOpen);
      if (!isOpen) return;

      drawerEl.style.left = `${aux.left}px`;
      drawerEl.style.top = `${aux.top}px`;
      drawerEl.style.width = `${aux.width}px`;
      drawerEl.style.height = `${aux.height}px`;
      drawerEl.style.borderRadius = `${aux.radius || 10}px`;
      return;
    }

    if (vTabBarEl) vTabBarEl.className = 'vtab-bar hidden';
    if (state.openedInNativePane) {
      state.openedInNativePane = false;
      state.allowFloatingFallback = false;
    }
    state.lastAuxRect = null;
    syncHostTheme();

    const showFallback = Boolean(isOpen && state.allowFloatingFallback);
    drawerEl.classList.toggle('docked-aux', false);
    drawerEl.classList.toggle('is-hidden', !showFallback);
    if (!showFallback) return;

    const w = Math.min(520, Math.max(360, Math.round((window.innerWidth || 1280) * 0.36)));
    drawerEl.style.left = `${(window.innerWidth || 1280) - w - 14}px`;
    drawerEl.style.top = '48px';
    drawerEl.style.width = `${w}px`;
    drawerEl.style.height = `${Math.max(320, (window.innerHeight || 800) - 64)}px`;
    drawerEl.style.borderRadius = '10px';
  }

  // ==================== 打开 / 切换 / 关闭状态机 ====================

  function openMemoryInPane(tryOpenNativePane) {
    const aux = locateNativeAuxPane();
    if (!aux.found && tryOpenNativePane) {
      const toggleBtn = findRightPaneToggleButton();
      if (toggleBtn && typeof toggleBtn.click === 'function' && toggleBtn.getAttribute?.('aria-expanded') !== 'true') {
        try {
          toggleBtn.click();
        } catch (_) {}
        state.tabOpen = true;
        state.open = true;
        state.allowFloatingFallback = false;
        window.__AGY_ACTIVE_AUX_PLUGIN__ = 'antigravity-memory';
        try {
          window.dispatchEvent(new CustomEvent('agy-aux-plugin-activated', { detail: { id: 'antigravity-memory' } }));
        } catch (_) {}
        renderDrawer();
        applyPaneGeometry();
        setTimeout(() => {
          if (!state.open) return;
          const nextAux = locateNativeAuxPane();
          if (!nextAux.found) state.allowFloatingFallback = true;
          activateMemoryState(nextAux, true);
        }, 160);
        return;
      }
    }
    activateMemoryState(aux, Boolean(tryOpenNativePane));
  }

  function activateMemoryState(aux, allowFallback) {
    state.openedInNativePane = Boolean(aux && aux.found);
    state.allowFloatingFallback = Boolean(!aux?.found && allowFallback);
    state.lastAuxRect = aux && aux.found ? aux : null;
    state.tabOpen = true;
    state.open = true;
    window.__AGY_ACTIVE_AUX_PLUGIN__ = 'antigravity-memory';
    try {
      window.dispatchEvent(new CustomEvent('agy-aux-plugin-activated', { detail: { id: 'antigravity-memory' } }));
    } catch (_) {}

    if (state.items.length === 0) {
      const snap = loadSnapshot();
      if (snap && Array.isArray(snap.items)) {
        state.items = snap.items;
        state.stats = snap.stats || state.stats;
        state.rpProfiles = snap.rpProfiles || [];
        state.activeRpProfile = snap.activeRpProfile || '';
      }
    }
    renderDrawer();
    applyPaneGeometry();
    if (window.__AGY_SIDEBAR_DOCK__ && typeof window.__AGY_SIDEBAR_DOCK__.refresh === 'function') {
      window.__AGY_SIDEBAR_DOCK__.refresh();
    }
    void refreshState();
  }

  function switchAwayFromMemory() {
    if (!state.open) return;
    state.open = false;
    state.allowFloatingFallback = false;
    if (window.__AGY_ACTIVE_AUX_PLUGIN__ === 'antigravity-memory') {
      window.__AGY_ACTIVE_AUX_PLUGIN__ = '';
    }
    applyPaneGeometry();
    if (window.__AGY_SIDEBAR_DOCK__ && typeof window.__AGY_SIDEBAR_DOCK__.refresh === 'function') {
      window.__AGY_SIDEBAR_DOCK__.refresh();
    }
    void notifyBridgeIdle();
  }

  function closeMemoryTab() {
    state.tabOpen = false;
    state.open = false;
    state.openedInNativePane = false;
    state.allowFloatingFallback = false;
    state.lastAuxRect = null;
    if (window.__AGY_ACTIVE_AUX_PLUGIN__ === 'antigravity-memory') {
      window.__AGY_ACTIVE_AUX_PLUGIN__ = '';
    }
    removeAuxTabFromStrip();
    applyPaneGeometry();
    if (drawerEl) drawerEl.innerHTML = '';
    if (window.__AGY_SIDEBAR_DOCK__ && typeof window.__AGY_SIDEBAR_DOCK__.refresh === 'function') {
      window.__AGY_SIDEBAR_DOCK__.refresh();
    }
    void notifyBridgeIdle();
  }

  function togglePanel(forceOpen) {
    const next = typeof forceOpen === 'boolean' ? forceOpen : !state.open;
    if (next) {
      openMemoryInPane(true);
    } else if (state.openedInNativePane) {
      switchAwayFromMemory();
    } else {
      closeMemoryTab();
    }
  }

  // ==================== 数据与内容渲染 ====================

  function showToast(msg) {
    state.toast = String(msg || '');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    renderDrawer();
    state.toastTimer = setTimeout(() => {
      state.toast = '';
      renderDrawer();
    }, 2400);
  }

  async function refreshState() {
    state.loading = true;
    renderBodyOnly();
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
      renderDrawer();
      applyPaneGeometry();
    }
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
              <div style="border-top:1px solid var(--border);padding-top:6px;">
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
    if (state.editing) return renderEditor();
    if (state.tab === 'settings') return renderSettingsTab();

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
          <div class="form" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);">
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
    if (!drawerEl) return;
    const bodyEl = drawerEl.querySelector('#mem-body');
    if (!bodyEl) return;
    bodyEl.innerHTML = buildBodyHtml();
    bindBodyEvents(bodyEl);
  }

  function renderDrawer() {
    ensureShadowHost();
    if (!drawerEl || !state.open) return;
    const s = buildQuickExportStats(state.stats);
    const bodyHtml = buildBodyHtml();

    drawerEl.innerHTML = `
      <div class="header">
        <div class="title">记忆库 <span class="badge">${s.total}</span></div>
        <div class="actions">
          <button class="btn" data-action="suggest-agents" title="生成 AGENTS.md 改进建议草稿">AGENTS 建议</button>
          <button class="btn primary" data-action="new-mem">+ 新建</button>
          <button class="btn" data-action="close" title="关闭记忆库标签页">✕</button>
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
    `;
    bindDrawerEvents();
  }

  async function handleActionClick(act, id) {
    if (act === 'close') return closeMemoryTab();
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
      return renderDrawer();
    }
    if (act === 'cancel-edit') {
      state.editing = null;
      return renderDrawer();
    }
    if (act === 'edit') {
      const found = state.items.find((x) => x.id === id);
      if (found) {
        state.editing = { ...found };
        renderDrawer();
      }
      return;
    }
    if (act === 'save-edit') {
      const payload = {
        id: state.editing && state.editing.id,
        kind: drawerEl.querySelector('#f-kind').value,
        category: drawerEl.querySelector('#f-category').value.trim(),
        title: drawerEl.querySelector('#f-title').value.trim(),
        severity: drawerEl.querySelector('#f-severity').value,
        rp_profile: drawerEl.querySelector('#f-rp').value.trim(),
        error_signature: drawerEl.querySelector('#f-sig').value.trim(),
        tags: parseTagsInput(drawerEl.querySelector('#f-tags').value),
        content: drawerEl.querySelector('#f-content').value.trim(),
        pinned: drawerEl.querySelector('#f-pinned').checked,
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
        renderDrawer();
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
      return renderDrawer();
    }
    if (act === 'toggle-new-rp') {
      state.creatingRp = !state.creatingRp;
      return renderBodyOnly();
    }
    if (act === 'create-rp') {
      const nameEl = drawerEl.querySelector('#rp-new-name');
      const descEl = drawerEl.querySelector('#rp-new-desc');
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
          enabled: drawerEl.querySelector('#cfg-recall-enabled').checked,
          topK: Number(drawerEl.querySelector('#cfg-topk').value) || 3,
          cooldownTurns: Number(drawerEl.querySelector('#cfg-cooldown').value) || 6,
        },
        embedding: {
          ...((state.config && state.config.embedding) || {}),
          enabled: drawerEl.querySelector('#cfg-emb-enabled').checked,
          endpoint: drawerEl.querySelector('#cfg-emb-endpoint').value.trim(),
          model: drawerEl.querySelector('#cfg-emb-model').value.trim(),
          apiKey: drawerEl.querySelector('#cfg-emb-key').value.trim(),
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

  function bindDrawerEvents() {
    if (!drawerEl) return;
    const searchEl = drawerEl.querySelector('#mem-search');
    if (searchEl) {
      searchEl.addEventListener('input', (ev) => {
        state.query = ev.target.value;
        renderBodyOnly();
      });
    }
    const qfEl = drawerEl.querySelector('#mem-qfilter');
    if (qfEl) {
      qfEl.addEventListener('change', (ev) => {
        state.quickFilter = ev.target.value;
        renderBodyOnly();
      });
    }
    drawerEl.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.tab = btn.getAttribute('data-tab');
        state.editing = null;
        state.creatingRp = false;
        state.agentsDraft = '';
        renderDrawer();
      });
    });
    const bodyEl = drawerEl.querySelector('#mem-body');
    drawerEl.querySelectorAll('[data-action]').forEach((btn) => {
      if (bodyEl && bodyEl.contains(btn)) return;
      btn.addEventListener('click', () => {
        void handleActionClick(btn.getAttribute('data-action'), btn.getAttribute('data-id'));
      });
    });
    bindBodyEvents(bodyEl);
  }

  // ==================== 全局协同事件与几何同步 ====================

  let syncScheduled = false;
  function scheduleAuxSync() {
    if (syncScheduled) return;
    syncScheduled = true;
    const raf = typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame : (fn) => setTimeout(fn, 16);
    raf(() => {
      syncScheduled = false;
      syncPluginsMenuInjection();
      if (state.tabOpen) {
        applyPaneGeometry();
      } else {
        removeAuxTabFromStrip();
        if (vTabBarEl) vTabBarEl.className = 'vtab-bar hidden';
      }
    });
  }

  window.addEventListener('agy-aux-plugin-activated', (ev) => {
    const activeId = ev && ev.detail ? ev.detail.id : '';
    if (activeId && activeId !== 'antigravity-memory') {
      switchAwayFromMemory();
    }
  });

  document.addEventListener(
    'click',
    (e) => {
      if (!state.open || !e.target) return;
      const t = e.target;
      if (!isOutsidePluginHosts(t)) return;
      if (t.closest && t.closest('[data-agy-mem-tab="1"], [data-agy-mem-menu-item="1"]')) return;

      const strip = state.lastAuxRect?.strip || locateNativeAuxPane().strip;
      if (strip && strip.found && strip.stripEl && strip.stripEl.contains(t)) {
        const stripBtn = t.closest('button, [role="tab"], [role="button"]');
        if (stripBtn && strip.stripEl.contains(stripBtn)) {
          switchAwayFromMemory();
        }
        return;
      }
      const btn = t.closest('button, [role="tab"], [role="menuitem"], [role="button"]');
      if (!btn) return;
      const txt = (btn.textContent || '').trim();
      if (
        txt === '+' ||
        btn.getAttribute('role') === 'tab' ||
        /^(审查确认|Review Changes?|Open File|终端|Terminal|浏览器|Browser|Side Question|Swarm)$/i.test(txt)
      ) {
        switchAwayFromMemory();
      }
    },
    true
  );

  window.addEventListener('resize', scheduleAuxSync);

  if (typeof MutationObserver === 'function' && document.body) {
    const obs = new MutationObserver((mutations) => {
      for (let i = 0; i < mutations.length; i++) {
        if (isOutsidePluginHosts(mutations[i].target)) {
          scheduleAuxSync();
          break;
        }
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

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
        onClick: () => openMemoryInPane(true),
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
