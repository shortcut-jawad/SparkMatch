// socket.js: shared Socket.io client connection instance (requires socket.io script loaded before modules)
import { getToken, clearSession } from './api.js';

// Prefer WebSocket; avoids Safari/proxy issues where long-polling requests may hit different server instances
// The server identifies the user from the login token; auth is a function so reconnects send the current one
export const socket = window.io({
  transports: ['websocket', 'polling'],
  upgrade: true,
  auth: (cb) => cb({ token: getToken() }),
});

// Rejected token (e.g. it expired while the tab was open): send the user back to sign in
socket.on('connect_error', (err) => {
  if (err.message !== 'Unauthorized') return;
  clearSession();
  window.location.replace('/');
});
