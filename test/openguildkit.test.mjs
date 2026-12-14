import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { configuredOpenGuildKit, createOpenGuildKitDraft } from '../lib/openguildkit.mjs';

const serverFile = new URL('../server.mjs', import.meta.url);

async function fixture(t, enabled) {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), 'fronteditor-ogk-')));
  const project = path.join(parent, 'project');
  await mkdir(path.join(project, '.openguildkit'), { recursive: true });
  await writeFile(path.join(project, '.openguildkit/project.json'), '{}');
  await writeFile(path.join(project, 'index.html'), '<button id="submit">Bouton</button>');
  const recorded = path.join(parent, 'args.json');
  const executable = enabled ? path.join(parent, 'openguildkit') : '';
  if (enabled) {
    await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));
const id = process.argv.find((arg) => arg.startsWith('--id=')).slice(5);
const tasks = require('node:path').join(process.argv[3], '.openguildkit', 'tasks');
fs.mkdirSync(tasks, {recursive:true});
const record = { id, status: 'draft', brief: process.argv.at(-1), intent: { criteria: [{id:'c1', text:'Visible'}] } };
fs.writeFileSync(require('node:path').join(tasks, id + '.json'), JSON.stringify(record), {flag:'wx'});
console.log(id);
`, { mode: 0o700 });
  }
  const child = spawn(process.execPath, [fileURLToPath(serverFile)], {
    cwd: parent, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PORT: '0', FRONTEDITOR_SETTINGS_DIR: parent, FRONTEDITOR_OPENGUILDKIT_EXECUTABLE: executable },
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    await rm(parent, { recursive: true, force: true });
  });
  const reader = createInterface({ input: child.stdout });
  const { value } = await reader[Symbol.asyncIterator]().next();
  reader.close();
  assert.ok(value, 'AgentFrontEditor start');
  const origin = value.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const initial = await (await fetch(origin + '/api/config')).json();
  const open = await fetch(origin + '/api/project', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ directory: project, url: 'http://localhost:5173/' }),
  });
  assert.equal(open.status, 200);
  const config = await open.json();
  async function draft(data, overrides = {}) {
    const response = await fetch(origin + '/api/openguildkit/drafts', {
      method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-fronteditor-project': config.project.id, ...overrides },
      body: JSON.stringify(data),
    });
    return { status: response.status, ...(await response.json()) };
  }
  return { project, initial, config, draft, recorded, parent };
}

const input = {
  attempt: 'a'.repeat(32),
  objective: '--goal visible & nothing else',
  criteria: ['Visible à 390 px', '--file=/outside'],
  selection: { kind: 'element', selector: '#submit', html: '<secret>' },
  source: { path: 'index.html', line: 1, excerpt: 'SECRET' },
  directory: '/outside',
};

test('OpenGuildKit remains opt-in and requests need the explicit editor origin and active project', async (t) => {
  assert.equal(configuredOpenGuildKit('openguildkit'), null);
  const { initial, config, draft } = await fixture(t, false);
  assert.equal(initial.project.openGuildKitEnabled, undefined);
  assert.equal(config.project.openGuildKitEnabled, undefined);
  assert.equal((await draft(input)).status, 503);
  assert.equal((await draft(input, { origin: '' })).status, 403);
  assert.equal((await draft(input, { origin: 'https://example.test' })).status, 403);
  assert.equal((await draft(input, { 'x-fronteditor-project': initial.project.id })).status, 409);
});

test('Local draft uses the exact scoped task new argv and ignores code and client project paths',
  { skip: process.platform === 'win32' }, async (t) => {
    const { initial, config, draft, project, recorded, parent } = await fixture(t, true);
    assert.equal(initial.project.openGuildKitEnabled, undefined);
    assert.equal(config.project.openGuildKitEnabled, true);
    await writeFile(path.join(parent, 'other.html'), '<p>outside</p>');
    await symlink(path.join(parent, 'other.html'), path.join(project, 'linked.html'));
    for (const bad of ['../other.html', '/other.html', 'C:/other.html', 'linked.html', 'sub/*.html']) {
      assert.equal((await draft({ ...input, source: { path: bad } })).status, 400, bad);
    }
    assert.equal((await draft({ ...input, selection: { kind: 'element', selector: '#a\n#b' } })).status, 400);
    assert.equal((await draft({ ...input, criteria: [] })).status, 400);
    await assert.rejects(readFile(recorded), { code: 'ENOENT' });
    assert.equal((await draft({...input, attempt:'../draft'})).status,400);
    const first = await draft(input);
    assert.equal(first.status, 201);
    assert.match(first.id, /^fronteditor-[0-9a-f]{24}$/);
    assert.deepEqual(await draft(input), first);
    assert.deepEqual(JSON.parse(await readFile(recorded, 'utf8')), [
      '--project', project, 'task', 'new', `--id=${first.id}`, '--rationale=FrontEditor : Sélecteur #submit ; fichier proposé : index.html:1',
      '--scope=index.html', '--criterion=Visible à 390 px', '--criterion=--file=/outside', '--', '--goal visible & nothing else',
    ]);
    assert.equal(await readFile(path.join(project, 'index.html'), 'utf8'), '<button id="submit">Bouton</button>');
    const deep = ['html', 'body', ...Array(9).fill('div:nth-of-type(1)'), 'button'].join(' > ');
    assert.ok(deep.length > 180);
    assert.equal((await draft({ ...input, selection: { kind: 'element-without-selector', selector: deep } })).status, 400);
    assert.equal((await draft({ ...input, selection: { kind: 'element-without-selector' } })).status, 201);
    const boundedArgs = JSON.parse(await readFile(recorded, 'utf8'));
    assert.ok(boundedArgs.includes('--rationale=FrontEditor : Élément sélectionné (sélecteur trop long) ; fichier proposé : index.html:1'));
    assert.ok(boundedArgs.includes('--scope=index.html'));
    assert.equal(boundedArgs.some((arg) => arg.includes('nth-of-type')), false);
    const independent = await draft({...input, attempt:'b'.repeat(32)});
    assert.equal(independent.status,201);
    assert.notEqual(independent.id,first.id);
    await mkdir(path.join(project, '[slug]'));
    await writeFile(path.join(project, '[slug]', 'view.tsx'), '');
    assert.equal((await draft({ ...input, source: { path: '[slug]/view.tsx' } })).status, 201);
    const args = JSON.parse(await readFile(recorded, 'utf8'));
    assert.equal(args.some((arg) => arg.startsWith('--scope=')), false);
    assert.ok(args.some((arg) => arg.endsWith('fichier proposé : [slug]/view.tsx')));

  });

test('a retry acknowledges only a readable draft with the expected ID, never a partial or advanced task', async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'fronteditor-retry-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const folder = path.join(directory, '.openguildkit');
  await mkdir(path.join(folder, 'tasks'), { recursive: true });
  await writeFile(path.join(folder, 'project.json'), '{}');
  const data = { attempt: 'a'.repeat(32), objective: 'Go', criteria: ['Visible'], selection: { kind: 'region' } };
  const key = JSON.stringify([data.attempt, '--rationale=FrontEditor : Zone de l’aperçu web', '--criterion=Visible', '--', 'Go']);
  const id = 'fronteditor-' + createHash('sha256').update(key).digest('hex').slice(0, 24);
  const record = { id, status: 'draft', brief: 'Go', intent: { criteria: [{ id: 'c1', text: 'Visible' }] } };
  const taskFile = path.join(folder, 'tasks', id + '.json');
  const retry = () => createOpenGuildKitDraft({
    executable: path.join(directory, 'missing-cli'), project: { directory, url: 'http://localhost:5173/' },
    data, trustedDirectory: directory, active: () => true,
  });
  for (const invalid of ['{', '{}', JSON.stringify({ ...record, id: 'different' }),
    JSON.stringify({ ...record, status: 'approved' }), JSON.stringify({ ...record, intent: {} }),
    JSON.stringify(record) + ' '.repeat(65536)]) {
    await writeFile(taskFile, invalid);
    await assert.rejects(retry(), { status: 409 });
    assert.equal(await readFile(taskFile, 'utf8'), invalid);
  }
  await writeFile(taskFile, JSON.stringify(record));
  assert.deepEqual(await retry(), { id });
});
