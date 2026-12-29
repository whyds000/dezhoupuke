'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createServer } = require('../server/index');
const { createDeck, parseCard } = require('../server/poker/deck');

/**
 * Helper to build a deterministic deck where the popped cards (from end of array)
 * match the exact sequence specified in `popSequence`.
 */
function makeDeterministicDeck(popSequence) {
  const chosen = popSequence.map(parseCard);
  const chosenCodes = new Set(chosen.map((c) => c.code));
  const rest = createDeck().filter((c) => !chosenCodes.has(c.code));
  // deck.pop() takes from the end, so reverse `chosen` at the tail
  return [...rest, ...chosen.slice().reverse()];
}

class TestClient {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.messages = [];
    this.lastState = null;
    this.waiters = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      this.messages.push(msg);
      if (msg.event === 'table:state') {
        this.lastState = msg.data;
      }
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        const w = this.waiters[i];
        if (w.predicate(msg)) {
          clearTimeout(w.timer);
          this.waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });
  }

  send(event, data = {}) {
    this.ws.send(JSON.stringify({ event, data }));
  }

  waitFor(predicate, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for WebSocket message (${timeoutMs}ms)`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, timer });
    });
  }

  waitForState(predicate, timeoutMs = 3000) {
    if (this.lastState && predicate(this.lastState)) {
      return Promise.resolve(this.lastState);
    }
    return this.waitFor(
      (m) => m.event === 'table:state' && predicate(m.data),
      timeoutMs
    ).then((m) => m.data);
  }

  close() {
    return new Promise((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) return resolve();
      this.ws.once('close', resolve);
      this.ws.close();
    });
  }
}

async function startTestServer(tableOptions = {}) {
  const srv = createServer({
    dbPath: ':memory:',
    tableOptions: {
      hostTransferTimeoutMs: 150,
      rebuyGraceWindowMs: 250,
      betweenHandsDelayMs: 60,
      ...tableOptions,
    },
  });
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();
  return { ...srv, url: `ws://127.0.0.1:${port}` };
}

test('Auth, host assignment, config update, anti-cheat, showdown, rebuy-by-loan, and tournament end', async () => {
  // Deterministic deck: P1 gets AA, P2 gets KK; board is 2c 7d 9h Jc 4s (P1 wins!)
  let dealCount = 0;
  const srv = await startTestServer({
    deckFactory: () => {
      dealCount += 1;
      if (dealCount === 1) {
        // Alive order: seat 0 (fp1), seat 1 (fp2)
        // Pop order: p1 card1, p1 card2, p2 card1, p2 card2, flop(3), turn(1), river(1)
        return makeDeterministicDeck(['As', 'Ah', 'Ks', 'Kh', '2c', '7d', '9h', 'Jc', '4s']);
      }
      return makeDeterministicDeck(['As', 'Ah', 'Ks', 'Kh', '3c', '8d', 'Th', 'Qc', '5s']);
    },
  });

  const c1 = new TestClient(srv.url);
  const c2 = new TestClient(srv.url);
  await Promise.all([c1.ready, c2.ready]);

  try {
    // 1. Auth without nickname for new player should error
    const errPromise = c1.waitFor((m) => m.event === 'error');
    c1.send('player:auth', { fingerprintId: 'fp_alice' });
    const errMsg = await errPromise;
    assert.equal(errMsg.data.code, 'NICKNAME_REQUIRED');

    // 2. Alice joins -> becomes host
    c1.send('player:auth', { fingerprintId: 'fp_alice', nickname: 'Alice' });
    const s1 = await c1.waitForState((s) => s.players.length === 1);
    assert.equal(s1.hostFingerprint, 'fp_alice');
    assert.equal(s1.me.isHost, true);

    // 3. Bob joins
    c2.send('player:auth', { fingerprintId: 'fp_bob', nickname: 'Bob' });
    await c2.waitForState((s) => s.players.length === 2);

    // 4. Host updates config (startingChips = 1000, blindIncreaseMode = 'hands', interval = 5)
    c1.send('table:update_config', {
      config: {
        startingChips: 1000,
        initialSmallBlind: 10,
        initialBigBlind: 20,
        blindIncreaseMode: 'hands',
        blindIncreaseInterval: 5,
        turnTimeoutSeconds: 0,
      },
    });
    const sCfg = await c1.waitForState((s) => s.config.startingChips === 1000);
    assert.equal(sCfg.config.blindIncreaseMode, 'hands');

    // 5. Start tournament -> Hand #1 begins (Heads-Up: seat 0 Alice is Dealer/SB, seat 1 Bob is BB)
    c1.send('game:start');
    const st1 = await c1.waitForState((s) => s.phase === 'PreFlop' && s.handNumber === 1);
    const st2 = await c2.waitForState((s) => s.phase === 'PreFlop' && s.handNumber === 1);

    // Anti-cheat check: Alice sees her own cards, NOT Bob's; Bob sees his own cards, NOT Alice's
    const aliceViewOfBob = st1.players.find((p) => p.fingerprintId === 'fp_bob');
    const bobViewOfAlice = st2.players.find((p) => p.fingerprintId === 'fp_alice');
    assert.deepEqual(aliceViewOfBob.holeCards, [null, null]);
    assert.deepEqual(bobViewOfAlice.holeCards, [null, null]);
    assert.equal(st1.me.holeCards.length, 2);
    assert.equal(st2.me.holeCards.length, 2);

    // Heads-Up pre-flop: Dealer/SB (Alice) acts first
    assert.equal(st1.currentTurnFp, 'fp_alice');

    // Alice goes All-In, Bob calls All-In -> Showdown -> Alice wins 2000, Bob busts (0 chips)
    const showdownPromise = c1.waitFor((m) => m.event === 'game:showdown');
    c1.send('game:action', { type: 'allin' });
    await c2.waitForState((s) => s.currentTurnFp === 'fp_bob');
    c2.send('game:action', { type: 'call' });

    const sd = await showdownPromise;
    assert.equal(sd.data.type, 'showdown');
    assert.equal(sd.data.payouts.fp_alice, 2000);

    // Bob enters pendingElimination grace window
    const settleState = await c2.waitForState(
      (s) => s.phase === 'Settlement' && s.me.pendingElimination === true
    );
    assert.equal(settleState.me.chips, 0);

    // Bob borrows 500 from system (10% interest -> owes 550) to revive!
    c2.send('loan:request_system', { amount: 500 });
    const hand2State = await c2.waitForState((s) => s.phase === 'PreFlop' && s.handNumber === 2);
    const bobInHand2 = hand2State.players.find((p) => p.fingerprintId === 'fp_bob');
    assert.equal(bobInHand2.eliminated, false);
    assert.equal(bobInHand2.debt, 550);

    // Hand 2: Heads-Up dealer rotated to Bob (SB), Alice is BB -> Bob acts first
    assert.equal(hand2State.currentTurnFp, 'fp_bob');

    // Both go all-in again -> Alice (AA) wins again, Bob busts -> Bob forfeits -> TournamentEnd!
    c2.send('game:action', { type: 'allin' });
    await c1.waitForState((s) => s.currentTurnFp === 'fp_alice');
    c1.send('game:action', { type: 'call' });

    await c2.waitForState((s) => s.phase === 'Settlement' && s.me.pendingElimination === true);
    c2.send('game:forfeit_rebuy');

    const endState = await c1.waitForState((s) => s.phase === 'TournamentEnd');
    assert.equal(endState.tournamentWinnerFp, 'fp_alice');

    // Fetch stats and verify PRD netProfit formula:
    // Alice: buyIn=1000, cashOut=2500, systemLoanUnpaid=0 -> netProfit = +1500
    // Bob: buyIn=1000, cashOut=0, systemLoanUnpaid=550 -> netProfit = -1550
    const statsPromise = c1.waitFor((m) => m.event === 'stats:data');
    c1.send('stats:fetch');
    const statsMsg = await statsPromise;
    const aliceStat = statsMsg.data.leaderboard.find((x) => x.fingerprintId === 'fp_alice');
    const bobStat = statsMsg.data.leaderboard.find((x) => x.fingerprintId === 'fp_bob');

    assert.equal(aliceStat.tournamentsWon, 1);
    assert.equal(aliceStat.netProfit, 1500);
    assert.equal(bobStat.systemLoanPrincipal, 500);
    assert.equal(bobStat.systemLoanInterest, 50);
    assert.equal(bobStat.systemLoanUnpaid, 550);
    assert.equal(bobStat.netProfit, -1550);
  } finally {
    await c1.close();
    await c2.close();
    await srv.close();
  }
});

