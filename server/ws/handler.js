'use strict';

const WebSocket = require('ws');

/**
 * Attach WebSocket message routing and broadcasting to a WebSocketServer + TableManager.
 *
 * Message envelope: { event: string, data?: object }
 */
function attachWsHandler(wss, table) {
  /** @type {Map<string, WebSocket>} fp -> active ws */
  const socketsByFp = new Map();
  /** @type {WeakMap<WebSocket, string>} ws -> fp */
  const fpBySocket = new WeakMap();

  function sendJson(ws, event, data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ event, data }));
    }
  }

  function sendToFp(fp, event, data) {
    const ws = socketsByFp.get(fp);
    if (ws) sendJson(ws, event, data);
  }

  function broadcastEvent(event, data) {
    for (const ws of wss.clients) {
      sendJson(ws, event, data);
    }
  }

  function broadcastSanitizedState() {
    for (const ws of wss.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const fp = fpBySocket.get(ws) || null;
      sendJson(ws, 'table:state', table.getSanitizedState(fp));
    }
  }

  // Subscribe to TableManager events
  table.on('stateChange', () => {
    broadcastSanitizedState();
  });

  table.on('log', (entry) => {
    broadcastEvent('game:log', entry);
  });

  table.on('showdown', (result) => {
    broadcastEvent('game:showdown', result);
  });

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        sendJson(ws, 'error', { code: 'INVALID_JSON', message: '无效的消息格式' });
        return;
      }

      const event = msg && msg.event;
      const data = (msg && msg.data) || {};

      if (typeof event !== 'string') {
        sendJson(ws, 'error', { code: 'INVALID_EVENT', message: '缺少消息事件类型' });
        return;
      }

      try {
        handleMessage(ws, event, data);
      } catch (err) {
        sendJson(ws, 'error', {
          code: err.code || 'ACTION_ERROR',
          message: err.message || '操作失败',
        });
      }
    });

    ws.on('close', () => {
      const fp = fpBySocket.get(ws);
      if (fp && socketsByFp.get(fp) === ws) {
        socketsByFp.delete(fp);
        table.handleDisconnect(fp);
      }
    });
  });

  function requireAuth(ws) {
    const fp = fpBySocket.get(ws);
    if (!fp) {
      const err = new Error('请先完成身份认证并入座');
      err.code = 'UNAUTHORIZED';
      throw err;
    }
    return fp;
  }

  function handleMessage(ws, event, data) {
    switch (event) {
      case 'player:auth': {
        const fp = typeof data.fingerprintId === 'string' ? data.fingerprintId.trim() : '';
        // If this fp already had an open connection on another tab, replace it cleanly
        const prevWs = socketsByFp.get(fp);
        if (prevWs && prevWs !== ws) {
          fpBySocket.delete(prevWs);
          try {
            prevWs.close(4001, 'Replaced by new connection');
          } catch {
            // ignore
          }
        }
        // Bind before authenticate so the stateChange broadcast includes this socket's viewerFp
        if (fp) {
          socketsByFp.set(fp, ws);
          fpBySocket.set(ws, fp);
        }
        try {
          table.authenticate(fp, data.nickname);
        } catch (err) {
          if (fp && socketsByFp.get(fp) === ws) {
            socketsByFp.delete(fp);
            fpBySocket.delete(ws);
          }
          throw err;
        }
        break;
      }

      case 'player:update_nickname': {
        const fp = requireAuth(ws);
        table.updateNickname(fp, data.nickname);
        break;
      }

      case 'player:leave': {
        const fp = requireAuth(ws);
        table.leaveSeat(fp);
        break;
      }

      case 'table:update_config': {
        const fp = requireAuth(ws);
        table.updateConfig(fp, data.config || data);
        break;
      }

      case 'table:kick': {
        const fp = requireAuth(ws);
        table.kickPlayer(fp, data.targetFp);
        break;
      }

      case 'game:start': {
        const fp = requireAuth(ws);
        table.startTournament(fp);
        break;
      }

      case 'game:reset_to_waiting': {
        const fp = requireAuth(ws);
        table.resetToWaiting(fp);
        break;
      }

      case 'game:action': {
        const fp = requireAuth(ws);
        table.handleAction(fp, data);
        break;
      }

      case 'game:forfeit_rebuy': {
        const fp = requireAuth(ws);
        table.forfeitRebuy(fp);
        break;
      }

      case 'loan:request_system': {
        const fp = requireAuth(ws);
        const { loan, deferred } = table.loanManager.requestSystemLoan(fp, data.amount);
        const player = table.getSeatedPlayer(fp);
        const name = player ? player.nickname : fp;
        table._emitLog(
          deferred
            ? `${name} 向系统申请借入 ${loan.principal} 筹码（应还 ${loan.total_due}），将在本手结束后到账`
            : `${name} 向系统借入 ${loan.principal} 筹码（利率 10%，应还 ${loan.total_due}）`
        );
        broadcastSanitizedState();
        break;
      }

      case 'loan:request_player': {
        const fp = requireAuth(ws);
        const { loan, borrowerNickname, lenderNickname } = table.loanManager.requestPlayerLoan(
          fp,
          data.lenderFp,
          data.amount,
          data.interestRate
        );
        const ratePct = Math.round(loan.interest_rate * 10000) / 100;
        sendToFp(loan.lender_fp, 'loan:incoming', {
          id: loan.id,
          borrowerFp: loan.borrower_fp,
          borrowerNickname,
          principal: loan.principal,
          interestRate: loan.interest_rate,
          totalDue: loan.total_due,
          createdAt: loan.created_at,
        });
        table._emitLog(
          `${borrowerNickname} 向 ${lenderNickname} 发起借款请求：${loan.principal} 筹码（利率 ${ratePct}%，应还 ${loan.total_due}）`
        );
        broadcastSanitizedState();
        break;
      }

      case 'loan:respond_player': {
        const fp = requireAuth(ws);
        const { loan, accepted, deferred, borrowerNickname, lenderNickname } =
          table.loanManager.respondPlayerLoan(fp, data.loanId, !!data.accept);
        if (accepted) {
          table._emitLog(
            deferred
              ? `${lenderNickname} 同意借给 ${borrowerNickname} ${loan.principal} 筹码（应还 ${loan.total_due}），将在本手结束后划转`
              : `${lenderNickname} 借给 ${borrowerNickname} ${loan.principal} 筹码（应还 ${loan.total_due}）`
          );
        } else {
          table._emitLog(`${lenderNickname} 拒绝了 ${borrowerNickname} 的借款请求`);
        }
        broadcastSanitizedState();
        break;
      }

      case 'loan:repay': {
        const fp = requireAuth(ws);
        const { loan, actualAmount, borrowerNickname, lenderNickname } =
          table.loanManager.repayLoan(fp, data.loanId, data.amount);
        const statusText = loan.status === 'repaid' ? '已结清' : `剩余应还 ${loan.total_due - loan.repaid_amount}`;
        table._emitLog(`${borrowerNickname} 向 ${lenderNickname} 还款 ${actualAmount} 筹码（${statusText}）`);
        broadcastSanitizedState();
        break;
      }

      case 'stats:fetch': {
        sendJson(ws, 'stats:data', table.loanManager.getStatsData());
        break;
      }

      default: {
        sendJson(ws, 'error', { code: 'UNKNOWN_EVENT', message: `未知事件: ${event}` });
      }
    }
  }

  // Heartbeat to detect stale connections
  const heartbeatInterval = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30_000);

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  return {
    broadcastSanitizedState,
    sendToFp,
  };
}

module.exports = {
  attachWsHandler,
};
