// HMAC-SHA256 signature verification for Razorpay webhooks.
//
// Razorpay signs the exact bytes it sent. The common mistake (this shows up
// a lot in razorpay-python/php/node issues) is parsing the body then
// re-stringifying it before hashing:
//
//   crypto.createHmac('sha256', secret).update(JSON.stringify(req.body))  // wrong
//   crypto.createHmac('sha256', secret).update(req.body)                  // right, req.body is a Buffer
//
// Re-serialising can reorder keys, change whitespace, or change unicode
// escaping - any of that gives you a different HMAC and a 400.

'use strict';

const crypto = require('crypto');
const logger = require('./logger');

// returns { valid, reason?, diagnostic? } - rawBody must be the unparsed
// Buffer/string, not a parsed object
function verifySignature(rawBody, receivedSig, secret) {
  if (!secret) {
    return {
      valid: false,
      reason: 'WEBHOOK_SECRET is not configured on the server.',
      diagnostic:
        'Set the WEBHOOK_SECRET environment variable to the value shown in ' +
        'your Razorpay Dashboard under Settings → Webhooks.',
    };
  }

  if (!receivedSig) {
    return {
      valid: false,
      reason: 'Missing X-Razorpay-Signature header.',
      diagnostic:
        'Ensure the request includes the X-Razorpay-Signature header. ' +
        'For local testing, the replayer sets this header automatically.',
    };
  }

  // if this isn't a Buffer/string, something upstream already parsed it and
  // the HMAC below will never match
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
    // check if the mismatch is the re-serialisation bug specifically: hash
    // the re-serialised JSON too and see if THAT matches instead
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
        // yep, that's it - they hashed the re-serialised JSON, not raw bytes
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

// constant-time compare so we're not leaking timing info on the signature check
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

module.exports = { verifySignature };
