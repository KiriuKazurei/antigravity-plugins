/**
 * antigravity-context-menu 单元测试
 * 覆盖：路径提取与清洗、file:// 编解码、行号剥离、光标偏移命中、
 * 可拓展注册中心 (Registry) 与 pluginLoader.js resolveSystemPath。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return { app: { getVersion: () => '2.0.0-test' }, shell: {}, dialog: {}, BrowserWindow: {} };
  }
  return origLoad.apply(this, arguments);
};

const ctxMenu = require('./context-menu.js');
const loader = require('../scripts/pluginLoader.js');
Module._load = origLoad;

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    throw err;
  }
}

console.log('Running antigravity-context-menu unit tests...');

test('decodeFileUrlToPath: Windows file:/// URL with line anchor and Chinese/spaces', () => {
  const res = ctxMenu.decodeFileUrlToPath('file:///E:/AI/My%20Docs/%E6%B5%8B%E8%AF%95.md#L12-L34');
  assert.strictEqual(res.path, 'E:\\AI\\My Docs\\测试.md');
  assert.strictEqual(res.line, 12);
  assert.strictEqual(res.endLine, 34);
});

test('decodeFileUrlToPath: UNC file:// URL', () => {
  const res = ctxMenu.decodeFileUrlToPath('file://wsl.localhost/Ubuntu/home/dev/app.py');
  assert.strictEqual(res.path, '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app.py');
});

test('stripLocationSuffix: handles :line:col, #L10-L20, (12,4) without breaking drive letter', () => {
  const a = ctxMenu.stripLocationSuffix('E:\\AI\\Agy\\runtime\\app.ts:42:10');
  assert.strictEqual(a.path, 'E:\\AI\\Agy\\runtime\\app.ts');
  assert.strictEqual(a.line, 42);
  assert.strictEqual(a.column, 10);

  const b = ctxMenu.stripLocationSuffix('C:\\proj\\main.cs(18, 4)');
  assert.strictEqual(b.path, 'C:\\proj\\main.cs');
  assert.strictEqual(b.line, 18);
  assert.strictEqual(b.column, 4);

  const c = ctxMenu.stripLocationSuffix('E:\\AI\\Agy\\README.md#L5-L20');
  assert.strictEqual(c.path, 'E:\\AI\\Agy\\README.md');
  assert.strictEqual(c.line, 5);
  assert.strictEqual(c.endLine, 20);
});

test('extractBestPathFromText: whole path with spaces inside inline code', () => {
  const info = ctxMenu.extractBestPathFromText('`C:\\Program Files\\Git\\bin\\git.exe`', { platform: 'win32' });
  assert.ok(info);
  assert.strictEqual(info.path, 'C:\\Program Files\\Git\\bin\\git.exe');
  assert.strictEqual(info.isLikelyFile, true);
  assert.strictEqual(info.filename, 'git.exe');
  assert.strictEqual(info.parentDir, 'C:\\Program Files\\Git\\bin');
});

test('extractBestPathFromText: path embedded in Chinese sentence with punctuation', () => {
  const text = '请先查看 E:\\AI\\Agy\\scripts\\manage_plugins.py，然后运行测试！';
  const info = ctxMenu.extractBestPathFromText(text, { platform: 'win32' });
  assert.ok(info);
  assert.strictEqual(info.path, 'E:\\AI\\Agy\\scripts\\manage_plugins.py');
});

test('extractPathsFromText: picks the path closest to caret offset when multiple exist', () => {
  const text = '对比 C:\\dirA\\alpha.js 和 D:\\dirB\\beta.ts 的区别';
  const secondIdx = text.indexOf('beta.ts');
  const picked = ctxMenu.extractBestPathFromText(text, { offset: secondIdx, platform: 'win32' });
  assert.ok(picked);
  assert.strictEqual(picked.path, 'D:\\dirB\\beta.ts');
});

test('extractBestPathFromText: supports ~, %USERPROFILE%, UNC/WSL and POSIX paths', () => {
  const home = ctxMenu.extractBestPathFromText('配置文件在 ~/.gemini/config/plugins 目录', { platform: 'win32' });
  assert.ok(home && home.kind === 'home');
  assert.strictEqual(home.path, '~/.gemini/config/plugins');

  const env = ctxMenu.extractBestPathFromText('%USERPROFILE%\\.gemini\\config\\config.json', { platform: 'win32' });
  assert.ok(env && env.kind === 'env');

  const unc = ctxMenu.extractBestPathFromText('\\\\wsl$\\Ubuntu\\home\\alice\\repo', { platform: 'win32' });
  assert.ok(unc && unc.kind === 'unc');
  assert.strictEqual(unc.isLikelyFile, false);

  const posix = ctxMenu.extractBestPathFromText('日志位于 /var/log/nginx/error.log 中', { platform: 'linux' });
  assert.ok(posix && posix.kind === 'posix-abs');
  assert.strictEqual(posix.path, '/var/log/nginx/error.log');
});

test('extractBestPathFromText: ignores HTTP/HTTPS URLs and ordinary text', () => {
  assert.strictEqual(ctxMenu.extractBestPathFromText('访问 https://github.com/KiriuKazurei/antigravity-plugins 查看'), null);
  assert.strictEqual(ctxMenu.extractBestPathFromText('当前版本 v1.0.0，时间 12:30'), null);
});

test('toFileUrl: encodes spaces and Unicode cleanly', () => {
  assert.strictEqual(
    ctxMenu.toFileUrl('E:\\AI\\My Folder\\说明.md'),
    'file:///E:/AI/My%20Folder/%E8%AF%B4%E6%98%8E.md'
  );
  assert.strictEqual(
    ctxMenu.toFileUrl('/Users/alice/my doc.txt'),
    'file:///Users/alice/my%20doc.txt'
  );
});

test('renderActionTemplate: replaces variables accurately', () => {
  const out = ctxMenu.renderActionTemplate('查看 {{filename}} ({{dir}}) | {{selection_encoded}}', {
    selectionText: 'a b',
    pathInfo: { path: 'E:\\AI\\Agy\\README.md', posixPath: 'E:/AI/Agy/README.md', dir: 'E:\\AI\\Agy', parentDir: 'E:\\AI\\Agy', filename: 'README.md' },
  });
  assert.strictEqual(out, '查看 README.md (E:\\AI\\Agy) | a%20b');
});

test('createMenuRegistry: priority ordering, enable/disable, clean separators and registerAction', () => {
  const reg = ctxMenu.createMenuRegistry({ disabledModules: ['mod-b'] });
  reg.registerModule({
    id: 'mod-c',
    name: 'C',
    priority: 30,
    getItems: () => [{ id: 'c1', label: 'C1' }],
  });
  reg.registerModule({
    id: 'mod-a',
    name: 'A',
    priority: 10,
    getItems: () => [{ id: 'a1', label: 'A1' }],
  });
  reg.registerModule({
    id: 'mod-b',
    name: 'B',
    priority: 20,
    getItems: () => [{ id: 'b1', label: 'B1' }],
  });
  reg.registerAction({
    id: 'ext-1',
    label: 'External Action',
    when: (ctx) => Boolean(ctx.flag),
    run: () => {},
  });

  const items1 = reg.buildMenuItems({ flag: true }, {});
  const ids1 = items1.map((i) => i.type === 'separator' ? '---' : i.id);
  assert.deepStrictEqual(ids1, ['a1', '---', 'c1', '---', 'ext-1']);

  reg.setModuleEnabled('mod-b', true);
  const items2 = reg.buildMenuItems({ flag: false }, {});
  const ids2 = items2.map((i) => i.type === 'separator' ? '---' : i.id);
  assert.deepStrictEqual(ids2, ['a1', '---', 'b1', '---', 'c1']);
});

test('pluginLoader.resolveSystemPath: resolves real files, ~ home, file:// URL and nearest parent', () => {
  const thisFile = __filename;
  const r1 = loader.resolveSystemPath(thisFile);
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.exists, true);
  assert.strictEqual(r1.isFile, true);

  const r2 = loader.resolveSystemPath(ctxMenu.toFileUrl(thisFile) + '#L1-L5');
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.exists, true);
  assert.strictEqual(path.resolve(r2.resolvedPath), path.resolve(thisFile));

  const rHome = loader.resolveSystemPath('~');
  assert.strictEqual(rHome.ok, true);
  assert.strictEqual(rHome.exists, true);
  assert.strictEqual(rHome.isDirectory, true);
  assert.strictEqual(path.resolve(rHome.resolvedPath), path.resolve(os.homedir()));

  const nonExist = path.join(__dirname, 'does_not_exist_dir', 'missing.txt');
  const rMissing = loader.resolveSystemPath(nonExist);
  assert.strictEqual(rMissing.ok, true);
  assert.strictEqual(rMissing.exists, false);
  assert.strictEqual(path.resolve(rMissing.nearestExistingParent), path.resolve(__dirname));
});

test('extractCommandFromText: recognizes CLI commands, prompts, env prefixes and PowerShell cmdlets', () => {
  const c1 = ctxMenu.extractCommandFromText('python scripts/manage_plugins.py install');
  assert.ok(c1);
  assert.strictEqual(c1.binary, 'python');
  assert.strictEqual(c1.command, 'python scripts/manage_plugins.py install');

  const c2 = ctxMenu.extractCommandFromText('$ git status --short');
  assert.ok(c2 && c2.binary === 'git' && c2.command === 'git status --short');

  const c3 = ctxMenu.extractCommandFromText('PS E:\\AI\\Agy> npm run build');
  assert.ok(c3 && c3.binary === 'npm' && c3.command === 'npm run build');

  const c4 = ctxMenu.extractCommandFromText('NODE_ENV=test pnpm test');
  assert.ok(c4 && c4.binary === 'pnpm');

  const c5 = ctxMenu.extractCommandFromText('Get-ChildItem -Path . -Force');
  assert.ok(c5);

  const c6 = ctxMenu.extractCommandFromText('./deploy.sh --prod');
  assert.ok(c6);
});

test('extractCommandFromText: does not misclassify versions, filenames, shortcuts or bare nouns', () => {
  assert.strictEqual(ctxMenu.extractCommandFromText('app.asar.staged'), null);
  assert.strictEqual(ctxMenu.extractCommandFromText('v2.4.0'), null);
  assert.strictEqual(ctxMenu.extractCommandFromText('Ctrl+R'), null);
  assert.strictEqual(ctxMenu.extractCommandFromText('python'), null);
  assert.strictEqual(ctxMenu.extractCommandFromText('https://github.com/a/b'), null);
});

test('convertNativeMenuItems & hasNativeCopyItem: preserves native ids, submenus, icons and danger semantics', () => {
  const clicked = [];
  const native = [
    { id: 'rename', label: 'Rename', accelerator: 'F2' },
    { id: 'pin', label: 'Pin', type: 'checkbox', checked: true },
    { type: 'separator' },
    {
      id: 'more',
      label: 'More',
      type: 'submenu',
      submenu: [{ id: 'copy', label: 'Copy' }],
    },
    { id: 'delete', label: 'Delete' },
  ];
  const converted = ctxMenu.convertNativeMenuItems(
    native,
    (id) => clicked.push(id),
    (lbl) => (lbl === 'Rename' ? '重命名' : lbl)
  );
  assert.strictEqual(converted.length, 5);
  assert.strictEqual(converted[0].label, '重命名');
  assert.strictEqual(converted[0].icon, 'edit');
  assert.strictEqual(converted[0].shortcut, 'F2');
  assert.strictEqual(converted[1].icon, 'check');
  assert.strictEqual(converted[2].type, 'separator');
  assert.strictEqual(converted[3].submenu[0].nativeId, 'copy');
  assert.strictEqual(converted[4].danger, true);
  assert.strictEqual(converted[4].icon, 'trash');

  converted[0].onClick();
  converted[3].submenu[0].onClick();
  assert.deepStrictEqual(clicked, ['rename', 'copy']);

  assert.strictEqual(ctxMenu.hasNativeCopyItem([{ id: 'copy', label: 'Copy' }]), true);
  assert.strictEqual(ctxMenu.hasNativeCopyItem([{ id: 'rename', label: '重命名' }]), false);
});

test('moduleMatchesZone & applyPlacementFolding: enforces zone scoping and folds configured items into submenu', () => {
  assert.strictEqual(ctxMenu.moduleMatchesZone(['workspace'], 'workspace'), true);
  assert.strictEqual(ctxMenu.moduleMatchesZone(['workspace'], 'sidebar'), false);
  assert.strictEqual(ctxMenu.moduleMatchesZone(['sidebar'], 'sidebar'), true);
  assert.strictEqual(ctxMenu.moduleMatchesZone(['all'], 'sidebar'), true);

  const reg = ctxMenu.createMenuRegistry({
    placement: { a2: 'submenu', b1: 'main' },
  });
  reg.registerModule({
    id: 'ws-only',
    name: 'WS',
    priority: 10,
    zones: ['workspace'],
    getItems: () => [
      { id: 'a1', label: 'A1' },
      { id: 'a2', label: 'A2' },
    ],
  });
  reg.registerModule({
    id: 'sb-only',
    name: 'SB',
    priority: 20,
    zones: ['sidebar'],
    getItems: () => [{ id: 's1', label: 'S1' }],
  });
  reg.registerModule({
    id: 'footer',
    name: 'Footer',
    priority: 999,
    zones: ['workspace'],
    alwaysOn: true,
    getItems: () => [{ id: 'ctx-open-settings', label: 'Settings' }],
  });

  const wsItems = reg.buildMenuItems({ zone: 'workspace' }, {});
  const wsIds = wsItems.map((i) => (i.type === 'separator' ? '---' : i.id));
  assert.deepStrictEqual(wsIds, ['a1', '---', 'more-actions-submenu', '---', 'ctx-open-settings']);
  const moreItem = wsItems.find((i) => i.id === 'more-actions-submenu');
  assert.strictEqual(moreItem.submenu.length, 1);
  assert.strictEqual(moreItem.submenu[0].id, 'a2');

  const sbItems = reg.buildMenuItems({ zone: 'sidebar' }, {});
  assert.deepStrictEqual(sbItems.map((i) => i.id), ['s1']);
});

test('stripAcceleratorMnemonic & detectCanonicalEditAction: handles mnemonics, roles, ids and zh variants', () => {
  assert.strictEqual(ctxMenu.stripAcceleratorMnemonic('&Paste'), 'Paste');
  assert.strictEqual(ctxMenu.stripAcceleratorMnemonic('Cu&t'), 'Cut');
  assert.strictEqual(ctxMenu.stripAcceleratorMnemonic('Save && Exit'), 'Save & Exit');

  assert.strictEqual(ctxMenu.detectCanonicalEditAction({ id: 'paste', label: 'Paste' }), 'paste');
  assert.strictEqual(ctxMenu.detectCanonicalEditAction({ role: 'paste', label: '&Paste' }), 'paste');
  assert.strictEqual(ctxMenu.detectCanonicalEditAction({ id: 'custom', label: '黏贴' }), 'paste');
  assert.strictEqual(ctxMenu.detectCanonicalEditAction({ id: 'edit-paste', label: '粘贴' }), 'paste');
  assert.strictEqual(ctxMenu.detectCanonicalEditAction({ id: 'paste-plain', label: 'Paste and Match Style' }), null);
  assert.strictEqual(ctxMenu.detectCanonicalEditAction({ id: 'edit-cut', label: '剪切' }), 'cut');
  assert.strictEqual(ctxMenu.detectCanonicalEditAction({ id: 'edit-copy', label: '复制' }), 'copy');
  assert.strictEqual(ctxMenu.detectCanonicalEditAction({ role: 'selectAll', label: 'Select &All' }), 'select-all');
  assert.strictEqual(ctxMenu.detectCanonicalEditAction({ id: 'paste', label: 'Paste', visible: false }), null);
});

test('inspectNativeMenuItems & convertNativeMenuItems: detects all edit actions and skips hidden items', () => {
  const native = [
    { id: 'cut', label: 'Cu&t', enabled: false },
    { id: 'copy', label: '&Copy' },
    { id: 'paste', label: '&Paste', role: 'paste' },
    { id: 'select-all', label: 'Select &All' },
    { id: 'hidden-item', label: 'Hidden', visible: false },
  ];
  const flags = ctxMenu.inspectNativeMenuItems(native);
  assert.deepStrictEqual(flags, {
    hasCopy: true,
    hasCut: true,
    hasPaste: true,
    hasSelectAll: true,
  });

  const converted = ctxMenu.convertNativeMenuItems(native, () => {}, (lbl) => ({
    Cut: '剪切',
    Copy: '复制',
    Paste: '粘贴',
    'Select All': '全选',
  }[lbl] || lbl));
  assert.strictEqual(converted.length, 4);
  assert.strictEqual(converted[0].disabled, true);
  assert.deepStrictEqual(converted.map((i) => i.label), ['剪切', '复制', '粘贴', '全选']);
});

test('mergeNativeAndExtensionItems & dedupeMenuItems: prevents duplicate Paste/Cut/Copy/SelectAll', () => {
  const nativeConverted = [
    { id: 'native:cut', nativeId: 'cut', label: '剪切' },
    { id: 'native:copy', nativeId: 'copy', label: '复制' },
    { id: 'native:paste', nativeId: 'paste', label: '粘贴' },
    { id: 'native:paste-plain', nativeId: 'paste-plain', label: '粘贴并匹配样式' },
    { id: 'native:select-all', nativeId: 'select-all', label: '全选' },
  ];
  // 模拟即使扩展层仍意外产出重复基础编辑项，合并后也绝不会出现两个粘贴
  const extItems = [
    { id: 'edit-copy', label: '复制' },
    { id: 'edit-cut', label: '剪切' },
    { id: 'edit-paste', label: '粘贴' },
    { id: 'edit-paste-dup', label: '黏贴' },
    { id: 'edit-select-all', label: '全选' },
    { type: 'separator' },
    { id: 'ctx-open-settings', label: '自定义右键菜单…' },
  ];

  const merged = ctxMenu.mergeNativeAndExtensionItems(nativeConverted, extItems);
  const labels = merged.map((i) => (i.type === 'separator' ? '---' : i.label));
  assert.deepStrictEqual(labels, ['剪切', '复制', '粘贴', '粘贴并匹配样式', '全选', '---', '自定义右键菜单…']);
  // 确认保留的是原生粘贴而非扩展粘贴
  const pasteItems = merged.filter((i) => i.label === '粘贴' || i.label === '黏贴');
  assert.strictEqual(pasteItems.length, 1);
  assert.strictEqual(pasteItems[0].id, 'native:paste');

  // 原生自身重复传入两个粘贴也应被清洗
  const dupNative = ctxMenu.dedupeMenuItems([
    { id: 'native:paste-1', label: '粘贴' },
    { id: 'native:paste-2', role: 'paste', label: 'Paste' },
    { type: 'separator' },
    { type: 'separator' },
    { id: 'sub', label: '更多', submenu: [{ id: 'a', label: '粘贴' }, { id: 'b', label: '粘贴' }] },
  ]);
  assert.strictEqual(dupNative.filter((i) => i.label === '粘贴' || i.label === 'Paste').length, 1);
  assert.strictEqual(dupNative.find((i) => i.id === 'sub').submenu.length, 1);
});

test('getImageExtensionFromMime & pickPreferredImageMime: prefers png/jpeg/webp/gif and maps extensions', () => {
  assert.strictEqual(ctxMenu.getImageExtensionFromMime('image/png'), 'png');
  assert.strictEqual(ctxMenu.getImageExtensionFromMime('image/jpeg; charset=binary'), 'jpg');
  assert.strictEqual(ctxMenu.getImageExtensionFromMime('image/webp'), 'webp');
  assert.strictEqual(ctxMenu.getImageExtensionFromMime('image/svg+xml'), 'svg');

  assert.strictEqual(ctxMenu.pickPreferredImageMime(['text/html', 'image/bmp', 'image/png']), 'image/png');
  assert.strictEqual(ctxMenu.pickPreferredImageMime(['text/plain', 'image/jpeg', 'image/webp']), 'image/jpeg');
  assert.strictEqual(ctxMenu.pickPreferredImageMime(['text/plain', 'text/html']), null);
});

test('executeMenuItemAction: resolves native item id before onDismiss and settles null for extension items', () => {
  // 场景 1：点击原生菜单项（如 Paste / Rename），必须在 onDismiss 之前拿到原生 id
  let settledVal = 'PENDING';
  const finish = (val) => {
    if (settledVal === 'PENDING') settledVal = val;
  };
  let closeSuppressed = null;
  const fakeClose = (opts) => {
    closeSuppressed = Boolean(opts && opts.suppressDismiss);
    if (!closeSuppressed) finish(null);
  };
  const nativeConverted = ctxMenu.convertNativeMenuItems(
    [{ id: 'paste', label: 'Paste' }],
    (id) => finish(id)
  );
  ctxMenu.executeMenuItemAction(nativeConverted[0], fakeClose, () => finish(null));
  assert.strictEqual(closeSuppressed, true);
  assert.strictEqual(settledVal, 'paste');

  // 场景 2：点击扩展菜单项（不调用原生 finish(id)），onDismiss 仍需在 finally 中安全收尾，防止主进程 IPC 挂起
  let extSettled = 'PENDING';
  let extRan = false;
  const extFinish = (val) => {
    if (extSettled === 'PENDING') extSettled = val;
  };
  ctxMenu.executeMenuItemAction(
    { id: 'ext-action', label: 'Ext', onClick: () => { extRan = true; } },
    (opts) => { if (!(opts && opts.suppressDismiss)) extFinish(null); },
    () => extFinish(null)
  );
  assert.strictEqual(extRan, true);
  assert.strictEqual(extSettled, null);
});

test('openExternalUrl only dispatches HTTP(S) to the browser', () => {
  const opened = [];
  global.window = { open: url => opened.push(url) };
  try {
    for (const url of ['file:///example', 'mailto:a@example.com', 'custom://example', 'HTTPS://example.org']) {
      ctxMenu.openExternalUrl(url);
    }
    assert.deepStrictEqual(opened, ['HTTPS://example.org']);
  } finally {
    delete global.window;
  }
});

async function testBrowserMenu() {
  const vm = require('vm');
  const listeners = new Map();
  const layers = new Map();
  const makeElement = () => ({
    style: {}, children: [], handlers: {}, setAttribute() {}, remove() {},
    addEventListener(type, fn) { this.handlers[type] = fn; },
    appendChild(el) { this.children.push(el); },
    getBoundingClientRect() { return { top: 1, left: 1, right: 2, height: 1, width: 1 }; },
    attachShadow() { return { getElementById(id) {
      if (!layers.has(id)) layers.set(id, makeElement());
      return layers.get(id);
    } }; },
  });
  const window = {
    __AGY_SYSTEM_BRIDGE__: { url: 'http://localhost', token: 'test' },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  let saved;
  const document = { createElement: makeElement, getElementById: () => null, documentElement: makeElement() };
  vm.runInNewContext(fs.readFileSync(require.resolve('./context-menu.js'), 'utf8'), {
    window, document, console, navigator: { language: 'en' },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, config: null }) }),
    localStorage: { getItem: () => null, setItem: (_, value) => { saved = JSON.parse(value); } },
  });
  await new Promise(resolve => setImmediate(resolve));
  window.__AGY_CONTEXT_MENU__.setModuleEnabled('test', true);
  assert.strictEqual(saved.prefs.showPathPreview, false);
  assert.ok(saved.customActions.some(action => action.id === 'custom-explain-path'));

  const dismissed = window.__AGY_SHOW_UNIFIED_CONTEXT_MENU__([
    { id: 'more', label: 'More', submenu: [{ id: 'one', label: 'One' }] },
  ]);
  const menus = layers.get('menu-layer').children;
  const main = menus[0];
  main.children[0].handlers.mouseenter();
  const scroll = listeners.get('scroll');
  for (const el of [main, menus[1]]) {
    scroll({ composedPath: () => [el.children[0], el] });
    assert.strictEqual(listeners.get('scroll'), scroll, 'scroll inside menu must keep it open');
  }
  scroll({ composedPath: () => [document, window] });
  assert.strictEqual(listeners.has('scroll'), false);
  assert.strictEqual(await dismissed, null);
}

testBrowserMenu().then(() => console.log(`All ${passed + 1} tests passed!`)).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
