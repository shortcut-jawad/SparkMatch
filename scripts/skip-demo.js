// Drives sockets/socketHandler.js with fake sockets to check that Skip moves outward by distance.
// No server, database or npm install needed: node scripts/skip-demo.js
const assert = require('node:assert');
const Module = require('node:module');

// The matcher never touches the database, so stub those imports out.
const load = Module._load;
Module._load = function (request, ...rest) {
  if (/config\/db$|models\//.test(request)) return {};
  return load.call(this, request, ...rest);
};

// Run the 2s re-queue delay on demand instead of waiting for it.
let timers = [];
global.setTimeout = fn => timers.push(fn);
const runTimers = () => timers.splice(0).forEach(fn => fn());

const handlerPath = require.resolve('../sockets/socketHandler');

// Each world gets a fresh handler, so the queue and skip memory start empty.
function createWorld() {
  delete require.cache[handlerPath];
  const users = {};
  let onConnection;
  const io = {
    on: (_, fn) => { onConnection = fn; },
    emit: () => {},
    to: id => ({
      emit: (event, data) => {
        const user = users[id];
        if (event === 'show_profile') user.partner = users[data.partnerId].name;
        if (['back_to_waiting', 'call_ended'].includes(event)) user.partner = null;
      },
    }),
  };
  require(handlerPath)(io);

  // km = [north, east] of a shared origin
  return function join(name, [north, east]) {
    const handlers = {};
    const socket = { id: name, emit: () => {}, join: () => {}, on: (e, fn) => { handlers[e] = fn; } };
    const user = { name, partner: null };
    users[name] = user;
    user.send = (event, data) => handlers[event](data);
    user.rejoin = () => {
      user.partner = null;
      user.send('join_waiting', {
        displayName: name, lat: 31.5 + north / 111.2, lng: 74.3 + east / (111.2 * Math.cos(31.5 * Math.PI / 180)),
      });
    };
    user.leave = () => user.send('leave_waiting');
    user.skip = () => { user.send('decline'); runTimers(); };
    onConnection(socket);
    user.rejoin();
    return user;
  };
}

function check(label, actual, expected) {
  console.log(`  ${label}: ${actual ?? 'waiting'}`);
  assert.strictEqual(actual, expected, `${label}: expected ${expected ?? 'waiting'}, got ${actual ?? 'waiting'}`);
}

console.log('Profile-screen Skip, three users in a line (B 1 km, C 50 km from A)');
{
  const join = createWorld();
  const a = join('A', [0, 0]);
  join('B', [1, 0]);
  join('C', [50, 0]);
  check('A first sees', a.partner, 'B');
  a.skip();
  check('A skips, then sees', a.partner, 'C');
  a.skip();
  check('A skips, everyone skipped, restarts at', a.partner, 'B');
  a.skip();
  check('A skips, then sees', a.partner, 'C');
}

console.log('\nFour distances: B 1 km, C 5 km, D 50 km from A');
{
  const join = createWorld();
  // The server pairs idle people at once, so B and C step out of the queue
  // now and then to leave someone else free for A.
  const a = join('A', [0, 0]);
  const b = join('B', [1, 0]);
  const c = join('C', [5, 0]);
  check('A first sees', a.partner, 'B');
  a.skip();
  check('A skips, then sees', a.partner, 'C');
  b.leave();
  join('D', [50, 0]);
  a.skip();
  check('A skips, then sees', a.partner, 'D');
  c.leave();
  b.rejoin();
  a.skip();
  check('A skips, everyone skipped, restarts at', a.partner, 'B');
}

console.log('\nRestart passes over the person just skipped');
{
  const join = createWorld();
  const a = join('A', [0, 0]);
  join('C', [50, 0]);
  join('B', [1, 0]); // arrives while A is looking at C
  a.skip();
  check('A skips C, then sees', a.partner, 'B');
  a.skip();
  check('A skips B, restarts, but not at B', a.partner, 'C');
}

console.log('\nOnly two people online');
{
  const join = createWorld();
  const a = join('A', [0, 0]);
  const b = join('B', [1, 0]);
  a.skip();
  check('A skips B, nobody else, sees', a.partner, 'B');
  b.skip();
  check('B skips A, nobody else, sees', b.partner, 'A');
}

console.log('\nIn-call Skip');
for (const [others, expected] of [[true, 'C'], [false, 'B']]) {
  const join = createWorld();
  const a = join('A', [0, 0]);
  const b = join('B', [1, 0]);
  if (others) join('C', [50, 0]);
  a.send('accept');
  b.send('accept');
  a.send('end_call', { skip: true });
  a.rejoin();
  b.rejoin();
  check(`A skips mid-call ${others ? 'with C waiting' : 'with nobody else'}, sees`, a.partner, expected);
}

console.log('\nAll checks passed.');
