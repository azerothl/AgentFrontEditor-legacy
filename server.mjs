import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { applyRequest, findAgent } from './lib/agent.mjs';
import { browseDirectories, DirectoryError } from './lib/directories.mjs';
import { runHttpAgent, testHttpProvider } from './lib/http-agent.mjs';
import { createLauncher, LaunchError } from './lib/launcher.mjs';
import { ensureNative } from './lib/native-launch.mjs';
import {
  findNativeWindow, listNativeWindows, NativeWindowError, nativeSnapshot, nativeWindowKey, restoreNativeWindow,
} from './lib/native.mjs';
import {
  createSettingsStore, describeAgent, describeSettings, isProvider, providerName,
  redactSecrets, SettingsError, verifySettingsRevision,
} from './lib/settings.mjs';
import { explicitSource, inside, listFiles, relativePath, resolveSelection } from './lib/source.mjs';
import { configuredOpenGuildKit, createOpenGuildKitDraft, OpenGuildKitError } from './lib/openguildkit.mjs';

const root = await realpath(fileURLToPath(new URL('.', import.meta.url)));
const publicRoot = path.join(root, 'public');
const bridgeFile = await readFile(new URL('./lib/preview-bridge.js', import.meta.url));
const [codex, claude, settingsStore] = await Promise.all([
  findAgent('codex'), findAgent('claude'), createSettingsStore(),
]);
const cli = { codex, claude };
const openGuildKit = configuredOpenGuildKit();
const launcher = createLauncher();
const host = '127.0.0.1';
const localHosts = new Set([host, 'localhost', '[::1]']);
const requestPort = Number(process.env.PORT ?? 4173);
const reservedPath = '/__fronteditor/bridge.js';
const mime = {
  '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
};
const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailers', 'transfer-encoding', 'upgrade']);

let editorPort;
let previewPort;
let project;
let agentBusy = false;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function demoProject() {
  return {
    id: randomUUID(), name: 'Atelier', directory: root, route: '/demo/',
    url: `http://${host}:${editorPort}/demo/`, demo: true,
  };
}

function describeProject() {
  const launch = project.launchId && settingsStore.read().launches.find(({ id }) => id === project.launchId);
  const fields = launch ? { launchCommand: launch.command } : {};
  if (openGuildKit && !project.demo && project.kind !== 'native') fields.openGuildKitEnabled = true;
  if (project.kind === 'native') {
    const { nativeProcessId, nativeProcessStartTime, ...description } = project;
    return { ...description, ...fields };
  }
  return { ...project, ...fields, previewUrl: `http://${host}:${previewPort}${project.route}` };
}

function editorConfig() {
  return { project: describeProject(), ...describeAgent(settingsStore.read(), cli) };
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(value));
}

async function body(request, maxBytes = 64 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new RequestError(415, 'Envoie les données au format JSON.');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxBytes) throw new RequestError(413, 'La demande dépasse la taille maximale.');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error();
    return data;
  } catch {
    throw new RequestError(400, 'La demande contient du JSON invalide.');
  }
}

function projectUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new RequestError(400, 'Saisis une URL locale valide, par exemple http://localhost:3000.');
  }
  if (!localHosts.has(url.hostname) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new RequestError(400, 'Utilise une URL HTTP ou HTTPS de localhost, 127.0.0.1 ou [::1].');
  }
  if ([String(editorPort), String(previewPort)].includes(url.port)) {
    throw new RequestError(400, 'Choisis le port du projet à ouvrir.');
  }
  return url;
}

function launchCommand(value = '') {
  if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x1f]/.test(value)) {
    throw new RequestError(400, 'La commande de lancement doit tenir sur une ligne de 2 048 caractères maximum.');
  }
  return value.trim();
}

function applicationName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\.exe$/i, '') : '';
  if (!name || name.length > 100 || /[\x00-\x1f\\/:*?"<>|]/.test(name)) {
    throw new RequestError(400, 'Indiquez le nom du processus Windows, par exemple MonApplication.exe.');
  }
  return name;
}

