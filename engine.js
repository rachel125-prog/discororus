/*
 * Discororus — rules engine + perfect-play solver.
 *
 * Board: 9 points, indexed
 *    0 1 2
 *    3 4 5
 *    6 7 8
 * Point 4 is the centre.
 *
 * Rules (as described by the player):
 *  - Two players, 3 rocks each. A die roll decides who is the MIDDLE player.
 *  - The middle player's first rock goes on the centre and can never move.
 *  - Players then take turns dropping rocks (side, middle, side, middle, side)
 *    until all 6 are down.
 *  - After that, on your turn you pick up one of your movable rocks and put it
 *    on ANY empty point. The middle player can only move their 2 outer rocks.
 *  - MIDDLE wins with 3 in a line across, down or diagonal.
 *  - SIDE wins with 3 in a line across or down only (no diagonals).
 *  - A match is first to 10 round wins.
 */
(function (root) {
  'use strict';

  var M = 'M', S = 'S', CENTRE = 4;

  var ROWS_COLS = [
    [0, 1, 2], [3, 4, 5], [6, 7, 8], // across
    [0, 3, 6], [1, 4, 7], [2, 5, 8], // down
  ];
  var DIAGONALS = [[0, 4, 8], [2, 4, 6]];
  var LINES = { M: ROWS_COLS.concat(DIAGONALS), S: ROWS_COLS };

  function other(p) { return p === M ? S : M; }

  // State: { board: Array(9) of 'M'|'S'|null, turn: 'M'|'S' }
  function newRound() {
    return { board: [null, null, null, null, null, null, null, null, null], turn: M };
  }

  function count(board, p) {
    var n = 0;
    for (var i = 0; i < 9; i++) if (board[i] === p) n++;
    return n;
  }

  function phase(state) {
    return count(state.board, state.turn) < 3 ? 'drop' : 'move';
  }

  function winningLine(board, p) {
    var lines = LINES[p];
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (board[l[0]] === p && board[l[1]] === p && board[l[2]] === p) return l;
    }
    return null;
  }

  function winner(board) {
    if (winningLine(board, M)) return M;
    if (winningLine(board, S)) return S;
    return null;
  }

  // A move is { from: index|null, to: index }. from === null means a drop.
  function legalMoves(state) {
    var b = state.board, p = state.turn, moves = [], i, j;
    if (winner(b)) return moves;
    if (phase(state) === 'drop') {
      // The middle player's very first rock must go on the centre.
      if (p === M && count(b, M) === 0) return [{ from: null, to: CENTRE }];
      for (i = 0; i < 9; i++) if (b[i] === null) moves.push({ from: null, to: i });
      return moves;
    }
    for (i = 0; i < 9; i++) {
      if (b[i] !== p) continue;
      if (p === M && i === CENTRE) continue; // centre rock is fixed
      for (j = 0; j < 9; j++) if (b[j] === null) moves.push({ from: i, to: j });
    }
    return moves;
  }

  function isLegal(state, move) {
    return legalMoves(state).some(function (m) { return m.from === move.from && m.to === move.to; });
  }

  function applyMove(state, move) {
    var b = state.board.slice();
    if (move.from !== null) b[move.from] = null;
    b[move.to] = state.turn;
    return { board: b, turn: other(state.turn) };
  }

  function key(state) {
    var s = '';
    for (var i = 0; i < 9; i++) s += state.board[i] || '.';
    return s + state.turn;
  }

  /* ---------- Solver: retrograde analysis over every reachable position ---------- */
  // value: +n = player to move wins in n plies, -n = loses in n plies, 0 = draw.
  var table = null;

  function solve() {
    if (table) return table;
    var nodes = {}, order = [], stack = [newRound()];
    nodes[key(stack[0])] = { state: stack[0], children: [], parents: [] };
    while (stack.length) {
      var st = stack.pop(), k = key(st), node = nodes[k];
      order.push(k);
      var ms = legalMoves(st);
      for (var i = 0; i < ms.length; i++) {
        var ns = applyMove(st, ms[i]), nk = key(ns);
        if (!nodes[nk]) {
          nodes[nk] = { state: ns, children: [], parents: [] };
          stack.push(ns);
        }
        node.children.push(nk);
        nodes[nk].parents.push(k);
      }
    }

    var remaining = {}, queue = [], res = {};
    order.forEach(function (k) {
      var n = nodes[k];
      remaining[k] = n.children.length;
      // Opponent just completed a line: player to move has already lost.
      if (winner(n.state.board)) { res[k] = { r: 'L', d: 0 }; queue.push(k); }
    });
    var qi = 0;
    while (qi < queue.length) {
      var ck = queue[qi++], cr = res[ck];
      nodes[ck].parents.forEach(function (pk) {
        if (res[pk]) return;
        if (cr.r === 'L') {
          res[pk] = { r: 'W', d: cr.d + 1 };
          queue.push(pk);
        } else if (--remaining[pk] === 0) {
          // every move leads to an opponent win: take the slowest loss
          var worst = 0;
          nodes[pk].children.forEach(function (c) { worst = Math.max(worst, res[c].d); });
          res[pk] = { r: 'L', d: worst + 1 };
          queue.push(pk);
        }
      });
    }
    table = {};
    order.forEach(function (k) {
      var r = res[k];
      table[k] = r ? (r.r === 'W' ? r.d : -r.d) : 0;
      if (r && r.r === 'L' && r.d === 0) table[k] = -1000; // already lost (terminal)
    });
    table.__size = order.length;
    return table;
  }

  function evaluate(state) {
    var t = solve(), v = t[key(state)];
    return v === undefined ? 0 : v;
  }

  // Score a move from the mover's point of view (bigger is better).
  function scoreMove(state, move) {
    var ns = applyMove(state, move);
    if (winner(ns.board) === state.turn) return 10000;
    var v = evaluate(ns); // from opponent's point of view
    if (v < 0) return 5000 - (v === -1000 ? 0 : -v);   // opponent loses: faster is better
    if (v > 0) return -5000 + v;                         // opponent wins: drag it out
    return 0;                                            // draw
  }

  // Heuristic used inside drawn positions and for weaker levels:
  // count how many ways each player is one move from a line.
  function threats(board, p) {
    var n = 0;
    LINES[p].forEach(function (l) {
      var mine = 0, empty = 0;
      l.forEach(function (i) { if (board[i] === p) mine++; else if (board[i] === null) empty++; });
      if (mine === 2 && empty === 1) n++;
    });
    return n;
  }

  function rand(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

  function bestMoves(state) {
    var ms = legalMoves(state), best = -Infinity, out = [];
    ms.forEach(function (m) {
      var s = scoreMove(state, m);
      if (s > best) { best = s; out = [m]; } else if (s === best) out.push(m);
    });
    return { moves: out, score: best };
  }

  /*
   * Levels:
   *  easy   — takes an instant win, otherwise mostly random.
   *  medium — takes wins, blocks your instant wins, else random.
   *  master — perfect play from the full solution of the game. Never misses a
   *           forced win; when the position is level it picks the move that
   *           sets the most traps.
   */
  function chooseMove(state, level) {
    var ms = legalMoves(state), p = state.turn, o = other(p);
    if (!ms.length) return null;
    var wins = ms.filter(function (m) { return winner(applyMove(state, m).board) === p; });
    if (level === 'easy') {
      if (wins.length && Math.random() < 0.7) return rand(wins);
      return rand(ms);
    }
    if (level === 'medium') {
      if (wins.length) return rand(wins);
      var safe = ms.filter(function (m) {
        var ns = applyMove(state, m);
        return !legalMoves(ns).some(function (r) { return winner(applyMove(ns, r).board) === o; });
      });
      return rand(safe.length ? safe : ms);
    }
    var b = bestMoves(state);
    if (b.score !== 0 || b.moves.length === 1) return rand(b.moves);
    // Level position: prefer moves that leave the opponent the fewest safe replies.
    var ranked = b.moves.map(function (m) {
      var ns = applyMove(state, m), replies = legalMoves(ns);
      var losing = replies.filter(function (r) { return evaluate(applyMove(ns, r)) > 0; }).length;
      return { m: m, trap: losing / Math.max(1, replies.length) + 0.1 * threats(ns.board, p) };
    });
    var top = Math.max.apply(null, ranked.map(function (x) { return x.trap; }));
    return rand(ranked.filter(function (x) { return x.trap === top; }).map(function (x) { return x.m; }));
  }

  var api = {
    M: M, S: S, CENTRE: CENTRE, LINES: LINES,
    newRound: newRound, phase: phase, count: count, legalMoves: legalMoves,
    isLegal: isLegal, applyMove: applyMove, winner: winner, winningLine: winningLine,
    other: other, solve: solve, evaluate: evaluate, bestMoves: bestMoves,
    chooseMove: chooseMove, key: key,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Discororus = api;
})(this);
