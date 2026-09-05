/**
 * verifier.js — Razorpay HMAC-SHA256 webhook signature verification
 *
 * ─── WHY RAW BYTES MATTER ────────────────────────────────────────────────────
 * Razorpay computes the signature over the exact bytes it sent in the HTTP body.
 * The most common developer mistake (confirmed across razorpay-python/php/node
 * GitHub issues) is:
 *
 *   // ❌ WRONG — body has been parsed and re-serialised
 *   crypto.createHmac('sha256', secret).update(JSON.stringify(req.body)).digest('hex')
 *
 *   // ✅ CORRECT — raw bytes captured via express.raw()
 *   crypto.createHmac('sha256', secret).update(req.body).digest('hex')
 *
 * JSON.stringify re-serialisation can:
 *   1. Reorder object keys
 *   2. Remove whitespace / add whitespace
 *   3. Change Unicode escape sequences
 * Any of these produce a different byte sequence → different HMAC → 400 error.
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

const crypto = require('crypto');
const logger = require('./logger');

/**
 * @typedef {Object} VerificationResult
 * @property {boolean} valid          - Whether the signature matched
 * @property {string}  [reason]       - Human-readable reason for failure (DX)
 * @property {string}  [diagnostic]   - Developer-actionable fix description
 */

/**
 * Verify a Razorpay webhook signature.
 *
 * @param {Buffer|string} rawBody          - The raw request body (must NOT be parsed)
 * @param {string}        receivedSig      - Value of X-Razorpay-Signature header
 * @param {string}        secret           - Webhook secret from Razorpay Dashboard
 * @returns {VerificationResult}
 */
function verifySignature(rawBody, receivedSig, secret) {
  // Guard: secret must be configured
  if (!secret) {
    return {
      valid: false,
      reason: 'WEBHOOK_SECRET is not configured on the server.',
      diagnostic:
        'Set the WEBHOOK_SECRET environment variable to the value shown in ' +
        'your Razorpay Dashboard under Settings → Webhooks.',
    };
  }

  // Guard: signature header must be present
  if (!receivedSig) {
    return {
      valid: false,
      reason: 'Missing X-Razorpay-Signature header.',
      diagnostic:
        'Ensure the request includes the X-Razorpay-Signature header. ' +
        'For local testing, the replayer sets this header automatically.',
    };
  }

  // Guard: rawBody must be a Buffer — if it's a parsed object the HMAC will always fail
  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') {
    logger.diagnostic(
      'rawBody is neither a Buffer nor a string. ' +
        'Did you apply express.json() before the webhook route? ' +
        'Use express.raw({ type: "application/json" }) instead.'
    );
    return {
      valid: false,
      reason: 'Internal configuration error: body was not captured as raw bytes.',
      diagnostic:
        'The webhook route must use express.raw({ type: "application/json" }), ' +
        'NOT express.json(). Check your Express middleware setup.',
    };
  }

  // Compute the expected HMAC-SHA256 signature
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(rawBody) // rawBody is a Buffer — exact bytes Razorpay signed
    .digest('hex');

  // Constant-time comparison to prevent timing attacks
  const signaturesMatch = timingSafeEqual(expectedSig, receivedSig);

  if (!signaturesMatch) {
    // ─── DX Diagnostic ────────────────────────────────────────────────────────
    // Determine if the mismatch is due to re-serialisation (the #1 bug).
    // We detect this by computing the HMAC of the re-serialised JSON and
    // comparing it with the received signature. If THAT matches, we know
    // the developer is hashing the wrong thing.
    let diagnostic =
      'Signature mismatch. Possible causes:\n' +
      '  1. Wrong WEBHOOK_SECRET (check Dashboard → Settings → Webhooks).\n' +
      '  2. Body was re-serialised before hashing (most common cause — see below).\n' +
      '  3. Body was modified by middleware (e.g., a gzip layer, a proxy).\n\n' +
      'FIX: Use express.raw({ type: "application/json" }) on the webhook route ' +
      'and pass req.body (a Buffer) directly to crypto.createHmac().update().\n' +
      'NEVER do: JSON.stringify(JSON.parse(req.body)) before hashing.';

    try {
      const bodyString = rawBody.toString('utf8');
      const reserialised = JSON.stringify(JSON.parse(bodyString));
      const reserialisedSig = crypto
        .createHmac('sha256', secret)
        .update(reserialised)
        .digest('hex');

      if (timingSafeEqual(reserialisedSig, receivedSig)) {
        // Confirmed: the sender hashed the re-serialised JSON, not raw bytes
        diagnostic =
          '🔴 CONFIRMED RE-SERIALISATION BUG DETECTED:\n' +
          '  The signature matches the re-serialised JSON, NOT the raw bytes.\n' +
          '  This is the #1 cause of Razorpay webhook signature failures.\n\n' +
          '  What happened:\n' +
          '    ❌ JSON.parse() → JSON.stringify() was applied before hashing.\n' +
          '    ❌ This changes whitespace and may reorder keys, breaking the HMAC.\n\n' +
          '  The fix (one line):\n' +
          '    ✅ crypto.createHmac("sha256", secret).update(req.body)  // req.body = raw Buffer\n\n' +
          '  Express setup required:\n' +
          '    ✅ app.post("/webhook", express.raw({ type: "application/json" }), handler)\n' +
          '    ❌ app.use(express.json())  ← do NOT apply globally before webhook route';
      }
    } catch (_) {
      // Body is not valid JSON; ignore the re-serialisation check
    }

    logger.diagnostic(diagnostic);

    return {
      valid: false,
      reason: 'Signature verification failed.',
      diagnostic,
    };
  }

  return { valid: true };
}

/**
 * Constant-time string comparison to avoid timing attacks.
 * Falls back gracefully if lengths differ (they can't match anyway).
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

module.exports = { verifySignature };
