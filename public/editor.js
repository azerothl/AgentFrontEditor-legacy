import { appendDraft, createDraftStore, decodeDraft } from './drafts.js';
import { icon, installIcons } from './icons.js';
import { setupSettings } from './settings.js';
import { createNativePreview } from './native-preview.js';
import { setupFolderPicker } from './folder-picker.js';
import { createRecentStore, loadStartupProject, setupRecentProjects } from './recent-projects.js';

const byId = (id) => document.getElementById(id);
const make = (tag, className, value) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value) node.textContent = value;
  return node;
};

const preview = byId('preview');
const projectDialog = byId('project-dialog');
const commandField = byId('launch-command');
const processField = byId('launch-process');
const sourceDialog = byId('source-dialog');
const sourceSubmit = byId('source-form').querySelector('[type=submit]');
const ogkDialog = byId('ogk-draft-dialog');
let ogkDraft = null;
const requestInput = byId('request');
const drafts = createDraftStore();
const treeSearch = byId('tree-search');
let treeCache;
const modes = {
  inspect: { icon: 'cursor', hint: 'Cliquez pour sélectionner un élément' },
  region: { icon: 'scan', hint: 'Tracez un rectangle pour sélectionner une zone' },
  interact: { icon: 'hand', hint: 'Utilisez les contrôles de la page' }
};
const shortcuts = { v: 'inspect', r: 'region', h: 'interact' };
const state = {
  project: null, previewOrigin: null, currentUrl: null, mode: 'inspect',
  elements: [], selection: null, source: null, resolving: false, resolutionId: 0,
  agentAvailable: false, agentName: 'Codex', provider: 'codex', skillCount: 0, settingsRevision: null,
  busy: false, projectBusy: false, capturing: false, nativeAutomation: null, history: [], pendingTarget: null
};
let previewTimer;
let toastTimer;
let nativeCaptureId = 0;
let windowListId = 0;
let windowListPending = false;
let preferredProcess = '';
let commandDirectory = '';
let inferredProcess = '';
let nativeRenderError;

const recentStore = createRecentStore();
const renderRecentProjects = setupRecentProjects({
  store: recentStore,
  currentProject: () => state.project,
  onOpen(project) {
    if (project.launchId) openProject(project, project);
    else if (project.kind === 'native') showProjectForm(project);
    else if (project.directory === state.project?.directory && project.url === state.project.url) projectDialog.close();
    else openProject({ directory: project.directory, url: project.url }, project);
  }
});

const nativePreview = createNativePreview({
  container: byId('native-preview'),
  onSelect: chooseSelection,
  onError: (message) => { nativeRenderError = message; }
});

async function api(path, body) {
  const headers = {};
  if (state.project?.id) headers['X-FrontEditor-Project'] = state.project.id;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const options = body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) };
  const response = await fetch('/api/' + path, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'Le serveur n’a pas pu traiter la demande.');
    if (data.launchCommand) error.launchCommand = data.launchCommand;
    throw error;
  }
  return data;
}

function sendToPreview(message) {
  if (state.previewOrigin) preview.contentWindow?.postMessage(message, state.previewOrigin);
}

function setMode(mode) {
  if (!modes[mode] || (isNative() && mode === 'interact')) return;
  state.mode = mode;
  document.querySelectorAll('[data-mode]').forEach((button) => {
    const active = button.dataset.mode === mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', active);
  });
  byId('mode-icon').replaceWith(Object.assign(icon(modes[mode].icon), { id: 'mode-icon' }));
  byId('mode-hint').textContent = isNative() && mode === 'inspect'
    ? 'Cliquez pour sélectionner un contrôle Windows'
    : modes[mode].hint;
  if (isNative()) nativePreview.setMode(mode);
  else sendToPreview({ type: 'fronteditor:mode', mode });
}

function handleShortcut(key) {
  if (shortcuts[key]) setMode(shortcuts[key]);
  if (key === 'escape') {
    setMode('inspect');
    clearSelection();
  }
}

function showPreviewState(message, status = 'loading') {
  const overlay = byId('preview-state');
  overlay.hidden = !message;
  overlay.dataset.state = status;
  overlay.querySelector('p').textContent = message || '';
}

function clearSelection() {
  state.resolutionId++;
  state.selection = null;
  state.source = null;
  state.resolving = false;
  state.pendingTarget = null;
  if (isNative()) nativePreview.clear();
  else sendToPreview({ type: 'fronteditor:clear' });
  renderSelection();
  renderTree();
}

function loadPreview(url, preserveSelection = false) {
  state.pendingTarget = preserveSelection && state.selection?.type !== 'region'
    ? state.selection?.selector : null;
  if (!state.pendingTarget) {
    clearSelection();
  } else {
    state.resolutionId++;
    state.source = null;
    state.resolving = true;
    renderSelection();
  }
  state.currentUrl = url;
  byId('route').value = url.pathname + url.search + url.hash;
  state.elements = [];
  renderTree();
  preview.src = url.href;
  clearTimeout(previewTimer);
  showPreviewState('Chargement de l’aperçu…');
  previewTimer = setTimeout(() => {
    showPreviewState('L’aperçu ne répond pas. Vérifiez le serveur local et rechargez la page.', 'error');
    if (state.pendingTarget) clearSelection();
  }, 10000);
}

