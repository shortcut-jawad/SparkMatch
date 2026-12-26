const jwt = require('jsonwebtoken');
const connectDB = require('../config/db');
const { JWT_SECRET } = require('../config/jwt');
const User = require('../models/User');
const Match = require('../models/Match');
const PermanentMessage = require('../models/PermanentMessage');
const { haversineKm } = require('../utils/geo');

let waitingUsers = [];
let matches = {};
let socketProfiles = {};
let userSockets = {};
let chatCalls = {};
let skipped = {}; // socket id -> Set of socket ids passed over in the current round

function recordSkip(a, b) {
  (skipped[a] ||= new Set()).add(b);
  (skipped[b] ||= new Set()).add(a);
}

function forgetSkips(id) {
  for (const other of skipped[id] || []) skipped[other]?.delete(id);
  delete skipped[id];
}

// Closest of the given pairs, or a random one when none of them is located
function closestPair(pairs) {
  let closest, minDist = Infinity;
  for (const [a, b] of pairs) {
    if (a.lat == null || a.lng == null || b.lat == null || b.lng == null) continue;
    const d = haversineKm(a.lat, a.lng, b.lat, b.lng);
    if (d < minDist) { minDist = d; closest = [a, b]; }
  }
  return closest || pairs[Math.floor(Math.random() * pairs.length)];
}

// Forget a user's skips involving anyone now waiting
function restartRound(id) {
  for (const { id: other } of waitingUsers) {
    skipped[id]?.delete(other);
    skipped[other]?.delete(id);
  }
}

function findPair(skipperId, justSkippedId) {
  const all = waitingUsers.flatMap((a, i) => waitingUsers.slice(i + 1).map(b => [a, b]));
  if (!all.length) return;
  // The skipper gets first pick
  const mine = all.filter(pair => pair.some(u => u.id === skipperId));
  const pool = mine.length ? mine : all;
  const fresh = pool.filter(([a, b]) => !skipped[a.id]?.has(b.id));
  if (fresh.length) return closestPair(fresh);

  // Everyone on offer has been skipped: start over from the nearest
  if (!mine.length) {
    waitingUsers.forEach(u => restartRound(u.id));
    return closestPair(pool);
  }
  restartRound(skipperId);
  // ...but pass over the person just skipped if there is anyone else
  const others = pool.filter(pair => !pair.some(u => u.id === justSkippedId));
  return closestPair(others.length ? others : pool);
}

function tryMatch(io, skipperId, justSkippedId) {
  // Keep going: several people can be waiting at once after skips
  let pair;
  while ((pair = findPair(skipperId, justSkippedId))) startMatch(io, ...pair);
}

function startMatch(io, u1, u2) {
  waitingUsers = waitingUsers.filter(u => u.id !== u1.id && u.id !== u2.id);
  matches[u1.id] = { partnerId: u2.id, accepted: false };
  matches[u2.id] = { partnerId: u1.id, accepted: false };
  io.to(u1.id).emit('show_profile', { partnerId: u2.id, displayName: u2.displayName, picture: u2.picture, bio: u2.bio, city: u2.city || '' });
  io.to(u2.id).emit('show_profile', { partnerId: u1.id, displayName: u1.displayName, picture: u1.picture, bio: u1.bio, city: u1.city || '' });
}

function broadcastCount(io) {
  io.emit('waiting_count', { count: waitingUsers.length });
}

const isObjectId = (v) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);

// What other people see about a user always comes from the database, never from the client
async function loadProfile(userId) {
  await connectDB();
  const u = await User.findById(userId).select('displayName picture bio city').lean();
  return u && { userId, displayName: u.displayName, picture: u.picture, bio: u.bio || '', city: u.city || '' };
}

// Resolves to the match only if this user is one of its two members
async function findMatchFor(userId, matchId) {
  if (!isObjectId(matchId)) return null;
  await connectDB();
  return Match.findOne({ _id: matchId, users: userId });
}

const getChatCall = (matchId) => (isObjectId(matchId) ? chatCalls[matchId] : undefined);

