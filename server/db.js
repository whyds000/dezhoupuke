'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DEFAULT_CONFIG } = require('./config');

class Database {
  /**
   * @param {string} dbPath Path to SQLite file or ':memory:'
   */
  constructor(dbPath = path.join(__dirname, '..', 'data', 'poker.db')) {
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS table_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        host_fingerprint TEXT,
        config_json TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS players (
        fingerprint_id TEXT PRIMARY KEY,
        nickname TEXT NOT NULL,
        seat_index INTEGER,
        current_chips INTEGER NOT NULL DEFAULT 0,
        tournaments_played INTEGER NOT NULL DEFAULT 0,
        tournaments_won INTEGER NOT NULL DEFAULT 0,
        hands_played INTEGER NOT NULL DEFAULT 0,
        hands_won INTEGER NOT NULL DEFAULT 0,
        total_buy_in INTEGER NOT NULL DEFAULT 0,
        total_cash_out INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS loans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tournament_id INTEGER,
        borrower_fp TEXT NOT NULL,
        lender_type TEXT NOT NULL CHECK (lender_type IN ('system', 'player')),
        lender_fp TEXT,
        principal INTEGER NOT NULL,
        interest_rate REAL NOT NULL,
        total_due INTEGER NOT NULL,
        repaid_amount INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'repaid', 'rejected')),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS tournaments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        winner_fp TEXT,
        total_hands INTEGER NOT NULL DEFAULT 0,
        config_snapshot_json TEXT NOT NULL,
        started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        ended_at DATETIME
      );
    `);

    const row = this.db.prepare('SELECT id FROM table_config WHERE id = 1').get();
    if (!row) {
      this.db
        .prepare('INSERT INTO table_config (id, host_fingerprint, config_json) VALUES (1, NULL, ?)')
        .run(JSON.stringify(DEFAULT_CONFIG));
    }
  }

  close() {
    this.db.close();
  }

  // --- table_config ---

  getTableConfig() {
    const row = this.db.prepare('SELECT * FROM table_config WHERE id = 1').get();
    return {
      hostFingerprint: row.host_fingerprint || null,
      config: JSON.parse(row.config_json),
      updatedAt: row.updated_at,
    };
  }

  saveTableConfig(config, hostFingerprint) {
    this.db
      .prepare(
        `UPDATE table_config
         SET config_json = ?, host_fingerprint = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = 1`
      )
      .run(JSON.stringify(config), hostFingerprint || null);
  }

  updateHostFingerprint(hostFingerprint) {
    this.db
      .prepare(
        `UPDATE table_config
         SET host_fingerprint = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = 1`
      )
      .run(hostFingerprint || null);
  }

  // --- players ---

  getPlayer(fingerprintId) {
    return this.db.prepare('SELECT * FROM players WHERE fingerprint_id = ?').get(fingerprintId) || null;
  }

  getAllPlayers() {
    return this.db.prepare('SELECT * FROM players ORDER BY created_at ASC').all();
  }

  getSeatedPlayers() {
    return this.db
      .prepare('SELECT * FROM players WHERE seat_index IS NOT NULL ORDER BY seat_index ASC')
      .all();
  }

  createPlayer(fingerprintId, nickname, seatIndex = null, currentChips = 0) {
    this.db
      .prepare(
        `INSERT INTO players (fingerprint_id, nickname, seat_index, current_chips)
         VALUES (?, ?, ?, ?)`
      )
      .run(fingerprintId, nickname, seatIndex, currentChips);
    return this.getPlayer(fingerprintId);
  }

  updatePlayerNickname(fingerprintId, nickname) {
    this.db
      .prepare(
        `UPDATE players SET nickname = ?, updated_at = CURRENT_TIMESTAMP
         WHERE fingerprint_id = ?`
      )
      .run(nickname, fingerprintId);
    return this.getPlayer(fingerprintId);
  }

  updatePlayerSeatAndChips(fingerprintId, seatIndex, currentChips) {
    this.db
      .prepare(
        `UPDATE players SET seat_index = ?, current_chips = ?, updated_at = CURRENT_TIMESTAMP
         WHERE fingerprint_id = ?`
      )
      .run(seatIndex, currentChips, fingerprintId);
  }

  updatePlayerChips(fingerprintId, currentChips) {
    this.db
      .prepare(
        `UPDATE players SET current_chips = ?, updated_at = CURRENT_TIMESTAMP
         WHERE fingerprint_id = ?`
      )
      .run(currentChips, fingerprintId);
  }

  clearAllSeats() {
    this.db
      .prepare('UPDATE players SET seat_index = NULL, updated_at = CURRENT_TIMESTAMP')
      .run();
  }

  recordTournamentEntry(fingerprintId, buyIn) {
    this.db
      .prepare(
        `UPDATE players
         SET tournaments_played = tournaments_played + 1,
             total_buy_in = total_buy_in + ?,
             current_chips = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE fingerprint_id = ?`
      )
      .run(buyIn, buyIn, fingerprintId);
  }

  recordHandPlayed(fingerprintIds) {
    const stmt = this.db.prepare(
      `UPDATE players
       SET hands_played = hands_played + 1, updated_at = CURRENT_TIMESTAMP
       WHERE fingerprint_id = ?`
    );
    for (const fp of fingerprintIds) {
      stmt.run(fp);
    }
  }

  recordHandWon(fingerprintIds) {
    const stmt = this.db.prepare(
      `UPDATE players
       SET hands_won = hands_won + 1, updated_at = CURRENT_TIMESTAMP
       WHERE fingerprint_id = ?`
    );
    for (const fp of fingerprintIds) {
      stmt.run(fp);
    }
  }

  recordTournamentFinish(fingerprintId, cashOutChips, isWinner) {
    this.db
      .prepare(
        `UPDATE players
         SET total_cash_out = total_cash_out + ?,
             tournaments_won = tournaments_won + ?,
             current_chips = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE fingerprint_id = ?`
      )
      .run(cashOutChips, isWinner ? 1 : 0, cashOutChips, fingerprintId);
  }

  // --- tournaments ---

  createTournament(configSnapshot) {
    const result = this.db
      .prepare('INSERT INTO tournaments (config_snapshot_json) VALUES (?)')
      .run(JSON.stringify(configSnapshot));
    return Number(result.lastInsertRowid);
  }

  finishTournament(tournamentId, winnerFp, totalHands) {
    this.db
      .prepare(
        `UPDATE tournaments
         SET winner_fp = ?, total_hands = ?, ended_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(winnerFp || null, totalHands, tournamentId);
  }

  getTournaments(limit = 50) {
    return this.db
      .prepare('SELECT * FROM tournaments ORDER BY id DESC LIMIT ?')
      .all(limit);
  }

  // --- loans ---

  createLoan({ tournamentId, borrowerFp, lenderType, lenderFp, principal, interestRate, totalDue, status }) {
    const result = this.db
      .prepare(
        `INSERT INTO loans (
           tournament_id, borrower_fp, lender_type, lender_fp,
           principal, interest_rate, total_due, repaid_amount, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        tournamentId || null,
        borrowerFp,
        lenderType,
        lenderFp || null,
        principal,
        interestRate,
        totalDue,
        status
      );
    return this.getLoan(Number(result.lastInsertRowid));
  }

  getLoan(loanId) {
    return this.db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId) || null;
  }

  updateLoanStatus(loanId, status) {
    this.db
      .prepare('UPDATE loans SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(status, loanId);
    return this.getLoan(loanId);
  }

  addLoanRepayment(loanId, amount) {
    const loan = this.getLoan(loanId);
    if (!loan) return null;
    const newRepaid = loan.repaid_amount + amount;
    const newStatus = newRepaid >= loan.total_due ? 'repaid' : 'active';
    this.db
      .prepare(
        `UPDATE loans
         SET repaid_amount = ?, status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(newRepaid, newStatus, loanId);
    return this.getLoan(loanId);
  }

  getActiveLoans() {
    return this.db.prepare("SELECT * FROM loans WHERE status = 'active' ORDER BY id ASC").all();
  }

  getPendingLoansForLender(lenderFp) {
    return this.db
      .prepare(
        `SELECT l.*, p.nickname AS borrower_nickname
         FROM loans l
         LEFT JOIN players p ON l.borrower_fp = p.fingerprint_id
         WHERE l.lender_type = 'player' AND l.lender_fp = ? AND l.status = 'pending'
         ORDER BY l.id ASC`
      )
      .all(lenderFp);
  }

  getAllLoansWithNicknames() {
    return this.db
      .prepare(
        `SELECT
           l.*,
           pb.nickname AS borrower_nickname,
           pl.nickname AS lender_nickname
         FROM loans l
         LEFT JOIN players pb ON l.borrower_fp = pb.fingerprint_id
         LEFT JOIN players pl ON l.lender_fp = pl.fingerprint_id
         ORDER BY l.id DESC`
      )
      .all();
  }

  /**
   * Compute total unpaid debt per borrower (system + P2P) for quick table display.
   */
  getUnpaidDebtByPlayer() {
    const rows = this.db
      .prepare(
        `SELECT borrower_fp, SUM(total_due - repaid_amount) AS unpaid
         FROM loans
         WHERE status = 'active'
         GROUP BY borrower_fp`
      )
      .all();
    const map = {};
    for (const r of rows) {
      map[r.borrower_fp] = Number(r.unpaid || 0);
    }
    return map;
  }
}

module.exports = Database;
