'use strict';

const HAND_CATEGORIES = [
  { id: 0, name: '高牌', nameEn: 'High Card' },
  { id: 1, name: '一对', nameEn: 'One Pair' },
  { id: 2, name: '两对', nameEn: 'Two Pair' },
  { id: 3, name: '三条', nameEn: 'Three of a Kind' },
  { id: 4, name: '顺子', nameEn: 'Straight' },
  { id: 5, name: '同花', nameEn: 'Flush' },
  { id: 6, name: '葫芦', nameEn: 'Full House' },
  { id: 7, name: '四条', nameEn: 'Four of a Kind' },
  { id: 8, name: '同花顺', nameEn: 'Straight Flush' },
  { id: 9, name: '皇家同花顺', nameEn: 'Royal Flush' },
];

/**
 * Encode category + up to 5 tiebreaker ranks (2..14) into a single comparable integer.
 * Base 16 gives 4 bits per rank, max value < 2^24 (well within JS safe integer).
 */
function encodeScore(category, tiebreakers) {
  let score = category;
  for (let i = 0; i < 5; i++) {
    score = score * 16 + (tiebreakers[i] || 0);
  }
  return score;
}

/**
 * Evaluate exactly 5 cards.
 * @param {Array<{rank: number, suit: string, code: string}>} cards
 */
function evaluateFiveCards(cards) {
  if (!Array.isArray(cards) || cards.length !== 5) {
    throw new Error('evaluateFiveCards requires exactly 5 cards');
  }

  const sorted = cards.slice().sort((a, b) => b.rank - a.rank);
  const ranks = sorted.map((c) => c.rank);

  const isFlush = sorted.every((c) => c.suit === sorted[0].suit);

  // Check straight (including A-2-3-4-5 wheel)
  const uniqueRanks = [...new Set(ranks)];
  let isStraight = false;
  let straightHigh = 0;

  if (uniqueRanks.length === 5) {
    if (uniqueRanks[0] - uniqueRanks[4] === 4) {
      isStraight = true;
      straightHigh = uniqueRanks[0];
    } else if (
      uniqueRanks[0] === 14 &&
      uniqueRanks[1] === 5 &&
      uniqueRanks[2] === 4 &&
      uniqueRanks[3] === 3 &&
      uniqueRanks[4] === 2
    ) {
      isStraight = true;
      straightHigh = 5;
    }
  }

  // Count rank frequencies
  const countsMap = new Map();
  for (const r of ranks) {
    countsMap.set(r, (countsMap.get(r) || 0) + 1);
  }
  // Sort groups by (count desc, rank desc)
  const groups = [...countsMap.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return b[0] - a[0];
  });

  let category = 0;
  let tiebreakers = [];

  if (isFlush && isStraight) {
    if (straightHigh === 14) {
      category = 9; // Royal Flush
      tiebreakers = [14];
    } else {
      category = 8; // Straight Flush
      tiebreakers = [straightHigh];
    }
  } else if (groups[0][1] === 4) {
    category = 7; // Four of a Kind
    tiebreakers = [groups[0][0], groups[1][0]];
  } else if (groups[0][1] === 3 && groups[1][1] === 2) {
    category = 6; // Full House
    tiebreakers = [groups[0][0], groups[1][0]];
  } else if (isFlush) {
    category = 5; // Flush
    tiebreakers = ranks;
  } else if (isStraight) {
    category = 4; // Straight
    tiebreakers = [straightHigh];
  } else if (groups[0][1] === 3) {
    category = 3; // Three of a Kind
    tiebreakers = [groups[0][0], groups[1][0], groups[2][0]];
  } else if (groups[0][1] === 2 && groups[1][1] === 2) {
    category = 2; // Two Pair
    tiebreakers = [groups[0][0], groups[1][0], groups[2][0]];
  } else if (groups[0][1] === 2) {
    category = 1; // One Pair
    tiebreakers = [groups[0][0], groups[1][0], groups[2][0], groups[3][0]];
  } else {
    category = 0; // High Card
    tiebreakers = ranks;
  }

  const meta = HAND_CATEGORIES[category];
  return {
    category,
    name: meta.name,
    nameEn: meta.nameEn,
    tiebreakers,
    score: encodeScore(category, tiebreakers),
    cards: sorted,
  };
}

/**
 * Evaluate the best 5-card hand from 5 to 7 cards.
 */
function evaluateBestHand(cards) {
  if (!Array.isArray(cards) || cards.length < 5) {
    throw new Error('evaluateBestHand requires at least 5 cards');
  }
  if (cards.length === 5) {
    return evaluateFiveCards(cards);
  }

  let best = null;
  const n = cards.length;
  for (let a = 0; a < n - 4; a++) {
    for (let b = a + 1; b < n - 3; b++) {
      for (let c = b + 1; c < n - 2; c++) {
        for (let d = c + 1; d < n - 1; d++) {
          for (let e = d + 1; e < n; e++) {
            const candidate = evaluateFiveCards([
              cards[a],
              cards[b],
              cards[c],
              cards[d],
              cards[e],
            ]);
            if (!best || candidate.score > best.score) {
              best = candidate;
            }
          }
        }
      }
    }
  }
  return best;
}

function compareHands(handA, handB) {
  return handA.score - handB.score;
}

/**
 * Friendly hand hint for the player's bottom panel (works pre-flop through river).
 */
function getHandHint(holeCards, communityCards) {
  if (!holeCards || holeCards.length < 2) return null;
  const all = [...holeCards, ...(communityCards || [])];
  if (all.length >= 5) {
    return evaluateBestHand(all).name;
  }
  if (holeCards[0].rank === holeCards[1].rank) {
    return '一对';
  }
  return '高牌';
}

module.exports = {
  HAND_CATEGORIES,
  evaluateFiveCards,
  evaluateBestHand,
  compareHands,
  getHandHint,
};
