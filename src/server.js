/**
 * server.js — Razorpay Webhook Receiver
 *
 * ─── CRITICAL MIDDLEWARE ORDER ───────────────────────────────────────────────
 * The webhook route uses express.raw() NOT express.json().
 * This is intentional and is the exact fix for the #1 reported Razorpay bug:
 * re-parsing JSON before HMAC verification changes the byte sequence and
 * breaks the signature check.
 *
 * We apply express.json() globally AFTER the webhook route so other API
 * endpoints can still parse JSON bodies normally.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Endpoint:   POST /webhook
 * Headers:    X-Razorpay-Signature, X-Razorpay-Event-Id (optional but preferred)
 * Body:       Raw JSON bytes (Content-Type: application/json)
 *
 * Response matrix:
 *   200 OK                       – Valid signature, event accepted (new or duplicate)
 *   400 Bad Request + JSON body  – Signature verification failed, with diagnostic
 *   500 Internal Server Error    – Unexpected server error
 */

'use strict';

require('dotenv').config();

const express = require('express');
const { v4: uuidv4 } = require('uuid');

const logger = require('./logger');
const { verifySignature } = require('./verifier');
const { checkAndRecord } = require('./dedup');
const { enqueue, getQueueLength } = require('./processor');
const { initDb, closeDb } = require('./db');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

// ─── Health check (no body parsing needed) ──────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    queue_length: getQueueLength(),
    timestamp: new Date().toISOString(),
  });
});

// ─── Webhook endpoint ────────────────────────────────────────────────────────
//
// express.raw({ type: 'application/json' }) captures the body as a raw Buffer.
// This MUST come before any global express.json() middleware.
// The raw Buffer is what Razorpay signed — do not parse it before verification.
//
app.post(
  '/webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    const requestId = uuidv4().slice(0, 8); // short ID for log correlation
    const startMs = Date.now();

    logger.info(`[${requestId}] Incoming webhook`, {
      content_type: req.headers['content-type'],
      body_type: typeof req.body,
      body_is_buffer: Buffer.isBuffer(req.body),
      body_length: req.body?.length,
    });

    // ── Step 1: Extract headers ──────────────────────────────────────────────
    const receivedSig = req.headers['x-razorpay-signature'];
    // Razorpay sends X-Razorpay-Event-Id for dedup; fall back to a generated ID
    const eventId =
      req.headers['x-razorpay-event-id'] || `local-${uuidv4()}`;

    // ── Step 2: Signature verification (raw bytes) ───────────────────────────
    const verification = verifySignature(req.body, receivedSig, WEBHOOK_SECRET);

    if (!verification.valid) {
      logger.error(`[${requestId}] Signature verification failed`, {
        eventId,
        reason: verification.reason,
      });

      // Return 400 with a developer-friendly diagnostic — not just "bad request"
      return res.status(400).json({
        error: 'Webhook signature verification failed',
        reason: verification.reason,
        diagnostic: verification.diagnostic,
        request_id: requestId,
        docs: 'https://razorpay.com/docs/webhooks/validate-reconcile/payment-gateway/',
      });
    }

    logger.success(`[${requestId}] Signature verified ✓`);

    // ── Step 3: Parse payload (AFTER verification) ───────────────────────────
    let parsedPayload;
    try {
      parsedPayload = JSON.parse(req.body.toString('utf8'));
    } catch (err) {
      logger.error(`[${requestId}] Failed to parse JSON body`, { message: err.message });
      return res.status(400).json({
        error: 'Invalid JSON body',
        request_id: requestId,
      });
    }

    const eventType = parsedPayload.event || 'unknown';

    // ── Step 4: Deduplication check ──────────────────────────────────────────
    let dedupResult;
    try {
      dedupResult = await checkAndRecord(
        eventId,
        eventType,
        true,
        req.body.toString('utf8')
      );
    } catch (err) {
      logger.error(`[${requestId}] Dedup DB error`, { message: err.message });
      // Fail open: if DB is down, still ack to avoid Razorpay retry storm
      // In production you might want to fail closed depending on your risk tolerance
      return res.status(200).json({
        status: 'accepted',
        note: 'Dedup store unavailable; event accepted but may be reprocessed',
        request_id: requestId,
      });
    }

    if (dedupResult.isDuplicate) {
      // ── Fast-ack duplicate: return 200 so Razorpay stops retrying ──────────
      const elapsedMs = Date.now() - startMs;
      logger.dup(`[${requestId}] Duplicate event — skipping. event_id=${eventId}`);
      return res.status(200).json({
        status: 'duplicate',
        message: 'Event already processed. No action taken.',
        event_id: eventId,
        elapsed_ms: elapsedMs,
        request_id: requestId,
      });
    }

    // ── Step 5: Fast-ack + async enqueue ─────────────────────────────────────
    // Respond BEFORE starting business logic so Razorpay doesn't time out.
    // The enqueue() call is synchronous (just pushes to an array); actual
    // processing happens asynchronously via the worker loop in processor.js.
    enqueue(eventId, eventType, parsedPayload);

    const elapsedMs = Date.now() - startMs;
    logger.success(`[${requestId}] Event accepted and enqueued. elapsed=${elapsedMs}ms`);

    return res.status(200).json({
      status: 'accepted',
      event_id: eventId,
      event_type: eventType,
      elapsed_ms: elapsedMs,
      request_id: requestId,
    });
  }
);

// ─── Admin: list recent events ───────────────────────────────────────────────
app.get('/events', express.json(), async (_req, res) => {
  try {
    const { listEvents } = require('./dedup');
    const events = await listEvents(50);
    res.json({ events, count: events.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Global JSON parser (for non-webhook routes) ─────────────────────────────
// Placed AFTER the /webhook route definition so it doesn't affect webhook body
app.use(express.json());

// ─── 404 handler ────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
});

// ─── Global error handler ────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  logger.error('Unhandled server error', { message: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error' });
});

// ─── Startup ─────────────────────────────────────────────────────────────────
async function start() {
  try {
    await initDb();
    app.listen(PORT, () => {
      logger.success(`🚀 Webhook receiver listening on http://localhost:${PORT}`);
      logger.info('Endpoints:');
      logger.info(`  POST http://localhost:${PORT}/webhook   ← Razorpay posts here`);
      logger.info(`  GET  http://localhost:${PORT}/health    ← Health check`);
      logger.info(`  GET  http://localhost:${PORT}/events    ← List recent events`);
    });
  } catch (err) {
    logger.error('Failed to start server', { message: err.message });
    process.exit(1);
  }
}

// ─── Graceful shutdown ───────────────────────────────────────────────────────
process.on('SIGTERM', async () => {
  logger.warn('SIGTERM received — shutting down gracefully…');
  await closeDb();
  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.warn('SIGINT received — shutting down gracefully…');
  await closeDb();
  process.exit(0);
});

start();

module.exports = app; // exported for testing
