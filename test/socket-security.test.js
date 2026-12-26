// Attacks on the Socket.IO server, plus the normal flows they must not break.
// Runs the real server against a throwaway MongoDB: needs `mongod` on PATH, or set TEST_MONGODB_URI.
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { io } = require('socket.io-client');

const JWT_SECRET = 'test-only-secret';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let mongod, mongoDir, server, base;
let serverLog = '';
let sockets = [];
let userCount = 0;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

async function waitFor(check, label) {
  for (let i = 0; i < 150; i++) {
    if (await check().catch(() => false)) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}\n${serverLog}`);
}

before(async () => {
  let uri = process.env.TEST_MONGODB_URI;
  if (!uri) {
    const port = await freePort();
    mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkmatch-db-'));
    mongod = spawn('mongod', ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1'], { stdio: 'ignore' });
    uri = `mongodb://127.0.0.1:${port}/sparkmatch_test`;
  }
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), MONGODB_URI: uri, JWT_SECRET },
  });
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  await waitFor(async () => (await fetch(`${base}/api/health`)).ok, 'server');
});

after(async () => {
  server?.kill();
  if (mongod) {
    const exited = new Promise((r) => mongod.once('exit', r));
    mongod.kill();
    await exited;
    fs.rmSync(mongoDir, { recursive: true, force: true });
  }
});

afterEach(async () => {
  sockets.forEach((s) => s.close());
  sockets = [];
  await sleep(150); // let the server clear the queue before the next test
  assert.strictEqual(server.exitCode, null, `server crashed:\n${serverLog}`);
});

