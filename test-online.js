// Two simulated players play through the online server. Run: node test-online.js
const assert = require('assert');
const WebSocket = require('ws');
const D = require('./engine.js');
const { server } = require('./server.js');

function client(port) {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  const c = { ws, last: null, seat: null, errors: [], waiters: [] };
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.type === 'seat') c.seat = m;
    if (m.type === 'state') c.last = m;
    if (m.type === 'error') c.errors.push(m);
    c.waiters = c.waiters.filter((w) => !(w.test(m) && (w.resolve(m), true)));
  });
  c.send = (m) => ws.send(JSON.stringify(m));
  c.wait = (test, ms = 2000) => new Promise((resolve, reject) => {
    c.waiters.push({ test, resolve });
    setTimeout(() => reject(new Error('timed out waiting')), ms);
  });
  c.open = new Promise((r) => ws.on('open', r));
  return c;
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  let passed = 0; const ok = (n) => { passed++; console.log('ok -', n); };

  const a = client(port); await a.open;
  a.send({ type: 'create', name: 'Rachel' });
  const s0 = await a.wait((m) => m.type === 'state');
  assert.strictEqual(s0.phase, 'waiting'); assert.match(s0.code, /^[A-Z0-9]{4}$/);
  ok('host creates a room and waits');

  const b = client(port); await b.open;
  b.send({ type: 'join', code: s0.code.toLowerCase(), name: 'Tunde' });
  const s1 = await b.wait((m) => m.type === 'state');
  assert.strictEqual(s1.phase, 'rolling'); assert.strictEqual(s1.players.P1.name, 'Rachel'); assert.strictEqual(s1.you, 'P2');
  ok('friend joins with the link code and round 1 starts');

  const c3 = client(port); await c3.open;
  c3.send({ type: 'join', code: s0.code, name: 'Extra' });
  assert.strictEqual((await c3.wait((m) => m.type === 'error')).code, 'full');
  ok('a third person is turned away');

  b.send({ type: 'roll' });
  const half = await a.wait((m) => m.type === 'state' && m.dice.P2 !== null);
  assert.strictEqual(half.dice.P1, null); assert.strictEqual(half.phase, 'rolling');
  b.send({ type: 'roll' }); // rolling twice does nothing
  ok('each player rolls their own die; the other sees it land');

  let s2;
  for (;;) {
    a.send({ type: 'roll' });
    const r = await a.wait((m) => m.type === 'state' && (m.phase === 'playing' || m.tie));
    if (r.phase === 'playing') { s2 = r; break; }
    // tie: both dice cleared, roll again
    assert.deepStrictEqual(r.dice, { P1: null, P2: null });
    b.send({ type: 'roll' });
    await a.wait((m) => m.type === 'state' && m.dice.P2 !== null);
  }
  assert.notStrictEqual(s2.dice.P1, s2.dice.P2);
  assert.strictEqual(s2.roles.M, s2.dice.P1 > s2.dice.P2 ? 'P1' : 'P2');
  ok('when both have rolled, the higher roll gets the middle');

  const by = { P1: a, P2: b };
  const mid = by[s2.roles.M], side = by[s2.roles.S];
  side.send({ type: 'move', from: null, to: 0 });
  assert.strictEqual((await side.wait((m) => m.type === 'error')).code, 'turn');
  mid.send({ type: 'move', from: null, to: 0 });
  assert.strictEqual((await mid.wait((m) => m.type === 'error')).code, 'illegal');
  ok('moves out of turn, and off-centre first drops, are refused');

  // Play out the round with the master AI choosing for both sides.
  let s = s2;
  while (s.phase === 'playing') {
    const st = { board: s.board, turn: s.turn };
    const m = D.chooseMove(st, 'easy');
    const seq = s.seq;
    by[s.roles[s.turn]].send({ type: 'move', from: m.from, to: m.to });
    s = await a.wait((x) => x.type === 'state' && x.seq > seq);
    assert.deepStrictEqual(b.last && (await new Promise((r) => setTimeout(r, 5)), b.last.board), s.board);
  }
  assert.strictEqual(s.phase, 'roundOver');
  const w = D.winner(s.board);
  assert.strictEqual(s.score[s.roles[w]], 1);
  assert.deepStrictEqual(s.winLine, D.winningLine(s.board, w));
  ok('a full round plays out, both screens match, the winner scores');

  a.ws.close();
  await b.wait((m) => m.type === 'state' && !m.players.P1.online);
  ok('friend sees when the host drops off');

  const a2 = client(port); await a2.open;
  a2.send({ type: 'join', code: s0.code, token: a.seat.token });
  const back = await a2.wait((m) => m.type === 'state');
  assert.strictEqual(back.you, 'P1'); assert.deepStrictEqual(back.board, s.board);
  ok('host reconnects to the same seat and board');

  a2.send({ type: 'next' });
  const s3 = await b.wait((m) => m.type === 'state' && m.roundNo === 2);
  assert.strictEqual(s3.phase, 'playing'); assert.ok(s3.board.every((c) => c === null));
  assert.strictEqual(s3.roles.M, s.roles[w]); assert.strictEqual(s3.kept, true); assert.strictEqual(s3.dice, null);
  b.send({ type: 'roll' }); // no rolling once the match is under way
  ok('next round: the winner keeps the middle, no dice');

  console.log(`\n${passed} online tests passed`);
  [a2, b, c3].forEach((c) => c.ws.close());
  server.close(); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
