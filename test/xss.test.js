// Script injection: feeds hostile names, pictures and messages to the real client modules
// running against the real app.html, and checks that none of it becomes markup.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const EVIL_TEXT = '<img src=x data-pwned onerror="alert(1)">';
const EVIL_URL = 'x" data-pwned onerror="alert(1)';
const me = { id: 'me', username: 'me', displayName: 'Me', bio: '', picture: null, city: '' };
const partner = { id: 'them', displayName: EVIL_TEXT, picture: EVIL_URL };

const handlers = {};
const socket = {
  on: (event, fn) => (handlers[event] ||= []).push(fn),
  emit: () => {},
};
const receive = async (event, data) => {
  assert.ok(handlers[event], `no client handler for ${event}`);
  for (const fn of handlers[event]) await fn(data);
};
const settle = () => new Promise((r) => setTimeout(r, 50));
const $ = (id) => document.getElementById(id);

const history = [
  { id: '1', senderId: 'them', senderName: EVIL_TEXT, type: 'text', text: EVIL_TEXT },
  { id: '2', senderId: 'them', senderName: EVIL_TEXT, type: 'image', imageData: EVIL_URL },
  { id: '3', senderId: 'them', senderName: EVIL_TEXT, type: 'voice', voiceData: EVIL_URL, duration: 1 },
];

let tmp;

before(async () => {
  const html = fs.readFileSync(path.join(root, 'public/app.html'), 'utf8');
  const { window } = new JSDOM(html, { url: 'http://localhost/app.html' });
  window.io = () => socket;
  window.localStorage.setItem('sm_token', 'token');
  window.localStorage.setItem('sm_loc_status', 'denied');

  const globals = {
    window,
    document: window.document,
    localStorage: window.localStorage,
    navigator: { mediaDevices: { getUserMedia: async () => { throw new Error('no camera'); } } },
    Audio: class { addEventListener() {} },
    RTCPeerConnection: class { addTrack() {} },
    fetch: async (url) => {
      let body = {};
      if (url === '/api/profile') body = me;
      if (url === '/api/matches') body = [{ id: 'm1', partner, lastMessage: { text: EVIL_TEXT, senderName: 'x' } }];
      if (url === '/api/matches/m1/messages') body = history;
      return { ok: true, json: async () => body };
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }

  // The browser loads these as ES modules; Node needs to be told the same
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkmatch-js-'));
  fs.cpSync(path.join(root, 'public/js'), tmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}');
  await import(pathToFileURL(path.join(tmp, 'app.js')).href);
  await settle();
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function assertInert(id) {
  const injected = [...$(id).querySelectorAll('[data-pwned], [onerror]')].map((e) => e.outerHTML);
  assert.deepStrictEqual(injected, [], `markup was injected into #${id}`);
}
const assertShownAsText = (id) => assert.ok($(id).textContent.includes(EVIL_TEXT), `#${id} should show the text literally`);

test('profile reveal and "waiting for" message', async () => {
  await receive('show_profile', { partnerId: 'p', displayName: EVIL_TEXT, picture: EVIL_URL, bio: EVIL_TEXT, city: EVIL_TEXT });
  $('btn-connect').click();
  assertInert('profile-screen');
  assertShownAsText('reveal-actions');
});

test('live call header, chat messages and like notification', async () => {
  await receive('start_call', { initiator: false, partnerId: 'p' });
  await receive('chat_message', { message: EVIL_TEXT, name: EVIL_TEXT });
  await receive('partner_liked_you', { displayName: EVIL_TEXT });
  assertInert('call-screen');
  assertShownAsText('chat-messages');
  assertShownAsText('call-like-notification');
});

test('chat list, chat header and permanent messages', async () => {
  window.showChatsScreen();
  await settle();
  assertInert('chats-list');
  assertShownAsText('chats-list');

  $('chats-list').querySelector('.chat-item').click();
  await settle();
  await receive('permanent_message', { matchId: 'm1', ...history[0] });
  assertInert('chats-screen');
  assertShownAsText('chats-detail-messages');
  assert.strictEqual($('chats-detail-messages').querySelectorAll('.msg-bubble').length, 4);
});

test('incoming chat call', async () => {
  await receive('chat_call_incoming', { matchId: 'm1', type: 'video', callerName: EVIL_TEXT, callerPicture: EVIL_URL });
  assertInert('chat-call-overlay');
});
