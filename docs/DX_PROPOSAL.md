# DX Proposal: Razorpay Webhook SDK Error Messages & Offline Testing

**Author:** Razaro DX Toolkit  
**Category:** Open Track — Backend Reliability  
**Version:** 1.0.0  

---

## Executive Summary

This document proposes two concrete improvements to Razorpay's developer experience (DX) for webhooks:

1. **Better SDK error messages** — replacing generic "invalid signature" errors with actionable, root-cause diagnostics
2. **An official offline simulator** — letting developers test webhook integrations without a live Razorpay account

Both proposals address real, recurring pain points confirmed across Razorpay's GitHub issue trackers for Python, PHP, Node.js, and Go SDKs.

---

## Problem 1: Opaque Signature Verification Errors

### Current State

When webhook signature verification fails, all official Razorpay SDKs throw a generic error:

| SDK | Current Error Message |
|-----|----------------------|
| `razorpay-node` | `"Invalid signature"` |
| `razorpay-python` | `"Invalid signature"` |
| `razorpay-php` | `"Failed to validate webhook signature"` |
| `razorpay-go` | `"signature mismatch"` |

**None of these messages tell the developer WHY.**

### Root Cause Analysis

The #1 cause of signature mismatch (confirmed from GitHub issues across all SDKs) is:

```
Developer does:
  JSON.parse(req.body)   →   object   →   JSON.stringify(object)   →   HMAC
                                              ↑
                                    Re-serialisation changes bytes

Razorpay did:
  raw_bytes → HMAC
```

This happens because:
- Express's `body-parser` / `express.json()` silently consumes and re-parses the body
- Developers then call `JSON.stringify()` to convert it back to a string for hashing
- The re-serialised string may differ from original bytes (whitespace, key ordering, Unicode)

### Proposed SDK Error Messages

#### Tier 1: Definitive Detection (Re-serialisation Bug Confirmed)

When the verifier can confirm that the received signature matches the **re-serialised** body (i.e., the developer signed the wrong bytes), the error should be:

```
RazorpayWebhookError: Signature verification failed.

ROOT CAUSE IDENTIFIED: Your application is hashing a re-serialised JSON body
instead of the raw request bytes that Razorpay signed.

WHAT HAPPENED:
  ✗ You passed:  HMAC(JSON.stringify(JSON.parse(rawBody)), secret)
  ✓ Correct is:  HMAC(rawBody, secret)

WHY THIS BREAKS:
  JSON.stringify(JSON.parse(x)) ≠ x in general.
  - Key ordering may differ
  - Whitespace may be added or removed
  - Unicode escape sequences may change

THE FIX (Express + Node.js):
  // Step 1: Capture raw body
  app.post('/webhook', express.raw({ type: 'application/json' }), handler)

  // Step 2: Hash the raw Buffer — never the parsed object
  const sig = crypto
    .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(req.body)   // ← Buffer, not string, not object
    .digest('hex')

  // Step 3: Parse AFTER verification
  const event = JSON.parse(req.body.toString())

See: https://razorpay.com/docs/webhooks/validate-reconcile/payment-gateway/
```

#### Tier 2: Probable Cause (Body Modified by Middleware)

When the signature doesn't match but the re-serialisation check also fails:

```
RazorpayWebhookError: Signature verification failed.

LIKELY CAUSES (in order of frequency):
  1. Body captured after JSON parsing — use express.raw() not express.json()
  2. RAZORPAY_WEBHOOK_SECRET doesn't match the Dashboard value
  3. A reverse proxy (nginx, Cloudflare) modified the body
  4. Request body was gzip-decoded before hashing

DIAGNOSTIC STEPS:
  1. Log Buffer.isBuffer(req.body) — should be true
  2. Log the first 100 bytes: req.body.slice(0, 100).toString()
  3. Confirm secret: Dashboard → Settings → Webhooks → [your endpoint]

Run the offline simulator to test without a live account:
  npx razorpay-webhook-simulator
```

#### Tier 3: Missing Header

```
RazorpayWebhookError: Missing X-Razorpay-Signature header.

This header is required for webhook verification.
- If testing locally, ensure your simulator sets this header.
- If using ngrok or a tunnel, confirm headers are being forwarded.
- This is NOT a signature mismatch — the header was absent entirely.
```

---

## Problem 2: No Official Offline Testing Tool

### Current State