test('P2P loan validation, approval, repayment, and host transfer on disconnect', async () => {
  const srv = await startTestServer({
    hostTransferTimeoutMs: 120,
    rebuyGraceWindowMs: 200,
    betweenHandsDelayMs: 60,
  });

  const c1 = new TestClient(srv.url);
  const c2 = new TestClient(srv.url);
  await Promise.all([c1.ready, c2.ready]);

  try {
    c1.send('player:auth', { fingerprintId: 'fp_p1', nickname: 'Player1' });
    await c1.waitForState((s) => s.players.length === 1);
    c2.send('player:auth', { fingerprintId: 'fp_p2', nickname: 'Player2' });
    await c2.waitForState((s) => s.players.length === 2);

    // Give Player1 1000 chips via system loan so Player1 can lend to Player2 in Waiting phase
    c1.send('loan:request_system', { amount: 1000 });
    await c1.waitForState((s) => s.me.chips === 1000);

    // P2P loan with interest > 10% must be rejected
    const errRatePromise = c2.waitFor((m) => m.event === 'error');
    c2.send('loan:request_player', { lenderFp: 'fp_p1', amount: 200, interestRate: 0.15 });
    const errRate = await errRatePromise;
    assert.match(errRate.data.message, /0% ~ 10%/);

    // Valid P2P loan request: 200 @ 5% -> totalDue = 210
    const incomingPromise = c1.waitFor((m) => m.event === 'loan:incoming');
    c2.send('loan:request_player', { lenderFp: 'fp_p1', amount: 200, interestRate: 0.05 });
    const incoming = await incomingPromise;
    assert.equal(incoming.data.principal, 200);
    assert.equal(incoming.data.totalDue, 210);

    // Player1 accepts
    c1.send('loan:respond_player', { loanId: incoming.data.id, accept: true });
    await c2.waitForState((s) => s.me.chips === 200 && s.me.debt === 210);
    const p1AfterLend = await c1.waitForState((s) => s.me.chips === 800);
    assert.equal(p1AfterLend.me.chips, 800);

    // Player2 repays 100 (partial repayment)
    c2.send('loan:repay', { loanId: incoming.data.id, amount: 100 });
    await c2.waitForState((s) => s.me.chips === 100 && s.me.debt === 110);
    await c1.waitForState((s) => s.me.chips === 900);

    // Disconnect host (Player1) -> host transfers to Player2 after timeout
    await c1.close();
    const transferred = await c2.waitForState((s) => s.hostFingerprint === 'fp_p2', 2000);
    assert.equal(transferred.me.isHost, true);
  } finally {
    await c1.close();
    await c2.close();
    await srv.close();
  }
});