async function register(displayName) {
  const username = `u${Date.now().toString(36)}${userCount++}`;
  const res = await fetch(`${base}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'test-password', displayName }),
  });
  const body = await res.json();
  assert.ok(res.ok, body.error);
  return { id: body.user.id, token: body.token, displayName };
}

// Connects a socket and records everything it receives
async function connect(user) {
  const s = io(base, { auth: { token: user.token }, transports: ['websocket'], reconnection: false, forceNew: true });
  s.log = [];
  s.onAny((event, data) => s.log.push({ event, data }));
  sockets.push(s);
  await new Promise((resolve, reject) => { s.once('connect', resolve); s.once('connect_error', reject); });
  return s;
}

async function next(socket, event) {
  for (let i = 0; i < 100; i++) {
    const index = socket.log.findIndex((e) => e.event === event);
    if (index >= 0) return socket.log.splice(index, 1)[0].data ?? {};
    await sleep(30);
  }
  throw new Error(`never received "${event}" (got: ${socket.log.map((e) => e.event)})`);
}

async function nothing(socket, event) {
  await sleep(400);
  assert.deepStrictEqual(socket.log.filter((e) => e.event === event), [], `should not receive "${event}"`);
}

async function pairUp(a, b) {
  a.emit('join_waiting', { lat: null, lng: null });
  b.emit('join_waiting', { lat: null, lng: null });
  return [await next(a, 'show_profile'), await next(b, 'show_profile')];
}

async function startCall(a, b) {
  const [seenByA, seenByB] = await pairUp(a, b);
  a.emit('accept');
  b.emit('accept');
  await next(a, 'start_call');
  await next(b, 'start_call');
  return [seenByA, seenByB];
}

// Two users who liked each other, so they share a permanent match
async function matchedPair() {
  const alice = await register('Alice');
  const bob = await register('Bob');
  const a = await connect(alice);
  const b = await connect(bob);
  await startCall(a, b);
  a.emit('like_user');
  await next(b, 'partner_liked_you');
  b.emit('like_user');
  const { matchId } = await next(a, 'mutual_like');
  await next(b, 'mutual_like');
  a.emit('end_call');
  await next(b, 'call_ended');
  return { alice, bob, a, b, matchId };
}

// ── Attacks ──

test('a socket without a valid token cannot connect', async () => {
  const victim = await register('Victim');
  const forged = jwt.sign({ id: victim.id }, 'some-other-secret');
  for (const token of [undefined, 'garbage', forged]) {
    await assert.rejects(connect({ token }), /Unauthorized/);
  }
});

test('client-sent userId and profile fields are ignored', async () => {
  const victim = await register('Victim');
  const attacker = await register('Mallory');
  const watcher = await register('Watcher');
  const m = await connect(attacker);
  const w = await connect(watcher);
  m.emit('identify', { userId: victim.id });
  m.emit('join_waiting', {
    id: 'some-other-socket',
    userId: victim.id,
    displayName: '<img src=x onerror=alert(1)>',
    picture: 'x" onerror="alert(1)',
    bio: 'forged',
  });
  w.emit('join_waiting', {});
  const seen = await next(w, 'show_profile');
  assert.strictEqual(seen.partnerId, m.id);
  assert.strictEqual(seen.displayName, 'Mallory');
  assert.strictEqual(seen.picture, null);
  assert.strictEqual(seen.bio, '');

  await next(m, 'show_profile');
  m.emit('accept');
  w.emit('accept');
  await next(m, 'start_call');
  m.emit('like_user');
  w.emit('like_user');
  const { partnerId } = await next(w, 'mutual_like');
  assert.strictEqual(partnerId, attacker.id, 'the match must be with the real sender');
});

test('identify cannot redirect another user\'s calls', async () => {
  const { alice, bob, a, b, matchId } = await matchedPair();
  const m = await connect(await register('Mallory'));
  m.emit('identify', { userId: bob.id });
  await sleep(200);
  a.emit('chat_call_invite', { matchId, type: 'video' });
  assert.strictEqual((await next(b, 'chat_call_incoming')).callerName, alice.displayName);
  await nothing(m, 'chat_call_incoming');
});

test('a stranger cannot join a match room', async () => {
  const { a, b, matchId } = await matchedPair();
  const m = await connect(await register('Mallory'));
  [a, b, m].forEach((s) => s.emit('join_match_room', { matchId }));
  await sleep(300);
  a.emit('permanent_message', { matchId, text: 'private' });
  assert.strictEqual((await next(b, 'permanent_message')).text, 'private');
  await nothing(m, 'permanent_message');

  m.emit('permanent_message', { matchId, text: 'intrusion' });
  await nothing(b, 'permanent_message');
});

test('a stranger cannot take over or end a chat call', async () => {
  const { a, b, matchId } = await matchedPair();
  const m = await connect(await register('Mallory'));
  a.emit('chat_call_invite', { matchId, type: 'video', callerName: 'Fake', callerPicture: 'x" onerror="alert(1)' });
  const incoming = await next(b, 'chat_call_incoming');
  assert.strictEqual(incoming.callerName, 'Alice');
  assert.strictEqual(incoming.callerPicture, null);

  m.emit('chat_call_accept', { matchId });
  await nothing(a, 'chat_call_accepted');
  m.emit('chat_call_reject', { matchId });
  m.emit('chat_call_end', { matchId });
  m.emit('chat_call_offer', { matchId, offer: 'evil' });
  await nothing(a, 'chat_call_rejected');
  await nothing(a, 'chat_call_offer');

  // The real callee can still pick up
  b.emit('chat_call_accept', { matchId });
  await next(a, 'chat_call_accepted');
});

test('live-call events reach only the accepted partner', async () => {
  const { a, b, matchId } = await matchedPair();
  const m = await connect(await register('Mallory'));
  [a, b].forEach((s) => s.emit('join_match_room', { matchId }));
  await sleep(300);
  for (const to of [`match_${matchId}`, a.id, [a.id, b.id]]) {
    m.emit('chat_message', { message: 'spam', to });
    m.emit('webrtc_offer', { offer: 'evil', to });
  }
  await nothing(a, 'chat_message');
  await nothing(a, 'webrtc_offer');
  await nothing(b, 'webrtc_offer');
});

test('malformed payloads do not crash the server', async () => {
  const m = await connect(await register('Mallory'));
  const events = ['identify', 'join_match_room', 'permanent_message', 'chat_message', 'webrtc_offer',
    'webrtc_answer', 'webrtc_ice', 'chat_call_invite', 'chat_call_accept', 'chat_call_reject',
    'chat_call_offer', 'chat_call_answer', 'chat_call_ice', 'chat_call_end', 'join_waiting', 'error'];
  for (const event of events) {
    m.emit(event);
    m.emit(event, null);
    m.emit(event, 'text');
    m.emit(event, { matchId: { $ne: null }, text: 5, to: {} });
    m.emit(event, { matchId: '__proto__', text: 'hi' });
  }
  await sleep(500);
  assert.ok((await fetch(`${base}/api/health`)).ok, serverLog);
  assert.strictEqual(({}).callee, undefined);
});

// ── Normal use still works ──

test('matching, live chat, WebRTC signaling, likes and permanent chat', async () => {
  const alice = await register('Alice');
  const bob = await register('Bob');
  const a = await connect(alice);
  const b = await connect(bob);

  const [seenByA, seenByB] = await startCall(a, b);
  assert.strictEqual(seenByA.displayName, 'Bob');
  assert.strictEqual(seenByB.displayName, 'Alice');

  a.emit('webrtc_offer', { offer: 'offer', to: b.id });
  assert.strictEqual((await next(b, 'webrtc_offer')).from, a.id);
  b.emit('webrtc_answer', { answer: 'answer', to: a.id });
  await next(a, 'webrtc_answer');
  a.emit('webrtc_ice', { candidate: 'candidate', to: b.id });
  await next(b, 'webrtc_ice');
  a.emit('chat_message', { message: 'hi', to: b.id });
  assert.deepStrictEqual(await next(b, 'chat_message'), { message: 'hi', name: 'Alice' });

  a.emit('like_user');
  await next(b, 'partner_liked_you');
  b.emit('like_user');
  const { matchId } = await next(a, 'mutual_like');
  assert.strictEqual((await next(b, 'mutual_like')).matchId, matchId);

  a.emit('join_match_room', { matchId });
  b.emit('join_match_room', { matchId });
  await sleep(300);
  b.emit('permanent_message', { matchId, text: 'hello' });
  assert.strictEqual((await next(a, 'permanent_message')).text, 'hello');
  assert.strictEqual((await next(b, 'permanent_message')).senderId, bob.id);
});

test('chat call signaling between matched users', async () => {
  const { a, b, matchId } = await matchedPair();
  a.emit('chat_call_invite', { matchId, type: 'audio' });
  await next(b, 'chat_call_incoming');
  b.emit('chat_call_accept', { matchId });
  await next(a, 'chat_call_accepted');
  a.emit('chat_call_offer', { matchId, offer: 'offer' });
  await next(b, 'chat_call_offer');
  b.emit('chat_call_answer', { matchId, answer: 'answer' });
  await next(a, 'chat_call_answer');
  b.emit('chat_call_ice', { matchId, candidate: 'candidate' });
  await next(a, 'chat_call_ice');
  b.emit('chat_call_end', { matchId });
  await next(a, 'chat_call_ended');
});

test('leaving the queue right after joining keeps the user out', async () => {
  const a = await connect(await register('Alice'));
  const b = await connect(await register('Bob'));
  a.emit('join_waiting', {});
  a.emit('leave_waiting');
  await sleep(300);
  b.emit('join_waiting', {});
  await nothing(b, 'show_profile');
});