async function loadNativePreview(preserveSelection = false) {
  const captureId = ++nativeCaptureId;
  const target = preserveSelection && state.selection?.type !== 'region' ? state.selection?.selector : null;
  state.capturing = true;
  updateComposer();
  showPreviewState('Capture de la fenêtre Windows…');
  if (!target) clearSelection();
  try {
    const snapshot = await api('native/snapshot');
    if (captureId !== nativeCaptureId) return;
    nativeRenderError = '';
    const loaded = await nativePreview.render(snapshot);
    if (captureId !== nativeCaptureId) return;
    if (!loaded) throw new Error(nativeRenderError || 'La capture de la fenêtre est illisible.');
    state.elements = Array.isArray(snapshot.elements) ? snapshot.elements.filter((element) => element.selector) : [];
    state.nativeAutomation = snapshot.automationAvailable ?? null;
    byId('route').value = snapshot.title || state.project.title;
    byId('viewport-size').textContent = snapshot.width + ' × ' + snapshot.height + ' px';
    byId('tree-page').textContent = snapshot.truncated ? 'Structure partielle' : 'Fenêtre Windows';
    showPreviewState('');
    const restored = target && state.elements.find((element) => element.selector === target);
    if (restored) {
      state.source = null;
      nativePreview.selectTarget(restored.selector, { emit: false });
      chooseSelection(restored);
    } else {
      clearSelection();
      if (!state.elements.length) setMode('region');
    }
    renderTree();
  } catch (error) {
    if (captureId !== nativeCaptureId) return;
    state.elements = [];
    nativePreview.hide();
    byId('viewport-size').textContent = '';
    showPreviewState(error.message, 'error');
    clearSelection();
  } finally {
    if (captureId === nativeCaptureId) {
      state.capturing = false;
      updateComposer();
    }
  }
}

function refreshPreview(preserveSelection = true) {
  if (isNative()) loadNativePreview(preserveSelection);
  else if (state.currentUrl) loadPreview(state.currentUrl, preserveSelection);
}

function updateAgent({ agentAvailable, agentName, provider, skillCount, settingsRevision }) {
  state.agentAvailable = Boolean(agentAvailable);
  state.agentName = agentName || state.agentName;
  state.provider = provider || state.provider;
  state.skillCount = skillCount ?? state.skillCount;
  state.settingsRevision = settingsRevision ?? state.settingsRevision;
  const indicator = byId('agent-status');
  indicator.dataset.state = agentAvailable ? 'available' : 'unavailable';
  indicator.lastElementChild.textContent = state.agentName + (agentAvailable ? ' configuré' : ' à configurer');
  updateComposer();
}

function setProject(project) {
  clearTimeout(previewTimer);
  nativeCaptureId++;
  state.capturing = false;
  state.nativeAutomation = null;
  nativePreview.hide();
  state.project = project;
  const native = isNative();
  const url = native ? null : new URL(project.previewUrl);
  state.previewOrigin = url?.origin || null;
  state.currentUrl = null;
  state.elements = [];
  byId('canvas').dataset.previewKind = native ? 'native' : 'web';
  preview.hidden = native;
  byId('viewport-group').hidden = native;
  byId('native-toolbar-label').hidden = !native;
  byId('viewport-size').textContent = '';
  byId('location-icon').replaceWith(Object.assign(icon(native ? 'monitor' : 'globe'), { id: 'location-icon' }));
  const routeField = byId('route');
  routeField.readOnly = native;
  routeField.title = native ? 'Fenêtre Windows sélectionnée' : 'Saisissez un chemin et appuyez sur Entrée';
  routeField.setAttribute('aria-label', native ? 'Fenêtre sélectionnée' : 'Chemin de la page');
  byId('refresh').title = native ? 'Reprendre une capture de la fenêtre' : 'Recharger l’aperçu';
  byId('header-project').textContent = project.name;
  byId('project-name').textContent = project.name;
  byId('project-kind').textContent = native ? 'Application Windows' : isDemo() ? 'Projet de démonstration' : 'Projet local';
  byId('project-monogram').textContent = Array.from(project.name)[0]?.toUpperCase() || 'P';
  byId('preview-caption').textContent = project.name;
  byId('tree-page').textContent = native ? 'Fenêtre Windows' : 'Page';
  byId('conversation').querySelectorAll('.message').forEach((message) => message.remove());
  byId('conversation').querySelector('.welcome-message').hidden = false;
  treeSearch.value = '';
  restoreDraft();
  readHistory();
  setMode('inspect');
  clearSelection();
  if (native) {
    preview.removeAttribute('src');
    routeField.value = project.title;
    loadNativePreview();
  } else {
    loadPreview(url);
    if (isDemo()) state.pendingTarget = '#new-project';
  }
  updateComposer();
}

function isNative() {
  return state.project?.kind === 'native';
}

function isDemo() {
  return Boolean(state.project?.demo);
}

function elementIcon(element) {
  const tag = element?.tag?.toLowerCase();
  if (element?.type === 'region') return 'scan';
  if (tag === 'button') return 'button';
  if (['input', 'textarea', 'select', 'option', 'edit', 'combobox', 'checkbox', 'radiobutton', 'slider'].includes(tag)) return 'input';
  if (tag === 'a' || tag === 'hyperlink') return 'link';
  if (['table', 'ul', 'ol', 'li', 'tr', 'tbody', 'list', 'listitem', 'datagrid', 'tree'].includes(tag)) return 'list';
  if (['p', 'span', 'label', 'h1', 'h2', 'h3', 'h4', 'text'].includes(tag)) return 'text';
  return 'layout';
}

function elementLabel(element) {
  return (element.label || element.text || element.selector || element.tag || 'Élément').trim().replace(/\s+/g, ' ');
}

function treeDepth(element, ancestors) {
  if (Number.isFinite(element.depth)) return Math.max(0, Math.min(3, element.depth));
  let current = element;
  let depth = 0;
  while (depth < 3 && current?.parentSelector && current.parentSelector !== current.selector) {
    current = ancestors.get(current.parentSelector);
    if (!current) break;
    depth++;
  }
  return depth;
}

