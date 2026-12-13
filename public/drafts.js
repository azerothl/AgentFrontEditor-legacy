// The link contains text, never an action, selector, project or provider.
// Keep the UTF-8 byte limit in sync with integrations/guest/src/lib.rs.
export function decodeDraft(hash) {
  const match = /^#fronteditor=v1\.([A-Za-z0-9_-]{1,427})$/.exec(hash);
  if (!match) return null;
  try {
    const encoded = match[1].replaceAll('-', '+').replaceAll('_', '/');
    const data = atob(encoded);
    if (btoa(data).replace(/=+$/, '') !== encoded) return null;
    const bytes = Uint8Array.from(data, (c) => c.charCodeAt(0));
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069\ufeff]/u.test(text)) return null;
    return text.trim() || null;
  } catch {
    return null;
  }
}

export function draftKey(project) {
  const native = project.kind === 'native';
  return 'fronteditor:draft:' + JSON.stringify([
    native ? 'native' : 'web', project.directory, native ? project.processName : project.url
  ]);
}

export function appendDraft(value, addition, maxLength) {
  const next = value + (value && !value.endsWith('\n') ? '\n' : '') + addition;
  return next.length <= maxLength ? next : null;
}
