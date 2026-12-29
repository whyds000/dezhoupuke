'use strict';

const SYSTEM_INTEREST_RATE = 0.10;
const MAX_P2P_INTEREST_RATE = 0.10;

class LoanManager {
  /**
   * @param {import('../db')} db
   * @param {import('./TableManager')} table
   */
  constructor(db, table) {
    this.db = db;
    this.table = table;
    /** @type {Array<{type: 'system_loan'|'p2p_loan', loanId: number, borrowerFp: string, lenderFp?: string, amount: number}>} */
    this.pendingTransfers = [];
  }

  _getReservedOutgoing(lenderFp) {
    let sum = 0;
    for (const t of this.pendingTransfers) {
      if (t.type === 'p2p_loan' && t.lenderFp === lenderFp) {
        sum += t.amount;
      }
    }
    return sum;
  }

  _getMinLenderReserve() {
    if (this.table.isTournamentRunning()) {
      return this.table.getCurrentBlindInfo().bigBlind;
    }
    return 1;
  }

  /**
   * Request a system loan (fixed 10% interest, unlimited amount).
   */
  requestSystemLoan(borrowerFp, amount) {
    const parsedAmount = Number(amount);
    if (!Number.isInteger(parsedAmount) || parsedAmount <= 0) {
      throw new Error('借款金额必须为正整数');
    }

    const borrower = this.table.getSeatedPlayer(borrowerFp);
    if (!borrower) {
      throw new Error('仅已入座玩家可发起借贷');
    }
    if (borrower.eliminated && !borrower.pendingElimination) {
      throw new Error('已淘汰玩家本场不可借贷，请等待下届比赛');
    }

    const totalDue = Math.ceil(parsedAmount * (1 + SYSTEM_INTEREST_RATE));
    const loan = this.db.createLoan({
      tournamentId: this.table.tournamentId,
      borrowerFp,
      lenderType: 'system',
      lenderFp: null,
      principal: parsedAmount,
      interestRate: SYSTEM_INTEREST_RATE,
      totalDue,
      status: 'active',
    });

    let deferred = false;
    if (this.table.isHandInProgress()) {
      deferred = true;
      this.pendingTransfers.push({
        type: 'system_loan',
        loanId: loan.id,
        borrowerFp,
        amount: parsedAmount,
      });
    } else {
      borrower.chips += parsedAmount;
      this.db.updatePlayerChips(borrowerFp, borrower.chips);
      this.table.checkRevivePlayer(borrowerFp);
    }

    return { loan, deferred };
  }

  /**
   * Request a P2P loan from another seated player (custom interest 0% ~ 10%).
   */
  requestPlayerLoan(borrowerFp, lenderFp, amount, interestRate = 0) {
    if (!lenderFp || borrowerFp === lenderFp) {
      throw new Error('请选择其他牌桌玩家作为出借人');
    }

    const parsedAmount = Number(amount);
    if (!Number.isInteger(parsedAmount) || parsedAmount <= 0) {
      throw new Error('借款金额必须为正整数');
    }

    const rate = interestRate === undefined || interestRate === null ? 0 : Number(interestRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > MAX_P2P_INTEREST_RATE) {
      throw new Error('玩家间借贷利率必须在 0% ~ 10% 之间（不得超过系统利率）');
    }

    const borrower = this.table.getSeatedPlayer(borrowerFp);
    if (!borrower) {
      throw new Error('仅已入座玩家可发起借贷');
    }
    if (borrower.eliminated && !borrower.pendingElimination) {
      throw new Error('已淘汰玩家本场不可借贷');
    }

    const lender = this.table.getSeatedPlayer(lenderFp);
    if (!lender || lender.eliminated) {
      throw new Error('目标出借人不在牌桌中或已淘汰');
    }

    const minReserve = this._getMinLenderReserve();
    const available = lender.chips - this._getReservedOutgoing(lenderFp) - minReserve;
    if (parsedAmount > available) {
      throw new Error(`出借人可用筹码不足（需至少保留 ${minReserve} 筹码，当前最多可借 ${Math.max(0, available)}）`);
    }

    const totalDue = Math.ceil(parsedAmount * (1 + rate));
    const loan = this.db.createLoan({
      tournamentId: this.table.tournamentId,
      borrowerFp,
      lenderType: 'player',
      lenderFp,
      principal: parsedAmount,
      interestRate: rate,
      totalDue,
      status: 'pending',
    });

    return {
      loan,
      borrowerNickname: borrower.nickname,
      lenderNickname: lender.nickname,
    };
  }