function savedLaunch(data) {
  if (data.launchId === undefined) return null;
  if (data.demo || typeof data.launchId !== 'string') throw new RequestError(400, 'Référence de lancement invalide.');
  const entry = settingsStore.read().launches.find(({ id }) => id === data.launchId);
  const target = data.kind === 'native' ? applicationName(data.processName).toLowerCase() : data.url;
  if (!entry || entry.kind !== data.kind || entry.directory !== data.directory || entry.target !== target) {
    throw new RequestError(409, 'La commande enregistrée ne correspond plus à ce projet. Vérifiez ses paramètres.');
  }
  return entry;
}

async function openProject(data, command, canStart) {
  if (agentBusy) throw new RequestError(409, 'Attends la fin de la modification avant de changer de projet.');
  if (data.demo === true) return demoProject();
  if (data.kind !== undefined && !['web', 'native'].includes(data.kind)) {
    throw new RequestError(400, 'Choisissez une application web ou une application Windows.');
  }
  if (typeof data.directory !== 'string' || !path.isAbsolute(data.directory.trim())) {
    throw new RequestError(400, 'Saisis le chemin absolu du dossier source du projet.');
  }
  let directory;
  try {
    directory = await realpath(data.directory.trim());
    if (!(await stat(directory)).isDirectory()) throw new Error();
  } catch {
    throw new RequestError(400, 'Ce dossier est introuvable. Vérifie le chemin du projet.');
  }
  if (directory === path.parse(directory).root) throw new RequestError(400, 'Choisis un dossier de projet.');
  if (data.launchId && data.directory !== directory) throw new RequestError(409, 'Le dossier du projet a changé. Vérifiez la commande de lancement.');
  const options = { directory, command, canStart };
  const base = { id: randomUUID(), name: path.basename(directory), directory };
  if (data.launchId) base.launchId = data.launchId;
  if (data.kind === 'native') {
    let window;
    if (command && (data.launchId || !data.windowId)) {
      window = await ensureNative({
        ...options, launcher, windowKey: data.windowKey, processName: applicationName(data.processName),
      });
    } else {
      window = data.restoreFrom !== undefined
        ? await restoreNativeWindow(data.windowKey)
        : await findNativeWindow(data.windowId);
    }
    if (command) applicationName(window.processName);
    return {
      ...base, kind: 'native',
      windowId: window.id, windowKey: nativeWindowKey(window), title: window.title, processName: window.processName, route: null,
      nativeProcessId: window.processId, nativeProcessStartTime: window.processStartTime,
    };
  }
  const url = projectUrl(data.url);
  if (command) await launcher.ensureWeb({ ...options, url: url.href });
  return { ...base, route: `${url.pathname}${url.search}${url.hash}`, url: url.href };
}

function verifyApiRequest(request) {
  const origin = `http://${request.headers.host}`;
  const fetchSite = request.headers['sec-fetch-site'];
  if (request.headers.origin && request.headers.origin !== origin || fetchSite && !['same-origin', 'none'].includes(fetchSite)) {
    throw new RequestError(403, 'Ouvre cette action dans AgentFrontEditor.');
  }
}

function currentProjectFor(request) {
  if (request.headers['x-fronteditor-project'] !== project.id) {
    throw new RequestError(409, 'Le projet actif a changé. Actualise AgentFrontEditor avant de continuer.');
  }
  return project;
}

function httpSettings(settings, kind) {
  return { ...settings.providers[kind], kind };
}

function providerError(error, settings) {
  return redactSecrets(error?.message || 'Une erreur est survenue pendant la connexion.', settings);
}

