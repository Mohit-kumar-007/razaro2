/**
 * simulate.js — Razorpay Webhook Offline Replayer / Simulator
 *
 * Runs 4 scenarios that cover every reliability edge case without needing
 * a live Razorpay account. Uses the same WEBHOOK_SECRET as the server.
 *
 * Prerequisites:
 *   1. The webhook receiver must be running:  node src/server.js
 *   2. WEBHOOK_SECRET must match in both .env files (or be the same default)
 *
 * Usage:
 *   node replayer/simulate.js
 *
 * ─── SCENARIOS ───────────────────────────────────────────────────────────────
 *
 *  1. VALID PAYLOADS
 *     Sends payment.authorized and order.paid with correct HMAC signatures.
 *     Expected: 200 OK, events processed exactly once.
 *
 *  2. DUPLICATE REPLAY
 *     Re-sends the same event_id from Scenario 1 (simulates Razorpay's retry).
 *     Expected: 200 OK, events NOT reprocessed (dedup).
 *
 *  3. RE-SERIALISED BODY (THE #1 BUG)
 *     Signs the re-serialised JSON (JSON.parse → JSON.stringify) instead of
 *     the raw bytes. This is exactly how developers accidentally break HMAC.
 *     Expected: 400 Bad Request with the "CONFIRMED RE-SERIALISATION BUG" diagnostic.
 *
 *  4. OUT-OF-ORDER EVENTS
 *     Sends order.paid BEFORE payment.authorized for the same order.
 *     Expected: both accepted gracefully — no assumption about ordering.
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const crypto = require('crypto');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const chalk = require('chalk');

const BASE_URL = process.env.RECEIVER_URL || `http://localhost:${process.env.PORT || 3000}`;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'test_webhook_secret_razorpay_local';
const WEBHOOK_URL = `${BASE_URL}/webhook`;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Compute HMAC-SHA256 signature over a body string/Buffer.
 * This replicates what Razorpay's servers do before sending a webhook.
 *
 * @param {string|Buffer} body
 * @param {string} secret
 * @returns {string} hex signature
 */
function signBody(body, secret) {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

/**
 * Send a webhook to the receiver and return the result.
 *
 * @param {object} options
 * @param {string}         options.eventId    - X-Razorpay-Event-Id header value
 * @param {string}         options.bodyString - Raw body string to send
 * @param {string}         options.signature  - X-Razorpay-Signature header value
 * @param {string}         [options.label]    - Human-readable label for this request
 * @returns {Promise<{status: number, data: object}>}
 */
async function sendWebhook({ eventId, bodyString, signature, label }) {
  try {
    const response = await axios.post(WEBHOOK_URL, bodyString, {
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': signature,
        'X-Razorpay-Event-Id': eventId,
      },
      // Don't throw on 4xx/5xx — we want to inspect them
      validateStatus: () => true,
    });
    return { status: response.status, data: response.data };
  } catch (err) {
    return { status: -1, data: { error: err.message } };
  }
}

/**
 * Print a section header for each scenario.
 */
function printScenarioHeader(num, title) {
  console.log('\n' + chalk.bold.white('═'.repeat(70)));
  console.log(chalk.bold.white(` SCENARIO ${num}: ${title}`));
  console.log(chalk.bold.white('═'.repeat(70)));
}

/**
 * Assert an expectation and print pass/fail.
 * Throws if the assertion fails so the overall test suite can track failures.
 */
const results = [];
function assert(description, actual, expected) {
  const pass = actual === expected;
  const icon = pass ? chalk.green('✅') : chalk.red('❌');
  console.log(`  ${icon} ${description}`);
  console.log(`     Expected: ${chalk.cyan(expected)}  Got: ${pass ? chalk.green(actual) : chalk.red(actual)}`);
  results.push({ description, pass });
}

// ─── Payload factories ────────────────────────────────────────────────────────

function makePaymentAuthorized(paymentId = `pay_${uuidv4().slice(0, 14)}`, orderId = `order_${uuidv4().slice(0, 14)}`) {
  return {
    entity: 'event',
    account_id: 'acc_test123456',
    event: 'payment.authorized',
    contains: ['payment'],
    payload: {
      payment: {
        entity: {
          id: paymentId,
          entity: 'payment',
          amount: 50000,
          currency: 'INR',
          status: 'authorized',
          order_id: orderId,
          method: 'upi',
          captured: false,
          description: 'Test payment',
          email: 'customer@example.com',
          contact: '+919876543210',
          created_at: Math.floor(Date.now() / 1000),
          acquirer_data: { rrn: null },
        },
      },
    },
    created_at: Math.floor(Date.now() / 1000),
  };
}

