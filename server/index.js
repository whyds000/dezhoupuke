'use strict';

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { WebSocketServer } = require('ws');
const Database = require('./db');
const TableManager = require('./game/TableManager');
const { attachWsHandler } = require('./ws/handler');

/**
 * Create and configure the Express + WebSocket Texas Hold'em server.
 */
function createServer(options = {}) {
  const db = new Database(options.dbPath);
  const table = new TableManager(db, options.tableOptions);

  const app = express();
  app.use(express.json());

  // Serve static frontend assets from /public when available
  const publicDir = options.publicDir || path.join(__dirname, '..', 'public');
  app.use(express.static(publicDir));

  // Lightweight HTTP endpoints for health checks and stats inspection
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      phase: table.phase,
      seatedCount: table.seatedPlayers.size,
      spectatorCount: table.spectators.size,
      handNumber: table.handNumber,
    });
  });

  app.get('/api/stats', (_req, res) => {
    res.json(table.loanManager.getStatsData());
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server });
  attachWsHandler(wss, table);

  function close() {
    return new Promise((resolve) => {
      table.destroy();
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close(() => {
        server.close(() => {
          db.close();
          resolve();
        });
      });
    });
  }

  return { app, server, wss, db, table, close };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  const instance = createServer();
  instance.server.listen(PORT, () => {
    console.log(`[Texas Hold'em Server] Listening on http://localhost:${PORT}`);
  });

  const shutdown = async () => {
    console.log('\n[Texas Hold\'em Server] Shutting down...');
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createServer };
