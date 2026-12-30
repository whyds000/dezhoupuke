'use strict';

const EventEmitter = require('node:events');
const { validateConfig, getBlindLevel } = require('../config');
const { createShuffledDeck } = require('../poker/deck');
const { evaluateBestHand, getHandHint } = require('../poker/evaluator');
const { calculatePots, distributePots } = require('../poker/pots');
const { LoanManager } = require('./LoanManager');

const HAND_PHASES = new Set(['PreFlop', 'Flop', 'Turn', 'River']);

class TableManager extends EventEmitter {
  /**
   * @param {import('../db')} db
   * @param {object} [options] Timing overrides (useful for tests)
   */
  constructor(db, options = {}) {
    super();
    this.db = db;
    this.options = {
      hostTransferTimeoutMs: options.hostTransferTimeoutMs ?? 60_000,
      rebuyGraceWindowMs: options.rebuyGraceWindowMs ?? 20_000,
      betweenHandsDelayMs: options.betweenHandsDelayMs ?? 3_000,
      deckFactory: options.deckFactory ?? createShuffledDeck,
    };

    const saved = this.db.getTableConfig();
    this.config = saved.config;
    this.hostFingerprint = saved.hostFingerprint;

    // Single-table runtime state
    this.phase = 'Waiting'; // Waiting | PreFlop | Flop | Turn | River | Showdown | Settlement | TournamentEnd
    this.tournamentId = null;
    this.tournamentWinnerFp = null;

    /** @type {Map<string, object>} fp -> player runtime object */
    this.seatedPlayers = new Map();
    /** @type {Map<string, {fp: string, nickname: string, online: boolean}>} */
    this.spectators = new Map();
    /** @type {Map<string, any>} fp -> active WebSocket (managed by WS handler via callbacks or stored ref) */
    this.onlineSet = new Set();

    // Blind & hand tracking
    this.handNumber = 0;
    this.blindLevelIndex = 0;
    this.pendingBlindLevelIndex = 0;
    this.nextBlindIncreaseAt = null;

    // Current hand state
    this.dealerSeatIndex = -1;
    this.sbSeatIndex = -1;
    this.bbSeatIndex = -1;
    this.deck = [];
    this.communityCards = [];
    this.currentBet = 0;
    this.lastFullRaise = 0;
    this.currentTurnFp = null;
    this.turnDeadlineAt = null;
    this.lastShowdown = null;
    this.rebuyDeadlineAt = null;
    this.eliminationCounter = 0; // tracks elimination order for ranking
    /** @type {Array<{fp: string, totalBet: number, folded: boolean}>} */
    this.kickedHandContributions = [];

    // Recent event logs (ring buffer)
    this.logs = [];

    // Timers
    this._destroyed = false;
    this._turnTimer = null;
    this._blindTimer = null;
    this._nextHandTimer = null;
    this._rebuyTimer = null;
    this._hostTransferTimer = null;

    this.loanManager = new LoanManager(this.db, this);

    // Restore previously seated players from DB into Waiting state (offline until they reconnect)
    this._restoreSeatedPlayersFromDb();
  }

  _restoreSeatedPlayersFromDb() {
    const rows = this.db.getSeatedPlayers();
    for (const row of rows) {
      if (row.seat_index !== null && row.seat_index >= 0 && row.seat_index < this.config.maxPlayers) {
        this.seatedPlayers.set(row.fingerprint_id, this._createPlayerState(row, false));
      }
    }
    if (this.hostFingerprint && !this.seatedPlayers.has(this.hostFingerprint)) {
      this.hostFingerprint = null;
      this.db.updateHostFingerprint(null);
    }
  }

  _createPlayerState(dbRow, online) {
    return {
      fp: dbRow.fingerprint_id,
      nickname: dbRow.nickname,
      seatIndex: dbRow.seat_index,
      chips: dbRow.current_chips || 0,
      online: !!online,
      eliminated: false,
      pendingElimination: false,
      finishRank: null,
      // Hand-specific fields
      inHand: false,
      holeCards: [],
      folded: false,
      allIn: false,
      currentRoundBet: 0,
      totalHandBet: 0,
      hasActed: false,
      lastAction: null,
    };
  }

  destroy() {
    this._destroyed = true;
    this._clearAllTimers();
  }

  _clearAllTimers() {
    if (this._turnTimer) clearTimeout(this._turnTimer);
    if (this._blindTimer) clearInterval(this._blindTimer);
    if (this._nextHandTimer) clearTimeout(this._nextHandTimer);
    if (this._rebuyTimer) clearTimeout(this._rebuyTimer);
    if (this._hostTransferTimer) clearTimeout(this._hostTransferTimer);
    this._turnTimer = null;
    this._blindTimer = null;
    this._nextHandTimer = null;
    this._rebuyTimer = null;
    this._hostTransferTimer = null;
  }

  // --- Helpers ---

  isHandInProgress() {
    return HAND_PHASES.has(this.phase);
  }

  isTournamentRunning() {
    return this.phase !== 'Waiting' && this.phase !== 'TournamentEnd';
  }

  getSeatedPlayer(fp) {
    return this.seatedPlayers.get(fp) || null;
  }

  getSeatedOrdered() {
    return [...this.seatedPlayers.values()].sort((a, b) => a.seatIndex - b.seatIndex);
  }

  getCurrentBlindInfo() {
    return getBlindLevel(this.config, this.blindLevelIndex);
  }

  _findLowestOpenSeat() {
    const taken = new Set([...this.seatedPlayers.values()].map((p) => p.seatIndex));
    for (let i = 0; i < this.config.maxPlayers; i++) {
      if (!taken.has(i)) return i;
    }
    return null;
  }

  _emitLog(message) {
    const entry = { message, timestamp: Date.now() };
    this.logs.push(entry);
    if (this.logs.length > 50) {
      this.logs.shift();
    }
    this.emit('log', entry);
  }

  _emitState() {
    this.emit('stateChange');
  }

  // --- Auth, Seating & Host Management ---

