const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Drive the panel's registered DOM listeners while returning a stale server copy.
async function checkDraft(creating) {
  const nodes = new Map();
  function element(id) {
    if (!nodes.has(id)) {
      nodes.set(id, {
        id, dataset: {}, listeners: {}, innerHTML: '',
        addEventListener(type, listener) { this.listeners[type] = listener; },
        closest() { return this; },
        hasAttribute() { return false; },
        focus() {},
      });
    }
    return nodes.get(id);
  }
  const data = { snippets: [{ id: 'saved', title: 'Server copy', content: 'Old text' }] };
  const fetch = async () => ({ json: async () => ({ structuredContent: data }) });
  const script = require.resolve('../sidecars/snippets_panel/app.js');
  vm.runInNewContext(fs.readFileSync(script, 'utf8'), {
    window: { fetch }, document: { getElementById: element },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const click = (id) => element('app').listeners.click({ target: element(id) });
  if (creating) await click('sn-new-btn');
  const detail = element('sn-detail');
  const title = element('sn-f-title');
  title.value = 'Unsaved title';
  detail.listeners.input?.({ target: title });
  const pin = element('sn-f-pin');
  pin.checked = true;
  detail.listeners.change?.({ target: pin });
  const originalForm = detail.innerHTML;
  await click('sn-refresh-btn');
  // Force the editor to render its current draft again.
  if (!creating) await click('sn-del-btn');
  if (!creating || detail.innerHTML !== originalForm) {
    assert.match(detail.innerHTML, /Unsaved title/);
    assert.match(detail.innerHTML, /id="sn-f-pin" checked/);
  }
  if (creating) assert.doesNotMatch(detail.innerHTML, /sn-del-btn/);
}

Promise.all([checkDraft(true), checkDraft(false)]).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