function initSockets(io) {
  // Identity comes from the login token, so a client can't claim to be someone else
  io.use((socket, next) => {
    try {
      const { id } = jwt.verify(socket.handshake.auth?.token, JWT_SECRET);
      if (!isObjectId(id)) throw new Error('Bad user id');
      socket.userId = id;
      next();
    } catch {
      next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    userSockets[socket.userId] = socket.id;
    socket.emit('waiting_count', { count: waitingUsers.length });

    // A missing payload must not throw: an uncaught error here takes the whole server down
    const on = (event, handler) => socket.on(event, (payload) => handler(payload || {}));
    socket.on('error', () => {});

    // Live-call traffic may only go to the partner both sides agreed to talk to
    const isPartner = (to) => {
      const m = matches[socket.id];
      return Boolean(m && m.partnerId === to && m.accepted && matches[to]?.accepted);
    };

    // The other side of a chat call, only if this socket is actually in it
    const callPeer = (call) => {
      if (socket.id === call.caller) return call.callee;
      if (socket.id === call.callee) return call.caller;
      return undefined;
    };

    // Bumped on every join/leave so a slow profile lookup can't re-queue someone who left
    let queueVersion = 0;

    on('join_waiting', async ({ lat, lng }) => {
      const version = ++queueVersion;
      let profile;
      try {
        profile = await loadProfile(socket.userId);
      } catch (e) {
        console.error('Join waiting error:', e);
        return;
      }
      if (!profile || version !== queueVersion || !socket.connected) return;

      profile.lat = Number.isFinite(lat) ? lat : null;
      profile.lng = Number.isFinite(lng) ? lng : null;
      userSockets[socket.userId] = socket.id;
      socketProfiles[socket.id] = profile;
      waitingUsers = waitingUsers.filter(u => u.id !== socket.id); // dedup
      waitingUsers.push({ ...profile, id: socket.id });
      broadcastCount(io);
      tryMatch(io);
    });

    socket.on('leave_waiting', () => {
      queueVersion++;
      waitingUsers = waitingUsers.filter(u => u.id !== socket.id);
      broadcastCount(io);
    });

    socket.on('accept', () => {
      const m = matches[socket.id];
      if (!m) return;
      m.accepted = true;
      const pm = matches[m.partnerId];
      if (pm?.accepted) {
        io.to(socket.id).emit('start_call', { initiator: false, partnerId: m.partnerId });
        io.to(m.partnerId).emit('start_call', { initiator: true, partnerId: socket.id });
      } else {
        io.to(m.partnerId).emit('partner_accepted');
      }
    });

    socket.on('decline', () => {
      const m = matches[socket.id];
      if (!m) return;
      recordSkip(socket.id, m.partnerId);
      io.to(m.partnerId).emit('partner_declined');
      const me = { id: socket.id, ...socketProfiles[socket.id] };
      const partner = { id: m.partnerId, ...socketProfiles[m.partnerId] };
      delete matches[socket.id];
      delete matches[m.partnerId];
      io.to(socket.id).emit('back_to_waiting');
      io.to(partner.id).emit('back_to_waiting');
      // Put partner back immediately; stagger self re-entry, then give the
      // skipper first pick so they move on to their next-nearest person
      waitingUsers = waitingUsers.filter(u => u.id !== partner.id);
      waitingUsers.push(partner);
      broadcastCount(io);
      setTimeout(() => {
        if (socketProfiles[socket.id] && !matches[socket.id]) {
          waitingUsers = waitingUsers.filter(u => u.id !== socket.id);
          waitingUsers.push(me);
          broadcastCount(io);
          tryMatch(io, socket.id, partner.id);
        }
      }, 2000);
    });

    socket.on('like_user', async () => {
      const m = matches[socket.id];
      if (!m) return;
      if (!m.likes) m.likes = {};
      if (m.likes[socket.id]) return;
      m.likes[socket.id] = true;

      const myName = socketProfiles[socket.id]?.displayName || 'Someone';
      io.to(m.partnerId).emit('partner_liked_you', { displayName: myName });

      const pm = matches[m.partnerId];
      if (pm?.likes?.[m.partnerId]) {
        const myUserId = socketProfiles[socket.id]?.userId;
        const partnerUserId = socketProfiles[m.partnerId]?.userId;
        if (myUserId && partnerUserId) {
          try {
            await connectDB();
            let existingMatch = await Match.findOne({ users: { $all: [myUserId, partnerUserId] } });
            if (!existingMatch) existingMatch = await Match.create({ users: [myUserId, partnerUserId] });
            const mid = existingMatch._id.toString();
            io.to(socket.id).emit('mutual_like', {
              matchId: mid,
              partnerDisplayName: socketProfiles[m.partnerId]?.displayName,
              partnerPicture:     socketProfiles[m.partnerId]?.picture,
              partnerId:          partnerUserId,
            });
            io.to(m.partnerId).emit('mutual_like', {
              matchId: mid,
              partnerDisplayName: socketProfiles[socket.id]?.displayName,
              partnerPicture:     socketProfiles[socket.id]?.picture,
              partnerId:          myUserId,
            });
          } catch (e) {
            console.error('Match creation error:', e);
          }
        }
      }
    });

    on('join_match_room', async ({ matchId }) => {
      try {
        const match = await findMatchFor(socket.userId, matchId);
        if (match && socket.connected) socket.join(`match_${match._id}`);
      } catch (e) {
        console.error('Join match room error:', e);
      }
    });

    on('permanent_message', async ({ matchId, text }) => {
      if (typeof text !== 'string' || !text.trim()) return;
      try {
        const match = await findMatchFor(socket.userId, matchId);
        if (!match) return;
        const msg = await PermanentMessage.create({
          matchId,
          senderId:   socket.userId,
          senderName: socketProfiles[socket.id]?.displayName || 'Unknown',
          text:       text.trim().slice(0, 1000),
        });
        io.to(`match_${matchId}`).emit('permanent_message', {
          id:         msg._id,
          matchId,
          senderId:   socket.userId,
          senderName: msg.senderName,
          text:       msg.text,
          createdAt:  msg.createdAt,
        });
      } catch (e) {
        console.error('Permanent message error:', e);
      }
    });

    on('webrtc_offer',  ({ offer, to })     => { if (isPartner(to)) io.to(to).emit('webrtc_offer',  { offer, from: socket.id }); });
    on('webrtc_answer', ({ answer, to })    => { if (isPartner(to)) io.to(to).emit('webrtc_answer', { answer, from: socket.id }); });
    on('webrtc_ice',    ({ candidate, to }) => { if (isPartner(to)) io.to(to).emit('webrtc_ice',    { candidate, from: socket.id }); });

    // ── Chat Call Signaling ──
    on('chat_call_invite', async ({ matchId, type }) => {
      try {
        const match = await findMatchFor(socket.userId, matchId);
        if (!match) return;
        const partnerId      = match.users.find(u => u.toString() !== socket.userId)?.toString();
        if (!partnerId) return;
        const partnerSocket  = userSockets[partnerId];
        if (!partnerSocket) { socket.emit('chat_call_unavailable', { matchId }); return; }
        const caller = await loadProfile(socket.userId);
        chatCalls[matchId] = { caller: socket.id, callee: null, calleeUserId: partnerId, type };

        io.to(partnerSocket).emit('chat_call_incoming', {
          matchId,
          type,
          callerName:    caller?.displayName || 'Someone',
          callerPicture: caller?.picture || null,
        });
      } catch (e) { console.error('Chat call invite error:', e); }
    });

    on('chat_call_accept', ({ matchId }) => {
      const call = getChatCall(matchId);
      if (!call || call.calleeUserId !== socket.userId) return;
      call.callee = socket.id;
      io.to(call.caller).emit('chat_call_accepted', { matchId });
    });

    on('chat_call_reject', ({ matchId }) => {
      const call = getChatCall(matchId);
      if (!call || call.calleeUserId !== socket.userId) return;
      io.to(call.caller).emit('chat_call_rejected', { matchId });
      delete chatCalls[matchId];
    });

    on('chat_call_offer', ({ offer, matchId }) => {
      const call = getChatCall(matchId);
      const target = call && callPeer(call);
      if (target) io.to(target).emit('chat_call_offer', { offer });
    });

    on('chat_call_answer', ({ answer, matchId }) => {
      const call = getChatCall(matchId);
      const target = call && callPeer(call);
      if (target) io.to(target).emit('chat_call_answer', { answer });
    });

    on('chat_call_ice', ({ candidate, matchId }) => {
      const call = getChatCall(matchId);
      const target = call && callPeer(call);
      if (target) io.to(target).emit('chat_call_ice', { candidate });
    });

    on('chat_call_end', ({ matchId }) => {
      const call = getChatCall(matchId);
      // The caller may cancel before anyone has picked up, when there is no peer yet
      if (!call || (socket.id !== call.caller && socket.id !== call.callee)) return;
      const target = callPeer(call);
      if (target) io.to(target).emit('chat_call_ended', { matchId });
      delete chatCalls[matchId];
    });

    on('chat_message', ({ message, to }) => {
      if (typeof message !== 'string' || !isPartner(to)) return;
      const name = socketProfiles[socket.id]?.displayName || 'Unknown';
      io.to(to).emit('chat_message', { message, name });
    });

    socket.on('end_call', (data) => {
      const m = matches[socket.id];
      if (m) {
        if (data?.skip) recordSkip(socket.id, m.partnerId);
        io.to(m.partnerId).emit('call_ended');
        delete matches[m.partnerId];
        delete matches[socket.id];
      }
    });

    socket.on('disconnect', () => {
      waitingUsers = waitingUsers.filter(u => u.id !== socket.id);
      if (socket.userId) delete userSockets[socket.userId];
      const m = matches[socket.id];
      if (m) {
        io.to(m.partnerId).emit('call_ended');
        delete matches[m.partnerId];
      }
      delete matches[socket.id];
      delete socketProfiles[socket.id];
      forgetSkips(socket.id);
      broadcastCount(io);

      // Clean up any active chat calls involving this socket
      for (const [matchId, call] of Object.entries(chatCalls)) {
        if (call.caller === socket.id || call.callee === socket.id) {
          const target = call.caller === socket.id ? call.callee : call.caller;
          if (target) io.to(target).emit('chat_call_ended', { matchId });
          delete chatCalls[matchId];
        }
      }
    });
  });
}

module.exports = initSockets;