  authenticate(fp, nickname) {
    if (!fp || typeof fp !== 'string' || fp.trim().length < 2) {
      const err = new Error('无效的浏览器指纹标识');
      err.code = 'INVALID_FINGERPRINT';
      throw err;
    }
    const cleanFp = fp.trim();
    const cleanNick = typeof nickname === 'string' ? nickname.trim() : '';

    let dbPlayer = this.db.getPlayer(cleanFp);
    if (!dbPlayer) {
      if (!cleanNick || cleanNick.length > 20) {
        const err = new Error('首次访问请输入 1~20 字的昵称');
        err.code = 'NICKNAME_REQUIRED';
        throw err;
      }
      dbPlayer = this.db.createPlayer(cleanFp, cleanNick, null, 0);
    } else if (cleanNick && cleanNick !== dbPlayer.nickname) {
      if (this.phase === 'Waiting' || this.phase === 'TournamentEnd') {
        if (cleanNick.length > 20) {
          throw new Error('昵称不能超过 20 字');
        }
        dbPlayer = this.db.updatePlayerNickname(cleanFp, cleanNick);
        const existingSeated = this.seatedPlayers.get(cleanFp);
        if (existingSeated) existingSeated.nickname = cleanNick;
        const existingSpec = this.spectators.get(cleanFp);
        if (existingSpec) existingSpec.nickname = cleanNick;
      }
    }

    this.onlineSet.add(cleanFp);

    // If host reconnected, cancel pending host transfer
    if (cleanFp === this.hostFingerprint && this._hostTransferTimer) {
      clearTimeout(this._hostTransferTimer);
      this._hostTransferTimer = null;
    }

    let role = 'spectator';

    if (this.seatedPlayers.has(cleanFp)) {
      const p = this.seatedPlayers.get(cleanFp);
      p.online = true;
      p.nickname = dbPlayer.nickname;
      role = 'player';
    } else if (this.phase === 'Waiting' || this.phase === 'TournamentEnd') {
      const seatIndex = this._findLowestOpenSeat();
      if (seatIndex !== null) {
        const p = this._createPlayerState({ ...dbPlayer, seat_index: seatIndex }, true);
        this.seatedPlayers.set(cleanFp, p);
        this.spectators.delete(cleanFp);
        this.db.updatePlayerSeatAndChips(cleanFp, seatIndex, p.chips);
        role = 'player';
        this._emitLog(`${p.nickname} 加入了牌桌（座位 ${seatIndex + 1}）`);
      } else {
        this.spectators.set(cleanFp, { fp: cleanFp, nickname: dbPlayer.nickname, online: true });
        role = 'spectator';
      }
    } else {
      // Mid-tournament join -> spectator until tournament ends
      this.spectators.set(cleanFp, { fp: cleanFp, nickname: dbPlayer.nickname, online: true });
      role = 'spectator';
      this._emitLog(`${dbPlayer.nickname} 进入牌桌观战，将在下届比赛自动入座`);
    }

    // Assign host if no current online host
    this._ensureHost();
    this._emitState();

    return {
      fingerprintId: cleanFp,
      nickname: dbPlayer.nickname,
      role,
    };
  }

  updateNickname(fp, nickname) {
    if (this.phase !== 'Waiting' && this.phase !== 'TournamentEnd') {
      throw new Error('仅可在等待阶段修改昵称');
    }
    const clean = typeof nickname === 'string' ? nickname.trim() : '';
    if (!clean || clean.length > 20) {
      throw new Error('昵称长度必须为 1~20 字');
    }
    this.db.updatePlayerNickname(fp, clean);
    const p = this.seatedPlayers.get(fp);
    if (p) p.nickname = clean;
    const s = this.spectators.get(fp);
    if (s) s.nickname = clean;
    this._emitState();
  }

  handleDisconnect(fp) {
    if (this._destroyed) return;
    this.onlineSet.delete(fp);
    const p = this.seatedPlayers.get(fp);
    if (p) {
      p.online = false;
      if (fp === this.hostFingerprint) {
        this._scheduleHostTransfer();
      }
      this._emitState();
    }
    const s = this.spectators.get(fp);
    if (s) {
      s.online = false;
    }
  }

  leaveSeat(fp) {
    if (this.spectators.has(fp)) {
      this.spectators.delete(fp);
      this._emitState();
      return;
    }
    const p = this.seatedPlayers.get(fp);
    if (!p) return;

    if (this.isTournamentRunning() && !p.eliminated) {
      throw new Error('比赛进行中暂不支持主动离桌，可等待淘汰或比赛结束');
    }

    this.seatedPlayers.delete(fp);
    this.db.updatePlayerSeatAndChips(fp, null, p.chips);
    this._emitLog(`${p.nickname} 离开了牌桌`);

    if (fp === this.hostFingerprint) {
      this._transferHostImmediately();
    }
    this._emitState();
  }

  _ensureHost() {
    const currentHost = this.hostFingerprint ? this.seatedPlayers.get(this.hostFingerprint) : null;
    if (currentHost && currentHost.online) return;

    const firstOnline = this.getSeatedOrdered().find((p) => p.online);
    if (firstOnline) {
      const changed = this.hostFingerprint !== firstOnline.fp;
      this.hostFingerprint = firstOnline.fp;
      this.db.updateHostFingerprint(firstOnline.fp);
      if (changed) {
        this._emitLog(`${firstOnline.nickname} 成为房主`);
      }
    } else if (!currentHost) {
      this.hostFingerprint = null;
      this.db.updateHostFingerprint(null);
    }
  }

  _scheduleHostTransfer() {
    if (this._destroyed) return;
    if (this._hostTransferTimer) clearTimeout(this._hostTransferTimer);
    this._hostTransferTimer = setTimeout(() => {
      this._hostTransferTimer = null;
      const host = this.seatedPlayers.get(this.hostFingerprint);
      if (!host || !host.online) {
        this._transferHostImmediately();
        this._emitState();
      }
    }, this.options.hostTransferTimeoutMs);
  }

  _transferHostImmediately() {
    if (this._hostTransferTimer) {
      clearTimeout(this._hostTransferTimer);
      this._hostTransferTimer = null;
    }
    const ordered = this.getSeatedOrdered();
    const nextOnline = ordered.find((p) => p.online && p.fp !== this.hostFingerprint);
    if (nextOnline) {
      this.hostFingerprint = nextOnline.fp;
      this.db.updateHostFingerprint(nextOnline.fp);
      this._emitLog(`房主权限已移交给 ${nextOnline.nickname}`);
    } else {
      this.hostFingerprint = null;
      this.db.updateHostFingerprint(null);
    }
  }