function searchText(text) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}

function filterTree() {
  const query = searchText(treeSearch.value.trim());
  let matches = 0;
  for (const { row, text } of treeCache?.index.values() || []) {
    const hidden = !text.includes(query);
    if (row.hidden !== hidden) row.hidden = hidden;
    if (!hidden) matches++;
  }
  const status = byId('tree-results');
  status.hidden = !query || !treeCache;
  status.textContent = matches ? matches + (matches === 1 ? ' élément' : ' éléments') : 'Aucun résultat. Modifiez le filtre.';
}

function renderTree() {
  const tree = byId('tree');
  const selected = state.selection?.type !== 'region' ? state.selection : null;
  // The bridge and native capture replace the array on each new snapshot.
  // Between snapshots a click only changes the two current-row attributes.
  const key = selected?.selector;
  if (treeCache?.snapshot === state.elements && (!key || treeCache.index.has(key))
    && (!treeCache.extra || treeCache.extra === selected)) {
    treeCache.current?.removeAttribute('aria-current');
    treeCache.current = treeCache.index.get(key)?.row;
    treeCache.current?.setAttribute('aria-current', 'true');
    return;
  }
  const elements = [...state.elements];
  const extra = key && !elements.some((element) => element.selector === key) ? selected : null;
  if (extra) elements.unshift(extra);
  if (!elements.length) {
    const previewStatus = byId('preview-state');
    let emptyMessage = 'Aucun élément détecté.';
    if (previewStatus.hidden && isNative()) {
      emptyMessage = state.nativeAutomation === false
        ? 'Windows UI Automation est indisponible pour cette fenêtre. Tracez une zone.'
        : 'Aucun contrôle visible détecté. Tracez une zone.';
    } else if (!previewStatus.hidden && previewStatus.dataset.state !== 'error') {
      emptyMessage = isNative() ? 'Capture de la fenêtre…' : 'Chargement de la page…';
    }
    treeCache = null;
    filterTree();
    tree.replaceChildren(make('p', 'tree-empty', emptyMessage));
    return;
  }
  const ancestors = new Map(elements.map((element) => [element.selector, element]));
  const focused = tree.contains(document.activeElement) ? document.activeElement.dataset.selector : null;
  const index = new Map();
  const rows = elements.map((element) => {
    const row = make('button', 'tree-row');
    row.type = 'button';
    row.dataset.selector = element.selector;
    row.title = elementLabel(element);
    row.style.setProperty('--depth', treeDepth(element, ancestors));
    if (selected?.selector === element.selector) row.setAttribute('aria-current', 'true');
    row.append(icon(elementIcon(element)), make('span', null, row.title));
    index.set(element.selector, {
      row, text: searchText([row.title, element.selector, element.tag, element.automationId].join(' '))
    });
    row.addEventListener('click', () => {
      setMode('inspect');
      chooseSelection(element);
      if (isNative()) nativePreview.selectTarget(element.selector, { emit: false });
      else sendToPreview({ type: 'fronteditor:select-target', selector: element.selector });
    });
    return row;
  });
  treeCache = { snapshot: state.elements, extra, index, current: index.get(key)?.row };
  filterTree();
  tree.replaceChildren(...rows);
  if (focused) rows.find((row) => row.dataset.selector === focused)?.focus({ preventScroll: true });
}

function sameSourceHints(a, b) {
  return a.sourceFile === b.sourceFile && a.sourceLine === b.sourceLine;
}

// A pending preview reload also sets state.resolving, but has no request to
// reuse. Its resolutionId is already different from the prior document's.
let activeResolutionId = null;
async function chooseSelection(selection) {
  if (!selection || (!selection.selector && selection.type !== 'region')) return;
  const old = state.selection;
  const same = old && old.type !== 'region' && old.selector === selection.selector &&
    old.text === selection.text && old.html === selection.html && sameSourceHints(old, selection);
  if (!same && sourceDialog.open) sourceDialog.close();
  state.selection = selection;
  state.pendingTarget = null;
  // A tree click is echoed by the preview after it scrolls to the target.
  // Keep the fresh geometry without scanning the project twice.
  if (same && (state.source || activeResolutionId === state.resolutionId)) {
    renderTree();
    return;
  }
  state.source = null;
  state.resolving = true;
  const requestId = ++state.resolutionId;
  activeResolutionId = requestId;
  renderSelection();
  renderTree();
  try {
    const { source } = await api('resolve', { selection });
    if (requestId === state.resolutionId) state.source = source;
  } catch (error) {
    if (requestId === state.resolutionId) notify(error.message);
  } finally {
    if (activeResolutionId === requestId) activeResolutionId = null;
    if (requestId === state.resolutionId) {
      state.resolving = false;
      renderSelection();
    }
  }
}

