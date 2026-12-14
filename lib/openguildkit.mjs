import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export class OpenGuildKitError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Only operator configuration can enable this integration. Never run through a shell or use a project-local PATH.
export function configuredOpenGuildKit(value = process.env.FRONTEDITOR_OPENGUILDKIT_EXECUTABLE) {
  if (!value || !path.isAbsolute(value) || (process.platform === 'win32' && !/\.exe$/i.test(value))) return null;
  return value;
}

function oneLine(value, max) {
  return typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
}

async function projectEntry(entry, kind, optional = false) {
  const relative = await lstat(entry).catch((error) => {
    if (error.code === 'ENOENT' && optional) return null;
    throw new OpenGuildKitError(409, 'Initialisez OpenGuildKit dans ce projet avant de créer un brouillon.');
  });
  if (!relative) return false;
  if (relative.isSymbolicLink() || !(kind === 'directory' ? relative.isDirectory() : relative.isFile())
      || path.relative(entry, await realpath(entry))) {
    throw new OpenGuildKitError(409, 'Les fichiers de tâches OpenGuildKit doivent rester dans le dossier du projet.');
  }
  return relative;
}

// An interrupted CLI can leave a partial record. A task may also have advanced
// in another session between the original request and a retry. Neither is a
// new draft and neither should cause a second invocation of the CLI.
async function existingDraft(taskFile, id) {
  const info = await projectEntry(taskFile, 'file', true);
  if (!info) return false;
  // A new draft holds at most 16 KiB of input plus JSON markup and metadata.
  const record = info.size <= 64 * 1024
    ? await readFile(taskFile, 'utf8').then(JSON.parse).catch(() => null)
    : null;
  if (record?.id !== id || record.status !== 'draft' || !record.brief
      || !Array.isArray(record.intent?.criteria) || !record.intent.criteria.length) {
    throw new OpenGuildKitError(409, 'Ce brouillon ne peut plus être confirmé. Vérifiez la tâche dans OpenGuildKit.');
  }
  return true;
}

async function proposedSource(directory, source) {
  if (source == null) return null;
  if (!oneLine(source.path, 240) || /[\\:*?"<>|]/.test(source.path)
      || source.path.split('/').some((part) => !part || part.startsWith('.') || part !== part.trim() || part.endsWith('.'))
      || source.line !== undefined && (!Number.isSafeInteger(source.line) || source.line < 1 || source.line > 1_000_000)) {
    throw new OpenGuildKitError(400, 'Choisissez un fichier source relatif du projet.');
  }
  const absolute = path.join(directory, ...source.path.split('/'));
  try {
    if (path.relative(absolute, await realpath(absolute)) || !(await stat(absolute)).isFile()) throw new Error();
  } catch {
    throw new OpenGuildKitError(400, 'Le fichier proposé n’existe plus dans ce projet ou suit un lien.');
  }
  return source;
}

async function draftArgs(directory, { selection, source, objective, criteria, requester }) {
  if (!oneLine(objective, 500) || !Array.isArray(criteria) || criteria.length < 1 || criteria.length > 10
      || criteria.some((criterion) => !oneLine(criterion, 300))
      || requester !== undefined && !oneLine(requester, 100)) {
    throw new OpenGuildKitError(400, 'Saisissez un objectif, puis 1 à 10 critères (300 caractères par ligne).');
  }
  const region = selection?.kind === 'region';
  const withoutSelector = selection?.kind === 'element-without-selector' && selection.selector === undefined;
  if (!region && !withoutSelector && (selection?.kind !== 'element' || !oneLine(selection.selector, 180))) {
    throw new OpenGuildKitError(400, 'Sélectionnez un élément ou une zone dans l’aperçu web.');
  }
  const chosen = await proposedSource(directory, source);
  // OpenGuildKit does not accept named characters such as Next.js dynamic segments in an approved scope.
  // Keep the file in the rationale, never reinterpret it as a wildcard or broaden the scope.
  const literalScope = chosen && !/[\[\]{}!]/.test(chosen.path) && chosen.path === chosen.path.replace(/\s+/g, ' ');
  const scope = literalScope ? [`--scope=${chosen.path}`] : [];
  const place = region ? 'Zone de l’aperçu web'
    : withoutSelector ? 'Élément sélectionné (sélecteur trop long)'
      : `Sélecteur ${selection.selector.trim()}`;
  const location = chosen ? ` ; fichier proposé : ${chosen.path}${chosen.line ? ':' + chosen.line : ''}` : '';
  return ['--project', directory, 'task', 'new', `--rationale=FrontEditor : ${place}${location}`, ...scope,
    ...criteria.map((criterion) => `--criterion=${criterion.trim()}`),
    ...(requester ? [`--requested-by=${requester.trim()}`] : []), '--', objective.trim()];
}

const maxOutput = 8192;

function runDraft(executable, args, cwd, taskId) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    });
    let stdout = '';
    let overflow = false;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 20_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (overflow) return;
      if (stdout.length + chunk.length > maxOutput) { overflow = true; child.kill('SIGKILL'); }
      else stdout += chunk;
    });
    child.stderr.resume(); // Diagnostics can contain local paths and inputs; don't expose them on the HTTP surface.
    child.on('error', () => {
      clearTimeout(timer);
      reject(new OpenGuildKitError(503, 'Le CLI OpenGuildKit configuré ne peut pas être lancé.'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const id = stdout.trim();
      if (code === 0 && !overflow && id === taskId) resolve({ id });
      else if (timedOut || code === 0 || overflow) reject(new OpenGuildKitError(504,
        'Résultat non confirmé. Vérifiez la liste des brouillons dans OpenGuildKit avant de réessayer.'));
      else reject(new OpenGuildKitError(422,
        'OpenGuildKit a refusé le brouillon. Vérifiez la configuration du projet et le demandeur, puis réessayez.'));
    });
  });
}