function makeOrderPaid(orderId = `order_${uuidv4().slice(0, 14)}`, paymentId = `pay_${uuidv4().slice(0, 14)}`) {
  return {
    entity: 'event',
    account_id: 'acc_test123456',
    event: 'order.paid',
    contains: ['order', 'payment'],
    payload: {
      order: {
        entity: {
          id: orderId,
          entity: 'order',
          amount: 50000,
          amount_paid: 50000,
          currency: 'INR',
          status: 'paid',
          created_at: Math.floor(Date.now() / 1000),
        },
      },
      payment: {
        entity: {
          id: paymentId,
          entity: 'payment',
          amount: 50000,
          currency: 'INR',
          status: 'captured',
          order_id: orderId,
          method: 'card',
        },
      },
    },
    created_at: Math.floor(Date.now() / 1000),
  };
}

// ─── Scenario implementations ─────────────────────────────────────────────────

/**
 * SCENARIO 1 — Valid payloads (payment.authorized + order.paid)
 * Both events signed correctly with raw bytes → both should be processed.
 */
async function scenario1() {
  printScenarioHeader(1, 'Valid payloads with correct HMAC signatures');

  const s1PaymentId = `pay_${uuidv4().slice(0, 14)}`;
  const s1OrderId = `order_${uuidv4().slice(0, 14)}`;

  // 1a. payment.authorized
  const eventId1a = `evt_${uuidv4().slice(0, 16)}`;
  const payload1a = makePaymentAuthorized(s1PaymentId, s1OrderId);
  const body1a = JSON.stringify(payload1a);
  const sig1a = signBody(body1a, WEBHOOK_SECRET);

  console.log(chalk.grey(`  → Sending payment.authorized (event_id: ${eventId1a})`));
  const res1a = await sendWebhook({ eventId: eventId1a, bodyString: body1a, signature: sig1a });
  console.log(chalk.grey(`  ← Response ${res1a.status}:`, JSON.stringify(res1a.data)));
  assert('payment.authorized → 200 OK', res1a.status, 200);
  assert('payment.authorized → status=accepted', res1a.data.status, 'accepted');

  // 1b. order.paid
  const eventId1b = `evt_${uuidv4().slice(0, 16)}`;
  const payload1b = makeOrderPaid(s1OrderId, s1PaymentId);
  const body1b = JSON.stringify(payload1b);
  const sig1b = signBody(body1b, WEBHOOK_SECRET);

  console.log(chalk.grey(`  → Sending order.paid (event_id: ${eventId1b})`));
  const res1b = await sendWebhook({ eventId: eventId1b, bodyString: body1b, signature: sig1b });
  console.log(chalk.grey(`  ← Response ${res1b.status}:`, JSON.stringify(res1b.data)));
  assert('order.paid → 200 OK', res1b.status, 200);
  assert('order.paid → status=accepted', res1b.data.status, 'accepted');

  // Save these for Scenario 2 (duplicate replay)
  return { eventId1a, body1a, sig1a, eventId1b, body1b, sig1b };
}

/**
 * SCENARIO 2 — Duplicate replay (Razorpay retry simulation)
 * Re-sends the same event IDs from Scenario 1 → should dedup, not reprocess.
 */
async function scenario2({ eventId1a, body1a, sig1a, eventId1b, body1b, sig1b }) {
  printScenarioHeader(2, 'Duplicate replay — same event_id resent (Razorpay retry simulation)');

  console.log(chalk.grey(`  → Re-sending payment.authorized (event_id: ${eventId1a}) [RETRY]`));
  const res2a = await sendWebhook({ eventId: eventId1a, bodyString: body1a, signature: sig1a });
  console.log(chalk.grey(`  ← Response ${res2a.status}:`, JSON.stringify(res2a.data)));
  assert('Duplicate payment.authorized → 200 OK (not rejected)', res2a.status, 200);
  assert('Duplicate payment.authorized → status=duplicate', res2a.data.status, 'duplicate');

  console.log(chalk.grey(`  → Re-sending order.paid (event_id: ${eventId1b}) [RETRY]`));
  const res2b = await sendWebhook({ eventId: eventId1b, bodyString: body1b, signature: sig1b });
  console.log(chalk.grey(`  ← Response ${res2b.status}:`, JSON.stringify(res2b.data)));
  assert('Duplicate order.paid → 200 OK (not rejected)', res2b.status, 200);
  assert('Duplicate order.paid → status=duplicate', res2b.data.status, 'duplicate');
}

