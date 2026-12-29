'use strict';

const crypto = require('node:crypto');

const SUITS = ['s', 'h', 'c', 'd'];
const SUIT_SYMBOLS = { s: '♠', h: '♥', c: '♣', d: '♦' };
const RANK_CHARS = {
  2: '2',
  3: '3',
  4: '4',
  5: '5',
  6: '6',
  7: '7',
  8: '8',
  9: '9',
  10: 'T',
  11: 'J',
  12: 'Q',
  13: 'K',
  14: 'A',
};
const CHAR_TO_RANK = Object.fromEntries(
  Object.entries(RANK_CHARS).map(([k, v]) => [v, Number(k)])
);

function makeCard(rank, suit) {
  const rankChar = RANK_CHARS[rank];
  const displayRank = rank === 10 ? '10' : rankChar;
  return {
    rank,
    suit,
    code: `${rankChar}${suit}`,
    label: `${displayRank}${SUIT_SYMBOLS[suit]}`,
  };
}

function parseCard(code) {
  if (typeof code !== 'string' || code.length !== 2) {
    throw new Error(`Invalid card code: ${code}`);
  }
  const rank = CHAR_TO_RANK[code[0].toUpperCase()];
  const suit = code[1].toLowerCase();
  if (!rank || !SUIT_SYMBOLS[suit]) {
    throw new Error(`Invalid card code: ${code}`);
  }
  return makeCard(rank, suit);
}

function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (let rank = 2; rank <= 14; rank++) {
      deck.push(makeCard(rank, suit));
    }
  }
  return deck;
}

/**
 * Cryptographically unbiased Fisher-Yates shuffle.
 */
function shuffleDeck(deck) {
  const arr = deck.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function createShuffledDeck() {
  return shuffleDeck(createDeck());
}

module.exports = {
  SUITS,
  SUIT_SYMBOLS,
  RANK_CHARS,
  makeCard,
  parseCard,
  createDeck,
  shuffleDeck,
  createShuffledDeck,
};
