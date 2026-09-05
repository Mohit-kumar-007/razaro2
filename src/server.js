// Webhook receiver for Razorpay events.
//
// Important: /webhook uses express.raw(), not express.json(). This is on
// purpose. If you let express.json() parse the body first and then
// JSON.stringify() it again before hashing, the bytes change and the HMAC
// check fails - that's the #1 bug people hit with Razorpay webhooks.
//
// express.json() is still applied globally, just after this route, so
// other endpoints can parse JSON normally.
//
// POST /webhook -> 200 if accepted/duplicate, 400 if signature check fails
// (with a diagnostic message), 500 on unexpected errors.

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

// health check, no body parsing needed
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    queue_length: getQueueLength(),
    timestamp: new Date().toISOString(),
  });
});

// express.raw captures the body as a Buffer before anything parses it.
// Has to come before the global express.json() below - that Buffer is
// what Razorpay actually signed.
app.post(
  '/webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    const requestId = uuidv4().slice(0, 8); // for correlating log lines
    const startMs = Date.now();

    logger.info(`[${requestId}] Incoming webhook`, {
      content_type: req.headers['content-type'],
      body_type: typeof req.body,
      body_is_buffer: Buffer.isBuffer(req.body),
      body_length: req.body?.length,
    });

    const receivedSig = req.headers['x-razorpay-signature'];
    // Razorpay sends this for dedup; fall back to a generated id if it's missing
    const eventId =
      req.headers['x-razorpay-event-id'] || `local-${uuidv4()}`;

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

    // only parse after the signature check passes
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
      // fail open here so a DB blip doesn't turn into a Razorpay retry storm.
      // could argue for failing closed instead depending on risk tolerance
      return res.status(200).json({
        status: 'accepted',
        note: 'Dedup store unavailable; event accepted but may be reprocessed',
        request_id: requestId,
      });
    }

    if (dedupResult.isDuplicate) {
      // still 200 here, otherwise Razorpay just keeps retrying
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

    // respond first, process later - enqueue() just pushes to an array,
    // the actual work happens in processor.js's worker loop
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

// lists recent events, mostly for debugging
app.get('/events', express.json(), async (_req, res) => {
  try {
    const { listEvents } = require('./dedup');
    const events = await listEvents(50);
    res.json({ events, count: events.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// has to come after /webhook or it'd swallow the raw body
app.use(express.json());

app.use((req, res) => {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
});

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  logger.error('Unhandled server error', { message: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error' });
});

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
