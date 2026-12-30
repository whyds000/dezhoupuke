'use strict';

(function () {
  const PHASE_LABELS = {
    Waiting: '等待开赛',
    PreFlop: '翻牌前',
    Flop: '翻牌',
    Turn: '转牌',
    River: '河牌',
    Showdown: '摊牌',
    Settlement: '结算中',
    TournamentEnd: '比赛结束',
  };

  const ACTION_LABELS = {
    sb: '小盲',
    bb: '大盲',
    check: '过牌',
    call: '跟注',
    bet: '下注',
    raise: '加注',
    fold: '弃牌',
    allin: 'All-in',
  };

  const LOAN_STATUS_LABELS = {
    pending: '待审批',
    active: '未还清',
    repaid: '已结清',
    rejected: '已拒绝',
  };

  let ws = null;
  let fingerprintId = null;
  let state = null;
  let statsCache = null;
  let serverTimeOffset = 0; // serverTime - Date.now()
  let reconnectTimer = null;
  let toastTimer = null;
  let pendingNicknameSubmit = false;

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString('en-US');
  }

  function showToast(message, isError = false) {
    const el = $('toast');
    el.textContent = message;
    el.classList.toggle('error', isError);
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 3200);
  }

  function sendWs(event, data = {}) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showToast('与服务器断开连接，正在重连...', true);
      return;
    }
    ws.send(JSON.stringify({ event, data }));
  }

  function nowServer() {
    return Date.now() + serverTimeOffset;
  }

  function formatSecondsLeft(deadlineMs) {
    if (!deadlineMs) return 0;
    return Math.max(0, Math.ceil((deadlineMs - nowServer()) / 1000));
  }

  function getTurnProgressPct() {
    if (!state || !state.turnDeadlineAt || !state.config || !state.config.turnTimeoutSeconds) {
      return 100;
    }
    const totalMs = state.config.turnTimeoutSeconds * 1000;
    const leftMs = Math.max(0, state.turnDeadlineAt - nowServer());
    return Math.min(100, Math.max(0, (leftMs / totalMs) * 100));
  }

  function formatMmSs(totalSec) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatTimeShort(ts) {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
      d.getSeconds()
    ).padStart(2, '0')}`;
  }

  // --- Card Rendering ---

  function renderCardHtml(card, sizeClass = 'card-md') {
    if (card === undefined) {
      return `<div class="card empty ${sizeClass}" aria-hidden="true"></div>`;
    }
    if (card === null) {
      return `<div class="card back ${sizeClass}" aria-label="盖牌"></div>`;
    }
    const isRed = card.suit === 'h' || card.suit === 'd';
    const suitSymbol = { s: '♠', h: '♥', c: '♣', d: '♦' }[card.suit] || '';
    const rankStr = card.label ? card.label.slice(0, -1) : String(card.rank);
    const colorClass = isRed ? 'red' : 'black';

    if (sizeClass === 'card-sm') {
      return `<div class="card ${colorClass} card-sm">
        <span class="card-rank">${escapeHtml(rankStr)}</span>
        <span class="card-suit-sm">${suitSymbol}</span>
      </div>`;
    }

    return `<div class="card ${colorClass} ${sizeClass}">
      <div class="card-corner">
        <span class="card-rank">${escapeHtml(rankStr)}</span>
        <span class="card-suit-sm">${suitSymbol}</span>
      </div>
      <span class="card-center" aria-hidden="true">${suitSymbol}</span>
    </div>`;
  }

  // --- WebSocket Connection ---

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}`);

    ws.addEventListener('open', () => {
      $('conn-dot').className = 'conn-dot online';
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (fingerprintId) {
        sendWs('player:auth', { fingerprintId });
      }
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleServerMessage(msg.event, msg.data);
    });

    ws.addEventListener('close', () => {
      $('conn-dot').className = 'conn-dot offline';
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, 2000);
      }
    });
  }

  function handleServerMessage(event, data) {
    switch (event) {
      case 'table:state': {
        state = data;
        if (typeof data.serverTime === 'number') {
          serverTimeOffset = data.serverTime - Date.now();
        }
        $('entry-overlay').classList.add('hidden');
        $('entry-error').classList.add('hidden');
        pendingNicknameSubmit = false;
        renderAll();
        break;
      }

      case 'game:log': {
        if (state && Array.isArray(state.logs)) {
          state.logs.push(data);
          if (state.logs.length > 20) state.logs.shift();
          renderLogs();
        }
        break;
      }

      case 'game:showdown': {
        if (state) {
          state.lastShowdown = data;
          renderShowdownBanner();
        }
        break;
      }

      case 'loan:incoming': {
        showToast(
          `${data.borrowerNickname} 向你请求借入 ${fmtNum(data.principal)} 筹码（应还 ${fmtNum(data.totalDue)}）`
        );
        break;
      }

      case 'stats:data': {
        statsCache = data;
        renderStatsModal();
        renderMyLoansTab();
        break;
      }

      case 'error': {
        if (data.code === 'NICKNAME_REQUIRED') {
          $('entry-overlay').classList.remove('hidden');
          if (pendingNicknameSubmit) {
            $('entry-error').textContent = data.message;
            $('entry-error').classList.remove('hidden');
            pendingNicknameSubmit = false;
          }
          $('entry-nickname').focus();
        } else {
          showToast(data.message || '操作失败', true);
        }
        break;
      }
    }
  }

  // --- Rendering ---

  function renderAll() {
    if (!state) return;
    renderTopbar();
    renderIncomingLoans();
    renderSeats();
    renderBoard();
    renderShowdownBanner();
    renderLogs();
    renderMyPanel();
    updateLoanFormOptions();
  }

  function renderTopbar() {
    const phaseBadge = $('phase-badge');
    phaseBadge.textContent = PHASE_LABELS[state.phase] || state.phase;
    phaseBadge.className =
      'badge ' +
      (state.phase === 'Waiting'
        ? 'badge-neutral'
        : state.phase === 'TournamentEnd'
          ? 'badge-success'
          : 'badge-accent');

    const b = state.blind;
    $('blind-info').textContent = `Lv.${b.level} · ${fmtNum(b.smallBlind)} / ${fmtNum(b.bigBlind)}`;
    $('hand-counter').textContent = `第 ${state.handNumber} 手`;
    renderBlindCountdown();

    const me = state.me;
    const isHost = !!(me && me.isHost);
    const isIdle = state.phase === 'Waiting' || state.phase === 'TournamentEnd';

    const hasLoanAlert =
      (state.pendingIncomingLoans && state.pendingIncomingLoans.length > 0) ||
      (me && me.debt > 0);
    $('loan-dot').classList.toggle('hidden', !hasLoanAlert);

    $('btn-nickname').classList.toggle('hidden', !(me && isIdle));
    $('btn-settings').classList.toggle('hidden', !(isHost && isIdle));
    $('btn-start').classList.toggle('hidden', !(isHost && isIdle));
    $('btn-leave').classList.toggle('hidden', !(me && (isIdle || me.role === 'spectator' || me.eliminated)));

    if (isHost && isIdle) {
      const onlineCount = state.players.filter((p) => p.online).length;
      const startBtn = $('btn-start');
      startBtn.textContent = state.phase === 'TournamentEnd' ? '开启新一届' : '开始比赛';
      startBtn.disabled = onlineCount < 2;
      startBtn.title = onlineCount < 2 ? '至少需要 2 名在线玩家才能开始' : '';
    }
  }

  function renderBlindCountdown() {
    if (!state) return;
    const el = $('blind-countdown');
    const b = state.blind;
    if (state.phase === 'Waiting' || state.phase === 'TournamentEnd') {
      el.textContent =
        b.mode === 'time'
          ? `每 ${state.config.blindIncreaseInterval} 分钟涨盲`
          : `每 ${state.config.blindIncreaseInterval} 手涨盲`;
      return;
    }
    if (b.mode === 'time' && b.nextIncreaseAt) {
      const sec = formatSecondsLeft(b.nextIncreaseAt);
      el.textContent = `涨盲 ${formatMmSs(sec)}`;
    } else if (b.mode === 'hands' && b.handsUntilNextBlind !== null) {
      el.textContent = `${b.handsUntilNextBlind} 手后涨盲`;
    } else {
      el.textContent = '';
    }
  }

  function renderIncomingLoans() {
    const bar = $('incoming-loans-bar');
    const list = state.pendingIncomingLoans || [];
    if (list.length === 0) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = list
      .map((l) => {
        const ratePct = Math.round(l.interestRate * 10000) / 100;
        return `<div class="incoming-item">
          <div>
            <strong>${escapeHtml(l.borrowerNickname)}</strong>
            向你请求借入 <strong class="text-gold">${fmtNum(l.principal)}</strong> 筹码
            （利率 ${ratePct}%，应还 <strong class="text-gold">${fmtNum(l.totalDue)}</strong>）
          </div>
          <div class="incoming-actions">
            <button class="btn btn-gold btn-sm" data-respond-loan="${l.id}" data-accept="true">同意借出</button>
            <button class="btn btn-ghost btn-sm" data-respond-loan="${l.id}" data-accept="false">拒绝</button>
          </div>
        </div>`;
      })
      .join('');
  }

  function renderSeats() {
    const grid = $('seats-grid');
    const meFp = state.me ? state.me.fingerprintId : null;
    const isHost = !!(state.me && state.me.isHost);

    if (state.players.length === 0) {
      grid.innerHTML = `<div class="seat-card"><span class="status-muted">等待玩家入座...</span></div>`;
    } else {
      grid.innerHTML = state.players
        .map((p) => {
          const isSelf = p.fingerprintId === meFp;
          const classes = ['seat-card'];
          if (p.isCurrentTurn) classes.push('is-turn');
          if (isSelf) classes.push('is-self');
          if (p.folded) classes.push('is-folded');
          if (p.eliminated) classes.push('is-eliminated');
          if (!p.online) classes.push('is-offline');

          const tags = [];
          if (p.isHost) tags.push('<span class="badge badge-primary">房主</span>');
          if (p.isDealer) tags.push('<span class="puck puck-dealer" title="庄家">D</span>');
          if (p.isSB) tags.push('<span class="puck puck-sb" title="小盲">SB</span>');
          if (p.isBB) tags.push('<span class="puck puck-bb" title="大盲">BB</span>');
          if (p.pendingElimination) tags.push('<span class="badge badge-danger">待淘汰</span>');
          if (p.eliminated) {
            tags.push(
              `<span class="badge badge-neutral">淘汰${p.finishRank ? ` #${p.finishRank}` : ''}</span>`
            );
          }
          if (!p.online) tags.push('<span class="badge badge-danger">离线</span>');
          if (state.phase === 'TournamentEnd' && state.tournamentWinnerFp === p.fingerprintId) {
            tags.push('<span class="badge badge-success">冠军</span>');
          }

          let statusText = '';
          if (p.isCurrentTurn) {
            const left = state.turnDeadlineAt ? ` ${formatSecondsLeft(state.turnDeadlineAt)}s` : '';
            statusText = `<span class="badge badge-accent" data-turn-timer="${escapeHtml(
              p.fingerprintId
            )}">思考中${left}</span>`;
          } else if (p.lastAction) {
            const actClass =
              p.lastAction === 'allin'
                ? 'badge badge-warn'
                : p.lastAction === 'fold'
                  ? 'status-muted'
                  : '';
            const actText = ACTION_LABELS[p.lastAction] || escapeHtml(p.lastAction);
            statusText = actClass ? `<span class="${actClass}">${actText}</span>` : `<span>${actText}</span>`;
          }

          const kickBtn =
            isHost && !p.online && !isSelf
              ? `<button class="btn btn-danger btn-sm" data-kick-fp="${escapeHtml(
                  p.fingerprintId
                )}">踢出</button>`
              : '';

          const cardsHtml =
            p.holeCards && p.holeCards.length > 0
              ? `<div class="seat-cards">${p.holeCards
                  .map((c) => renderCardHtml(c, 'card-sm'))
                  .join('')}</div>`
              : '';

          const turnBarHtml =
            p.isCurrentTurn && state.turnDeadlineAt
              ? `<div class="seat-turn-bar"><div class="seat-turn-bar-fill" data-turn-bar="${escapeHtml(
                  p.fingerprintId
                )}" style="width:${getTurnProgressPct().toFixed(1)}%"></div></div>`
              : '';

          return `<div class="${classes.join(' ')}">
            ${turnBarHtml}
            <div class="seat-header">
              <span class="seat-name" title="${escapeHtml(p.nickname)}">${escapeHtml(p.nickname)}${
            isSelf ? ' <span class="seat-self-tag">· 我</span>' : ''
          }</span>
              ${kickBtn}
            </div>
            <div class="seat-tags">${tags.join('')}</div>
            <div class="seat-stats">
              <span class="seat-chips"><span class="chip-dot" aria-hidden="true"></span>${fmtNum(p.chips)}</span>
              ${p.debt > 0 ? `<span class="seat-debt">欠 ${fmtNum(p.debt)}</span>` : ''}
            </div>
            <div class="seat-meta">
              <span>${statusText}</span>
              ${p.currentRoundBet > 0 ? `<span class="seat-bet">本轮 ${fmtNum(p.currentRoundBet)}</span>` : ''}
            </div>
            ${cardsHtml}
          </div>`;
        })
        .join('');
    }

    const specBar = $('spectators-bar');
    const specs = (state.spectators || []).filter((s) => s.online);
    if (specs.length > 0) {
      specBar.classList.remove('hidden');
      specBar.textContent = `观战席（下届比赛自动入座）：${specs.map((s) => s.nickname).join('、')}`;
    } else {
      specBar.classList.add('hidden');
    }
  }

  function renderBoard() {
    $('total-pot').textContent = `底池 ${fmtNum(state.totalPot || 0)}`;
    const sidePotsEl = $('side-pots');
    if (state.pots && state.pots.length > 1) {
      sidePotsEl.innerHTML = state.pots
        .map(
          (pot) =>
            `<span class="badge badge-warn">${escapeHtml(pot.name)} ${fmtNum(pot.amount)}</span>`
        )
        .join('');
    } else {
      sidePotsEl.innerHTML = '';
    }

    const cardsEl = $('community-cards');
    const slots = [];
    for (let i = 0; i < 5; i++) {
      const card = state.communityCards ? state.communityCards[i] : undefined;
      slots.push(renderCardHtml(card, 'card-md'));
    }
    cardsEl.innerHTML = slots.join('');
  }

  function renderShowdownBanner() {
    const el = $('showdown-banner');
    const sd = state.lastShowdown;
    if (
      !sd ||
      (state.phase !== 'Showdown' && state.phase !== 'Settlement' && state.phase !== 'TournamentEnd')
    ) {
      el.classList.add('hidden');
      return;
    }
    const parts = (sd.potResults || []).map((r) => {
      const names = (r.winnerNicknames || r.winners || []).join('、');
      return `${r.name} ${fmtNum(r.amount)} → ${names}${r.handName ? `（${r.handName}）` : ''}`;
    });
    el.textContent = parts.join(' ｜ ');
    el.classList.remove('hidden');
  }

  function renderLogs() {
    const el = $('event-logs');
    const logs = (state.logs || []).slice(-3);
    if (logs.length === 0) {
      el.innerHTML = '<div class="event-log-item"><span>等待牌局开始...</span></div>';
      return;
    }
    el.innerHTML = logs
      .map(
        (l) => `<div class="event-log-item">
          <span class="event-log-time">${formatTimeShort(l.timestamp)}</span>
          <span>${escapeHtml(l.message)}</span>
        </div>`
      )
      .join('');
  }

  function renderMyPanel() {
    const panel = $('my-panel');
    const me = state.me;
    const cardsEl = $('my-cards');
    const nameEl = $('my-name');
    const hintEl = $('my-hand-hint');
    const chipsEl = $('my-chips');
    const debtEl = $('my-debt');
    const actionArea = $('action-area');

    panel.classList.toggle('my-turn', !!(me && me.actionInfo));

    if (!me) {
      cardsEl.innerHTML = '';
      nameEl.textContent = '未入座';
      hintEl.classList.add('hidden');
      chipsEl.textContent = '筹码 0';
      debtEl.classList.add('hidden');
      actionArea.innerHTML = '<span class="action-status-text">请先输入昵称入座</span>';
      return;
    }

    nameEl.textContent = me.nickname + (me.role === 'spectator' ? '（观战）' : '');

    if (me.role === 'spectator') {
      cardsEl.innerHTML = '';
      hintEl.classList.add('hidden');
      chipsEl.textContent = '观战模式';
      debtEl.classList.add('hidden');
      actionArea.innerHTML = '<span class="action-status-text">本场结束后将自动入座参与下一届比赛</span>';
      return;
    }

    chipsEl.innerHTML = `<span class="chip-dot" aria-hidden="true"></span>${fmtNum(me.chips)}`;
    if (me.debt > 0) {
      debtEl.textContent = `欠款 ${fmtNum(me.debt)}`;
      debtEl.classList.remove('hidden');
    } else {
      debtEl.classList.add('hidden');
    }

    if (me.holeCards && me.holeCards.length === 2) {
      cardsEl.innerHTML = me.holeCards.map((c) => renderCardHtml(c, 'card-lg')).join('');
    } else {
      cardsEl.innerHTML = renderCardHtml(undefined, 'card-lg') + renderCardHtml(undefined, 'card-lg');
    }

    if (me.handHint) {
      hintEl.textContent = me.handHint;
      hintEl.classList.remove('hidden');
    } else {
      hintEl.classList.add('hidden');
    }

    // Pending elimination grace window
    if (me.pendingElimination) {
      const left = state.rebuyDeadlineAt ? formatSecondsLeft(state.rebuyDeadlineAt) : 0;
      actionArea.innerHTML = `<div class="rebuy-bar">
        <span>筹码已归零（剩余 <span id="rebuy-sec">${left}</span>s），可借贷续命</span>
        <button class="btn btn-gold btn-sm" id="btn-goto-loan">前往借贷续命</button>
        <button class="btn btn-ghost btn-sm" id="btn-forfeit-rebuy">放弃并观战</button>
      </div>`;
      $('btn-goto-loan').addEventListener('click', () => openLoanModal('loan-system'));
      $('btn-forfeit-rebuy').addEventListener('click', () => sendWs('game:forfeit_rebuy'));
      return;
    }

    // My turn to act
    if (me.actionInfo) {
      const ai = me.actionInfo;
      const callLabel = ai.canCheck ? '过牌' : `跟注 ${fmtNum(ai.callAmount)}`;
      const callType = ai.canCheck ? 'check' : 'call';
      const defaultRaise = ai.minRaiseTo;

      const halfPot = Math.min(
        ai.maxRaiseTo,
        Math.max(ai.minRaiseTo, Math.round(state.currentBet + Math.max(ai.totalPot / 2, state.blind.bigBlind)))
      );
      const fullPot = Math.min(
        ai.maxRaiseTo,
        Math.max(ai.minRaiseTo, Math.round(state.currentBet + Math.max(ai.totalPot, state.blind.bigBlind)))
      );

      actionArea.innerHTML = `
        <div class="action-row">
          <button class="btn btn-danger" id="act-fold" title="快捷键 F">弃牌</button>
          <button class="btn btn-primary" id="act-check-call" title="快捷键 C">${callLabel}</button>
          <button class="btn btn-accent" id="act-allin">All-in (${fmtNum(ai.maxRaiseTo)})</button>
        </div>
        ${
          ai.canRaise
            ? `<div class="raise-controls">
                <button class="btn btn-chip" id="act-min-raise">最小</button>
                <button class="btn btn-chip" id="act-half-pot">1/2池</button>
                <button class="btn btn-chip" id="act-full-pot">底池</button>
                <input type="range" class="raise-slider" id="raise-slider"
                  min="${ai.minRaiseTo}" max="${ai.maxRaiseTo}" value="${defaultRaise}" />
                <input type="number" class="raise-input" id="raise-input"
                  min="${ai.minRaiseTo}" max="${ai.maxRaiseTo}" value="${defaultRaise}" />
                <button class="btn btn-gold" id="act-raise">${state.currentBet === 0 ? '下注' : '加注'}</button>
              </div>`
            : ''
        }
      `;

      $('act-fold').addEventListener('click', () => sendWs('game:action', { type: 'fold' }));
      $('act-check-call').addEventListener('click', () => sendWs('game:action', { type: callType }));
      $('act-allin').addEventListener('click', () => sendWs('game:action', { type: 'allin' }));

      if (ai.canRaise) {
        const slider = $('raise-slider');
        const input = $('raise-input');
        const syncRaise = (v) => {
          slider.value = String(v);
          input.value = String(v);
        };
        slider.addEventListener('input', () => {
          input.value = slider.value;
        });
        input.addEventListener('input', () => {
          const v = Math.min(ai.maxRaiseTo, Math.max(ai.minRaiseTo, Number(input.value) || ai.minRaiseTo));
          slider.value = String(v);
        });
        $('act-min-raise').addEventListener('click', () => syncRaise(ai.minRaiseTo));
        $('act-half-pot').addEventListener('click', () => syncRaise(halfPot));
        $('act-full-pot').addEventListener('click', () => syncRaise(fullPot));
        $('act-raise').addEventListener('click', () => {
          const amt = Math.round(Number(input.value));
          sendWs('game:action', { type: 'raise', amount: amt });
        });
      }
      return;
    }

    // Idle / waiting messages
    if (me.eliminated) {
      actionArea.innerHTML = '<span class="action-status-text">你已被淘汰，当前处于观战模式</span>';
    } else if (state.phase === 'Waiting') {
      actionArea.innerHTML = `<span class="action-status-text">${
        me.isHost ? '你是房主，可调整牌桌设置并点击右上角「开始比赛」' : '等待房主开始比赛...'
      }</span>`;
    } else if (state.phase === 'TournamentEnd') {
      const winner = state.players.find((p) => p.fingerprintId === state.tournamentWinnerFp);
      actionArea.innerHTML = `<span class="action-status-text">本场锦标赛已结束${
        winner ? `（冠军：${escapeHtml(winner.nickname)}）` : ''
      }，等待房主开启新一届</span>`;
    } else if (state.currentTurnFp) {
      const actor = state.players.find((p) => p.fingerprintId === state.currentTurnFp);
      actionArea.innerHTML = `<span class="action-status-text">等待 <strong>${escapeHtml(
        actor ? actor.nickname : '其他玩家'
      )}</strong> 行动...</span>`;
    } else {
      actionArea.innerHTML = '<span class="action-status-text">牌局结算中...</span>';
    }
  }

  // --- Modals ---

  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  function hasOpenModal() {
    return !!document.querySelector('.overlay:not(.hidden)');
  }

  function openSettingsModal() {
    if (!state) return;
    const form = $('settings-form');
    const c = state.config;
    form.maxPlayers.value = c.maxPlayers;
    form.startingChips.value = c.startingChips;
    form.turnTimeoutSeconds.value = String(c.turnTimeoutSeconds);
    form.blindScheduleType.value = c.blindScheduleType;
    form.initialSmallBlind.value = c.initialSmallBlind;
    form.initialBigBlind.value = c.initialBigBlind;
    form.blindIncreaseMode.value = c.blindIncreaseMode;
    form.blindIncreaseInterval.value = c.blindIncreaseInterval;
    updateBlindIntervalLabel();
    openModal('modal-settings');
  }

  function updateBlindIntervalLabel() {
    const mode = $('cfg-blind-mode').value;
    const input = $('cfg-blind-interval');
    if (mode === 'time') {
      $('cfg-interval-label').textContent = '涨盲间隔（3~15 分钟）';
      input.min = '3';
      input.max = '15';
      if (Number(input.value) < 3 || Number(input.value) > 15) input.value = '5';
    } else {
      $('cfg-interval-label').textContent = '涨盲间隔（5~20 手）';
      input.min = '5';
      input.max = '20';
      if (Number(input.value) < 5 || Number(input.value) > 20) input.value = '10';
    }
  }

  function openLoanModal(defaultTab = 'loan-system') {
    updateLoanFormOptions();
    switchTab('modal-loan', defaultTab);
    sendWs('stats:fetch');
    openModal('modal-loan');
  }

  function updateLoanFormOptions() {
    if (!state) return;
    const select = $('p2p-lender-select');
    const meFp = state.me ? state.me.fingerprintId : null;
    const others = state.players.filter((p) => p.fingerprintId !== meFp && !p.eliminated);
    const prevVal = select.value;
    if (others.length === 0) {
      select.innerHTML = '<option value="">暂无可借款玩家</option>';
    } else {
      select.innerHTML = others
        .map(
          (p) =>
            `<option value="${escapeHtml(p.fingerprintId)}">${escapeHtml(p.nickname)}（筹码 ${fmtNum(
              p.chips
            )}）</option>`
        )
        .join('');
      if (others.some((p) => p.fingerprintId === prevVal)) {
        select.value = prevVal;
      }
    }
  }

  function renderMyLoansTab() {
    const container = $('my-loans-list');
    if (!statsCache || !state || !state.me) {
      container.innerHTML = '<div class="helper-text">加载中...</div>';
      return;
    }
    const meFp = state.me.fingerprintId;
    const myActive = (statsCache.loans || []).filter(
      (l) => l.borrowerFp === meFp && l.status === 'active'
    );
    if (myActive.length === 0) {
      container.innerHTML = '<div class="helper-text">当前没有未还清的欠款</div>';
      return;
    }
    container.innerHTML = myActive
      .map((l) => {
        const ratePct = Math.round(l.interestRate * 10000) / 100;
        return `<div class="loan-item">
          <div class="loan-item-info">
            <div><strong>欠 ${escapeHtml(l.lenderNickname)}</strong> · 本金 ${fmtNum(
          l.principal
        )}（利率 ${ratePct}%）</div>
            <div class="status-muted">应还 ${fmtNum(l.totalDue)} ｜ 已还 ${fmtNum(
          l.repaidAmount
        )} ｜ <strong class="text-gold">剩余 ${fmtNum(l.remainingDue)}</strong></div>
          </div>
          <div class="loan-item-actions">
            <input type="number" min="1" max="${l.remainingDue}" value="${l.remainingDue}" id="repay-amt-${l.id}" />
            <button class="btn btn-gold btn-sm" data-repay-loan="${l.id}">还款</button>
          </div>
        </div>`;
      })
      .join('');
  }

  function renderStatsModal() {
    if (!statsCache) return;
    const boardBody = $('stats-leaderboard-body');
    const lb = statsCache.leaderboard || [];
    if (lb.length === 0) {
      boardBody.innerHTML = '<tr><td colspan="8" class="status-muted">暂无战绩数据</td></tr>';
    } else {
      boardBody.innerHTML = lb
        .map((r) => {
          const winPct = `${(r.winRate * 100).toFixed(1)}%`;
          const profitClass = r.netProfit > 0 ? 'profit-pos' : r.netProfit < 0 ? 'profit-neg' : '';
          const profitSign = r.netProfit > 0 ? `+${fmtNum(r.netProfit)}` : fmtNum(r.netProfit);
          const p2pSign = r.playerNetLoan > 0 ? `+${fmtNum(r.playerNetLoan)}` : fmtNum(r.playerNetLoan);
          return `<tr>
            <td><strong>${escapeHtml(r.nickname)}</strong></td>
            <td>${r.tournamentsPlayed} / ${r.tournamentsWon}</td>
            <td>${r.handsPlayed} (${winPct})</td>
            <td>${fmtNum(r.totalBuyIn)}</td>
            <td>${fmtNum(r.totalCashOut)}</td>
            <td>${fmtNum(r.systemLoanPrincipal)} (${fmtNum(r.systemLoanInterest)})</td>
            <td>${p2pSign}</td>
            <td class="${profitClass}">${profitSign}</td>
          </tr>`;
        })
        .join('');
    }

    const ledgerBody = $('stats-ledger-body');
    const loans = statsCache.loans || [];
    if (loans.length === 0) {
      ledgerBody.innerHTML = '<tr><td colspan="8" class="status-muted">暂无借贷记录</td></tr>';
    } else {
      ledgerBody.innerHTML = loans
        .map((l) => {
          const ratePct = `${Math.round(l.interestRate * 10000) / 100}%`;
          const statusClass =
            l.status === 'repaid'
              ? 'badge-success'
              : l.status === 'active'
                ? 'badge-warn'
                : l.status === 'pending'
                  ? 'badge-accent'
                  : 'badge-neutral';
          return `<tr>
            <td>#${l.id}</td>
            <td>${escapeHtml(l.borrowerNickname)}</td>
            <td>${escapeHtml(l.lenderNickname)}</td>
            <td>${fmtNum(l.principal)}</td>
            <td>${ratePct}</td>
            <td>${fmtNum(l.totalDue)}</td>
            <td>${fmtNum(l.repaidAmount)}</td>
            <td><span class="badge ${statusClass}">${LOAN_STATUS_LABELS[l.status] || l.status}</span></td>
          </tr>`;
        })
        .join('');
    }
  }

  function switchTab(modalId, tabName) {
    const modal = $(modalId);
    modal.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    modal.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
    });
  }

  // --- Event Listeners ---

  function bindEvents() {
    $('entry-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const nick = $('entry-nickname').value.trim();
      if (!nick) return;
      pendingNicknameSubmit = true;
      sendWs('player:auth', { fingerprintId, nickname: nick });
    });

    $('btn-stats').addEventListener('click', () => {
      sendWs('stats:fetch');
      openModal('modal-stats');
    });
    $('btn-loan').addEventListener('click', () => openLoanModal('loan-system'));
    $('btn-settings').addEventListener('click', openSettingsModal);
    $('btn-start').addEventListener('click', () => sendWs('game:start'));
    $('btn-leave').addEventListener('click', () => {
      if (confirm('确定要离开当前座位吗？')) {
        sendWs('player:leave');
      }
    });
    $('btn-nickname').addEventListener('click', () => {
      const current = state && state.me ? state.me.nickname : '';
      const next = prompt('请输入新昵称（1~20字）：', current);
      if (next && next.trim() && next.trim() !== current) {
        sendWs('player:update_nickname', { nickname: next.trim() });
      }
    });

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll('.overlay').forEach((ov) => {
      if (ov.id === 'entry-overlay') return;
      ov.addEventListener('click', (e) => {
        if (e.target === ov) ov.classList.add('hidden');
      });
    });

    document.querySelectorAll('.modal-card .tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const modal = btn.closest('.overlay');
        switchTab(modal.id, btn.dataset.tab);
      });
    });

    $('cfg-blind-mode').addEventListener('change', updateBlindIntervalLabel);
    $('settings-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const config = {
        maxPlayers: Number(fd.get('maxPlayers')),
        startingChips: Number(fd.get('startingChips')),
        turnTimeoutSeconds: Number(fd.get('turnTimeoutSeconds')),
        blindScheduleType: fd.get('blindScheduleType'),
        initialSmallBlind: Number(fd.get('initialSmallBlind')),
        initialBigBlind: Number(fd.get('initialBigBlind')),
        blindIncreaseMode: fd.get('blindIncreaseMode'),
        blindIncreaseInterval: Number(fd.get('blindIncreaseInterval')),
      };
      sendWs('table:update_config', { config });
      closeModal('modal-settings');
    });

    // System loan presets, preview & submit
    function updateSysLoanPreview() {
      const amt = Math.max(0, Math.floor(Number($('sys-loan-amount').value) || 0));
      $('sys-loan-preview').textContent = fmtNum(Math.ceil(amt * 1.1));
    }
    $('sys-loan-amount').addEventListener('input', updateSysLoanPreview);
    document.querySelectorAll('[data-sys-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('sys-loan-amount').value = btn.dataset.sysPreset;
        updateSysLoanPreview();
      });
    });
    $('form-system-loan').addEventListener('submit', (e) => {
      e.preventDefault();
      const amount = Math.floor(Number($('sys-loan-amount').value));
      sendWs('loan:request_system', { amount });
      closeModal('modal-loan');
    });

    // P2P loan preview & submit
    function updateP2pPreview() {
      const amt = Math.max(0, Math.floor(Number($('p2p-loan-amount').value) || 0));
      const ratePct = Math.min(10, Math.max(0, Number($('p2p-loan-rate').value) || 0));
      $('p2p-loan-preview').textContent = fmtNum(Math.ceil(amt * (1 + ratePct / 100)));
    }
    $('p2p-loan-amount').addEventListener('input', updateP2pPreview);
    $('p2p-loan-rate').addEventListener('input', updateP2pPreview);
    $('form-p2p-loan').addEventListener('submit', (e) => {
      e.preventDefault();
      const lenderFp = $('p2p-lender-select').value;
      const amount = Math.floor(Number($('p2p-loan-amount').value));
      const ratePct = Number($('p2p-loan-rate').value) || 0;
      sendWs('loan:request_player', {
        lenderFp,
        amount,
        interestRate: ratePct / 100,
      });
      closeModal('modal-loan');
    });

    // Delegated clicks: incoming P2P loan respond, kick offline player, repay loan
    $('incoming-loans-bar').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-respond-loan]');
      if (!btn) return;
      sendWs('loan:respond_player', {
        loanId: Number(btn.dataset.respondLoan),
        accept: btn.dataset.accept === 'true',
      });
    });

    $('seats-grid').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-kick-fp]');
      if (!btn) return;
      sendWs('table:kick', { targetFp: btn.dataset.kickFp });
    });

    $('my-loans-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-repay-loan]');
      if (!btn) return;
      const loanId = Number(btn.dataset.repayLoan);
      const input = $(`repay-amt-${loanId}`);
      const amount = Math.floor(Number(input ? input.value : 0));
      sendWs('loan:repay', { loanId, amount });
      setTimeout(() => sendWs('stats:fetch'), 150);
    });

    // Keyboard ergonomics: Esc closes modal; F / C quick action when it's my turn
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.overlay:not(.hidden)').forEach((ov) => {
          if (ov.id !== 'entry-overlay') ov.classList.add('hidden');
        });
        return;
      }

      if (hasOpenModal()) return;
      const tag = document.activeElement ? document.activeElement.tagName : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (!state || !state.me || !state.me.actionInfo) return;

      const key = e.key.toLowerCase();
      if (key === 'f') {
        sendWs('game:action', { type: 'fold' });
      } else if (key === 'c') {
        sendWs('game:action', { type: state.me.actionInfo.canCheck ? 'check' : 'call' });
      }
    });
  }

  // Smooth timer tick for countdowns & progress bar
  function startTickLoop() {
    setInterval(() => {
      if (!state) return;
      renderBlindCountdown();

      if (state.currentTurnFp && state.turnDeadlineAt) {
        const escaped = CSS.escape(state.currentTurnFp);
        const badge = document.querySelector(`[data-turn-timer="${escaped}"]`);
        if (badge) {
          badge.textContent = `思考中 ${formatSecondsLeft(state.turnDeadlineAt)}s`;
        }
        const bar = document.querySelector(`[data-turn-bar="${escaped}"]`);
        if (bar) {
          bar.style.width = `${getTurnProgressPct().toFixed(1)}%`;
        }
      }

      if (state.rebuyDeadlineAt) {
        const secEl = $('rebuy-sec');
        if (secEl) {
          secEl.textContent = String(formatSecondsLeft(state.rebuyDeadlineAt));
        }
      }
    }, 250);
  }

  async function init() {
    bindEvents();
    startTickLoop();
    fingerprintId = await window.getBrowserFingerprint();
    connect();
  }

  init();
})();
