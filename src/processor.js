// A dead-simple in-memory queue standing in for the real thing (BullMQ,
// SQS, Postgres LISTEN/NOTIFY, whatever) - good enough for a demo that
// shouldn't need extra infra to run.
//
// server.js calls enqueue() and sends 200 immediately; this worker loop
// does the actual processing after the fact so Razorpay never waits on it.

'use strict';

const { markProcessed } = require('./dedup');
const logger = require('./logger');

const DELAY_MS = parseInt(process.env.PROCESSOR_DELAY_MS || '50', 10);

const queue = [];
let workerRunning = false;

// assumes the caller already responded 200 to Razorpay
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

// drains the queue one job at a time
async function runWorker() {
  while (queue.length > 0) {
    const job = queue.shift();
    try {
      await processEvent(job);
    } catch (err) {
      logger.error(`Failed to process event ${job.eventId}`, { message: err.message });
      // no dead-letter queue here, this is a demo - would want one for real use
    }
    if (DELAY_MS > 0) {
      await sleep(DELAY_MS);
    }
  }
  workerRunning = false;
}

// add real business logic to the switch cases below as needed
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getQueueLength() {
  return queue.length;
}

module.exports = { enqueue, getQueueLength };
