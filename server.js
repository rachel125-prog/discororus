/*
 * Discororus online server.
 *  - Serves the game (index.html, engine.js).
 *  - Hosts two-player rooms over WebSockets at /ws.
 *  - The server owns the game: it rolls the dice and checks every move with
 *    the same rules engine the game uses, so nobody can cheat from their browser.
 *
 * Run: npm start   (PORT defaults to 5173)
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const D = require('./engine.js');

const PORT = process.env.PORT || 5173;
const TARGET = 10;
// Every turn has a short clock. Run out and the server makes a random move for you.
const TURN_CHOICES = [3000, 5000];                     // the host picks 3 or 5 seconds
const TURN_MS = +process.env.DISCO_TURN_MS || 3000;    // default (tests use a shorter one)
const GRACE_MS = 400;                                  // allowance for network lag
const LEAD_DICE_MS = +process.env.DISCO_LEAD_MS || 3000; // time to see who won the roll
const LEAD_KEPT_MS = +process.env.DISCO_LEAD_MS || 1500; // time to see the new round start
const ROOM_IDLE_MS = 2 * 60 * 60 * 1000; // forget rooms after 2 idle hours
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/* ---------- static files ---------- */
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/engine.js': ['engine.js', 'text/javascript; charset=utf-8'],
  '/fonts/InterVariable.woff2': ['fonts/InterVariable.woff2', 'font/woff2'],
};
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') { res.end('ok'); return; }
  const f = FILES[url.pathname];
  if (!f) { res.writeHead(404); res.end('Not found'); return; }
  fs.readFile(path.join(__dirname, f[0]), (err, buf) => {
    if (err) { res.writeHead(500); res.end(); return; }
    res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': f[1].startsWith('font') ? 'public, max-age=31536000' : 'no-cache' });
    res.end(buf);
  });
});

/* ---------- rooms ---------- */
const rooms = new Map();

function newCode() {
  let c;
  do { c = Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join(''); }
  while (rooms.has(c));
  return c;
}
function cleanName(n, fallback) {
  n = String(n || '').replace(/[<>]/g, '').trim().slice(0, 16);
  return n || fallback;
}

