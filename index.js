'use strict';

/**
 * Passerby: anonymous stranger chat server.
 * Express serves ./public, Socket.IO handles matchmaking, chat and WebRTC signaling.
 * All state lives in memory. No database, no accounts.
 */

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MODES = new Set(['text', 'voice', 'video']);
const REPORT_REASONS = new Set(['sexual', 'harassment', 'spam', 'underage', 'other']);
const MAX_MESSAGE_LENGTH = 1000;
const MAX_INTERESTS = 5;
const MAX_INTEREST_LENGTH = 24;
const MAX_REPORT_DETAILS = 300;
const MAX_SIGNAL_BYTES = 20000;

// Per-socket rate limits: `max` events per `windowMs`.
const LIMITS = {
  message: { max: 10, windowMs: 10000 },
  join: { max: 8, windowMs: 30000 },
  report: { max: 3, windowMs: 60000 },
  typing: { max: 30, windowMs: 10000 },
  signal: { max: 300, windowMs: 10000 }
};

/* ------------------------------------------------------------------ */
/* In-memory state                                                     */
/* ------------------------------------------------------------------ */

// socketId -> { id, mode, interests[], avoid:Set, lastPartner, requestId }
const users = new Map();
// Ordered list of socket ids currently searching.
const waitingUsers = [];
// socketId -> { partnerId, sessionId } (stored for BOTH sides of a pair)
const activePairs = new Map();

/* ------------------------------------------------------------------ */
/* App + server                                                        */
/* ------------------------------------------------------------------ */

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
  next();
});

app.get('/health', (req, res) => {
  res.status(200).type('text/plain').send('OK');
});

app.use(express.static(PUBLIC_DIR, {
  index: 'index.html',
  maxAge: 0,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache')
}));

// Fallback: any non-asset, non-socket path gets the app shell, so refreshes never show "Cannot GET /".
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/socket.io/') || path.extname(req.path)) return next();
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.use((req, res) => {
  res.status(404).type('text/plain').send('Not found');
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[http-error]', err);
  res.status(500).type('text/plain').send('Server error');
});

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 1e5,
  pingInterval: 25000,
  pingTimeout: 30000
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function allow(socket, key) {
  const rule = LIMITS[key];
  const now = Date.now();
  if (!socket.data.hits[key]) socket.data.hits[key] = [];
  const bucket = socket.data.hits[key];
  while (bucket.length && now - bucket[0] > rule.windowMs) bucket.shift();
  if (bucket.length >= rule.max) return false;
  bucket.push(now);
  return true;
}

// Removes control characters and bidi-override characters, then caps length.
function clean(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .slice(0, max);
}

function parseInterests(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string') list = raw.split(',');
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = clean(item, 80).toLowerCase().replace(/\s+/g, ' ').trim().slice(0, MAX_INTEREST_LENGTH);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= MAX_INTERESTS) break;
  }
  return out;
}

function sharedInterests(a, b) {
  return a.filter((tag) => b.includes(tag));
}

function newSessionId() {
  return crypto.randomBytes(16).toString('hex');
}

function getSocket(id) {
  return io.sockets.sockets.get(id);
}

function broadcastOnlineCount() {
  io.emit('online-count', io.engine.clientsCount);
}

function removeFromWaiting(id) {
  let index = waitingUsers.indexOf(id);
  while (index !== -1) {
    waitingUsers.splice(index, 1);
    index = waitingUsers.indexOf(id);
  }
}

/**
 * Dissolves the active pair that `id` belongs to (if any), clearing BOTH map entries.
 * Notifies the partner unless `notifyPartner` is false. Returns the former partner id or null.
 */
function clearPair(id, notifyPartner) {
  const pair = activePairs.get(id);
  if (!pair) return null;
  activePairs.delete(id);
  const back = activePairs.get(pair.partnerId);
  if (back && back.partnerId === id) activePairs.delete(pair.partnerId);
  if (notifyPartner !== false) {
    const partnerSocket = getSocket(pair.partnerId);
    if (partnerSocket) partnerSocket.emit('partner-disconnected', { sessionId: pair.sessionId });
  }
  return pair.partnerId;
}

