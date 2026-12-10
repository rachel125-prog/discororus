// Run with: node test.js
const D = require('./engine.js');
const assert = require('assert');
let passed = 0;
function t(name, fn) { fn(); passed++; console.log('ok -', name); }
const B = (s) => s.split('').map((c) => (c === '.' ? null : c));

t('middle must open on the centre', () => {
  const m = D.legalMoves(D.newRound());
  assert.deepStrictEqual(m, [{ from: null, to: 4 }]);
});

t('drop order is M, S, M, S, M, S then moving starts with M', () => {
  let s = D.newRound();
  const seq = [];
  for (let i = 0; i < 6; i++) {
    seq.push(s.turn + ':' + D.phase(s));
    s = D.applyMove(s, D.legalMoves(s).find((m) => !D.winner(D.applyMove(s, m).board)));
  }
  assert.deepStrictEqual(seq, ['M:drop', 'S:drop', 'M:drop', 'S:drop', 'M:drop', 'S:drop']);
  assert.strictEqual(s.turn, 'M');
  assert.strictEqual(D.phase(s), 'move');
});

t('centre rock never moves; rocks only go to empty points', () => {
  const s = { board: B('SM.MMSS..'), turn: 'M' };
  const ms = D.legalMoves(s);
  assert.ok(ms.every((m) => m.from !== 4));
  assert.ok(ms.every((m) => s.board[m.to] === null));
  assert.strictEqual(ms.length, 2 * 3);
});

t('side moves any of its 3 rocks', () => {
  const s = { board: B('SM.MMSS..'), turn: 'S' };
  assert.strictEqual(D.legalMoves(s).length, 3 * 3);
});

t('middle wins across, down and on both diagonals', () => {
  assert.strictEqual(D.winner(B('...MMM...')), 'M');
  assert.strictEqual(D.winner(B('.M..M..M.')), 'M');
  assert.strictEqual(D.winner(B('M...M...M')), 'M');
  assert.strictEqual(D.winner(B('..M.M.M..')), 'M');
});

t('side wins across or down, never diagonally', () => {
  assert.strictEqual(D.winner(B('SSS.M....')), 'S');
  assert.strictEqual(D.winner(B('S..SM.S..')), 'S');
  assert.strictEqual(D.winner(B('S...S...S')), null);
});

t('no moves once someone has won', () => {
  assert.strictEqual(D.legalMoves({ board: B('SSSMM.M..'), turn: 'M' }).length, 0);
});

const table = D.solve();
const start = D.evaluate(D.newRound());
console.log(`\nSolved ${table.__size} positions. Start value for middle player: ${start}`);

t('master never loses to a random player (200 rounds each side)', () => {
  for (const ai of ['M', 'S']) {
    for (let g = 0; g < 200; g++) {
      let s = D.newRound();
      for (let ply = 0; ply < 200 && !D.winner(s.board); ply++) {
        const m = s.turn === ai ? D.chooseMove(s, 'master') : D.chooseMove(s, 'easy');
        s = D.applyMove(s, m);
      }
      assert.notStrictEqual(D.winner(s.board), D.other(ai), `master lost as ${ai}`);
    }
  }
});

t('master vs master', () => {
  let s = D.newRound(), ply = 0;
  for (; ply < 300 && !D.winner(s.board); ply++) s = D.applyMove(s, D.chooseMove(s, 'master'));
  console.log('   result:', D.winner(s.board) || 'still going after 300 moves', 'in', ply, 'moves');
});

console.log(`\n${passed} tests passed`);