async function api(request, response, url) {
  verifyApiRequest(request);
  const requestKey = `${request.method} ${url.pathname}`;
  if (requestKey === 'GET /api/config') {
    return json(response, 200, editorConfig());
  }
  if (requestKey === 'GET /api/directories') {
    return json(response, 200, await browseDirectories(root, url.searchParams.get('path')));
  }
  if (requestKey === 'GET /api/settings') {
    return json(response, 200, describeSettings(settingsStore.read(), cli));
  }
  if (requestKey === 'POST /api/settings') {
    const saved = await settingsStore.saveProviders(await body(request));
    return json(response, 200, describeSettings(saved, cli));
  }
  if (requestKey === 'POST /api/settings/skills') {
    const saved = await settingsStore.saveSkills(await body(request, 256 * 1024));
    return json(response, 200, describeSettings(saved, cli));
  }
  if (requestKey === 'POST /api/settings/test') {
    const data = await body(request);
    const settings = settingsStore.read();
    verifySettingsRevision(settings, data.settingsRevision);
    const provider = data.provider ?? settings.provider;
    if (!isProvider(provider)) throw new RequestError(400, 'Ce moteur est inconnu.');
    if (provider === 'codex' || provider === 'claude') {
      if (!cli[provider]) throw new RequestError(503, `${providerName(provider)} est introuvable. Installez le CLI, puis redémarrez AgentFrontEditor.`);
      return json(response, 200, {
        message: `${providerName(provider)} est détecté. Sa connexion au compte sera vérifiée lors de la première demande.`,
      });
    }
    try {
      const { message, models } = await testHttpProvider(httpSettings(settings, provider));
      return json(response, 200, {
        message: redactSecrets(message || 'Connexion au serveur réussie.', settings),
        models: models?.map((model) => redactSecrets(model, settings)),
      });
    } catch (error) {
      throw new RequestError(502, providerError(error, settings));
    }
  }
  if (requestKey === 'GET /api/native/windows') {
    const windows = await listNativeWindows();
    return json(response, 200, { windows: windows.map(({ id, title, processName }) => ({ id, title, processName })) });
  }
  if (requestKey === 'GET /api/native/snapshot') {
    const currentProject = currentProjectFor(request);
    if (currentProject.kind !== 'native') throw new RequestError(409, 'Ouvrez une application Windows avant de capturer son aperçu.');
    const snapshot = await nativeSnapshot(currentProject);
    if (currentProject !== project) throw new RequestError(409, 'Le projet actif a changé. Actualise AgentFrontEditor avant de continuer.');
    return json(response, 200, snapshot);
  }
  if (requestKey === 'GET /api/files') {
    const currentProject = currentProjectFor(request);
    const files = await listFiles(currentProject.directory);
    return json(response, 200, { files: files.map((file) => relativePath(currentProject.directory, file)).sort() });
  }
  if (requestKey === 'POST /api/project') {
    const data = await body(request);
    // Another tab may have selected a project while a startup request was in flight.
    const superseded = () => data.restoreFrom !== undefined && (!project.startup || data.restoreFrom !== project.id);
    if (superseded()) return json(response, 200, editorConfig());
    const editing = data.launchCommand !== undefined;
    // A restore can refer to an existing local command, never supply a command from browser storage.
    if (editing && (data.restoreFrom !== undefined || data.launchId !== undefined || data.demo)) {
      throw new RequestError(400, 'Modifiez la commande depuis le formulaire du projet.');
    }
    if (editing || data.launchId !== undefined) {
      if (request.headers.origin !== `http://${request.headers.host}`) {
        throw new RequestError(403, 'Ouvrez ce projet depuis AgentFrontEditor.');
      }
      if (data.restoreFrom === undefined) currentProjectFor(request);
    }
    const saved = savedLaunch(data);
    const command = launchCommand(saved ? saved.command : data.launchCommand);
    const previous = project;
    const canStart = () => !response.destroyed && !agentBusy && previous === project;
    let opened;
    try {
      opened = await openProject(data, command, canStart);
    } catch (error) {
      if (saved && error.status) return json(response, error.status, { error: error.message, launchCommand: saved.command });
      throw error;
    }
    if (superseded()) return json(response, 200, editorConfig());
    if ((editing || saved) && !canStart()) throw new RequestError(409, 'Le projet actif a changé pendant le lancement. Actualisez la page.');
    if (editing) {
      const entry = await settingsStore.saveLaunch({
        directory: opened.directory, kind: opened.kind || 'web',
        target: opened.url ?? opened.processName.toLowerCase(), command,
      });
      if (!canStart()) throw new RequestError(409, 'Le projet actif a changé pendant l’enregistrement. Actualisez la page.');
      if (entry) opened.launchId = entry.id;
    }
    if (agentBusy) throw new RequestError(409, 'Attends la fin de la modification avant de changer de projet.');
    project = opened;
    return json(response, 200, editorConfig());
  }
  if (requestKey === 'POST /api/resolve') {
    const data = await body(request);
    const currentProject = currentProjectFor(request);
    const source = data.source ? await explicitSource(currentProject.directory, data.source) : await resolveSelection(currentProject, data.selection);
    if (data.source && !source) throw new RequestError(400, 'Le fichier choisi doit être un fichier source du projet.');
    return json(response, 200, { source });
  }
  if (requestKey === 'POST /api/openguildkit/drafts') {
    if (request.headers.origin !== `http://${request.headers.host}`) {
      throw new RequestError(403, 'Créez le brouillon depuis AgentFrontEditor.');
    }
    const data = await body(request, 16 * 1024);
    const currentProject = currentProjectFor(request);
    if (agentBusy) throw new RequestError(409, 'Attendez la fin de l’action en cours.');
    agentBusy = true;
    try {
      const result = await createOpenGuildKitDraft({
        executable: openGuildKit, project: currentProject, data, trustedDirectory: root,
        active: () => !response.destroyed && currentProject === project,
      });
      return json(response, 201, result);
    } finally {
      agentBusy = false;
    }
  }
  if (requestKey === 'POST /api/agent') {
    if (agentBusy) throw new RequestError(409, 'Une modification est déjà en cours.');
    const data = await body(request);
    if (typeof data.message !== 'string' || !data.message.trim() || data.message.length > 6000) {
      throw new RequestError(400, 'Décris la modification souhaitée en 6 000 caractères maximum.');
    }
    if (!data.selection || typeof data.selection !== 'object' || Array.isArray(data.selection)) {
      throw new RequestError(400, 'Sélectionne un élément ou une zone dans l’aperçu.');
    }
    if (agentBusy) throw new RequestError(409, 'Une modification est déjà en cours.');
    const currentProject = currentProjectFor(request);
    const settings = settingsStore.read();
    verifySettingsRevision(settings, data.settingsRevision);
    const { provider, agentName, agentAvailable } = describeAgent(settings, cli);
    if (data.provider !== undefined && data.provider !== provider) {
      throw new RequestError(409, 'Le moteur actif a changé. Actualisez AgentFrontEditor avant de continuer.');
    }
    if (!agentAvailable) {
      throw new RequestError(503, `${agentName} est indisponible. Vérifiez sa configuration dans les paramètres.`);
    }
    const skills = settings.skills.filter(({ enabled }) => enabled);
    agentBusy = true;
    try {
      const source = data.source ? await explicitSource(currentProject.directory, data.source)
        : await resolveSelection(currentProject, data.selection);
      if (data.source && !source) throw new RequestError(400, 'Le fichier choisi doit être un fichier source du projet.');
      const route = currentProject.kind !== 'native' && typeof data.route === 'string' && /^\/(?![/\\])[\S]*$/.test(data.route) && data.route.length <= 2048
        ? data.route : currentProject.route;
      const selectedProject = { ...currentProject, route };
      const message = data.message.trim();
      const result = cli[provider]
        ? await applyRequest(cli[provider], selectedProject, message, data.selection, source,
          { provider, model: settings.providers[provider].model, skills })
        : await runHttpAgent(httpSettings(settings, provider), selectedProject, message, data.selection, source, skills);
      return json(response, 200, {
        reply: redactSecrets(result.reply, settings),
        files: result.files.map((file) => redactSecrets(file, settings)),
      });
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(502, `${agentName} n’a pas terminé la modification. ${providerError(error, settings)}`);
    } finally {
      agentBusy = false;
    }
  }
  throw new RequestError(404, 'Cette action est introuvable.');
}