/**
 * SCENARIO 3 — Re-serialised body (the #1 documented bug)
 * Signs JSON.stringify(JSON.parse(rawBody)) instead of rawBody.
 * → Must be rejected with the specific "CONFIRMED RE-SERIALISATION BUG" message.
 */
async function scenario3() {
  printScenarioHeader(3, 'Re-serialised body — the #1 HMAC bug (JSON.parse → JSON.stringify before signing)');

  const eventId = `evt_${uuidv4().slice(0, 16)}`;
  const rawPayload = makePaymentAuthorized();

  // ❌ BUG: Developer serialises the object, parses it, then re-serialises.
  //   In practice this happens when the developer does:
  //     const parsed = JSON.parse(req.body)   ← fine
  //     const sig = hmac(JSON.stringify(parsed)) ← WRONG — re-serialised bytes
  //
  // The wire body is pretty-printed (2-space indent) to stand in for Razorpay's
  // own encoding potentially differing from Node's default compact output (the
  // docs' own example: "whitespace may be added or removed"). A naive re-stringify
  // with no formatting args normalises that away — Node's JSON.stringify(JSON.parse(x))
  // is a byte-for-byte no-op on already-compact ASCII JSON, so without this the
  // "bug" body and the correct body would be identical and this scenario couldn't
  // demonstrate anything.
  const originalBody = JSON.stringify(rawPayload, null, 2);
  const reserialisedBody = JSON.stringify(JSON.parse(originalBody)); // compact — what the buggy code hashes

  // Sign the re-serialised body (the bug) but SEND the original body
  const buggySignature = signBody(reserialisedBody, WEBHOOK_SECRET);

  console.log(chalk.grey(`  → Sending payload signed over re-serialised body (event_id: ${eventId})`));
  console.log(chalk.grey(`  → Original body length : ${originalBody.length} bytes`));
  console.log(chalk.grey(`  → Re-serialised length : ${reserialisedBody.length} bytes`));
  console.log(chalk.grey(`  → Bodies are identical : ${originalBody === reserialisedBody}`));

  const res = await sendWebhook({
    eventId,
    bodyString: originalBody,
    signature: buggySignature,
    label: 'Re-serialised body attack',
  });

  console.log(chalk.grey(`  ← Response ${res.status}:`, JSON.stringify(res.data, null, 2)));
  assert('Re-serialised body → 400 Bad Request', res.status, 400);
  assert('Response contains diagnostic field', typeof res.data.diagnostic, 'string');

  const diagnosticMentionsBug =
    typeof res.data.diagnostic === 'string' &&
    (res.data.diagnostic.includes('re-serial') ||
      res.data.diagnostic.includes('raw') ||
      res.data.diagnostic.includes('RE-SERIAL'));
  console.log(
    `  ${diagnosticMentionsBug ? chalk.green('✅') : chalk.red('❌')} Diagnostic mentions re-serialisation or raw bytes`
  );
  results.push({ description: 'Diagnostic mentions re-serialisation or raw bytes', pass: diagnosticMentionsBug });

  if (res.data.diagnostic) {
    console.log(chalk.yellow('\n  ── Diagnostic Message ──────────────────────────────────'));
    res.data.diagnostic.split('\n').forEach((line) => {
      console.log(chalk.yellow(`  ${line}`));
    });
    console.log(chalk.yellow('  ────────────────────────────────────────────────────────'));
  }
}

/**
 * SCENARIO 4 — Out-of-order events
 * Sends order.paid BEFORE payment.authorized for the same order.
 * The receiver must accept and process both without crashing or throwing.
 */