function leaveEverything(id, notifyPartner) {
  removeFromWaiting(id);
  return clearPair(id, notifyPartner);
}

function pairUp(newcomer, waiter) {
  removeFromWaiting(newcomer.id);
  removeFromWaiting(waiter.id);

  const sessionId = newSessionId();
  activePairs.set(newcomer.id, { partnerId: waiter.id, sessionId });
  activePairs.set(waiter.id, { partnerId: newcomer.id, sessionId });
  newcomer.lastPartner = waiter.id;
  waiter.lastPartner = newcomer.id;

  const common = sharedInterests(newcomer.interests, waiter.interests);
  const newcomerSocket = getSocket(newcomer.id);
  const waiterSocket = getSocket(waiter.id);

  // The user who was already waiting creates the WebRTC offer.
  if (waiterSocket) {
    waiterSocket.emit('partner-found', {
      sessionId,
      mode: waiter.mode,
      initiator: true,
      commonInterests: common,
      requestId: waiter.requestId
    });
  }
  if (newcomerSocket) {
    newcomerSocket.emit('partner-found', {
      sessionId,
      mode: newcomer.mode,
      initiator: false,
      commonInterests: common,
      requestId: newcomer.requestId
    });
  }
}

/** Finds the best waiting partner for `id`: same mode, most shared interests, random among ties. */
function tryMatch(id) {
  const me = users.get(id);
  if (!me || waitingUsers.indexOf(id) === -1) return false;

  const candidates = [];
  for (const otherId of waitingUsers) {
    if (otherId === id) continue;
    const other = users.get(otherId);
    if (!other || !getSocket(otherId)) continue;
    if (other.mode !== me.mode) continue;
    if (me.avoid.has(otherId) || other.avoid.has(id)) continue;
    candidates.push(other);
  }
  if (!candidates.length) return false;

  // Avoid instantly re-pairing with the previous partner when anyone else is waiting.
  let pool = candidates.filter((c) => c.id !== me.lastPartner && c.lastPartner !== id);
  if (!pool.length) pool = candidates;

  let best = -1;
  let top = [];
  for (const candidate of pool) {
    const score = sharedInterests(me.interests, candidate.interests).length;
    if (score > best) {
      best = score;
      top = [candidate];
    } else if (score === best) {
      top.push(candidate);
    }
  }
  const chosen = top[Math.floor(Math.random() * top.length)];
  pairUp(me, chosen);
  return true;
}

function maskIp(socket) {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  const raw = (forwarded ? String(forwarded).split(',')[0] : socket.handshake.address) || 'unknown';
  return raw.trim().replace(/(\d+\.\d+)\.\d+\.\d+$/, '$1.x.x').slice(0, 45);
}

/* ------------------------------------------------------------------ */
/* Socket.IO events                                                    */
/* ------------------------------------------------------------------ */

