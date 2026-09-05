// Postgres pool + schema setup. initDb() uses CREATE TABLE IF NOT EXISTS so
// it's safe to run on every startup. Run directly to bootstrap the DB:
//   node src/db.js --init

'use strict';

require('dotenv').config();
const { Pool } = require('pg');
const logger = require('./logger');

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

// event_id is the X-Razorpay-Event-Id header value, used as the dedup key.
// attempts tracks how many times Razorpay retried a given event.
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

async function query(text, params) {
  return pool.query(text, params);
}

async function closeDb() {
  await pool.end();
}

module.exports = { pool, query, initDb, closeDb };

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