async function editorRequest(request, response) {
  try {
    const allowed = new Set([`${host}:${editorPort}`, `localhost:${editorPort}`]);
    if (!allowed.has(request.headers.host)) throw new RequestError(403, 'Utilise l’adresse locale d’AgentFrontEditor.');
    const url = new URL(request.url, `http://${host}:${editorPort}`);
    if (url.pathname.startsWith('/api/')) return await api(request, response, url);
    if (!['GET', 'HEAD'].includes(request.method)) throw new RequestError(405, 'Méthode non autorisée.');
    const pathname = decodeURIComponent(url.pathname);
    const resolved = path.resolve(publicRoot, `.${pathname.endsWith('/') ? `${pathname}index.html` : pathname}`);
    if (!inside(publicRoot, resolved)) throw new RequestError(404, 'Fichier introuvable.');
    const canonical = await realpath(resolved).catch(() => null);
    if (!canonical || !inside(publicRoot, canonical)) throw new RequestError(404, 'Fichier introuvable.');
    const info = await stat(canonical);
    if (!info.isFile()) throw new RequestError(404, 'Fichier introuvable.');
    response.writeHead(200, {
      'Content-Type': mime[path.extname(canonical)] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    if (request.method === 'HEAD') return response.end();
    const file = createReadStream(canonical);
    file.on('error', () => response.destroy());
    file.pipe(response);
  } catch (error) {
    if (response.headersSent) return response.destroy();
    if (!(error instanceof RequestError || error instanceof DirectoryError || error instanceof SettingsError
      || error instanceof NativeWindowError || error instanceof LaunchError || error instanceof OpenGuildKitError)) console.error(error);
    json(response, error.status ?? 500, { error: error.status ? error.message : 'AgentFrontEditor a rencontré une erreur.' });
  }
}

function proxyTarget(request) {
  if (request.headers.host !== `${host}:${previewPort}`) return null;
  if (!project?.url) return null;
  if (!request.url.startsWith('/') || request.url.startsWith('//') || request.url.includes('\\')) return null;
  const upstream = new URL(project.url);
  if (project.demo && (request.url === '/' || request.url.startsWith('/?'))) request.url = `/demo/${request.url.slice(1)}`;
  if (project.demo && !request.url.startsWith('/demo/')) return null;
  return upstream;
}

function connectionHeaders(headers) {
  return new Set([...hopByHop, ...(headers.connection ?? '').split(',').map((field) => field.toLowerCase().trim())]);
}

function requestHeaders(request, upstream, upgrade = false) {
  const excluded = connectionHeaders(request.headers);
  excluded.add('cookie').add('authorization').add('referer').add('accept-encoding');
  const headers = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (!excluded.has(name)) headers[name] = value;
  }
  headers.host = upstream.host;
  headers['accept-encoding'] = 'identity';
  if (headers.origin === `http://${host}:${previewPort}`) headers.origin = upstream.origin;
  if (upgrade) {
    headers.connection = 'Upgrade';
    headers.upgrade = request.headers.upgrade;
  }
  return headers;
}

function requestUpstream(request, upstream, onResponse, upgrade = false) {
  const makeRequest = upstream.protocol === 'https:' ? https.request : http.request;
  return makeRequest(upstream, {
    path: request.url, method: request.method, headers: requestHeaders(request, upstream, upgrade),
  }, onResponse);
}

function proxyResponseHeaders(incoming, upstream) {
  const excluded = connectionHeaders(incoming.headers);
  for (const name of ['content-security-policy', 'content-security-policy-report-only', 'x-frame-options',
    'set-cookie', 'referrer-policy', 'strict-transport-security', 'cache-control']) excluded.add(name);
  const headers = {};
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (!excluded.has(name)) headers[name] = value;
  }
  headers['cache-control'] = 'no-store';
  headers['content-security-policy'] = `frame-ancestors 'self' http://${host}:${editorPort} http://localhost:${editorPort}`;
  if (headers.location) {
    try {
      const redirect = new URL(headers.location, upstream);
      if (upstream.origin === redirect.origin) headers.location = `${redirect.pathname}${redirect.search}${redirect.hash}`;
    } catch {
      delete headers.location;
    }
  }
  return headers;
}