io.on('connection', (socket) => {
  socket.data.hits = {};
  users.set(socket.id, {
    id: socket.id,
    mode: 'text',
    interests: [],
    avoid: new Set(),
    lastPartner: null,
    requestId: 0
  });
  broadcastOnlineCount();

  // Join (also used by Next/Skip): always clear stale state first, then queue.
  socket.on('find-partner', (payload) => {
    leaveEverything(socket.id, true);

    if (!allow(socket, 'join')) {
      socket.emit('rate-limited', {
        event: 'find-partner',
        message: 'You are skipping too fast. Wait a few seconds, then press Next.'
      });
      return;
    }

    const user = users.get(socket.id);
    if (!user) return;
    const data = payload && typeof payload === 'object' ? payload : {};
    user.mode = MODES.has(data.mode) ? data.mode : 'text';
    user.interests = parseInterests(data.interests);
    user.requestId = Number.isSafeInteger(data.requestId) ? data.requestId : 0;

    waitingUsers.push(socket.id);
    socket.emit('searching', { mode: user.mode, interests: user.interests });
    tryMatch(socket.id);
  });

  socket.on('stop-search', () => {
    leaveEverything(socket.id, true);
  });

  socket.on('send-message', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (!allow(socket, 'message')) {
      socket.emit('rate-limited', { event: 'send-message', message: 'You are sending messages too quickly.' });
      return reply({ ok: false, error: 'rate-limited' });
    }
    const pair = activePairs.get(socket.id);
    if (!pair) return reply({ ok: false, error: 'not-connected' });
    const raw = payload && typeof payload === 'object' ? payload.text : '';
    const text = clean(raw, MAX_MESSAGE_LENGTH).trim();
    if (!text) return reply({ ok: false, error: 'empty' });
    const partnerSocket = getSocket(pair.partnerId);
    if (!partnerSocket) return reply({ ok: false, error: 'not-connected' });
    const ts = Date.now();
    partnerSocket.emit('receive-message', { sessionId: pair.sessionId, text, ts });
    return reply({ ok: true, ts });
  });

  socket.on('typing', (payload) => {
    if (!allow(socket, 'typing')) return;
    const pair = activePairs.get(socket.id);
    if (!pair) return;
    const partnerSocket = getSocket(pair.partnerId);
    if (!partnerSocket) return;
    partnerSocket.emit('partner-typing', {
      sessionId: pair.sessionId,
      isTyping: !!(payload && payload.isTyping)
    });
  });

  // WebRTC signaling relay. Only forwarded when the sessionId matches the live pair.
  function relay(eventName, field) {
    socket.on(eventName, (data) => {
      if (!allow(socket, 'signal')) return;
      if (!data || typeof data !== 'object') return;
      const pair = activePairs.get(socket.id);
      if (!pair || data.sessionId !== pair.sessionId) return;
      const value = data[field];
      if (!value || typeof value !== 'object') return;
      let size = 0;
      try {
        size = JSON.stringify(value).length;
      } catch (e) {
        return;
      }
      if (size > MAX_SIGNAL_BYTES) return;
      const partnerSocket = getSocket(pair.partnerId);
      if (!partnerSocket) return;
      const out = { sessionId: pair.sessionId };
      out[field] = value;
      partnerSocket.emit(eventName, out);
    });
  }
  relay('webrtc-offer', 'sdp');
  relay('webrtc-answer', 'sdp');
  relay('webrtc-ice-candidate', 'candidate');

  socket.on('report-partner', (payload) => {
    if (!allow(socket, 'report')) {
      socket.emit('rate-limited', { event: 'report-partner', message: 'Too many reports in a short time. Please wait a minute.' });
      return;
    }
    const pair = activePairs.get(socket.id);
    if (!pair) {
      socket.emit('report-received', { ok: false, message: 'There is no connected stranger to report.' });
      return;
    }
    const data = payload && typeof payload === 'object' ? payload : {};
    const reason = REPORT_REASONS.has(data.reason) ? data.reason : 'other';
    const details = clean(data.details, MAX_REPORT_DETAILS).trim();
    const reporter = users.get(socket.id);
    const partnerSocket = getSocket(pair.partnerId);

    console.warn('[REPORT] ' + JSON.stringify({
      at: new Date().toISOString(),
      sessionId: pair.sessionId,
      mode: reporter ? reporter.mode : 'unknown',
      reason,
      details,
      reporterId: socket.id,
      reporterIp: maskIp(socket),
      reportedId: pair.partnerId,
      reportedIp: partnerSocket ? maskIp(partnerSocket) : 'gone'
    }));

    if (reporter) reporter.avoid.add(pair.partnerId);
    const reported = users.get(pair.partnerId);
    if (reported) reported.avoid.add(socket.id);

    removeFromWaiting(socket.id);
    clearPair(socket.id, true);
    socket.emit('report-received', {
      ok: true,
      message: 'Report sent. You will not be matched with this stranger again.'
    });
  });

  socket.on('disconnect', () => {
    leaveEverything(socket.id, true);
    users.delete(socket.id);
    for (const other of users.values()) other.avoid.delete(socket.id);
    broadcastOnlineCount();
  });

  socket.on('error', (err) => {
    console.error('[socket-error]', socket.id, err && err.message);
  });
});

/* ------------------------------------------------------------------ */
/* Start + shutdown                                                    */
/* ------------------------------------------------------------------ */

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

server.listen(PORT, HOST, () => {
  console.log('Passerby is listening on http://' + HOST + ':' + PORT);
});

function shutdown() {
  io.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