  // --- Host Controls ---

  updateConfig(fp, partialConfig) {
    if (fp !== this.hostFingerprint) {
      throw new Error('仅房主可修改牌桌配置');
    }
    if (this.phase !== 'Waiting' && this.phase !== 'TournamentEnd') {
      throw new Error('比赛进行中不可修改配置');
    }
    const validated = validateConfig(partialConfig, this.config);
    if (validated.maxPlayers < this.seatedPlayers.size) {
      throw new Error(`当前已有 ${this.seatedPlayers.size} 人入座，人数上限不能小于已入座人数`);
    }
    // Re-pack seats if any seatIndex >= new maxPlayers
    for (const p of this.getSeatedOrdered()) {
      if (p.seatIndex >= validated.maxPlayers) {
        const openSeat = this._findLowestOpenSeat();
        if (openSeat !== null && openSeat < validated.maxPlayers) {
          p.seatIndex = openSeat;
          this.db.updatePlayerSeatAndChips(p.fp, openSeat, p.chips);
        }
      }
    }

    this.config = validated;
    this.db.saveTableConfig(this.config, this.hostFingerprint);
    this._emitLog('房主更新了牌桌与锦标赛配置');
    this._emitState();
    return this.config;
  }

  kickPlayer(hostFp, targetFp) {
    if (hostFp !== this.hostFingerprint) {
      throw new Error('仅房主可踢出玩家');
    }
    if (hostFp === targetFp) {
      throw new Error('不能踢出自己');
    }
    const target = this.seatedPlayers.get(targetFp);
    if (!target) {
      throw new Error('目标玩家不在牌桌中');
    }
    if (target.online) {
      throw new Error('仅可踢出离线玩家');
    }

    const wasInTournament = this.isTournamentRunning();
    const wasInHand = this.isHandInProgress() && target.inHand;
    const wasUnfoldedInHand = wasInHand && !target.folded;
    const wasCurrentTurn = this.currentTurnFp === targetFp;
    const wasPendingElimination = target.pendingElimination;
    const kickedSeatIndex = target.seatIndex;
    const deadBet = target.totalHandBet;

    // Preserve any chips already committed to the current pot as folded dead money
    if (wasInHand && deadBet > 0) {
      this.kickedHandContributions.push({
        fp: targetFp,
        totalBet: deadBet,
        folded: true,
      });
    }

    // Settle remaining stack for tournament stats if kicked during an active tournament
    if (wasInTournament) {
      this.db.recordTournamentFinish(targetFp, target.chips, false);
    }

    this.seatedPlayers.delete(targetFp);
    this.db.updatePlayerSeatAndChips(targetFp, null, target.chips);

    if (wasUnfoldedInHand) {
      this._emitLog(`房主踢出了离线玩家 ${target.nickname}（已强制弃牌，移出本场牌局）`);
    } else {
      this._emitLog(`房主踢出了离线玩家 ${target.nickname}`);
    }

    if (wasInHand) {
      if (wasCurrentTurn) {
        if (this._turnTimer) {
          clearTimeout(this._turnTimer);
          this._turnTimer = null;
        }
        this.currentTurnFp = null;
        this.turnDeadlineAt = null;
        this._advanceAfterAction(kickedSeatIndex);
        return;
      }

      const nonFolded = this._getInHandPlayersOrdered().filter((p) => !p.folded);
      if (nonFolded.length === 1) {
        if (this._turnTimer) {
          clearTimeout(this._turnTimer);
          this._turnTimer = null;
        }
        this.currentTurnFp = null;
        this.turnDeadlineAt = null;
        this._settleFoldWin(nonFolded[0]);
        return;
      }
      if (nonFolded.length === 0) {
        if (this._turnTimer) {
          clearTimeout(this._turnTimer);
          this._turnTimer = null;
        }
        this.currentTurnFp = null;
        this.turnDeadlineAt = null;
        this._enterSettlement();
        return;
      }
      if (this._shouldRunOutBoardImmediately()) {
        if (this._turnTimer) {
          clearTimeout(this._turnTimer);
          this._turnTimer = null;
        }
        this.currentTurnFp = null;
        this.turnDeadlineAt = null;
        this._runOutToShowdown();
        return;
      }

      this._emitState();
      return;
    }

    if (this.phase === 'Settlement') {
      if (wasPendingElimination) {
        const stillPending = [...this.seatedPlayers.values()].some((pl) => pl.pendingElimination);
        if (!stillPending) {
          if (this._rebuyTimer) {
            clearTimeout(this._rebuyTimer);
            this._rebuyTimer = null;
          }
          this.rebuyDeadlineAt = null;
          this._scheduleNextHandOrEnd();
          return;
        }
      } else {
        const stillPending = [...this.seatedPlayers.values()].some((pl) => pl.pendingElimination);
        const alive = this._getAlivePlayersOrdered();
        if (!stillPending && alive.length <= 1) {
          this._endTournament(alive[0] || null);
          return;
        }
      }
    }

    this._emitState();
  }

  _seatWaitingSpectators() {
    for (const [fp, spec] of [...this.spectators.entries()]) {
      if (!spec.online) continue;
      const seatIndex = this._findLowestOpenSeat();
      if (seatIndex === null) break;
      const dbPlayer = this.db.getPlayer(fp);
      if (!dbPlayer) continue;
      const p = this._createPlayerState({ ...dbPlayer, seat_index: seatIndex }, true);
      this.seatedPlayers.set(fp, p);
      this.spectators.delete(fp);
      this.db.updatePlayerSeatAndChips(fp, seatIndex, p.chips);
      this._emitLog(`观战玩家 ${p.nickname} 已自动入座（座位 ${seatIndex + 1}）`);
    }
  }