function renderSelection() {
  const card = byId('selection-card');
  const { selection, source, resolving } = state;
  byId('clear-selection').hidden = !selection;
  if (!selection) {
    card.replaceChildren(make('p', 'selection-placeholder', 'Sélectionnez un élément dans l’aperçu.'));
    byId('suggestions').replaceChildren();
    updateComposer();
    return;
  }
  const identity = make('div', 'selection-identity');
  const mark = icon(elementIcon(selection));
  mark.classList.add('selection-mark');
  const label = make('div', 'selection-label');
  const region = selection.type === 'region';
  const description = region
    ? (selection.elements?.length || 0) + ' élément(s) dans la zone'
    : isNative()
      ? selection.automationId || selection.className || selection.controlType || selection.tag
      : selection.selector || '<' + selection.tag + '>';
  label.append(make('strong', null, region ? 'Zone sélectionnée' : elementLabel(selection)), make('code', null, description));
  identity.append(mark, label);
  const sourceButton = make('button', 'selection-source');
  sourceButton.type = 'button';
  sourceButton.disabled = resolving;
  sourceButton.dataset.state = source ? 'matched' : 'missing';
  sourceButton.title = source?.confidence === 'approximate' ? 'Source estimée. Cliquez pour changer de fichier.'
    : source ? 'Modifier le fichier source associé' : 'Associer un fichier source';
  const sourceLabel = resolving ? 'Recherche du fichier…' : source
    ? source.path + (source.line ? ':' + source.line : '') : 'Associer un fichier source';
  sourceButton.append(icon('file'), make('span', null, sourceLabel));
  sourceButton.addEventListener('click', openSourceDialog);
  card.replaceChildren(identity, sourceButton);
  if (source?.excerpt) {
    const details = make('details', 'source-preview');
    details.append(make('summary', null, 'Voir le code associé'), make('pre', null, source.excerpt));
    card.append(details);
  }
  renderSuggestions(selection);
  updateComposer();
}

function renderSuggestions(selection) {
  const tag = selection.tag?.toLowerCase();
  const options = selection.type === 'region' ? [
    ['Ajuster l’espacement', isNative()
      ? 'Augmente l’espacement entre les contrôles de cette zone tout en conservant une disposition utilisable lorsque la fenêtre est redimensionnée.'
      : 'Augmente l’espacement entre les éléments de cette zone tout en gardant la mise en page responsive.']
  ] : ['button', 'a', 'hyperlink'].includes(tag) ? [
    ['Modifier le libellé', 'Remplace le libellé de cet élément par « … ».'],
    ['Ajuster le style', 'Modifie le style de cet élément pour …']
  ] : ['input', 'textarea', 'edit'].includes(tag) ? [
    ['Modifier l’indication', 'Remplace le texte indicatif de ce champ par « … ».']
  ] : [
    ['Modifier l’apparence', 'Modifie l’apparence de cet élément pour …']
  ];
  byId('suggestions').replaceChildren(...options.map(([caption, prompt]) => {
    const button = make('button', 'suggestion');
    button.type = 'button';
    button.append(icon('sparkles'), make('span', null, caption));
    button.addEventListener('click', () => {
      if (!insertDraft(prompt)) return;
      const placeholder = prompt.indexOf('…');
      if (placeholder >= 0) {
        const offset = requestInput.value.length - prompt.length + placeholder;
        requestInput.setSelectionRange(offset, offset + 1);
      }
    });
    return button;
  }));
}

function updateComposer() {
  byId('insert-draft').disabled = !state.project || state.projectBusy || state.busy;
  byId('send').disabled = !state.project || state.resolving || !state.agentAvailable || !state.selection || !requestInput.value.trim() || state.busy || state.projectBusy || state.capturing;
  const draftButton = byId('open-ogk-draft');
  draftButton.hidden = !state.project?.openGuildKitEnabled;
  draftButton.disabled = !state.selection || state.resolving || state.busy || state.projectBusy;
  byId('refresh').disabled = state.capturing;
  const providerName = state.agentName;
  const activeSkills = state.skillCount ? ' · ' + state.skillCount + (state.skillCount === 1 ? ' skill' : ' skills') : '';
  byId('composer-context').textContent = providerName + activeSkills;
  byId('composer-note').textContent = state.busy ? providerName + ' traite votre demande…'
    : !state.agentAvailable && state.project ? 'Vérifiez la configuration du fournisseur dans les paramètres.'
    : isNative() ? 'Recompilez ou relancez votre application pour afficher les changements.'
    : 'L’agent peut modifier les fichiers du projet ouvert.';
  byId('open-project').disabled = state.busy || state.projectBusy;
  byId('project-switch').disabled = state.busy || state.projectBusy;
  byId('open-settings').disabled = state.busy || state.projectBusy;
  byId('composer-settings').disabled = state.busy || state.projectBusy;
}

function notify(message) {
  const toast = byId('toast');
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4400);
}

function reportField(id, message) {
  const field = byId(id);
  field.textContent = message || '';
  field.hidden = !message;
}

function setProjectView(recent) {
  windowListId++;
  windowListPending = false;
  reportField('project-error', '');
  byId('open-project-title').textContent = recent ? 'Changer de projet' : 'Ouvrir un projet';
  byId('project-description').hidden = recent;
  byId('recent-projects').hidden = !recent;
  byId('add-project').hidden = !recent;
  byId('project-form').hidden = recent;
  byId('confirm-project').hidden = recent;
  byId('show-recent-projects').hidden = recent || !recentStore.list().length;
  if (!projectDialog.open) projectDialog.showModal();
  projectDialog.scrollTop = 0;
}

function showRecentProjects() {
  setProjectView(true);
  renderRecentProjects();
}

function showProjectForm(project) {
  const kind = project?.kind === 'native' ? 'native' : 'web';
  byId('directory').value = project?.directory || '';
  byId('project-url').value = project?.url || '';
  preferredProcess = project?.processName || '';
  commandField.value = project?.launchCommand || '';
  commandDirectory = commandField.value ? project.directory : '';
  inferredProcess = '';
  processField.value = preferredProcess;
  projectDialog.querySelector('[name="project-kind"][value="' + kind + '"]').checked = true;
  setProjectView(false);
  setProjectKind(project?.windowId);
  byId('directory').focus({ preventScroll: true });
}

function projectKind() {
  return projectDialog.querySelector('[name="project-kind"]:checked').value;
}