  /**
   * Lender accepts or rejects a pending P2P loan request.
   */
  respondPlayerLoan(lenderFp, loanId, accept) {
    const id = Number(loanId);
    const loan = this.db.getLoan(id);
    if (!loan || loan.lender_type !== 'player') {
      throw new Error('借贷请求不存在');
    }
    if (loan.lender_fp !== lenderFp) {
      throw new Error('无权审批该借贷请求');
    }
    if (loan.status !== 'pending') {
      throw new Error('该借贷请求已处理');
    }

    const borrower = this.table.getSeatedPlayer(loan.borrower_fp);
    const lender = this.table.getSeatedPlayer(lenderFp);

    if (!accept) {
      const updated = this.db.updateLoanStatus(id, 'rejected');
      return {
        loan: updated,
        accepted: false,
        deferred: false,
        borrowerNickname: borrower ? borrower.nickname : loan.borrower_fp,
        lenderNickname: lender ? lender.nickname : lenderFp,
      };
    }

    if (!lender || lender.eliminated) {
      throw new Error('你当前不在牌桌中，无法出借');
    }
    if (!borrower || (borrower.eliminated && !borrower.pendingElimination)) {
      this.db.updateLoanStatus(id, 'rejected');
      throw new Error('借款人已离开或被淘汰，请求已自动取消');
    }

    const minReserve = this._getMinLenderReserve();
    const available = lender.chips - this._getReservedOutgoing(lenderFp) - minReserve;
    if (loan.principal > available) {
      throw new Error(`你的可用筹码不足（需至少保留 ${minReserve} 筹码）`);
    }

    const updated = this.db.updateLoanStatus(id, 'active');

    let deferred = false;
    if (this.table.isHandInProgress()) {
      deferred = true;
      this.pendingTransfers.push({
        type: 'p2p_loan',
        loanId: updated.id,
        borrowerFp: updated.borrower_fp,
        lenderFp: updated.lender_fp,
        amount: updated.principal,
      });
    } else {
      lender.chips -= updated.principal;
      borrower.chips += updated.principal;
      this.db.updatePlayerChips(lender.fp, lender.chips);
      this.db.updatePlayerChips(borrower.fp, borrower.chips);
      this.table.checkRevivePlayer(borrower.fp);
    }

    return {
      loan: updated,
      accepted: true,
      deferred,
      borrowerNickname: borrower.nickname,
      lenderNickname: lender.nickname,
    };
  }

  /**
   * Repay an active loan (system or P2P) during hand gaps.
   */
  repayLoan(borrowerFp, loanId, amount) {
    if (this.table.isHandInProgress()) {
      throw new Error('手牌进行中不可还款，请在手牌间隙操作');
    }

    const id = Number(loanId);
    const parsedAmount = Number(amount);
    if (!Number.isInteger(parsedAmount) || parsedAmount <= 0) {
      throw new Error('还款金额必须为正整数');
    }

    const loan = this.db.getLoan(id);
    if (!loan || loan.status !== 'active') {
      throw new Error('未找到有效的待还款记录');
    }
    if (loan.borrower_fp !== borrowerFp) {
      throw new Error('只能偿还自己的欠款');
    }

    const borrower = this.table.getSeatedPlayer(borrowerFp);
    if (!borrower) {
      throw new Error('仅已入座玩家可操作还款');
    }

    const remaining = loan.total_due - loan.repaid_amount;
    const actualAmount = Math.min(parsedAmount, remaining);
    const minKeep = this.table.isTournamentRunning() ? 1 : 0;

    if (borrower.chips - actualAmount < minKeep) {
      throw new Error(
        minKeep > 0
          ? `筹码不足，比赛中还款后需至少保留 ${minKeep} 筹码`
          : '当前筹码不足以支付该还款金额'
      );
    }

    borrower.chips -= actualAmount;
    this.db.updatePlayerChips(borrowerFp, borrower.chips);

    let lenderNickname = '系统';
    if (loan.lender_type === 'player' && loan.lender_fp) {
      const lender = this.table.getSeatedPlayer(loan.lender_fp);
      if (lender) {
        lender.chips += actualAmount;
        this.db.updatePlayerChips(lender.fp, lender.chips);
        lenderNickname = lender.nickname;
        this.table.checkRevivePlayer(lender.fp);
      } else {
        const dbLender = this.db.getPlayer(loan.lender_fp);
        if (dbLender) {
          this.db.updatePlayerChips(loan.lender_fp, dbLender.current_chips + actualAmount);
          lenderNickname = dbLender.nickname;
        }
      }
    }

    const updated = this.db.addLoanRepayment(id, actualAmount);
    return {
      loan: updated,
      actualAmount,
      borrowerNickname: borrower.nickname,
      lenderNickname,
    };
  }