  resetToWaiting(fp) {
    if (fp !== this.hostFingerprint) {
      throw new Error('仅房主可重置牌桌状态');
    }
    if (this.phase !== 'TournamentEnd') {
      throw new Error('仅在锦标赛结束后可返回等待状态');
    }
    this.phase = 'Waiting';
    this.tournamentId = null;
    this.tournamentWinnerFp = null;
    this.communityCards = [];
    this.lastShowdown = null;
    for (const p of this.seatedPlayers.values()) {
      p.eliminated = false;
      p.pendingElimination = false;
      p.finishRank = null;
      p.holeCards = [];
      p.inHand = false;
    }
    this._seatWaitingSpectators();
    this._ensureHost();
    this._emitState();
  }

  // --- Tournament Lifecycle ---

  startTournament(fp) {
    if (fp !== this.hostFingerprint) {
      throw new Error('仅房主可开始锦标赛');
    }
    if (this.phase !== 'Waiting' && this.phase !== 'TournamentEnd') {
      throw new Error('锦标赛已在进行中');
    }

    if (this.phase === 'TournamentEnd') {
      this._seatWaitingSpectators();
    }

    const seated = this.getSeatedOrdered();
    const onlineSeated = seated.filter((p) => p.online);
    if (onlineSeated.length < 2) {
      throw new Error('至少需要 2 名在线入座玩家才能开始锦标赛');
    }

    this._clearAllTimers();
    this.tournamentId = this.db.createTournament(this.config);
    this.tournamentWinnerFp = null;
    this.handNumber = 0;
    this.blindLevelIndex = 0;
    this.pendingBlindLevelIndex = 0;
    this.dealerSeatIndex = -1;
    this.eliminationCounter = 0;
    this.lastShowdown = null;

    for (const p of seated) {
      p.chips = this.config.startingChips;
      p.eliminated = false;
      p.pendingElimination = false;
      p.finishRank = null;
      p.holeCards = [];
      p.inHand = false;
      p.folded = false;
      p.allIn = false;
      p.currentRoundBet = 0;
      p.totalHandBet = 0;
      p.hasActed = false;
      p.lastAction = null;
      this.db.recordTournamentEntry(p.fp, this.config.startingChips);
    }

    const blindInfo = this.getCurrentBlindInfo();
    this._emitLog(
      `新一届锦标赛开始！参赛 ${seated.length} 人，初始筹码 ${this.config.startingChips}，初始盲注 ${blindInfo.smallBlind}/${blindInfo.bigBlind}`
    );

    this._setupBlindTimer();
    this.startNextHand();
  }

  _setupBlindTimer() {
    if (this._blindTimer) {
      clearInterval(this._blindTimer);
      this._blindTimer = null;
    }
    if (this.config.blindIncreaseMode === 'time') {
      const intervalMs = this.config.blindIncreaseInterval * 60_000;
      this.nextBlindIncreaseAt = Date.now() + intervalMs;
      this._blindTimer = setInterval(() => {
        this.pendingBlindLevelIndex += 1;
        this.nextBlindIncreaseAt = Date.now() + intervalMs;
      }, intervalMs);
    } else {
      this.nextBlindIncreaseAt = null;
    }
  }

  // --- Hand Lifecycle ---

  _getAlivePlayersOrdered() {
    return this.getSeatedOrdered().filter((p) => !p.eliminated && p.chips > 0);
  }

  _nextPlayerInList(orderedList, afterSeatIndex) {
    if (orderedList.length === 0) return null;
    const next = orderedList.find((p) => p.seatIndex > afterSeatIndex);
    return next || orderedList[0];
  }

  startNextHand() {
    if (this._nextHandTimer) {
      clearTimeout(this._nextHandTimer);
      this._nextHandTimer = null;
    }
    if (this._rebuyTimer) {
      clearTimeout(this._rebuyTimer);
      this._rebuyTimer = null;
    }
    this.rebuyDeadlineAt = null;

    // Apply any loan transfers queued during the previous hand
    const transferLogs = this.loanManager.applyPendingTransfers();
    for (const msg of transferLogs) {
      this._emitLog(msg);
    }

    const alive = this._getAlivePlayersOrdered();
    if (alive.length <= 1) {
      this._endTournament(alive[0] || null);
      return;
    }

    // Check blind escalation before dealing new hand (never interrupts a hand)
    if (this.config.blindIncreaseMode === 'time') {
      if (this.pendingBlindLevelIndex > this.blindLevelIndex) {
        this.blindLevelIndex = this.pendingBlindLevelIndex;
        const b = this.getCurrentBlindInfo();
        this._emitLog(`系统：盲注已升至 Lv.${b.level} (${b.smallBlind} / ${b.bigBlind})`);
      }
    } else if (this.config.blindIncreaseMode === 'hands') {
      if (this.handNumber > 0 && this.handNumber % this.config.blindIncreaseInterval === 0) {
        this.blindLevelIndex += 1;
        const b = this.getCurrentBlindInfo();
        this._emitLog(`系统：盲注已升至 Lv.${b.level} (${b.smallBlind} / ${b.bigBlind})`);
      }
    }

    this.handNumber += 1;
    const blindInfo = this.getCurrentBlindInfo();

    // Rotate dealer button clockwise among alive players
    const dealer = this._nextPlayerInList(alive, this.dealerSeatIndex);
    this.dealerSeatIndex = dealer.seatIndex;

    let sbPlayer;
    let bbPlayer;
    if (alive.length === 2) {
      // Heads-Up: Dealer is SB, other player is BB
      sbPlayer = dealer;
      bbPlayer = this._nextPlayerInList(alive, dealer.seatIndex);
    } else {
      sbPlayer = this._nextPlayerInList(alive, dealer.seatIndex);
      bbPlayer = this._nextPlayerInList(alive, sbPlayer.seatIndex);
    }
    this.sbSeatIndex = sbPlayer.seatIndex;
    this.bbSeatIndex = bbPlayer.seatIndex;

    // Reset hand state for all seated players
    for (const p of this.seatedPlayers.values()) {
      p.inHand = false;
      p.holeCards = [];
      p.folded = false;
      p.allIn = false;
      p.currentRoundBet = 0;
      p.totalHandBet = 0;
      p.hasActed = false;
      p.lastAction = null;
    }

    this.deck = this.options.deckFactory();
    this.communityCards = [];
    this.lastShowdown = null;
    this.kickedHandContributions = [];
    this.phase = 'PreFlop';

    for (const p of alive) {
      p.inHand = true;
      p.holeCards = [this.deck.pop(), this.deck.pop()];
    }

    this.db.recordHandPlayed(alive.map((p) => p.fp));

    // Post blinds
    const sbPosted = this._commitChips(sbPlayer, blindInfo.smallBlind);
    const bbPosted = this._commitChips(bbPlayer, blindInfo.bigBlind);
    sbPlayer.lastAction = sbPlayer.allIn ? 'allin' : 'sb';
    bbPlayer.lastAction = bbPlayer.allIn ? 'allin' : 'bb';

    this.currentBet = Math.max(sbPosted, bbPosted);
    this.lastFullRaise = blindInfo.bigBlind;

    this._emitLog(
      `第 ${this.handNumber} 手开始（盲注 ${blindInfo.smallBlind}/${blindInfo.bigBlind}，庄家：${dealer.nickname}）`
    );

    // Determine first actor pre-flop:
    // Heads-Up: SB (dealer) acts first; 3+ players: UTG (left of BB) acts first
    const firstSearchAfter = alive.length === 2 ? bbPlayer.seatIndex : bbPlayer.seatIndex;
    const firstActor = this._findNextActor(firstSearchAfter);

    if (!firstActor || this._shouldRunOutBoardImmediately()) {
      this._runOutToShowdown();
      return;
    }

    this._setTurn(firstActor.fp);
    this._emitState();
  }

