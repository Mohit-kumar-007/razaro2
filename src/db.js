/**
 * db.js — PostgreSQL connection pool + schema initialisation
 *
 * Uses the `pg` library's Pool for connection reuse.
 * Schema is idempotent (CREATE TABLE IF NOT EXISTS) so it's safe
 * to call initDb() on every startup.
 *
 * Run standalone to bootstrap the DB:
 *   node src/db.js --init
 */

'use strict';

require('dotenv').config();
const { Pool } = require('pg');
const logger = require('./logger');

// ─── Connection pool ────────────────────────────────────────────────────────
const pool = new Pool(
  process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : {
        host: process.env.PGHOST || 'localhost',
        port: parseInt(process.env.PGPORT || '5432', 10),
        database: process.env.PGDATABASE || 'webhook_toolkit',
        user: process.env.PGUSER || 'postgres',
        password: process.env.PGPASSWORD || 'postgres',
      }
);

// ─── Schema ─────────────────────────────────────────────────────────────────

/**
 * DDL for the webhook_events table.
 * Matches the schema specified in the project brief exactly.
 *
 * Columns:
 *  - event_id        : Razorpay's X-Razorpay-Event-Id header value (PK)
 *  - event_type      : e.g. "payment.authorized", "order.paid"
 *  - received_at     : Server timestamp when the event arrived
 *  - signature_valid : Was the HMAC verified successfully?
 *  - processed       : Has the business logic handler run?
 *  - raw_payload     : Full JSON payload (for audit / debugging)
 *  - attempts        : How many times Razorpay tried to deliver this event
 */
const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS webhook_events (
    event_id        VARCHAR(64)  PRIMARY KEY,
    event_type      VARCHAR(64),
    received_at     TIMESTAMP    DEFAULT now(),
    signature_valid BOOLEAN      NOT NULL DEFAULT false,
    processed       BOOLEAN      NOT NULL DEFAULT false,
    raw_payload     TEXT,
    attempts        INTEGER      NOT NULL DEFAULT 1
  );

  CREATE INDEX IF NOT EXISTS idx_webhook_events_event_type
    ON webhook_events (event_type);

  CREATE INDEX IF NOT EXISTS idx_webhook_events_received_at
    ON webhook_events (received_at DESC);
`;

/**
 * Initialize the database schema.
 * Safe to call multiple times (idempotent).
 * @returns {Promise<void>}
 */
async function initDb() {
  logger.info('Initialising database schema…');
  const client = await pool.connect();
  try {
    await client.query(CREATE_TABLE_SQL);
    logger.success('Database schema ready.');
  } finally {
    client.release();
  }
}

/**
 * Run a parameterised query against the pool.
 * @param {string} text  – SQL query
 * @param {Array}  params – Query parameters
 * @returns {Promise<import('pg').QueryResult>}
 */
async function query(text, params) {
  return pool.query(text, params);
}

/**
 * Gracefully close all pool connections.
 * Call on process exit.
 */
async function closeDb() {
  await pool.end();
}

module.exports = { pool, query, initDb, closeDb };

// ─── CLI bootstrap ───────────────────────────────────────────────────────────
if (require.main === module && process.argv.includes('--init')) {
  initDb()
    .then(() => {
      logger.success('✅  DB initialised. You can now start the server.');
      process.exit(0);
    })
    .catch((err) => {
      logger.error('DB init failed:', { message: err.message });
      process.exit(1);
    });
}