function updateProjectButtons() {
  const isNativeChoice = projectKind() === 'native';
  const command = commandField.value.trim();
  const needsProcess = Boolean(isNativeChoice && command && !byId('native-window').value);
  byId('native-window').required = isNativeChoice && !command;
  byId('launch-process-field').hidden = !needsProcess;
  processField.required = needsProcess;
  processField.disabled = !needsProcess;
  byId('project-form').inert = state.projectBusy;
  byId('confirm-project').disabled = state.projectBusy ||
    (isNativeChoice && (windowListPending || (!command && !byId('native-window').value)));
  byId('confirm-project').textContent = command ? 'Vérifier et ouvrir' : 'Ouvrir le projet';
  byId('open-demo').disabled = state.projectBusy;
  byId('add-project').disabled = state.projectBusy;
  byId('show-recent-projects').disabled = state.projectBusy;
  byId('recent-projects').inert = state.projectBusy;
  byId('browse-directory').disabled = state.projectBusy;
  byId('refresh-native-windows').disabled = windowListPending || state.projectBusy;
  projectDialog.querySelectorAll('[name="project-kind"]').forEach((input) => { input.disabled = state.projectBusy; });
}

function setProjectKind(windowId = '') {
  const native = projectKind() === 'native';
  byId('project-description').textContent = native
    ? 'Choisissez une fenêtre ouverte ou indiquez comment lancer l’application.'
    : 'Indiquez le dossier source et l’adresse de votre serveur de développement.';
  commandField.placeholder = native ? 'dotnet run' : 'npm run dev';
  byId('launch-hint').textContent = native
    ? 'À chaque ouverture, la commande s’exécute dans le dossier source si le processus est absent.'
    : 'À chaque ouverture, la commande s’exécute dans le dossier source si le port de l’aperçu est libre.';
  byId('web-project-fields').hidden = native;
  byId('project-url').disabled = native;
  byId('native-project-fields').hidden = !native;
  byId('native-window').disabled = !native;
  reportField('project-error', '');
  if (native) {
    loadNativeWindows(windowId);
  } else {
    windowListId++;
    windowListPending = false;
    byId('native-window').replaceChildren(new Option('Choisir une fenêtre', ''));
    updateProjectButtons();
  }
}

async function loadNativeWindows(previous = byId('native-window').value) {
  const request = ++windowListId;
  const list = byId('native-window');
  const status = byId('native-window-status');
  windowListPending = true;
  list.disabled = true;
  status.dataset.error = 'false';
  status.textContent = 'Recherche des fenêtres ouvertes…';
  updateProjectButtons();
  try {
    const { windows } = await api('native/windows');
    if (request !== windowListId) return;
    list.replaceChildren(new Option('Choisir une fenêtre', ''), ...windows.map((entry) => {
      const label = entry.processName ? entry.title + ' · ' + entry.processName : entry.title;
      const option = new Option(label, entry.id);
      option.dataset.process = entry.processName || '';
      return option;
    }));
    const matches = preferredProcess ? windows.filter((entry) => entry.processName === preferredProcess) : [];
    if (matches.some((entry) => entry.id === previous)) list.value = previous;
    else if (matches.length === 1) list.value = matches[0].id;
    status.textContent = windows.length
      ? 'Les fenêtres réduites ou masquées ne figurent pas dans la liste.'
      : 'Ouvrez une fenêtre et actualisez la liste, ou renseignez une commande ci-dessous.';
    if (preferredProcess && !list.value) {
      status.textContent = matches.length
        ? 'Plusieurs fenêtres correspondent à ce projet. Choisissez celle à inspecter.'
        : 'Aucune fenêtre de ' + preferredProcess + ' détectée. Utilisez la commande de lancement ou actualisez la liste.';
    }
  } catch (error) {
    if (request !== windowListId) return;
    list.replaceChildren(new Option('Choisir une fenêtre', ''));
    status.textContent = error.message;
    status.dataset.error = 'true';
  } finally {
    if (request === windowListId) {
      windowListPending = false;
      list.disabled = false;
      updateProjectButtons();
    }
  }
}

async function openProject(body, recent) {
  if (state.projectBusy) return;
  state.projectBusy = true;
  updateProjectButtons();
  updateComposer();
  reportField('project-error', '');
  reportField('project-opening', body.launchCommand || body.launchId
    ? 'Vérification du projet et démarrage si nécessaire…' : 'Ouverture du projet…');
  try {
    const config = await api('project', body);
    recentStore.remember(config.project);
    setProject(config.project);
    updateAgent(config);
    projectDialog.close();
  } catch (error) {
    state.projectBusy = false;
    if (recent && projectDialog.open) showProjectForm({ ...recent, launchCommand: error.launchCommand });
    if (body.kind === 'native' && body.launchCommand && !body.windowId && projectDialog.open) {
      preferredProcess = body.processName.replace(/\.exe$/i, '');
      loadNativeWindows('');
    }
    if (projectDialog.open) reportField('project-error', error.message);
    else notify(error.message);
  } finally {
    state.projectBusy = false;
    reportField('project-opening', '');
    updateProjectButtons();
    updateComposer();
  }
}

async function openSourceDialog() {
  reportField('source-error', '');
  byId('source-path').value = state.source?.path || '';
  byId('source-line').value = state.source?.line || '';
  const options = byId('project-files');
  options.replaceChildren();
  const dialogId = ++state.resolutionId;
  sourceSubmit.disabled = false;
  sourceDialog.showModal();
  try {
    const { files } = await api('files');
    if (sourceDialog.open && dialogId === state.resolutionId) {
      options.replaceChildren(...files.map((file) => new Option(file, file)));
    }
  } catch {
    // The path can also be entered directly.
  }
}