  _commitChips(player, requestedAmount) {
    const actual = Math.min(player.chips, Math.max(0, requestedAmount));
    player.chips -= actual;
    player.currentRoundBet += actual;
    player.totalHandBet += actual;
    if (player.chips === 0) {
      player.allIn = true;
    }
    this.db.updatePlayerChips(player.fp, player.chips);
    return actual;
  }

  _getInHandPlayersOrdered() {
    return this.getSeatedOrdered().filter((p) => p.inHand);
  }

  _getHandContributions() {
    const activeContribs = this._getInHandPlayersOrdered().map((p) => ({
      fp: p.fp,
      totalBet: p.totalHandBet,
      folded: p.folded,
    }));
    return [...activeContribs, ...this.kickedHandContributions];
  }

  _findNextActor(afterSeatIndex) {
    const inHand = this._getInHandPlayersOrdered();
    const candidates = inHand.filter(
      (p) => !p.folded && !p.allIn && (!p.hasActed || p.currentRoundBet < this.currentBet)
    );
    if (candidates.length === 0) return null;
    return this._nextPlayerInList(candidates, afterSeatIndex);
  }

  _shouldRunOutBoardImmediately() {
    const nonFolded = this._getInHandPlayersOrdered().filter((p) => !p.folded);
    if (nonFolded.length <= 1) return false;
    const canAct = nonFolded.filter((p) => !p.allIn);
    if (canAct.length === 0) return true;
    if (canAct.length === 1) {
      // Only 1 non-all-in player: if they have already matched the highest bet, no further betting possible
      return canAct[0].currentRoundBet >= this.currentBet;
    }
    return false;
  }

  _setTurn(fp) {
    if (this._turnTimer) {
      clearTimeout(this._turnTimer);
      this._turnTimer = null;
    }
    this.currentTurnFp = fp;

    if (this.config.turnTimeoutSeconds > 0) {
      const ms = this.config.turnTimeoutSeconds * 1000;
      this.turnDeadlineAt = Date.now() + ms;
      this._turnTimer = setTimeout(() => {
        this._turnTimer = null;
        this._handleTurnTimeout(fp);
      }, ms);
    } else {
      this.turnDeadlineAt = null;
    }
  }

  _handleTurnTimeout(fp) {
    if (!this.isHandInProgress() || this.currentTurnFp !== fp) return;
    const p = this.seatedPlayers.get(fp);
    if (!p) return;
    const toCall = Math.max(0, this.currentBet - p.currentRoundBet);
    const autoType = toCall === 0 ? 'check' : 'fold';
    this._emitLog(`${p.nickname} 思考超时，系统自动${autoType === 'check' ? '过牌' : '弃牌'}`);
    this.handleAction(fp, { type: autoType });
  }

  // --- Player Actions ---

