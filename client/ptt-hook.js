// Global push-to-talk key watcher. Runs in its own utility process (see main.js): the native
// hook (libuiohook) aborts the whole process when it can't reach an X display, and that must
// never take DuoCall down with it.
const { uIOhook, UiohookKey } = require('uiohook-napi');

// KeyboardEvent.code (what the renderer stores) -> libuiohook key code
function keycodeFor(code) {
  const name = String(code)
    .replace(/^Key([A-Z])$/, '$1')
    .replace(/^Digit(\d)$/, '$1')
    .replace(/^ControlLeft$/, 'Ctrl').replace(/^ControlRight$/, 'CtrlRight')
    .replace(/^AltLeft$/, 'Alt').replace(/^ShiftLeft$/, 'Shift')
    .replace(/^MetaLeft$/, 'Meta').replace(/^OSLeft$/, 'Meta').replace(/^OSRight$/, 'MetaRight');
  return UiohookKey[name] ?? null;
}

let key = null;
let down = false;
const send = (m) => process.parentPort.postMessage(m);

process.parentPort.on('message', (e) => {
  const m = e.data || {};
  if (m.type === 'key') {
    key = keycodeFor(m.code);
    down = false;
    send({ type: 'key', ok: key != null });
  }
});

uIOhook.on('keydown', (e) => {
  if (e.keycode === key && !down) { down = true; send({ type: 'down' }); }
});
uIOhook.on('keyup', (e) => {
  if (e.keycode === key && down) { down = false; send({ type: 'up' }); }
});
uIOhook.start();
send({ type: 'ready' });