function createRoom() {
  const room = {
    code: newCode(),
    players: { P1: null, P2: null }, // { name, token, ws }
    score: { P1: 0, P2: 0 },
    roundNo: 0,
    phase: 'waiting', // waiting | rolling | playing | roundOver | matchOver
    roles: null,      // { M: 'P1'|'P2', S: ... }
    dice: null,       // { P1: n|null, P2: n|null } — each player rolls their own
    tie: null,        // last tied roll, so both screens can show it
    turnMs: TURN_MS,  // length of each turn's clock
    lastWinner: null, // the round winner keeps the middle next round
    picked: null,     // touch-move: the rock the player to move has picked up
    deadline: null,   // when the current turn's clock runs out
    timer: null,
    state: D.newRound(),
    seq: 0,           // bumps on every board change
    lastMove: null,
    winLine: null,
    touched: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

function startRound(room) {
  room.roundNo++;
  room.tie = null;
  if (room.lastWinner) {
    // The last round's winner keeps the middle. Dice only decide the first round.
    const mid = room.lastWinner;
    room.roles = { M: mid, S: mid === 'P1' ? 'P2' : 'P1' };
    room.phase = 'playing';
    room.dice = null;
  } else {
    stopClock(room);
    room.phase = 'rolling';
    room.roles = null;
    room.dice = { P1: null, P2: null };
  }
  room.state = D.newRound();
  room.picked = null;
  room.lastMove = null;
  room.winLine = null;
  room.seq++;
  if (room.phase === 'playing') armClock(room, LEAD_KEPT_MS);
}

function snapshot(room, slot) {
  const p = (s) => room.players[s] && { name: room.players[s].name, online: !!room.players[s].ws };
  return {
    type: 'state', code: room.code, you: slot,
    players: { P1: p('P1'), P2: p('P2') },
    score: room.score, roundNo: room.roundNo, target: TARGET,
    phase: room.phase, roles: room.roles, dice: room.dice, tie: room.tie, kept: !!room.roles && !room.dice,
    picked: room.picked, timeLeft: room.deadline ? Math.max(0, room.deadline - Date.now()) : null, turnMs: room.turnMs,
    board: room.state.board, turn: room.state.turn,
    seq: room.seq, lastMove: room.lastMove, winLine: room.winLine,
  };
}

function broadcast(room) {
  for (const slot of ['P1', 'P2']) {
    const pl = room.players[slot];
    if (pl && pl.ws && pl.ws.readyState === 1) pl.ws.send(JSON.stringify(snapshot(room, slot)));
  }
}

function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }

/* ---------- messages ---------- */
function handle(ws, msg) {
  const room = ws.room && rooms.get(ws.room);
  if (room) room.touched = Date.now();

  switch (msg.type) {
    case 'create': {
      const r = createRoom();
      if (TURN_CHOICES.includes(msg.turnMs)) r.turnMs = msg.turnMs;
      seat(ws, r, 'P1', cleanName(msg.name, 'Player 1'));
      return broadcast(r);
    }
    case 'join': {
      const r = rooms.get(String(msg.code || '').toUpperCase());
      if (!r) return send(ws, { type: 'error', code: 'no-room', message: 'That game link has expired or does not exist.' });
      // Coming back to a seat you already hold (refresh, lost signal).
      for (const slot of ['P1', 'P2']) {
        const pl = r.players[slot];
        if (pl && msg.token && pl.token === msg.token) {
          if (pl.ws && pl.ws !== ws) pl.ws.close();
          pl.ws = ws; ws.room = r.code; ws.slot = slot;
          send(ws, { type: 'seat', code: r.code, slot, token: pl.token });
          if (!r.timer) armClock(r, 0);
          return broadcast(r);
        }
      }
      if (r.players.P2) return send(ws, { type: 'error', code: 'full', message: 'This game already has two players.' });
      seat(ws, r, 'P2', cleanName(msg.name, 'Player 2'));
      startRound(r);
      return broadcast(r);
    }
    case 'roll': {
      // Each player rolls their own die. When both are in, higher gets the middle.
      if (!room || room.phase !== 'rolling' || room.dice[ws.slot] !== null) return;
      room.dice[ws.slot] = 1 + crypto.randomInt(6);
      const { P1: a, P2: b } = room.dice;
      if (a !== null && b !== null) {
        if (a === b) {
          room.tie = { P1: a, P2: b, n: (room.tie ? room.tie.n : 0) + 1 };
          room.dice = { P1: null, P2: null };
        } else {
          const mid = a > b ? 'P1' : 'P2';
          room.roles = { M: mid, S: mid === 'P1' ? 'P2' : 'P1' };
          room.phase = 'playing';
          armClock(room, LEAD_DICE_MS);
        }
      }
      return broadcast(room);
    }
    case 'move': {
      if (!room || room.phase !== 'playing') return;
      if (room.roles[room.state.turn] !== ws.slot) return send(ws, { type: 'error', code: 'turn', message: "It's not your turn." });
      const move = { from: msg.from === null ? null : Number(msg.from), to: Number(msg.to) };
      if (!D.isLegal(room.state, move)) return send(ws, { type: 'error', code: 'illegal', message: 'That move is not allowed.' });
      if (room.picked !== null && move.from !== room.picked) return send(ws, { type: 'error', code: 'touched', message: 'You picked up a rock, so you have to move that one.' });
      doMove(room, move, false);
      return broadcast(room);
    }
    case 'pick': {
      // Touch-move: once you pick up a rock you must move it.
      if (!room || room.phase !== 'playing' || room.roles[room.state.turn] !== ws.slot || room.picked !== null) return;
      const from = Number(msg.from);
      if (!D.legalMoves(room.state).some((m) => m.from === from)) return;
      room.picked = from;
      return broadcast(room);
    }
    case 'next': {
      if (!room) return;
      if (room.phase === 'matchOver') { room.score = { P1: 0, P2: 0 }; room.roundNo = 0; room.lastWinner = null; }
      else if (room.phase !== 'roundOver') return;
      startRound(room);
      return broadcast(room);
    }
    case 'leave': {
      if (!room) return;
      const pl = room.players[ws.slot];
      if (pl) pl.ws = null;
      ws.room = null;
      if (room.phase === 'playing' && room.roles[room.state.turn] === ws.slot) stopClock(room);
      return broadcast(room);
    }
  }
}

function doMove(room, move, timedOut) {
  const mover = room.state.turn;
  room.state = D.applyMove(room.state, move);
  room.lastMove = { from: move.from, to: move.to, by: mover, timedOut };
  room.picked = null;
  room.seq++;
  const w = D.winner(room.state.board);
  if (w) {
    room.winLine = D.winningLine(room.state.board, w);
    room.score[room.roles[w]]++;
    room.lastWinner = room.roles[w];
    room.phase = room.score[room.roles[w]] >= TARGET ? 'matchOver' : 'roundOver';
    stopClock(room);
  } else armClock(room, 0);
}

function stopClock(room) {
  clearTimeout(room.timer);
  room.timer = null; room.deadline = null;
}

// Start the clock for whoever is to move, unless they are offline (then it waits for them).
function armClock(room, lead) {
  stopClock(room);
  if (room.phase !== 'playing') return;
  const pl = room.players[room.roles[room.state.turn]];
  if (!pl || !pl.ws) return;
  room.deadline = Date.now() + lead + room.turnMs;
  room.timer = setTimeout(() => timeUp(room), lead + room.turnMs + GRACE_MS);
}

// Time's up: a random (not clever) move, using the picked-up rock if there is one.
function timeUp(room) {
  room.timer = null;
  if (room.phase !== 'playing' || !rooms.has(room.code)) return;
  let moves = D.legalMoves(room.state);
  if (room.picked !== null) moves = moves.filter((m) => m.from === room.picked);
  const move = moves[crypto.randomInt(moves.length)];
  doMove(room, move, true);
  broadcast(room);
}

function seat(ws, room, slot, name) {
  const token = crypto.randomBytes(12).toString('hex');
  room.players[slot] = { name, token, ws };
  ws.room = room.code; ws.slot = slot;
  send(ws, { type: 'seat', code: room.code, slot, token });
}

/* ---------- sockets ---------- */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 2048 });
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data) => {
    let msg; try { msg = JSON.parse(data); } catch { return; }
    if (msg && typeof msg.type === 'string') handle(ws, msg);
  });
  ws.on('close', () => {
    const room = ws.room && rooms.get(ws.room);
    if (!room) return;
    const pl = room.players[ws.slot];
    if (pl && pl.ws === ws) {
      pl.ws = null;
      if (room.phase === 'playing' && room.roles[room.state.turn] === ws.slot) stopClock(room);
      broadcast(room);
    }
  });
});

// Keep connections alive and drop dead ones; forget idle rooms.
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false; ws.ping();
  });
  const now = Date.now();
  for (const [code, r] of rooms) if (now - r.touched > ROOM_IDLE_MS) { stopClock(r); rooms.delete(code); }
}, 30000).unref();

if (require.main === module) {
  server.listen(PORT, () => console.log(`Discororus running at http://localhost:${PORT}`));
}
module.exports = { server, rooms };