async function injectBridge(incoming, headers) {
  const decoders = { gzip: createGunzip, deflate: createInflate, br: createBrotliDecompress };
  const decoder = decoders[headers['content-encoding']];
  const input = decoder ? incoming.pipe(decoder()) : incoming;
  const chunks = [];
  let length = 0;
  for await (const chunk of input) {
    length += chunk.length;
    if (length > 12 * 1024 * 1024) throw new Error('Le document HTML de l’aperçu dépasse 12 Mo.');
    chunks.push(chunk);
  }
  let html = Buffer.concat(chunks).toString('utf8');
  html = html.replace(/<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']?content-security-policy\b)[^>]*>/gi, '');
  const bridge = `<script defer src="${reservedPath}" data-editor-port="${editorPort}"></script>`;
  const head = /<head\b[^>]*>/i;
  const opening = head.test(html) ? head : /^(?:\s*<!doctype[^>]*>)?/i;
  html = html.replace(opening, (tag) => tag + bridge);
  delete headers['content-encoding'];
  delete headers['content-length'];
  delete headers.etag;
  delete headers['last-modified'];
  headers['content-type'] = 'text/html; charset=utf-8';
  return html;
}

function previewError(response, message) {
  if (response.headersSent) return response.destroy();
  const text = message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  response.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(`<!doctype html><html lang="fr"><meta charset="utf-8"><title>Aperçu indisponible</title><style>
      body{margin:0;padding:40px;background:#fff;color:#252437;font:15px/1.5 system-ui,sans-serif}
      h1{font-size:22px;margin:0 0 8px}p{margin:0;max-width:52ch}
    </style><h1>Aperçu indisponible</h1><p>${text}</p></html>`);
}

function previewRequest(request, response) {
  if (request.headers.host === `${host}:${previewPort}` && request.url === reservedPath) {
    response.writeHead(200, { 'Content-Type': mime['.js'], 'Cache-Control': 'no-store' });
    return response.end(bridgeFile);
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    const origin = request.headers.origin;
    const fetchSite = request.headers['sec-fetch-site'];
    if ((origin && origin !== `http://${host}:${previewPort}`) || (fetchSite && fetchSite !== 'same-origin')) {
      return json(response, 403, { error: 'Cette action doit venir de la page ouverte dans l’aperçu.' });
    }
  }
  const upstream = proxyTarget(request);
  if (!upstream) return json(response, 404, { error: 'Cette page ne fait pas partie de l’aperçu.' });
  const outgoing = requestUpstream(request, upstream, async (incoming) => {
    const headers = proxyResponseHeaders(incoming, upstream);
    try {
      if (request.method === 'GET' && incoming.statusCode >= 200 && incoming.statusCode !== 204
        && incoming.statusCode !== 304 && /\btext\/html\b/i.test(headers['content-type'] ?? '')) {
        const html = await injectBridge(incoming, headers);
        response.writeHead(incoming.statusCode, headers);
        response.end(html);
        return;
      }
      response.writeHead(incoming.statusCode, headers);
      incoming.on('error', () => response.destroy());
      incoming.pipe(response);
    } catch (error) {
      previewError(response, error.message);
    }
  });
  outgoing.on('error', () => previewError(response, 'Démarre le serveur du projet, vérifie son adresse locale, puis actualise l’aperçu.'));
  outgoing.setTimeout(15000, () => outgoing.destroy());
  response.on('close', () => outgoing.destroy());
  request.pipe(outgoing);
}

function previewUpgrade(request, socket, head) {
  const upstream = proxyTarget(request);
  if (!upstream || project.demo || request.headers.upgrade?.toLowerCase() !== 'websocket'
    || request.headers.origin !== `http://${host}:${previewPort}`) return socket.destroy();
  const outgoing = requestUpstream(request, upstream, () => socket.destroy(), true);
  outgoing.on('error', () => socket.destroy());
  outgoing.on('upgrade', (incoming, target, targetHead) => {
    const headers = [];
    for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
      const name = incoming.rawHeaders[index];
      if (name.toLowerCase() !== 'set-cookie') headers.push(`${name}: ${incoming.rawHeaders[index + 1]}`);
    }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join('\r\n')}\r\n\r\n`);
    if (targetHead.length) socket.write(targetHead);
    if (head.length) target.write(head);
    socket.on('error', () => target.destroy());
    target.on('error', () => socket.destroy());
    socket.pipe(target).pipe(socket);
  });
  outgoing.end();
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server.address().port));
  });
}

const editor = http.createServer(editorRequest);
const preview = http.createServer(previewRequest);
preview.on('upgrade', previewUpgrade);

try {
  editorPort = await listen(editor, requestPort);
  previewPort = await listen(preview, 0);
  project = { ...demoProject(), startup: true };
  console.log(`AgentFrontEditor est prêt sur http://${host}:${editorPort}`);
} catch (error) {
  editor.close();
  preview.close();
  console.error(error.code === 'EADDRINUSE' ? `Le port ${requestPort} est déjà utilisé. Choisis un autre PORT.` : error.message);
  process.exitCode = 1;
}