async function confirmSource(event) {
  event.preventDefault();
  if (!state.selection || !sourceDialog.open || sourceSubmit.disabled) return;
  const requestId = state.resolutionId;
  sourceSubmit.disabled = true;
  reportField('source-error', '');
  try {
    const path = byId('source-path').value.trim();
    const line = byId('source-line').valueAsNumber;
    const { source } = await api('resolve', { selection: state.selection, source: { path, line: Number.isFinite(line) ? line : undefined } });
    if (!sourceDialog.open || requestId !== state.resolutionId) return;
    if (!source) throw new Error('Ce fichier n’a pas pu être associé.');
    state.source = source;
    sourceDialog.close();
    renderSelection();
  } catch (error) {
    if (sourceDialog.open && requestId === state.resolutionId) reportField('source-error', error.message);
  } finally {
    if (requestId === state.resolutionId) sourceSubmit.disabled = false;
  }
}

function addMessage(role, content, files = [], providerName = state.agentName) {
  const log = byId('conversation');
  log.querySelector('.welcome-message').hidden = true;
  const row = make('article', 'message ' + role);
  const mark = icon(role === 'user' ? 'user' : 'sparkles');
  mark.classList.add('assistant-mark');
  const body = make('div');
  body.append(make('h3', null, role === 'user' ? 'Vous' : providerName), make('p', null, content));
  if (Array.isArray(files) && files.length) {
    const list = make('ul', 'message-files');
    list.append(...files.map((file) => make('li', null, typeof file === 'string' ? file : file.path)));
    body.append(list);
  }
  row.append(mark, body);
  log.append(row);
  log.scrollTop = log.scrollHeight;
  return row;
}

function restoreDraft() {
  const saved = drafts.read(state.project);
  requestInput.value = saved.length <= requestInput.maxLength ? saved : '';
}

function persistDraft() {
  if (state.project) drafts.write(state.project, requestInput.value);
}

function insertDraft(text) {
  const next = appendDraft(requestInput.value, text, requestInput.maxLength);
  if (next === null) {
    notify('Raccourcissez votre brouillon avant d’ajouter ce texte (4 000 caractères maximum).');
    return false;
  }
  requestInput.value = next;
  persistDraft();
  updateComposer();
  setTab('agent');
  requestInput.focus();
  requestInput.setSelectionRange(next.length, next.length);
  return true;
}

function readIncomingDraft() {
  const hash = location.hash;
  if (!hash.startsWith('#fronteditor')) return false;
  history.replaceState(history.state, '', location.pathname + location.search);
  const text = decodeDraft(hash);
  if (!text) {
    notify('Lien de brouillon invalide. Préparez un nouveau lien dans Akasha.');
  } else if (!byId('incoming').hidden) {
    notify('Un brouillon attend déjà votre décision. Rouvrez ce lien ensuite.');
  } else {
    byId('incoming-text').textContent = text;
    byId('incoming').hidden = false;
    setTab('agent');
    byId('incoming-text').focus();
  }
  return true;
}

function dismissDraft() {
  byId('incoming').hidden = true;
  byId('incoming-text').textContent = '';
  requestInput.focus();
}

function historyKey() {
  const identity = isNative() ? 'windows:' + state.project.processName : state.project?.url;
  return 'fronteditor:history:' + state.project?.directory + ':' + identity;
}

function readHistory() {
  try {
    const stored = JSON.parse(sessionStorage.getItem(historyKey()) || '[]');
    state.history = Array.isArray(stored) ? stored.filter((entry) => typeof entry?.message === 'string').slice(0, 30) : [];
  } catch {
    state.history = [];
  }
  renderHistory();
}

function rememberRequest(message, selection, outcome, reply) {
  state.history.unshift({ message, selection: elementLabel(selection), outcome, reply });
  state.history = state.history.slice(0, 30);
  try {
    sessionStorage.setItem(historyKey(), JSON.stringify(state.history));
  } catch {
    // The current page retains its history if storage is unavailable.
  }
  renderHistory();
}

function renderHistory() {
  const list = byId('history-list');
  if (!state.history.length) {
    list.replaceChildren(make('p', null, 'Les demandes envoyées pour ce projet apparaîtront ici.'));
    return;
  }
  list.replaceChildren(...state.history.map((item) => {
    const entry = make('details', 'history-entry');
    const summary = make('summary');
    summary.append(make('strong', null, item.message), make('p', null, item.outcome + ' · ' + item.selection));
    const reuse = make('button', 'button button-outline', 'Réutiliser');
    reuse.type = 'button';
    reuse.addEventListener('click', () => insertDraft(item.message));
    entry.append(summary, make('p', null, item.reply), reuse);
    return entry;
  }));
}

async function submitRequest(event) {
  event.preventDefault();
  if (byId('send').disabled) return;
  const { selection, source, provider, agentName, settingsRevision } = state;
  const url = state.currentUrl;
  const route = url && url.pathname + url.search + url.hash;
  const message = requestInput.value.trim();
  state.busy = true;
  requestInput.value = '';
  updateComposer();
  addMessage('user', message);
  const progress = addMessage('pending', 'Modification en cours…', [], agentName);
  try {
    const { reply, files = [] } = await api('agent', { message, selection, source, route, provider, settingsRevision });
    progress.remove();
    addMessage('assistant', reply || 'Demande terminée.', files, agentName);
    persistDraft(); // Clear only on success; preserve any new text entered while waiting.
    rememberRequest(message, selection, 'Terminée', reply);
    refreshPreview();
  } catch (error) {
    progress.remove();
    addMessage('error', error.message, [], agentName);
    rememberRequest(message, selection, 'Échec', error.message);
    if (!requestInput.value) {
      requestInput.value = message;
      persistDraft();
    }
  } finally {
    state.busy = false;
    updateComposer();
  }
}