  handleAction(fp, payload) {
    if (!this.isHandInProgress()) {
      throw new Error('当前不在下注阶段');
    }
    if (this.currentTurnFp !== fp) {
      throw new Error('尚未轮到你行动');
    }

    const player = this.seatedPlayers.get(fp);
    if (!player || !player.inHand || player.folded || player.allIn) {
      throw new Error('当前无法行动');
    }

    const type = payload && payload.type;
    const toCall = Math.max(0, this.currentBet - player.currentRoundBet);

    if (type === 'fold') {
      player.folded = true;
      player.hasActed = true;
      player.lastAction = 'fold';
      this._emitLog(`${player.nickname} 弃牌`);
    } else if (type === 'check') {
      if (toCall > 0) {
        throw new Error(`当前需跟注 ${toCall}，不能过牌`);
      }
      player.hasActed = true;
      player.lastAction = 'check';
      this._emitLog(`${player.nickname} 过牌`);
    } else if (type === 'call') {
      if (toCall === 0) {
        player.hasActed = true;
        player.lastAction = 'check';
        this._emitLog(`${player.nickname} 过牌`);
      } else {
        const committed = this._commitChips(player, toCall);
        player.hasActed = true;
        player.lastAction = player.allIn ? 'allin' : 'call';
        this._emitLog(
          player.allIn
            ? `${player.nickname} 跟注全下（${committed}）`
            : `${player.nickname} 跟注 ${committed}`
        );
      }
    } else if (type === 'raise' || type === 'bet') {
      const targetBet = Number(payload.amount);
      if (!Number.isInteger(targetBet) || targetBet <= this.currentBet) {
        throw new Error(`加注总额必须为大于当前注额(${this.currentBet})的整数`);
      }
      const needed = targetBet - player.currentRoundBet;
      if (needed > player.chips) {
        throw new Error('筹码不足');
      }

      const blindInfo = this.getCurrentBlindInfo();
      const minRaiseStep = Math.max(this.lastFullRaise, blindInfo.bigBlind);
      const minRaiseTo = this.currentBet === 0 ? blindInfo.bigBlind : this.currentBet + minRaiseStep;

      if (targetBet < minRaiseTo && needed < player.chips) {
        throw new Error(`最小加注至 ${minRaiseTo}`);
      }

      const prevBet = this.currentBet;
      this._commitChips(player, needed);
      const raiseDelta = targetBet - prevBet;

      if (raiseDelta >= minRaiseStep) {
        this.lastFullRaise = raiseDelta;
        this._reopenBettingExcept(player.fp);
      }
      this.currentBet = targetBet;
      player.hasActed = true;
      player.lastAction = player.allIn ? 'allin' : (prevBet === 0 ? 'bet' : 'raise');
      this._emitLog(
        player.allIn
          ? `${player.nickname} 全下至 ${targetBet}`
          : prevBet === 0
            ? `${player.nickname} 下注 ${targetBet}`
            : `${player.nickname} 加注到 ${targetBet}`
      );
    } else if (type === 'allin') {
      if (player.chips <= 0) {
        throw new Error('没有可用筹码');
      }
      const prevBet = this.currentBet;
      const blindInfo = this.getCurrentBlindInfo();
      const minRaiseStep = Math.max(this.lastFullRaise, blindInfo.bigBlind);
      const needed = player.chips;
      const newRoundBet = player.currentRoundBet + needed;

      this._commitChips(player, needed);

      if (newRoundBet > prevBet) {
        const raiseDelta = newRoundBet - prevBet;
        if (raiseDelta >= minRaiseStep) {
          this.lastFullRaise = raiseDelta;
          this._reopenBettingExcept(player.fp);
        }
        this.currentBet = newRoundBet;
      }
      player.hasActed = true;
      player.lastAction = 'allin';
      this._emitLog(`${player.nickname} 全下（${newRoundBet}）`);
    } else {
      throw new Error(`未知操作类型: ${type}`);
    }

    if (this._turnTimer) {
      clearTimeout(this._turnTimer);
      this._turnTimer = null;
    }
    this.currentTurnFp = null;
    this.turnDeadlineAt = null;

    this._advanceAfterAction(player.seatIndex);
  }

  _reopenBettingExcept(actorFp) {
    for (const p of this.seatedPlayers.values()) {
      if (p.inHand && !p.folded && !p.allIn && p.fp !== actorFp) {
        p.hasActed = false;
      }
    }
  }

  _advanceAfterAction(lastActorSeat) {
    const inHand = this._getInHandPlayersOrdered();
    const nonFolded = inHand.filter((p) => !p.folded);

    // Everyone else folded -> immediate settlement
    if (nonFolded.length === 1) {
      this._settleFoldWin(nonFolded[0]);
      return;
    }

    // Check if anyone still needs to act this street
    const nextActor = this._findNextActor(lastActorSeat);
    if (nextActor) {
      this._setTurn(nextActor.fp);
      this._emitState();
      return;
    }

    // Street betting complete
    if (this.phase === 'River' || this._shouldRunOutBoardImmediately()) {
      this._runOutToShowdown();
      return;
    }

    this._advanceStreet();
  }

  _advanceStreet() {
    if (this.phase === 'PreFlop') {
      this.phase = 'Flop';
      this.communityCards.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
    } else if (this.phase === 'Flop') {
      this.phase = 'Turn';
      this.communityCards.push(this.deck.pop());
    } else if (this.phase === 'Turn') {
      this.phase = 'River';
      this.communityCards.push(this.deck.pop());
    }

    const blindInfo = this.getCurrentBlindInfo();
    this.currentBet = 0;
    this.lastFullRaise = blindInfo.bigBlind;

    for (const p of this.seatedPlayers.values()) {
      if (p.inHand) {
        p.currentRoundBet = 0;
        p.hasActed = false;
        if (!p.folded && !p.allIn) {
          p.lastAction = null;
        }
      }
    }

    const firstActor = this._findNextActor(this.dealerSeatIndex);
    if (!firstActor || this._shouldRunOutBoardImmediately()) {
      this._runOutToShowdown();
      return;
    }

    this._setTurn(firstActor.fp);
    this._emitState();
  }

  _runOutToShowdown() {
    while (this.communityCards.length < 5) {
      this.communityCards.push(this.deck.pop());
    }
    this.phase = 'Showdown';
    this.currentTurnFp = null;
    this.turnDeadlineAt = null;

    const inHand = this._getInHandPlayersOrdered();
    const pots = calculatePots(this._getHandContributions());

    const evaluationsByFp = {};
    const playerHands = [];
    for (const p of inHand) {
      if (!p.folded) {
        const ev = evaluateBestHand([...p.holeCards, ...this.communityCards]);
        evaluationsByFp[p.fp] = ev;
        playerHands.push({
          fp: p.fp,
          nickname: p.nickname,
          holeCards: p.holeCards,
          handName: ev.name,
          handNameEn: ev.nameEn,
          bestCards: ev.cards,
        });
      }
    }

    // Clockwise order starting left of dealer button for odd-chip distribution
    const orderedSeats = this.getSeatedOrdered();
    const afterDealer = orderedSeats.filter((p) => p.seatIndex > this.dealerSeatIndex);
    const upToDealer = orderedSeats.filter((p) => p.seatIndex <= this.dealerSeatIndex);
    const clockwiseFromLeftOfDealer = [...afterDealer, ...upToDealer].map((p) => p.fp);

    const { payouts, potResults } = distributePots(pots, evaluationsByFp, clockwiseFromLeftOfDealer);

    const winners = Object.keys(payouts).filter((fp) => payouts[fp] > 0);
    for (const [fp, amount] of Object.entries(payouts)) {
      const p = this.seatedPlayers.get(fp);
      if (p) {
        p.chips += amount;
        this.db.updatePlayerChips(fp, p.chips);
      }
    }

    if (winners.length > 0) {
      this.db.recordHandWon(winners);
    }

    this.lastShowdown = {
      type: 'showdown',
      communityCards: this.communityCards.slice(),
      playerHands,
      potResults: potResults.map((r) => ({
        ...r,
        winnerNicknames: r.winners.map((w) => this.seatedPlayers.get(w)?.nickname || w),
      })),
      payouts,
    };

    const summaryParts = potResults.map((r) => {
      const names = r.winners.map((w) => this.seatedPlayers.get(w)?.nickname || w).join('、');
      return `${r.name}(${r.amount}): ${names}${r.handName ? `(${r.handName})` : ''}`;
    });
    this._emitLog(`摊牌结算 — ${summaryParts.join('；')}`);
    this.emit('showdown', this.lastShowdown);

    this._enterSettlement();
  }