  /**
   * Apply any loan transfers that were approved during an active hand.
   * Called in hand gaps (after settlement / before next hand).
   * @returns {string[]} Log messages generated
   */
  applyPendingTransfers() {
    if (this.pendingTransfers.length === 0) return [];
    const queue = this.pendingTransfers.splice(0, this.pendingTransfers.length);
    const logs = [];

    for (const item of queue) {
      const borrower = this.table.getSeatedPlayer(item.borrowerFp);
      if (!borrower) continue;

      if (item.type === 'system_loan') {
        borrower.chips += item.amount;
        this.db.updatePlayerChips(borrower.fp, borrower.chips);
        this.table.checkRevivePlayer(borrower.fp);
        logs.push(`${borrower.nickname} 的系统借款 ${item.amount} 筹码已到账`);
      } else if (item.type === 'p2p_loan') {
        const lender = this.table.getSeatedPlayer(item.lenderFp);
        if (!lender || lender.chips < item.amount) {
          this.db.updateLoanStatus(item.loanId, 'rejected');
          logs.push(`因出借人筹码不足，${borrower.nickname} 的玩家借款 ${item.amount} 未能划转并已取消`);
          continue;
        }
        lender.chips -= item.amount;
        borrower.chips += item.amount;
        this.db.updatePlayerChips(lender.fp, lender.chips);
        this.db.updatePlayerChips(borrower.fp, borrower.chips);
        this.table.checkRevivePlayer(borrower.fp);
        logs.push(`${lender.nickname} 向 ${borrower.nickname} 划转借款 ${item.amount} 筹码`);
      }
    }
    return logs;
  }

  /**
   * Build leaderboard statistics and full loan ledger (PRD Section 6).
   */
  getStatsData() {
    const players = this.db.getAllPlayers();
    const allLoans = this.db.getAllLoansWithNicknames();
    const tournaments = this.db.getTournaments(50);

    const statsByFp = new Map();
    for (const p of players) {
      const seated = this.table.getSeatedPlayer(p.fingerprint_id);
      const liveChips = seated ? seated.chips : p.current_chips;
      statsByFp.set(p.fingerprint_id, {
        fingerprintId: p.fingerprint_id,
        nickname: p.nickname,
        tournamentsPlayed: p.tournaments_played,
        tournamentsWon: p.tournaments_won,
        handsPlayed: p.hands_played,
        handsWon: p.hands_won,
        winRate: p.hands_played > 0 ? Number((p.hands_won / p.hands_played).toFixed(4)) : 0,
        totalBuyIn: p.total_buy_in,
        totalCashOut: p.total_cash_out,
        currentChips: liveChips,
        systemLoanPrincipal: 0,
        systemLoanInterest: 0,
        systemLoanUnpaid: 0,
        playerReceivable: 0,
        playerPayable: 0,
        playerNetLoan: 0,
        netProfit: 0,
      });
    }

    for (const l of allLoans) {
      if (l.status !== 'active' && l.status !== 'repaid') continue;
      const unpaid = Math.max(0, l.total_due - l.repaid_amount);

      if (l.lender_type === 'system') {
        const borrowerStat = statsByFp.get(l.borrower_fp);
        if (borrowerStat) {
          borrowerStat.systemLoanPrincipal += l.principal;
          borrowerStat.systemLoanInterest += l.total_due - l.principal;
          if (l.status === 'active') {
            borrowerStat.systemLoanUnpaid += unpaid;
          }
        }
      } else if (l.lender_type === 'player') {
        if (l.status === 'active') {
          const borrowerStat = statsByFp.get(l.borrower_fp);
          if (borrowerStat) {
            borrowerStat.playerPayable += unpaid;
          }
          const lenderStat = statsByFp.get(l.lender_fp);
          if (lenderStat) {
            lenderStat.playerReceivable += unpaid;
          }
        }
      }
    }

    const leaderboard = [];
    for (const s of statsByFp.values()) {
      s.playerNetLoan = s.playerReceivable - s.playerPayable;
      // PRD 6.1: 最终净盈亏 = 累计结算筹码 - 累计初始投入 - 系统未还本息 + 玩家应收 - 玩家应付
      s.netProfit =
        s.totalCashOut -
        s.totalBuyIn -
        s.systemLoanUnpaid +
        s.playerReceivable -
        s.playerPayable;
      leaderboard.push(s);
    }

    leaderboard.sort((a, b) => {
      if (b.netProfit !== a.netProfit) return b.netProfit - a.netProfit;
      if (b.tournamentsWon !== a.tournamentsWon) return b.tournamentsWon - a.tournamentsWon;
      return b.handsWon - a.handsWon;
    });

    const loans = allLoans.map((l) => ({
      id: l.id,
      tournamentId: l.tournament_id,
      borrowerFp: l.borrower_fp,
      borrowerNickname: l.borrower_nickname || l.borrower_fp,
      lenderType: l.lender_type,
      lenderFp: l.lender_fp,
      lenderNickname: l.lender_type === 'system' ? '系统' : (l.lender_nickname || l.lender_fp),
      principal: l.principal,
      interestRate: l.interest_rate,
      totalDue: l.total_due,
      repaidAmount: l.repaid_amount,
      remainingDue: Math.max(0, l.total_due - l.repaid_amount),
      status: l.status,
      createdAt: l.created_at,
      updatedAt: l.updated_at,
    }));

    return { leaderboard, loans, tournaments };
  }
}

module.exports = {
  LoanManager,
  SYSTEM_INTEREST_RATE,
  MAX_P2P_INTEREST_RATE,
};