async function scenario4() {
  printScenarioHeader(4, 'Out-of-order events — order.paid before payment.authorized');

  const orderId = `order_${uuidv4().slice(0, 14)}`;
  const paymentId = `pay_${uuidv4().slice(0, 14)}`;

  // Send order.paid FIRST (out of order)
  const eventId4a = `evt_${uuidv4().slice(0, 16)}`;
  const payload4a = makeOrderPaid(orderId, paymentId);
  const body4a = JSON.stringify(payload4a);
  const sig4a = signBody(body4a, WEBHOOK_SECRET);

  console.log(chalk.grey(`  → Sending order.paid FIRST (out of order) (event_id: ${eventId4a})`));
  const res4a = await sendWebhook({ eventId: eventId4a, bodyString: body4a, signature: sig4a });
  console.log(chalk.grey(`  ← Response ${res4a.status}:`, JSON.stringify(res4a.data)));
  assert('order.paid (out of order) → 200 OK', res4a.status, 200);
  assert('order.paid (out of order) → status=accepted', res4a.data.status, 'accepted');

  // Small delay to simulate time gap
  await new Promise((r) => setTimeout(r, 100));

  // Then send payment.authorized (arrives late)
  const eventId4b = `evt_${uuidv4().slice(0, 16)}`;
  const payload4b = makePaymentAuthorized(paymentId, orderId);
  const body4b = JSON.stringify(payload4b);
  const sig4b = signBody(body4b, WEBHOOK_SECRET);

  console.log(chalk.grey(`  → Sending payment.authorized SECOND (late arrival) (event_id: ${eventId4b})`));
  const res4b = await sendWebhook({ eventId: eventId4b, bodyString: body4b, signature: sig4b });
  console.log(chalk.grey(`  ← Response ${res4b.status}:`, JSON.stringify(res4b.data)));
  assert('payment.authorized (late) → 200 OK', res4b.status, 200);
  assert('payment.authorized (late) → status=accepted', res4b.data.status, 'accepted');
}

// ─── Main runner ──────────────────────────────────────────────────────────────

async function main() {
  console.log(chalk.bold.magenta('\n╔══════════════════════════════════════════════════════════════════════╗'));
  console.log(chalk.bold.magenta('║   Razorpay Webhook Reliability & DX Toolkit — Offline Simulator     ║'));
  console.log(chalk.bold.magenta('╚══════════════════════════════════════════════════════════════════════╝'));
  console.log(chalk.grey(`  Receiver URL : ${WEBHOOK_URL}`));
  console.log(chalk.grey(`  Secret       : ${WEBHOOK_SECRET.slice(0, 8)}${'*'.repeat(WEBHOOK_SECRET.length - 8)}`));
  console.log('');

  // Check receiver is reachable
  console.log(chalk.white('  Checking receiver health…'));
  try {
    const health = await axios.get(`${BASE_URL}/health`, { timeout: 3000 });
    console.log(chalk.green(`  ✅ Receiver is up — ${JSON.stringify(health.data)}\n`));
  } catch (err) {
    console.error(
      chalk.red(
        `  ❌ Could not reach the webhook receiver at ${BASE_URL}.\n` +
          `     Please start it first: node src/server.js\n`
      )
    );
    process.exit(1);
  }

  // Run scenarios sequentially
  const scenario1Data = await scenario1();
  await new Promise((r) => setTimeout(r, 200)); // let processor run

  await scenario2(scenario1Data);
  await new Promise((r) => setTimeout(r, 200));

  await scenario3();
  await new Promise((r) => setTimeout(r, 200));

  await scenario4();
  await new Promise((r) => setTimeout(r, 500)); // wait for async processor

  // ─── Summary ────────────────────────────────────────────────────────────────
  console.log('\n' + chalk.bold.white('═'.repeat(70)));
  console.log(chalk.bold.white(' RESULTS SUMMARY'));
  console.log(chalk.bold.white('═'.repeat(70)));

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass).length;

  results.forEach((r) => {
    const icon = r.pass ? chalk.green('✅') : chalk.red('❌');
    console.log(`  ${icon} ${r.description}`);
  });

  console.log('');
  if (failed === 0) {
    console.log(chalk.bold.green(`  🎉 All ${passed} assertions passed! All 4 scenarios working correctly.\n`));
  } else {
    console.log(
      chalk.bold.red(`  ⚠  ${passed} passed, ${failed} failed. Check the receiver logs above.\n`)
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(chalk.red('Simulator crashed:'), err.message);
  process.exit(1);
});