  _settleFoldWin(winner) {
    const totalPot = this._getHandContributions().reduce((sum, c) => sum + c.totalBet, 0);

    winner.chips += totalPot;
    this.db.updatePlayerChips(winner.fp, winner.chips);
    this.db.recordHandWon([winner.fp]);

    this.lastShowdown = {
      type: 'fold_win',
      communityCards: this.communityCards.slice(),
      playerHands: [],
      potResults: [
        {
          name: '底池',
          amount: totalPot,
          winners: [winner.fp],
          winnerNicknames: [winner.nickname],
          share: totalPot,
          handName: null,
        },
      ],
      payouts: { [winner.fp]: totalPot },
    };

    this._emitLog(`其余玩家均弃牌，${winner.nickname} 赢得底池 ${totalPot}`);
    this.emit('showdown', this.lastShowdown);

    this._enterSettlement();
  }

  _enterSettlement() {
    this.phase = 'Settlement';
    this.currentTurnFp = null;
    this.turnDeadlineAt = null;

    // Apply any loan transfers queued during the hand immediately at settlement
    const transferLogs = this.loanManager.applyPendingTransfers();
    for (const msg of transferLogs) {
      this._emitLog(msg);
    }

    // Check for players who busted (chips === 0) during this hand
    const busted = this.getSeatedOrdered().filter(
      (p) => p.inHand && !p.eliminated && p.chips === 0
    );

    if (busted.length > 0) {
      for (const p of busted) {
        p.pendingElimination = true;
      }
      const names = busted.map((p) => p.nickname).join('、');
      this._emitLog(
        `${names} 筹码已归零，进入待淘汰窗口（${Math.round(this.options.rebuyGraceWindowMs / 1000)}秒内可借贷续命）`
      );
      this.rebuyDeadlineAt = Date.now() + this.options.rebuyGraceWindowMs;
      this._rebuyTimer = setTimeout(() => {
        this._rebuyTimer = null;
        this._finalizePendingEliminations();
      }, this.options.rebuyGraceWindowMs);
      this._emitState();
      return;
    }

    this._scheduleNextHandOrEnd();
  }

  /**
   * Called by LoanManager when a player receives chips; revives them if in pendingElimination.
   */
  checkRevivePlayer(fp) {
    const p = this.seatedPlayers.get(fp);
    if (!p || !p.pendingElimination || p.chips <= 0) return;

    p.pendingElimination = false;
    this._emitLog(`${p.nickname} 借贷续命成功，重返牌局（当前筹码 ${p.chips}）`);

    // If no more players are waiting in pendingElimination, proceed to next hand
    const stillPending = [...this.seatedPlayers.values()].some((pl) => pl.pendingElimination);
    if (!stillPending && this.phase === 'Settlement') {
      if (this._rebuyTimer) {
        clearTimeout(this._rebuyTimer);
        this._rebuyTimer = null;
      }
      this.rebuyDeadlineAt = null;
      this._scheduleNextHandOrEnd();
    } else {
      this._emitState();
    }
  }

  /**
   * Busted player chooses to give up rebuying and enter spectator/eliminated state immediately.
   */
  forfeitRebuy(fp) {
    const p = this.seatedPlayers.get(fp);
    if (!p || !p.pendingElimination) {
      throw new Error('当前不在待淘汰窗口');
    }
    this._eliminatePlayer(p);

    const stillPending = [...this.seatedPlayers.values()].some((pl) => pl.pendingElimination);
    if (!stillPending && this.phase === 'Settlement') {
      if (this._rebuyTimer) {
        clearTimeout(this._rebuyTimer);
        this._rebuyTimer = null;
      }
      this.rebuyDeadlineAt = null;
      this._scheduleNextHandOrEnd();
    } else {
      this._emitState();
    }
  }

  _finalizePendingEliminations() {
    this.rebuyDeadlineAt = null;
    const pending = this.getSeatedOrdered().filter((p) => p.pendingElimination);
    for (const p of pending) {
      if (p.chips <= 0) {
        this._eliminatePlayer(p);
      } else {
        p.pendingElimination = false;
      }
    }
    this._scheduleNextHandOrEnd();
  }

  _eliminatePlayer(p) {
    const totalSeated = this.seatedPlayers.size;
    this.eliminationCounter += 1;
    p.pendingElimination = false;
    p.eliminated = true;
    p.finishRank = Math.max(2, totalSeated - this.eliminationCounter + 1);
    this._emitLog(`${p.nickname} 已被淘汰（第 ${p.finishRank} 名），转为观战`);
  }

  _scheduleNextHandOrEnd() {
    const alive = this._getAlivePlayersOrdered();
    if (alive.length <= 1) {
      this._endTournament(alive[0] || null);
      return;
    }

    this._emitState();
    if (this._nextHandTimer) clearTimeout(this._nextHandTimer);
    this._nextHandTimer = setTimeout(() => {
      this._nextHandTimer = null;
      this.startNextHand();
    }, this.options.betweenHandsDelayMs);
  }

  _endTournament(winner) {
    this._clearAllTimers();
    this.phase = 'TournamentEnd';
    this.currentTurnFp = null;
    this.turnDeadlineAt = null;
    this.rebuyDeadlineAt = null;
    this.nextBlindIncreaseAt = null;
    this.kickedHandContributions = [];

    if (winner) {
      winner.finishRank = 1;
      this.tournamentWinnerFp = winner.fp;
    }

    for (const p of this.seatedPlayers.values()) {
      const isWinner = !!(winner && p.fp === winner.fp);
      this.db.recordTournamentFinish(p.fp, p.chips, isWinner);
    }

    if (this.tournamentId !== null) {
      this.db.finishTournament(this.tournamentId, winner ? winner.fp : null, this.handNumber);
    }

    if (winner) {
      this._emitLog(`🏆 锦标赛结束！恭喜 ${winner.nickname} 夺得冠军（终局筹码 ${winner.chips}）`);
    } else {
      this._emitLog('锦标赛结束');
    }

    // Seat waiting spectators so they're ready for the next tournament
    this._seatWaitingSpectators();
    this._ensureHost();
    this._emitState();
  }

