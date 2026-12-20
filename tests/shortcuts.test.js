const test = require('node:test');
const assert = require('node:assert/strict');
const { matchShortcutAction } = require('../src/main/shortcuts');

test('matchShortcutAction maps browser keyboard shortcuts accurately', () => {
  // Core requested shortcuts
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: true, shift: false, alt: false, meta: false, key: 't' }),
    'new-tab'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: true, shift: true, alt: false, meta: false, key: 'T' }),
    'reopen-closed-tab'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: true, shift: false, alt: false, meta: false, key: 'h' }),
    'toggle-panel:history'
  );

  // Additional standard shortcuts (Ctrl & Cmd)
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: true, shift: false, alt: false, meta: false, key: 'w' }),
    'close-tab'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', meta: true, shift: false, alt: false, control: false, key: 'l' }),
    'focus-omnibox'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: true, shift: false, alt: false, meta: false, key: 'd' }),
    'bookmark-current'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: true, shift: false, alt: false, meta: false, key: 'b' }),
    'toggle-panel:bookmarks'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: true, shift: false, alt: false, meta: false, key: 'j' }),
    'toggle-panel:downloads'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: true, shift: false, alt: false, meta: false, key: 'r' }),
    'reload'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: false, shift: false, alt: false, meta: false, key: 'F5' }),
    'reload'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: true, shift: false, alt: false, meta: false, key: 'Tab' }),
    'next-tab'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: true, shift: true, alt: false, meta: false, key: 'Tab' }),
    'prev-tab'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: false, shift: false, alt: true, meta: false, key: 'ArrowLeft' }),
    'go-back'
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: false, shift: false, alt: true, meta: false, key: 'ArrowRight' }),
    'go-forward'
  );

  // Escape only closes drawer when drawer is open
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: false, shift: false, alt: false, meta: false, key: 'Escape' }, { isDrawerOpen: false }),
    null
  );
  assert.equal(
    matchShortcutAction({ type: 'keyDown', control: false, shift: false, alt: false, meta: false, key: 'Escape' }, { isDrawerOpen: true }),
    'close-drawer'
  );

  // keyUp events are ignored
  assert.equal(
    matchShortcutAction({ type: 'keyUp', control: true, shift: false, alt: false, meta: false, key: 't' }),
    null
  );
});
