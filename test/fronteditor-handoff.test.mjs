import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { appendDraft, createDraftStore, decodeDraft, draftKey } from '../public/drafts.js';

const read = (file) => readFileSync(new URL('../integrations/' + file, import.meta.url));
const binary = read('akasha/fronteditor/plugin.wasm');
const module = new WebAssembly.Module(binary);
const os = 'akasha-os/fronteditor.aospkg/';
const prefix = '#fronteditor=v1.';
const link = (text) => prefix + Buffer.from(text).toString('base64url');

function invoke(payload, isOs = false) {
  const guest = new WebAssembly.Instance(module).exports;
  const bytes = Buffer.from(JSON.stringify(payload));
  let offset = isOs ? guest.alloc(bytes.length) : guest.buffer_ptr();
  new Uint8Array(guest.memory.buffer, offset, bytes.length).set(bytes);
  let length;
  if (isOs) {
    const result = guest.invoke(offset, bytes.length);
    offset = Number(result >> 32n);
    length = Number(result & 0xffffffffn);
  } else {
    length = guest.run(bytes.length);
    assert.ok(length < 600);
  }
  return JSON.parse(Buffer.from(guest.memory.buffer, offset, length).toString());
}

const plugin = (args, extra = {}) => invoke({ tool: 'plugin.call', plugin_id: 'fronteditor', action: null, args, ...extra });
const prepare = (args) => invoke({ tool: 'fronteditor.prepare', args }, true);

test('same capability-free binary, verified manifest, declarative form and bound result', () => {
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  assert.deepEqual(read(os + 'module.wasm'), binary);
  assert.match(read('akasha/fronteditor/manifest.toml').toString(), /^permissions = \[\]$/m);
  const manifest = JSON.parse(read(os + 'manifest.yaml'));
  assert.equal(manifest.hash, createHash('sha256').update(binary).digest('hex'));
  assert.deepEqual(manifest.permissions.required_caps, []);
  assert.equal(manifest.ui.mode, 'declarative_ui');
  const widgets = JSON.parse(read(os + manifest.ui.entry)).root.children;
  assert.equal(widgets.find(({ kind }) => kind === 'form').tool, manifest.tools[0].name);
  assert.equal(widgets.find(({ kind }) => kind === 'table').bind, manifest.tools[0].name);
  assert.deepEqual(prepare({}), { ok: true, result: { rows: [] } });
});

test('both guest entry points round-trip plain UTF-8 through the actual editor decoder', () => {
  for (const text of ['Agrandis le bouton', 'Équipe 🎯 + # / & <b>test</b>', 'é'.repeat(160)]) {
    const result = plugin(text.split(' '));
    assert.deepEqual(result, { ok: true, status: 'draft', url: 'http://127.0.0.1:4173/' + link(text) });
    assert.equal(prepare({ request: text }).result.rows[0].url, result.url);
    const url = new URL(result.url);
    assert.equal(url.search, '');
    assert.equal(decodeDraft(url.hash), text);
  }
});

test('refuse unsupported calls, additional parameters and non-text requests', () => {
  for (const text of ['', ' ', 'é'.repeat(161), 'a\nb', 'x\u202e', 'x\u2028', 'x\x00', 'x\ufeff']) {
    assert.equal(plugin([text]).ok, false);
    assert.equal(prepare({ request: text }).ok, false);
    assert.equal(decodeDraft(link(text)), null);
  }
  for (const args of [[], null, true, [12], { request: 'foo' }]) assert.equal(plugin(args).ok, false);
  for (const args of [null, [], ['foo'], { request: null }, { request: 'foo', project: '.' }, { command: 'foo' }]) {
    assert.equal(prepare(args).ok, false);
  }
  for (const overrides of [{ action: 'send' }, { plugin_id: 'other' }, { command: 'foo' }, { tool: 'other' }]) {
    assert.equal(plugin(['foo'], overrides).ok, false);
  }
  assert.equal(invoke({ tool: 'other', args: {} }, true).ok, false);
  assert.equal(invoke(['fronteditor.prepare', { request: 'foo' }], true).ok, false);
});

test('reject invalid, malformed and noncanonical fragments instead of guessing', () => {
  for (const value of ['#other', '#fronteditor=v2.YQ', prefix, prefix + 'YQ==', prefix + 'YR',
    prefix + '_w', prefix + 'x', prefix + 'YQ&submit=true', prefix + 'A'.repeat(428)]) {
    assert.equal(decodeDraft(value), null);
  }
});

test('draft identity survives reload without crossing projects, platforms or targets', () => {
  const project = { directory: '/a', url: 'http://localhost:3000', id: 'foo' };
  const key = draftKey(project);
  assert.equal(key, draftKey({ ...project, id: 'bar' }));
  assert.notEqual(key, draftKey({ ...project, directory: '/b' }));
  assert.notEqual(key, draftKey({ ...project, url: 'http://localhost:3001' }));
  assert.notEqual(key, draftKey({ ...project, kind: 'native', processName: project.url }));
  assert.equal(appendDraft('avant', 'suite', 11), 'avant\nsuite');
  assert.equal(appendDraft('avant\n', 'suite', 11), 'avant\nsuite');
  assert.equal(appendDraft('avant', 'suite', 10), null);
  assert.equal(appendDraft('', 'suite', 5), 'suite');
});

test('project switches retain unsaved edits and clears when session storage refuses writes', () => {
  const a = { directory: '/a', url: 'http://localhost:3000' };
  const b = { ...a, directory: '/b' };
  const values = new Map();
  let denied = false;
  const store = createDraftStore(() => {
    if (denied) throw new Error('Storage disabled');
    return {
      getItem: (key) => values.get(key),
      setItem(key, value) {
        if (value === 'New') throw new Error('Quota exceeded');
        values.set(key, value);
      },
      removeItem: (key) => values.delete(key),
    };
  });
  store.write(a, 'Old');
  store.write(a, 'New');
  assert.equal(store.read(b), '');
  assert.equal(store.read(a), 'New');
  denied = true;
  store.write(b, 'Other project');
  store.write(a, '');
  assert.equal(store.read(b), 'Other project');
  denied = false;
  assert.equal(store.read(a), '');
  store.write(b, 'Saved again');
  assert.equal(values.get(draftKey(b)), 'Saved again');
  assert.equal(store.read(b), 'Saved again');
});
