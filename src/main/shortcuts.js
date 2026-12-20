/**
 * Maps Electron `before-input-event` key payloads to browser shortcut actions.
 * Returns null if the key event is not a browser shortcut.
 */
function matchShortcutAction(input, { isDrawerOpen = false } = {}) {
  if (!input || input.type !== 'keyDown') return null;

  const mod = Boolean(input.control || input.meta);
  const alt = Boolean(input.alt);
  const shift = Boolean(input.shift);
  const key = String(input.key || '').toLowerCase();

  if (mod && !alt && shift && key === 't') return 'reopen-closed-tab';
  if (mod && !alt && !shift && key === 't') return 'new-tab';
  if (mod && !alt && !shift && key === 'w') return 'close-tab';
  if (mod && !alt && !shift && key === 'h') return 'toggle-panel:history';
  if (mod && !alt && !shift && key === 'j') return 'toggle-panel:downloads';
  if (mod && !alt && !shift && key === 'b') return 'toggle-panel:bookmarks';
  if (mod && !alt && !shift && key === 'd') return 'bookmark-current';
  if (mod && !alt && !shift && key === 'l') return 'focus-omnibox';
  if (mod && !alt && !shift && key === ',') return 'toggle-panel:settings';

  if ((mod && !alt && !shift && key === 'r') || (!mod && !alt && key === 'f5')) {
    return 'reload';
  }

  if ((mod && !alt && shift && key === 'tab') || (input.control && !alt && key === 'pageup')) {
    return 'prev-tab';
  }
  if ((mod && !alt && !shift && key === 'tab') || (input.control && !alt && key === 'pagedown')) {
    return 'next-tab';
  }

  if ((alt && !mod && key === 'arrowleft') || (mod && !alt && !shift && key === '[')) {
    return 'go-back';
  }
  if ((alt && !mod && key === 'arrowright') || (mod && !alt && !shift && key === ']')) {
    return 'go-forward';
  }

  if (isDrawerOpen && !mod && !alt && !shift && key === 'escape') {
    return 'close-drawer';
  }

  return null;
}

module.exports = { matchShortcutAction };
