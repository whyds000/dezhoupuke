'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCard } = require('../server/poker/deck');
const { evaluateBestHand, compareHands } = require('../server/poker/evaluator');
const { calculatePots, distributePots } = require('../server/poker/pots');
const { validateConfig, getBlindLevel, DEFAULT_CONFIG } = require('../server/config');

const cards = (str) => str.trim().split(/\s+/).map(parseCard);

test('Hand evaluator recognizes all 10 categories in strict order', () => {
  const hands = [
    evaluateBestHand(cards('As Ks Qs Js Ts 2d 3c')), // 9 Royal Flush
    evaluateBestHand(cards('9h 8h 7h 6h 5h Ad Kc')), // 8 Straight Flush
    evaluateBestHand(cards('Ah Ad Ac As Kd 2c 3s')), // 7 Four of a Kind
    evaluateBestHand(cards('Kh Kd Kc Qs Qd 2c 3s')), // 6 Full House
    evaluateBestHand(cards('Ad Td 8d 5d 2d Ks Qc')), // 5 Flush
    evaluateBestHand(cards('9c 8d 7s 6h 5c Ad 2d')), // 4 Straight
    evaluateBestHand(cards('Ah 2d 3s 4c 5h Kd 9s')), // 4 Wheel Straight (A-2-3-4-5)
    evaluateBestHand(cards('Qh Qd Qc 9s 4d 2c 3s')), // 3 Three of a Kind
    evaluateBestHand(cards('Jh Jd 8s 8c Ad 2h 3d')), // 2 Two Pair
    evaluateBestHand(cards('Th Td As Kc 7d 2h 3s')), // 1 One Pair
    evaluateBestHand(cards('As Kd Qc 9h 7s 3d 2c')), // 0 High Card
  ];

  assert.equal(hands[0].category, 9);
  assert.equal(hands[1].category, 8);
  assert.equal(hands[2].category, 7);
  assert.equal(hands[3].category, 6);
  assert.equal(hands[4].category, 5);
  assert.equal(hands[5].category, 4);
  assert.equal(hands[6].category, 4);
  assert.equal(hands[6].tiebreakers[0], 5); // Wheel high card is 5
  assert.equal(hands[7].category, 3);
  assert.equal(hands[8].category, 2);
  assert.equal(hands[9].category, 1);
  assert.equal(hands[10].category, 0);

  for (let i = 0; i < hands.length - 1; i++) {
    assert.ok(
      compareHands(hands[i], hands[i + 1]) > 0,
      `Expected ${hands[i].nameEn} > ${hands[i + 1].nameEn}`
    );
  }
});

test('Hand evaluator detects exact split-pot ties', () => {
  const board = cards('As Ks Qs Js Th');
  const p1 = evaluateBestHand([...cards('2c 3d'), ...board]);
  const p2 = evaluateBestHand([...cards('4h 5d'), ...board]);
  assert.equal(compareHands(p1, p2), 0);
});

test('Pot calculator splits main pot and side pots with folded dead money', () => {
  // P1 all-in 100, P2 folded after 200, P3 all-in 500, P4 calls 500
  const pots = calculatePots([
    { fp: 'p1', totalBet: 100, folded: false },
    { fp: 'p2', totalBet: 200, folded: true },
    { fp: 'p3', totalBet: 500, folded: false },
    { fp: 'p4', totalBet: 500, folded: false },
  ]);

  assert.equal(pots.length, 2);
  // Main pot: 100 * 4 = 400 (eligible: p1, p3, p4)
  assert.equal(pots[0].amount, 400);
  assert.deepEqual(pots[0].eligibleFps.sort(), ['p1', 'p3', 'p4']);
  // Side pot 1: (200-100)*3 + (500-200)*2 = 300 + 600 = 900 (eligible: p3, p4)
  assert.equal(pots[1].amount, 900);
  assert.deepEqual(pots[1].eligibleFps.sort(), ['p3', 'p4']);

  // P1 has best hand (wins main pot 400), P3 and P4 tie for side pot (450 each)
  const evals = {
    p1: { score: 900, name: '同花' },
    p3: { score: 500, name: '两对' },
    p4: { score: 500, name: '两对' },
  };
  const { payouts } = distributePots(pots, evals, ['p1', 'p3', 'p4']);
  assert.equal(payouts.p1, 400);
  assert.equal(payouts.p3, 450);
  assert.equal(payouts.p4, 450);
});

test('Odd chip in split pot goes to first winner clockwise from button', () => {
  const pots = [{ name: '主池', amount: 101, eligibleFps: ['p1', 'p2'] }];
  const evals = {
    p1: { score: 300, name: '一对' },
    p2: { score: 300, name: '一对' },
  };
  const { payouts } = distributePots(pots, evals, ['p2', 'p1']);
  assert.equal(payouts.p2, 51);
  assert.equal(payouts.p1, 50);
});

test('Config validation and blind schedules', () => {
  const cfg = validateConfig({
    maxPlayers: 8,
    startingChips: 5000,
    turnTimeoutSeconds: 15,
    initialSmallBlind: 25,
    initialBigBlind: 50,
    blindIncreaseMode: 'hands',
    blindIncreaseInterval: 10,
    blindScheduleType: 'double',
  });
  assert.equal(cfg.maxPlayers, 8);
  assert.deepEqual(getBlindLevel(cfg, 0), { level: 1, smallBlind: 25, bigBlind: 50 });
  assert.deepEqual(getBlindLevel(cfg, 1), { level: 2, smallBlind: 50, bigBlind: 100 });
  assert.deepEqual(getBlindLevel(cfg, 2), { level: 3, smallBlind: 100, bigBlind: 200 });

  assert.throws(() => validateConfig({ maxPlayers: 10 }, DEFAULT_CONFIG));
  assert.throws(() => validateConfig({ turnTimeoutSeconds: 45 }, DEFAULT_CONFIG));
  assert.throws(() => validateConfig({ startingChips: 100 }, DEFAULT_CONFIG));
});