  // --- Sanitized State Snapshot (Anti-cheat: PRD Section 8) ---

  getSanitizedState(viewerFp) {
    const blindInfo = this.getCurrentBlindInfo();
    const nextBlindInfo = getBlindLevel(this.config, this.blindLevelIndex + 1);
    const unpaidDebtByFp = this.db.getUnpaidDebtByPlayer();

    const pots = this.isHandInProgress() || this.phase === 'Showdown'
      ? calculatePots(this._getHandContributions())
      : [];
    const totalPot = pots.reduce((sum, pot) => sum + pot.amount, 0);

    const revealShowdownCards =
      (this.phase === 'Showdown' || this.phase === 'Settlement') &&
      this.lastShowdown &&
      this.lastShowdown.type === 'showdown';

    const players = this.getSeatedOrdered().map((p) => {
      const isSelf = p.fp === viewerFp;
      const shouldReveal = isSelf || (revealShowdownCards && p.inHand && !p.folded);

      return {
        fingerprintId: p.fp,
        nickname: p.nickname,
        seatIndex: p.seatIndex,
        chips: p.chips,
        debt: unpaidDebtByFp[p.fp] || 0,
        online: p.online,
        isHost: p.fp === this.hostFingerprint,
        isDealer: this.isTournamentRunning() && p.seatIndex === this.dealerSeatIndex,
        isSB: this.isTournamentRunning() && p.seatIndex === this.sbSeatIndex,
        isBB: this.isTournamentRunning() && p.seatIndex === this.bbSeatIndex,
        eliminated: p.eliminated,
        pendingElimination: p.pendingElimination,
        finishRank: p.finishRank,
        inHand: p.inHand,
        folded: p.folded,
        allIn: p.allIn,
        currentRoundBet: p.currentRoundBet,
        totalHandBet: p.totalHandBet,
        lastAction: p.lastAction,
        isCurrentTurn: p.fp === this.currentTurnFp,
        holeCards: shouldReveal ? p.holeCards : (p.inHand && !p.folded ? [null, null] : []),
      };
    });

    const viewer = this.seatedPlayers.get(viewerFp);
    let myActionInfo = null;
    if (viewer && this.currentTurnFp === viewerFp && this.isHandInProgress()) {
      const toCall = Math.max(0, this.currentBet - viewer.currentRoundBet);
      const minRaiseStep = Math.max(this.lastFullRaise, blindInfo.bigBlind);
      const minRaiseTo = this.currentBet === 0 ? blindInfo.bigBlind : this.currentBet + minRaiseStep;
      const maxRaiseTo = viewer.currentRoundBet + viewer.chips;
      myActionInfo = {
        canCheck: toCall === 0,
        callAmount: Math.min(toCall, viewer.chips),
        toCall,
        canRaise: maxRaiseTo > this.currentBet,
        minRaiseTo: Math.min(minRaiseTo, maxRaiseTo),
        maxRaiseTo,
        totalPot,
      };
    }

    const myHandHint =
      viewer && viewer.inHand && !viewer.folded
        ? getHandHint(viewer.holeCards, this.communityCards)
        : null;

    const pendingIncomingLoans = viewerFp
      ? this.db.getPendingLoansForLender(viewerFp).map((l) => ({
          id: l.id,
          borrowerFp: l.borrower_fp,
          borrowerNickname: l.borrower_nickname || l.borrower_fp,
          principal: l.principal,
          interestRate: l.interest_rate,
          totalDue: l.total_due,
          createdAt: l.created_at,
        }))
      : [];

    const handsUntilNextBlind =
      this.config.blindIncreaseMode === 'hands' && this.isTournamentRunning()
        ? this.config.blindIncreaseInterval - (this.handNumber % this.config.blindIncreaseInterval)
        : null;

    return {
      phase: this.phase,
      tournamentId: this.tournamentId,
      tournamentWinnerFp: this.tournamentWinnerFp,
      handNumber: this.handNumber,
      config: this.config,
      hostFingerprint: this.hostFingerprint,
      blind: {
        level: blindInfo.level,
        smallBlind: blindInfo.smallBlind,
        bigBlind: blindInfo.bigBlind,
        nextSmallBlind: nextBlindInfo.smallBlind,
        nextBigBlind: nextBlindInfo.bigBlind,
        mode: this.config.blindIncreaseMode,
        nextIncreaseAt: this.nextBlindIncreaseAt,
        handsUntilNextBlind,
      },
      communityCards: this.communityCards,
      pots,
      totalPot,
      currentBet: this.currentBet,
      currentTurnFp: this.currentTurnFp,
      turnDeadlineAt: this.turnDeadlineAt,
      rebuyDeadlineAt: this.rebuyDeadlineAt,
      players,
      spectators: [...this.spectators.values()],
      me: viewer
        ? {
            fingerprintId: viewer.fp,
            nickname: viewer.nickname,
            role: 'player',
            seatIndex: viewer.seatIndex,
            chips: viewer.chips,
            debt: unpaidDebtByFp[viewer.fp] || 0,
            isHost: viewer.fp === this.hostFingerprint,
            pendingElimination: viewer.pendingElimination,
            eliminated: viewer.eliminated,
            holeCards: viewer.holeCards,
            handHint: myHandHint,
            actionInfo: myActionInfo,
          }
        : this.spectators.has(viewerFp)
          ? {
              fingerprintId: viewerFp,
              nickname: this.spectators.get(viewerFp).nickname,
              role: 'spectator',
              isHost: false,
            }
          : null,
      pendingIncomingLoans,
      lastShowdown: this.lastShowdown,
      logs: this.logs.slice(-10),
      serverTime: Date.now(),
    };
  }
}

module.exports = TableManager;
