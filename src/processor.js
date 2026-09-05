/**
 * processor.js — Async event processor (simulates a background job queue)
 *
 * In production you would replace the in-memory queue here with:
 *   - BullMQ + Redis
 *   - RabbitMQ / SQS
 *   - Postgres LISTEN/NOTIFY
 *
 * For this toolkit we use a lightweight in-process queue so the demo
 * works without any additional infrastructure.
 *
 * Key design: the webhook receiver calls enqueue() and immediately
 * returns 200 OK to Razorpay. The worker loop processes events in the
 * background, preventing Razorpay from retrying due to slow responses.
 */

'use strict';

const { markProcessed } = require('./dedup');
const logger = require('./logger');

const DELAY_MS = parseInt(process.env.PROCESSOR_DELAY_MS || '50', 10);

/** @type {Array<{eventId: string, eventType: string, payload: object}>} */
const queue = [];
let workerRunning = false;

/**
 * Enqueue an event for async processing.
 * Returns immediately — the caller should have already sent 200 to Razorpay.
 *
 * @param {string} eventId
 * @param {string} eventType
 * @param {object} payload  - Parsed JSON payload
 */
function enqueue(eventId, eventType, payload) {
  queue.push({ eventId, eventType, payload });
  logger.info(`Event enqueued for async processing. queue_length=${queue.length}`, {
    eventId,
    eventType,
  });

  if (!workerRunning) {
    workerRunning = true;
    setImmediate(runWorker);
  }
}

/**
 * Background worker — drains the queue one item at a time.
 * Uses setImmediate + setTimeout to stay non-blocking.
 */
async function runWorker() {
  while (queue.length > 0) {
    const job = queue.shift();
    try {
      await processEvent(job);
    } catch (err) {
      logger.error(`Failed to process event ${job.eventId}`, { message: err.message });
      // In production: push to a dead-letter queue / retry with back-off
    }
    if (DELAY_MS > 0) {
      await sleep(DELAY_MS);
    }
  }
  workerRunning = false;
}

/**
 * Handle a single webhook event.
 * Extend this switch with your business logic.
 *
 * @param {{eventId: string, eventType: string, payload: object}} job
 */
async function processEvent({ eventId, eventType, payload }) {
  logger.proc(`Processing event ${eventId} (type: ${eventType})`);

  switch (eventType) {
    case 'payment.authorized': {
      const payment = payload?.payload?.payment?.entity;
      if (payment) {
        logger.proc(
          `💳 payment.authorized — id=${payment.id} amount=${payment.amount / 100} ${payment.currency}`
        );
        // TODO: capture payment, update order status, notify user …
      }
      break;
    }

    case 'order.paid': {
      const order = payload?.payload?.order?.entity;
      const payment = payload?.payload?.payment?.entity;
      if (order) {
        logger.proc(
          `📦 order.paid — order_id=${order.id} amount_paid=${order.amount_paid / 100} ${order.currency}`
        );
      }
      if (payment) {
        logger.proc(`   └─ payment_id=${payment.id} method=${payment.method}`);
      }
      // TODO: mark order as fulfilled, send receipt email …
      break;
    }

    default:
      logger.warn(`Unhandled event type: ${eventType}. Acknowledging without action.`);
  }

  // Mark as processed in the DB
  await markProcessed(eventId);
  logger.success(`✅ Event ${eventId} processed and marked complete.`);
}

/** Simple Promise-based sleep */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Expose queue length for health checks */
function getQueueLength() {
  return queue.length;
}

module.exports = { enqueue, getQueueLength };
