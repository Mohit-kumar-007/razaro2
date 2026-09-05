// Dedup against the webhook_events table using event_id as the primary key.
//
// Deliberately not doing SELECT then INSERT - two concurrent requests for
// the same event_id could both pass the SELECT and both try to insert.
// One INSERT ... ON CONFLICT is atomic and sidesteps that entirely.

'use strict';

const { query } = require('./db');
const logger = require('./logger');

// checks if we've seen this event_id before and records it if not, in one
// atomic query. returns { isDuplicate, eventId }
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

  // xmax = 0 means it was a fresh insert; anything else means we hit the
  // ON CONFLICT branch, i.e. it's a duplicate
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

async function markProcessed(eventId) {
  await query(
    `UPDATE webhook_events SET processed = true WHERE event_id = $1`,
    [eventId]
  );
}

// mostly for poking at things in a REPL
async function getEvent(eventId) {
  const result = await query(
    `SELECT * FROM webhook_events WHERE event_id = $1`,
    [eventId]
  );
  return result.rows[0] || null;
}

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