function openOgkDraft() {
  const button = byId('open-ogk-draft');
  if (button.hidden || button.disabled) return;
  const { selection, source } = state;
  const draftSelection = selection.type === 'region' ? { kind: 'region' }
    : (selection.selector?.length ?? 0) > 180 ? { kind: 'element-without-selector' }
      : { kind: 'element', selector: selection.selector };
  ogkDraft = {
    project: state.project.id,
    attempt: crypto.randomUUID().replaceAll('-', ''),
    selection: draftSelection,
    source: source && { path: source.path, line: source.line },
  };
  const target = draftSelection.kind === 'region' ? 'Zone de l’aperçu web'
    : draftSelection.kind === 'element-without-selector' ? 'Élément sélectionné : sélecteur trop long, non transmis'
      : draftSelection.selector;
  const file = source ? `Fichier proposé : ${source.path}:${source.line}` : 'Aucun fichier proposé';
  byId('ogk-draft-context').textContent = `${state.project.name} · ${target} · ${file}`;
  byId('ogk-draft-form').reset();
  byId('ogk-objective').value = requestInput.value.trim().split(/\r?\n/, 1)[0].slice(0, 500);
  reportField('ogk-draft-error', '');
  ogkDialog.showModal();
  byId('ogk-objective').focus();
}

async function submitOgkDraft(event) {
  event.preventDefault();
  if (state.busy || !ogkDraft) return;
  const { project, attempt, selection, source } = ogkDraft;
  if (state.project?.id !== project) {
    reportField('ogk-draft-error', 'Le projet actif a changé. Fermez puis rouvrez le brouillon.');
    return;
  }
  const objective = byId('ogk-objective').value.trim();
  const criteria = byId('ogk-criteria').value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  const requester = byId('ogk-requester').value.trim() || undefined;
  state.busy = true;
  byId('submit-ogk-draft').disabled = true;
  byId('cancel-ogk-draft').disabled = true;
  reportField('ogk-draft-error', '');
  updateComposer();
  try {
    const { id } = await api('openguildkit/drafts', { attempt, objective, criteria, requester, selection, source });
    ogkDialog.close();
    notify(`Brouillon OpenGuildKit créé : ${id}`);
  } catch (error) {
    const unconfirmed = error instanceof TypeError || error instanceof SyntaxError;
    reportField('ogk-draft-error', unconfirmed
      ? 'Résultat non confirmé. Réessayez sans modifier le formulaire pour retrouver le même brouillon.'
      : error.message);
  } finally {
    state.busy = false;
    byId('submit-ogk-draft').disabled = false;
    byId('cancel-ogk-draft').disabled = false;
    updateComposer();
  }
}

function setTab(id) {
  for (const name of ['agent', 'history']) {
    const active = name === id;
    const tab = byId(name + '-tab');
    tab.setAttribute('aria-selected', active);
    tab.tabIndex = active ? 0 : -1;
    byId(name + '-panel').hidden = !active;
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== preview.contentWindow || event.origin !== state.previewOrigin) return;
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'fronteditor:ready') {
    clearTimeout(previewTimer);
    showPreviewState('');
    state.elements = Array.isArray(data.elements) ? data.elements.filter((element) => element.selector) : [];
    byId('tree-page').textContent = data.title || 'Page';
    let navigated = false;
    try {
      const location = new URL(data.url, state.currentUrl);
      if (location.origin === state.previewOrigin) {
        navigated = state.currentUrl?.href !== location.href;
        state.currentUrl = location;
        if (document.activeElement !== byId('route')) byId('route').value = location.pathname + location.search + location.hash;
      }
    } catch {
      // The initial location remains available if the page supplies no location.
    }
    renderTree();
    sendToPreview({ type: 'fronteditor:mode', mode: state.mode });
    if (state.pendingTarget) {
      sendToPreview({ type: 'fronteditor:select-target', selector: state.pendingTarget });
      state.pendingTarget = null;
    } else if (state.selection && navigated) {
      clearSelection();
    }
  } else if (data.type === 'fronteditor:elements') {
    state.elements = Array.isArray(data.elements) ? data.elements.filter((element) => element.selector) : [];
    byId('tree-page').textContent = data.title || 'Page';
    const target = state.selection?.selector;
    const updated = target && state.elements.find((element) => element.selector === target);
    if (updated && !sameSourceHints(state.selection, updated)) chooseSelection(updated);
    else renderTree();
  } else if (data.type === 'fronteditor:select') {
    if (data.selection) chooseSelection(data.selection);
    else clearSelection();
  } else if (data.type === 'fronteditor:shortcut' && typeof data.key === 'string') {
    handleShortcut(data.key.toLowerCase());
  } else if (data.type === 'fronteditor:error') {
    clearTimeout(previewTimer);
    showPreviewState(data.message || 'Impossible de charger l’aperçu.', 'error');
    clearSelection();
  }
});

document.querySelectorAll('[data-mode]').forEach((button) => button.addEventListener('click', () => setMode(button.dataset.mode)));
document.querySelectorAll('[data-viewport]').forEach((button) => button.addEventListener('click', () => {
  document.querySelectorAll('[data-viewport]').forEach((item) => {
    if (item.tagName !== 'BUTTON') return;
    const active = item === button;
    item.classList.toggle('active', active);
    item.setAttribute('aria-pressed', active);
  });
  byId('preview-frame').dataset.viewport = button.dataset.viewport;
}));
new ResizeObserver(() => {
  if (!isNative()) byId('viewport-size').textContent = preview.clientWidth + ' × ' + preview.clientHeight;
}).observe(preview);