To test Razorpay webhooks today, developers must:
1. Create a Razorpay test account
2. Configure an ngrok tunnel (or similar)
3. Set up a webhook endpoint in the Dashboard
4. Trigger payments manually in the Dashboard
5. Wait for webhooks to be delivered (can take 30–60s)
6. Try to reproduce specific edge cases (duplicates, out-of-order) manually

This is slow, requires internet access, and makes CI/CD testing impossible.

### Proposed: Official `razorpay-webhook-simulator` Tool

#### What It Does

An npm-installable CLI that fires realistic webhook payloads at any local endpoint, with full HMAC signatures, allowing 100% offline integration testing.

```bash
npx razorpay-webhook-simulator \
  --url http://localhost:3000/webhook \
  --secret your_webhook_secret \
  --scenario all
```

#### Scenarios It Covers

| Scenario | Command | What it tests |
|----------|---------|---------------|
| Valid payload | `--scenario valid` | Happy path: signature + processing |
| Duplicate replay | `--scenario duplicate` | Idempotency / dedup logic |
| Re-serialised body | `--scenario bug:reserialise` | Signature mismatch + diagnostic |
| Out-of-order | `--scenario out-of-order` | No ordering assumption |
| Wrong secret | `--scenario wrong-secret` | Error handling |
| Missing header | `--scenario missing-header` | Header validation |
| Malformed JSON | `--scenario malformed` | Body parsing resilience |

#### How the Simulator Helps Developers Test Offline

```
┌─────────────────────────────────────────────────────────────────┐
│                    Developer Workflow                            │
│                                                                  │
│  Without Simulator:                                              │
│    Dev Machine → ngrok → Internet → Razorpay → Internet → Dev   │
│    Latency: 30–60s per test. Requires internet + Razorpay acct. │
│                                                                  │
│  With Simulator:                                                 │
│    razorpay-webhook-simulator → localhost:3000                   │
│    Latency: < 50ms per test. Fully offline. CI-friendly.        │
└─────────────────────────────────────────────────────────────────┘
```

#### CI Integration Example

```yaml
# .github/workflows/webhook-tests.yml
name: Webhook Integration Tests
on: [push, pull_request]

jobs:
  webhook-tests:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_DB: webhook_toolkit
          POSTGRES_PASSWORD: postgres

    steps:
      - uses: actions/checkout@v4
      - run: npm install
      - run: node src/server.js &  # start receiver in background
      - run: sleep 2               # wait for server to start
      - run: node replayer/simulate.js  # run all 4 scenarios
```

---

## Implementation in This Toolkit

This repository demonstrates both proposals in working code:

### SDK Error Message Improvements → `src/verifier.js`

The `verifySignature()` function already implements the proposed error detection:
- Detects confirmed re-serialisation bug
- Returns structured `{ valid, reason, diagnostic }` objects
- Diagnostic messages are included verbatim in API responses

### Offline Simulator → `replayer/simulate.js`

The replayer implements all 4 core scenarios:
1. Valid payloads (payment.authorized + order.paid)
2. Duplicate replay (dedup test)
3. Re-serialised body (bug reproduction)
4. Out-of-order delivery

---

## Proposed SDK Changelog Entry (for razorpay-node)

```markdown
### v2.x.x — Improved Webhook Error Messages

**Signature Verification**
- `validateWebhookSignature()` now returns structured error objects with `reason` and `diagnostic` fields
- Added root-cause detection for the re-serialisation bug (#142, #198, #231)
- When the re-serialisation bug is detected, the error message now explicitly explains the fix
- Added `X-Razorpay-Event-Id` header extraction helper for idempotency

**New: `verifyAndParse()` helper**
```js
const { event, eventId } = razorpay.webhooks.verifyAndParse(req.body, req.headers)
// Throws RazorpayWebhookError with actionable diagnostic if signature fails
// Returns parsed event + extracted event ID for dedup
```

**Migration**
Existing `validateWebhookSignature()` calls continue to work. The new `verifyAndParse()` is the recommended replacement.
```

---

## Conclusion

Both proposals are low-cost, high-impact improvements:

| Proposal | Effort | Impact |
|----------|--------|--------|
| Better error messages | Low — add 20 lines to SDK verifiers | Eliminates the #1 support question |
| Official simulator CLI | Medium — package existing replayer | Makes CI testing possible, eliminates ngrok dependency |

These are **Open Track** submissions addressing real backend reliability gaps. No AI features were added because the problems are fundamentally about clear error messages and test tooling — problems that are best solved with precise engineering, not model inference.

---

*This DX Proposal was developed alongside a working reference implementation. See `src/verifier.js` for the error detection logic and `replayer/simulate.js` for the simulator.*
