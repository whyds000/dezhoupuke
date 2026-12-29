'use strict';

/**
 * Calculate main pot and side pots from player contributions in a hand.
 *
 * @param {Array<{fp: string, totalBet: number, folded: boolean}>} contributions
 * @returns {Array<{name: string, amount: number, eligibleFps: string[]}>}
 */
function calculatePots(contributions) {
  const active = contributions
    .filter((c) => c.totalBet > 0)
    .map((c) => ({ fp: c.fp, totalBet: c.totalBet, folded: !!c.folded }));

  if (active.length === 0) {
    return [];
  }

  const levels = [...new Set(active.map((c) => c.totalBet))].sort((a, b) => a - b);
  const rawPots = [];
  let prevLevel = 0;

  for (const level of levels) {
    const delta = level - prevLevel;
    if (delta <= 0) continue;

    let sliceAmount = 0;
    const eligibleFps = [];
    for (const c of active) {
      if (c.totalBet >= level) {
        sliceAmount += delta;
        if (!c.folded) {
          eligibleFps.push(c.fp);
        }
      }
    }

    if (sliceAmount > 0) {
      // Merge with previous pot if eligible set is identical
      const key = eligibleFps.slice().sort().join(',');
      const last = rawPots[rawPots.length - 1];
      if (last && last._key === key) {
        last.amount += sliceAmount;
      } else {
        rawPots.push({
          amount: sliceAmount,
          eligibleFps,
          _key: key,
        });
      }
    }
    prevLevel = level;
  }

  return rawPots.map((p, idx) => ({
    name: idx === 0 ? '主池' : `边池${idx}`,
    amount: p.amount,
    eligibleFps: p.eligibleFps,
  }));
}

/**
 * Distribute each pot among eligible players using their evaluated hands.
 * Odd chips go to winners in clockwise order starting left of the dealer button.
 *
 * @param {Array<{name: string, amount: number, eligibleFps: string[]}>} pots
 * @param {Record<string, {score: number, name: string}>} evaluationsByFp
 * @param {string[]} clockwiseOrderFromLeftOfButton
 * @returns {{
 *   payouts: Record<string, number>,
 *   potResults: Array<{name: string, amount: number, winners: string[], share: number, handName: string|null}>
 * }}
 */
function distributePots(pots, evaluationsByFp, clockwiseOrderFromLeftOfButton = []) {
  const payouts = {};
  const potResults = [];

  for (const pot of pots) {
    if (pot.amount <= 0 || pot.eligibleFps.length === 0) continue;

    let winners = [];
    let winningHandName = null;

    if (pot.eligibleFps.length === 1) {
      winners = [pot.eligibleFps[0]];
      const ev = evaluationsByFp[winners[0]];
      winningHandName = ev ? ev.name : null;
    } else {
      let bestScore = -1;
      for (const fp of pot.eligibleFps) {
        const ev = evaluationsByFp[fp];
        if (!ev) continue;
        if (ev.score > bestScore) {
          bestScore = ev.score;
          winners = [fp];
          winningHandName = ev.name;
        } else if (ev.score === bestScore) {
          winners.push(fp);
        }
      }
    }

    if (winners.length === 0) continue;

    // Order winners clockwise from left of dealer button for odd-chip distribution
    winners.sort((a, b) => {
      const ia = clockwiseOrderFromLeftOfButton.indexOf(a);
      const ib = clockwiseOrderFromLeftOfButton.indexOf(b);
      if (ia === -1 && ib === -1) return 0;
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    });

    const baseShare = Math.floor(pot.amount / winners.length);
    let remainder = pot.amount % winners.length;

    for (const w of winners) {
      const bonus = remainder > 0 ? 1 : 0;
      if (remainder > 0) remainder--;
      payouts[w] = (payouts[w] || 0) + baseShare + bonus;
    }

    potResults.push({
      name: pot.name,
      amount: pot.amount,
      winners,
      share: baseShare,
      handName: winningHandName,
    });
  }

  return { payouts, potResults };
}

module.exports = {
  calculatePots,
  distributePots,
};
