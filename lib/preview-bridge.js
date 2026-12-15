(() => {
  const editorPort = document.currentScript.dataset.editorPort;
  if (window.parent === window) return;
  const editorOrigins = [`http://127.0.0.1:${editorPort}`, `http://localhost:${editorPort}`];
  const referrer = document.referrer ? new URL(document.referrer).origin : null;
  const storageKey = '__fronteditor_parent_origin';
  let savedOrigin = null;
  try { savedOrigin = sessionStorage.getItem(storageKey); } catch { /* Storage can be disabled. */ }
  const parentOrigin = [referrer, location.ancestorOrigins?.[0], savedOrigin].find((origin) => editorOrigins.includes(origin));
  if (!parentOrigin) return;
  try { sessionStorage.setItem(storageKey, parentOrigin); } catch { /* Storage can be disabled. */ }

  const structural = 'header,nav,main,section,article,aside,footer,h1,h2,h3,button,input:not([type=hidden]),textarea,select,a[href],[role=button],[data-fe-label]';
  const overlay = document.createElement('div');
  const sheet = overlay.attachShadow({ mode: 'closed' });
  sheet.innerHTML = `<style>
    :host { position: fixed !important; inset: 0 !important; display: block !important; pointer-events: none !important; z-index: 2147483647 !important; }
    div { position: absolute; box-sizing: border-box; border: 1px solid #6b65ff; pointer-events: none; }
    .hover { border-color: #908bff; background: #6b65ff13; }
    .active { border: 2px solid #6b65ff; background: #6b65ff10; }
    .region { border-style: dashed; background: #6b65ff23; }
  </style><div class="hover" hidden></div><div class="active" hidden></div>`;
  const hoverBox = sheet.querySelector('.hover');
  const activeBox = sheet.querySelector('.active');
  document.documentElement.append(overlay);

  let mode = 'inspect';
  let pointerStart = null;
  let dragging = false;
  let selectedElement = null;
  let lastReady = '';
  let lastUrl = '';
  let scheduled = 0;
  let pendingSelection = 0;

  function send(type, detail) {
    window.parent.postMessage({ type: `fronteditor:${type}`, ...detail }, parentOrigin);
  }

  function shortText(value, limit) {
    return (value || '').trim().replace(/\s+/g, ' ').slice(0, limit);
  }

  function toRect(bounds) {
    return Object.fromEntries(['x', 'y', 'width', 'height'].map((key) => [key, Math.round(bounds[key])]));
  }

  function selectorFor(element) {
    const parts = [];
    for (let item = element; item; item = item.parentElement) {
      if (item.id) {
        const byId = `#${CSS.escape(item.id)}`;
        if (document.querySelectorAll(byId).length === 1) {
          parts.unshift(byId);
          break;
        }
      }
      const testId = item.getAttribute('data-testid');
      if (testId) {
        const byTest = `[data-testid="${CSS.escape(testId)}"]`;
        if (document.querySelectorAll(byTest).length === 1) {
          parts.unshift(byTest);
          break;
        }
      }
      const tag = item.localName;
      const siblings = Array.from(item.parentElement?.children ?? []).filter((sibling) => sibling.localName === tag);
      parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(item) + 1})` : tag);
    }
    return parts.join(' > ');
  }

  function visible(element) {
    const bounds = element.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0 && getComputedStyle(element).visibility === 'visible';
  }

  function describe(element) {
    const tag = element.localName;
    const text = shortText(element.innerText ?? element.textContent, 180);
    const accessibleName = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent).filter(Boolean).join(' ');
    const label = shortText(element.dataset?.feLabel || element.getAttribute('aria-label') || accessibleName
      || element.labels?.[0]?.textContent || element.getAttribute('placeholder') || element.getAttribute('alt')
      || element.querySelector('h1,h2,h3')?.textContent || element.getAttribute('title')
      || (['header', 'nav', 'main', 'section', 'aside', 'footer', 'article'].includes(tag) ? tag : text) || element.id || tag, 80);
    const shallow = element.cloneNode(false);
    const allowed = new Set(['id', 'class', 'role', 'type', 'name', 'title', 'placeholder', 'aria-label', 'data-testid', 'data-fe-label']);
    for (const attr of Array.from(shallow.attributes)) {
      if (!allowed.has(attr.name)) shallow.removeAttribute(attr.name);
    }
    if (!element.children.length && text && !['textarea', 'option'].includes(tag)) shallow.textContent = text;

    let depth = 0;
    for (let parent = element.parentElement; parent; parent = parent.parentElement) depth += 1;

    return {
      type: 'element', tag, label, text,
      selector: selectorFor(element),
      parentSelector: element.parentElement ? selectorFor(element.parentElement) : null,
      depth,
      html: shallow.outerHTML.slice(0, 1000),
      id: element.id,
      classes: element.getAttribute('class') || '',
      rect: toRect(element.getBoundingClientRect()),
      sourceFile: element.dataset?.feSource || element.dataset?.sourceFile || null,
      sourceLine: Number.parseInt(element.dataset?.feLine || element.dataset?.sourceLine, 10) || null,
    };
  }

  function elementsOnPage() {
    const elements = [];
    for (const element of document.querySelectorAll(structural)) {
      if (visible(element)) elements.push(element);
      if (elements.length === 120) break;
    }
    return elements;
  }

  function pageStructure() {
    const mapped = new Map();
    for (const element of elementsOnPage()) {
      const item = describe(element);
      let parent = element.parentElement;
      while (parent && !mapped.has(parent)) parent = parent.parentElement;
      item.parentSelector = mapped.get(parent)?.selector || null;
      item.depth = parent ? mapped.get(parent).depth + 1 : 0;
      mapped.set(element, item);
    }
    return Array.from(mapped.values());
  }

  function updateStructure() {
    scheduled = 0;
    const elements = pageStructure();
    const url = `${location.pathname}${location.search}${location.hash}`;
    const title = document.title;
    const state = JSON.stringify([url, title, elements.map(({ selector, label, sourceFile, sourceLine }) =>
      [selector, label, sourceFile, sourceLine])]);
    if (state === lastReady) return;
    const event = url === lastUrl ? 'elements' : 'ready';
    lastReady = state;
    lastUrl = url;
    send(event, { url, title, elements });
  }

  function queueStructure() {
    if (!scheduled) scheduled = setTimeout(updateStructure, 100);
  }

  function paint(box, rect) {
    box.hidden = !rect;
    if (!rect) return;
    Object.assign(box.style, {
      left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px`,
    });
  }

  function select(element, emit = true) {
    clearTimeout(pendingSelection);
    selectedElement = element;
    activeBox.classList.remove('region');
    paint(hoverBox, null);
    const selection = describe(element);
    paint(activeBox, selection.rect);
    if (emit) send('select', { selection });
  }

  function regionRect(start, end) {
    return toRect({
      x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
      width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y),
    });
  }

  function selectRegion(rect) {
    const samples = [0.2, 0.5, 0.8].flatMap((x) => [0.2, 0.5, 0.8].map((y) =>
      document.elementFromPoint(rect.x + rect.width * x, rect.y + rect.height * y)));
    const candidates = new Set([...elementsOnPage(), ...samples.filter(Boolean).map(inspectTarget)]);
    const elements = Array.from(candidates, (element) => {
      const bounds = element.getBoundingClientRect();
      const area = bounds.width * bounds.height;
      const width = Math.min(rect.x + rect.width, bounds.right) - Math.max(rect.x, bounds.left);
      const height = Math.min(rect.y + rect.height, bounds.bottom) - Math.max(rect.y, bounds.top);
      const overlap = Math.max(0, width) * Math.max(0, height);
      return { element, overlap, coverage: overlap / area };
    }).filter(({ overlap }) => overlap >= 9)
      .sort((a, b) => b.coverage - a.coverage || b.overlap - a.overlap)
      .slice(0, 15).map(({ element }) => describe(element));
    send('select', { selection: { type: 'region', tag: 'region', label: 'Zone sélectionnée', rect, elements } });
  }

  const point = (event) => ({ x: event.clientX, y: event.clientY });
  function inspectTarget(element) {
    return element.closest('button,a[href],input,textarea,select,label,[contenteditable=true],[role=button]') || element;
  }
  window.addEventListener('pointermove', (event) => {
    if (mode === 'region' && pointerStart) {
      dragging = true;
      paint(activeBox, regionRect(pointerStart, point(event)));
    } else if (mode === 'inspect' && event.target instanceof Element) {
      const element = inspectTarget(event.target);
      paint(hoverBox, element === selectedElement ? null : toRect(element.getBoundingClientRect()));
    } else {
      paint(hoverBox, null);
    }
  }, true);

  window.addEventListener('pointerdown', (event) => {
    if (mode === 'interact' || event.button !== 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (mode !== 'region') return;
    pointerStart = point(event);
    dragging = false;
    selectedElement = null;
    activeBox.classList.add('region');
    paint(activeBox, regionRect(pointerStart, pointerStart));
  }, true);

  window.addEventListener('pointerup', (event) => {
    if (!pointerStart) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const rect = regionRect(pointerStart, point(event));
    pointerStart = null;
    if (dragging && rect.width >= 4 && rect.height >= 4) {
      paint(activeBox, rect);
      selectRegion(rect);
    } else {
      paint(activeBox, null);
    }
  }, true);

  window.addEventListener('pointercancel', () => {
    if (!pointerStart) return;
    pointerStart = null;
    paint(activeBox, null);
  });

  window.addEventListener('click', (event) => {
    if (mode === 'interact' || !(event.target instanceof Element)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (mode === 'inspect') select(inspectTarget(event.target));
  }, true);

  window.addEventListener('keydown', (event) => {
    const editing = event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable=true]');
    if (!editing && !event.ctrlKey && !event.metaKey && !event.altKey && ['v', 'r', 'h', 'escape'].includes(event.key.toLowerCase())) {
      send('shortcut', { key: event.key });
    }
    if (mode === 'inspect' && ['Enter', ' '].includes(event.key) && event.target instanceof Element && event.target !== document.body) {
      event.preventDefault();
      event.stopImmediatePropagation();
      select(inspectTarget(event.target));
    }
  }, true);

  document.documentElement.addEventListener('pointerleave', () => paint(hoverBox, null));
  function updateOverlay() {
    if (selectedElement) paint(activeBox, selectedElement.isConnected ? toRect(selectedElement.getBoundingClientRect()) : null);
    paint(hoverBox, null);
  }
  window.addEventListener('scroll', updateOverlay, true);
  window.addEventListener('resize', updateOverlay);

  function selectTarget(data, retry = true) {
    try {
      const match = document.querySelector(data.selector);
      if (match) {
        if (data.scroll !== false) match.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        select(match, data.emit !== false);
      } else if (retry) {
        pendingSelection = setTimeout(() => selectTarget(data, false), 180);
      } else {
        paint(activeBox, null);
        selectedElement = null;
        if (data.emit !== false) send('select', { selection: null });
      }
    } catch {
      if (data.emit !== false) send('select', { selection: null });
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== parentOrigin) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'fronteditor:mode' && ['inspect', 'region', 'interact'].includes(data.mode)) {
      mode = data.mode;
      pointerStart = null;
      paint(hoverBox, null);
      if (mode === 'interact') paint(activeBox, null);
      else if (selectedElement?.isConnected) paint(activeBox, toRect(selectedElement.getBoundingClientRect()));
    }
    if (data.type === 'fronteditor:select-target' && typeof data.selector === 'string') {
      clearTimeout(pendingSelection);
      selectTarget(data);
    }
    if (data.type === 'fronteditor:clear') {
      clearTimeout(pendingSelection);
      selectedElement = null;
      paint(activeBox, null);
      paint(hoverBox, null);
    }
  });

  const observer = new MutationObserver(queueStructure);
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['class', 'hidden', 'open', 'aria-label', 'id', 'style',
      'data-fe-source', 'data-fe-line', 'data-source-file', 'data-source-line'] });
  window.addEventListener('hashchange', queueStructure);
  window.addEventListener('popstate', queueStructure);
  window.addEventListener('load', queueStructure);
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      queueStructure();
      return result;
    };
  }
  queueStructure();
})();