byId('location').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.currentUrl) return;
  try {
    const route = byId('route').value.trim();
    const url = new URL(route, state.currentUrl);
    if (url.origin !== state.previewOrigin) throw new Error();
    loadPreview(url);
  } catch {
    notify('Saisissez un chemin du projet, par exemple /projets.');
    byId('route').value = state.currentUrl.pathname + state.currentUrl.search + state.currentUrl.hash;
  }
});
byId('refresh').addEventListener('click', () => refreshPreview());
byId('toggle-tree').addEventListener('click', () => {
  const button = byId('toggle-tree');
  const container = byId('tree-container');
  container.hidden = !container.hidden;
  const label = container.hidden ? 'Afficher la structure' : 'Replier la structure';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-expanded', String(!container.hidden));
});
byId('clear-selection').addEventListener('click', clearSelection);
byId('project-switch').addEventListener('click', () => {
  if (recentStore.list().length) showRecentProjects();
  else showProjectForm(isDemo() ? null : state.project);
});
byId('open-project').addEventListener('click', () => showProjectForm(isDemo() ? null : state.project));
byId('show-recent-projects').addEventListener('click', showRecentProjects);
byId('add-project').addEventListener('click', () => showProjectForm());
byId('open-demo').addEventListener('click', () => openProject({ demo: true }));
byId('native-window').addEventListener('change', (event) => {
  preferredProcess = event.target.selectedOptions[0]?.dataset.process || '';
  if (preferredProcess) processField.value = preferredProcess;
  updateProjectButtons();
});
commandField.addEventListener('input', () => {
  if (projectKind() === 'native' && !byId('native-window').value) {
    const executable = commandField.value.trim().match(/^(?:"([^"]+\.exe)"|([^\s"]+\.exe))(?:\s|$)/i);
    const name = (executable?.[1] || executable?.[2] || '').split(/[\\/]/).pop();
    if (!processField.value || processField.value === inferredProcess) processField.value = name;
    inferredProcess = name;
  }
  updateProjectButtons();
});
byId('directory').addEventListener('input', (event) => {
  if (commandDirectory && event.target.value.trim() !== commandDirectory) {
    commandField.value = '';
    commandDirectory = '';
    inferredProcess = '';
    processField.value = '';
    updateProjectButtons();
  }
});
byId('refresh-native-windows').addEventListener('click', () => loadNativeWindows());
projectDialog.addEventListener('change', (event) => {
  if (event.target.name === 'project-kind') {
    commandField.value = '';
    commandDirectory = '';
    inferredProcess = '';
    processField.value = '';
    preferredProcess = '';
    setProjectKind();
  }
});
projectDialog.addEventListener('close', () => {
  windowListId++;
  windowListPending = false;
});
byId('project-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const directory = byId('directory').value.trim();
  const launchCommand = commandField.value.trim();
  const launch = launchCommand || commandDirectory ? { launchCommand } : {};
  if (projectKind() === 'native') {
    const windowId = byId('native-window').value;
    if (!windowListPending && (windowId || launchCommand)) {
      openProject({ kind: 'native', directory, windowId, processName: processField.value.trim(), ...launch });
    }
  } else {
    openProject({ directory, url: byId('project-url').value.trim(), ...launch });
  }
});
byId('source-form').addEventListener('submit', confirmSource);
document.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => byId(button.dataset.close).close()));
byId('request-form').addEventListener('submit', submitRequest);
byId('open-ogk-draft').addEventListener('click', openOgkDraft);
byId('ogk-draft-form').addEventListener('submit', submitOgkDraft);
ogkDialog.addEventListener('cancel', (event) => {
  if (byId('submit-ogk-draft').disabled) event.preventDefault();
});
ogkDialog.addEventListener('close', () => { ogkDraft = null; });

requestInput.addEventListener('input', () => {
  persistDraft();
  updateComposer();
});
treeSearch.addEventListener('input', filterTree);
treeSearch.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    treeSearch.value = '';
    filterTree();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    byId('tree').querySelector('.tree-row:not([hidden])')?.click();
  }
});
byId('insert-draft').addEventListener('click', () => {
  if (insertDraft(byId('incoming-text').textContent)) dismissDraft();
});
byId('dismiss-draft').addEventListener('click', dismissDraft);
window.addEventListener('hashchange', readIncomingDraft);
requestInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    byId('request-form').requestSubmit();
  }
});
for (const tab of ['agent', 'history']) {
  byId(tab + '-tab').addEventListener('click', () => setTab(tab));
  byId(tab + '-tab').addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const target = event.key === 'Home' ? 'agent' : event.key === 'End' ? 'history'
      : tab === 'agent' ? 'history' : 'agent';
    setTab(target);
    byId(target + '-tab').focus();
  });
}
window.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey || projectDialog.open || sourceDialog.open || ogkDialog.open || byId('settings-dialog').open) return;
  if (event.target.closest?.('input,textarea,[contenteditable="true"]')) return;
  handleShortcut(event.key.toLowerCase());
});

installIcons();
setupSettings({ api, onChange: updateAgent });
setupFolderPicker({ api, field: byId('directory'), trigger: byId('browse-directory') });
state.projectBusy = true;
updateComposer();
try {
  // Even an invalid external link must not relaunch the last local command.
  const incoming = readIncomingDraft();
  const { config, retry, message } = incoming ? { config: await api('config') } : await loadStartupProject(api, recentStore, (last) => {
    showPreviewState('Vérification et démarrage de ' + last.name + '…');
  });
  state.projectBusy = false;
  updateAgent(config);
  recentStore.remember(config.project, { initial: true });
  setProject(config.project);
  if (retry) {
    showProjectForm(retry);
    reportField('project-error', message);
  }
} catch (error) {
  state.projectBusy = false;
  updateAgent({ agentAvailable: false });
  showPreviewState(error.message, 'error');
}
