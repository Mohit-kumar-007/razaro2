/**
 * dedup.js — PostgreSQL-backed event deduplication
 *
 * Uses the webhook_events table (created by db.js) to perform atomic
 * check-and-insert operations. The PRIMARY KEY constraint on event_id
 * acts as the database-level uniqueness guarantee — no race conditions.
 *
 * Flow:
 *   1. INSERT ... ON CONFLICT DO NOTHING
 *   2. If rowCount === 0 → event was already seen (duplicate)
 *   3. If rowCount === 1 → first time we've seen this event (new)
 *
 * Why not SELECT then INSERT?
 *   A two-step SELECT + INSERT has a race condition window where two
 *   concurrent requests for the same event_id both pass the SELECT check
 *   and both try to INSERT. The ON CONFLICT approach is atomic.
 */

'use strict';

const { query } = require('./db');
const logger = require('./logger');

/**
 * @typedef {Object} DedupResult
 * @property {boolean} isDuplicate   - true if this event_id was seen before
 * @property {string}  eventId       - The event ID that was checked
 */

/**
 * Atomically check if an event has been seen before, and record it if not.
 *
 * @param {string} eventId      - Razorpay event ID (from X-Razorpay-Event-Id header)
 * @param {string} eventType    - e.g. "payment.authorized"
 * @param {boolean} sigValid    - Whether the signature was valid
 * @param {string} rawPayload   - Raw JSON string (for audit log)
 * @returns {Promise<DedupResult>}
 */
async function checkAndRecord(eventId, eventType, sigValid, rawPayload) {
  const sql = `
    INSERT INTO webhook_events
      (event_id, event_type, received_at, signature_valid, processed, raw_payload, attempts)
    VALUES
      ($1, $2, now(), $3, false, $4, 1)
    ON CONFLICT (event_id)
    DO UPDATE SET
      attempts = webhook_events.attempts + 1
    RETURNING (xmax = 0) AS is_new_row
  `;

  // xmax = 0 means the row was freshly inserted (no conflict).
  // xmax > 0 means an existing row was updated (conflict → duplicate).
  const result = await query(sql, [eventId, eventType, sigValid, rawPayload]);

  const isNew = result.rows[0]?.is_new_row === true;

  if (!isNew) {
    logger.dup(`Duplicate event detected. event_id=${eventId} — skipping reprocessing.`);
  }

  return {
    isDuplicate: !isNew,
    eventId,
  };
}

/**
 * Mark an event as successfully processed.
 *
 * @param {string} eventId
 * @returns {Promise<void>}
 */
async function markProcessed(eventId) {
  await query(
    `UPDATE webhook_events SET processed = true WHERE event_id = $1`,
    [eventId]
  );
}

/**
 * Retrieve a stored event by ID (for debugging / inspection).
 *
 * @param {string} eventId
 * @returns {Promise<object|null>}
 */
async function getEvent(eventId) {
  const result = await query(
    `SELECT * FROM webhook_events WHERE event_id = $1`,
    [eventId]
  );
  return result.rows[0] || null;
}

/**
 * List recent webhook events (most recent first).
 *
 * @param {number} [limit=20]
 * @returns {Promise<object[]>}
 */
async function listEvents(limit = 20) {
  const result = await query(
    `SELECT event_id, event_type, received_at, signature_valid, processed, attempts
     FROM webhook_events
     ORDER BY received_at DESC
     LIMIT $1`,
    [limit]
  );
  return result.rows;
}

module.exports = { checkAndRecord, markProcessed, getEvent, listEvents };