export async function createOpenGuildKitDraft({ executable, project, data, trustedDirectory, active }) {
  if (!executable) throw new OpenGuildKitError(503, 'Le raccord OpenGuildKit n’est pas activé.');
  if (project.demo || project.kind === 'native' || !project.url) {
    throw new OpenGuildKitError(409, 'Ouvrez un projet web local déjà initialisé dans OpenGuildKit.');
  }
  const canonical = await realpath(project.directory).catch(() => null);
  if (!canonical || path.relative(project.directory, canonical)) {
    throw new OpenGuildKitError(409, 'Le dossier du projet a changé. Ouvrez-le de nouveau.');
  }
  const folder = path.join(project.directory, '.openguildkit');
  await projectEntry(folder, 'directory');
  await projectEntry(path.join(folder, 'project.json'), 'file');
  await projectEntry(path.join(folder, 'tasks'), 'directory', true);
  await projectEntry(path.join(folder, '.lock'), 'file', true);
  if (typeof data?.attempt !== 'string' || !/^[0-9a-f]{32}$/.test(data.attempt)) {
    throw new OpenGuildKitError(400, 'Identifiant d’envoi invalide. Rouvrez le brouillon.');
  }
  const args = await draftArgs(project.directory, data);
  // A retry of the same draft submission keeps its ID, even across a server restart.
  const hash = createHash('sha256').update(JSON.stringify([data.attempt, ...args.slice(4)])).digest('hex');
  const id = `fronteditor-${hash.slice(0, 24)}`;
  const taskFile = path.join(folder, 'tasks', `${id}.json`);
  if (!active()) throw new OpenGuildKitError(409, 'Le projet actif a changé avant la création du brouillon.');
  if (await existingDraft(taskFile, id)) return { id };
  const binary = await realpath(executable).catch(() => null);
  const info = binary && await stat(binary).catch(() => null);
  if (!info?.isFile()) throw new OpenGuildKitError(503, 'Le CLI OpenGuildKit configuré est introuvable.');
  const executableRelative = path.relative(project.directory, binary);
  if (!path.isAbsolute(executableRelative) && executableRelative !== '..' && !executableRelative.startsWith('..' + path.sep)) {
    throw new OpenGuildKitError(409, 'Installez le CLI OpenGuildKit en dehors du projet ouvert.');
  }
  if (!active()) throw new OpenGuildKitError(409, 'Le projet actif a changé avant la création du brouillon.');
  args.splice(4, 0, `--id=${id}`);
  try {
    return await runDraft(binary, args, trustedDirectory, id);
  } catch (error) {
    // The CLI may have written the record before its output was interrupted.
    if (await existingDraft(taskFile, id)) return { id };
    throw error;
  }
}
