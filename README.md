# Razorpay Webhook Reliability & DX Toolkit

> Open Track submission. Fixes the two Razorpay webhook problems that keep showing up in their own SDK issue trackers: signature verification breaking because of JSON re-serialisation, and duplicate processing from at-least-once delivery.

---

## Proof it works

Ran the offline simulator against a live instance of the receiver. 15/15 assertions passed, including the actual signature-bug detection, which is the part that matters:

![Scenario 3: re-serialisation bug detected and diagnosed](docs/media/scenario3-bug-detection.svg)

![Final results: all 15 assertions passed](docs/media/results-summary.svg)

Full unedited terminal output from that run is in [`docs/media/sample-run.log`](docs/media/sample-run.log) if you want to check it line by line.

---

## The problem

Razorpay webhooks use at-least-once delivery with HMAC-SHA256 signatures. Two things keep going wrong for people:

1. **Signature verification fails.** People hash the re-parsed JSON body instead of the raw bytes Razorpay actually signed. Same complaint, three separate SDKs: [razorpay-python #65](https://github.com/razorpay/razorpay-python/issues/65), [razorpay-php #48](https://github.com/razorpay/razorpay-php/issues/48), [razorpay-node #434](https://github.com/razorpay/razorpay-node/issues/434).
2. **Duplicate processing.** At-least-once delivery means retries show up as separate requests. No dedup logic means an app can credit the same payment twice. Razorpay's own docs confirm retries happen with exponential backoff over 24h ([webhook docs](https://razorpay.com/docs/webhooks/validate-test/)).

That's not a one-off complaint, it's the same issue showing up independently across three SDKs, which is why we picked it as something worth fixing at the receiver level instead of making up a problem.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                                                                     │
│   [Razorpay / Replayer]  ──POST /webhook──►  [Webhook Receiver]    │
│                                                      │              │
│                                           ┌──────────▼──────────┐  │
│                                           │ 1. express.raw()    │  │
│                                           │    (raw Buffer)     │  │
│                                           ├─────────────────────┤  │
│                                           │ 2. HMAC-SHA256      │  │
│                                           │    Verification     │  │
│                                           │    (raw bytes ✓)    │  │
│                                           ├─────────────────────┤  │
│                                           │ 3. Dedup Check      │  │
│                                           │    (Postgres PK)    │  │
│                                           ├─────────────────────┤  │
│                                           │ 4. Fast-ack 200     │  │
│                                           │    + enqueue()      │  │
│                                           ├─────────────────────┤  │
│                                           │ 5. Async Worker     │  │
│                                           │    processes event  │  │
│                                           └─────────────────────┘  │
│                                                      │              │
│                                              [PostgreSQL DB]        │
│                                              webhook_events table   │
│                                                                     │
└─────────────────────────────────────────────────────────────────────┘
```

---

## Why This Matters

### Bug #1: signature mismatch

Razorpay signs the **raw HTTP body bytes**. If you parse the body with `express.json()` first and then call `JSON.stringify()` to re-serialise it before hashing, you get different bytes → different HMAC → 400 error.

```js
// ❌ WRONG — body has been re-serialised
app.use(express.json())
// ...
const sig = crypto.createHmac('sha256', secret).update(JSON.stringify(req.body)).digest('hex')

// ✅ CORRECT — raw Buffer from express.raw()
app.post('/webhook', express.raw({ type: 'application/json' }), handler)
// ...
const sig = crypto.createHmac('sha256', secret).update(req.body).digest('hex')
```

The verifier in this repo catches exactly this case and tells you what actually went wrong (see the screenshot above), instead of just saying "invalid signature."

### Bug #2: duplicate processing

Razorpay uses at-least-once delivery, so without dedup logic the same event can get processed twice (double-crediting a payment, for example). Handled here with a Postgres `PRIMARY KEY` constraint, atomic and race-condition-free, plus an `attempts` counter so you can see how many times Razorpay actually retried an event.

---

## File Structure

```
razaro 2/
├── src/
│   ├── server.js       # Express webhook receiver (main entry point)
│   ├── verifier.js     # HMAC-SHA256 signature verification + diagnostics
│   ├── dedup.js        # PostgreSQL-backed deduplication
│   ├── processor.js    # Async event processor (background worker)
│   ├── db.js           # PostgreSQL connection pool + schema init
│   └── logger.js       # Colored diagnostic logger
├── replayer/
│   └── simulate.js     # 4-scenario offline simulator (no Razorpay account needed)
├── docs/
│   ├── DX_PROPOSAL.md  # Proposed SDK error messages + simulator design
│   └── media/          # screenshots + full log from an actual run, see "Proof it works" above
├── .env.example        # Environment variables template
├── package.json
└── README.md
```

---

## Quick Start

### Prerequisites

- Node.js ≥ 18
- PostgreSQL running locally (or a connection URL)

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
# Edit .env with your Postgres connection and webhook secret
```

Minimum `.env`:
```env
WEBHOOK_SECRET=test_webhook_secret_razorpay_local
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/webhook_toolkit
PORT=3000
```

### 3. Create the database

```bash
# In PostgreSQL:
createdb webhook_toolkit

# Then initialise schema:
node src/db.js --init
```

### 4. Start the receiver

```bash
node src/server.js
# Or for auto-reload:
npm run dev
```

You should see:
```
[INFO]  Initialising database schema…
[OK]    Database schema ready.
[OK]    🚀 Webhook receiver listening on http://localhost:3000
```

### 5. Run the simulator (in a new terminal)

```bash
node replayer/simulate.js
# Or:
npm run simulate
```

---

## Simulator Scenarios

```
SCENARIO 1: Valid payloads with correct HMAC signatures
  ✅ payment.authorized → 200 OK
  ✅ payment.authorized → status=accepted
  ✅ order.paid → 200 OK
  ✅ order.paid → status=accepted

SCENARIO 2: Duplicate replay — same event_id resent (Razorpay retry simulation)
  ✅ Duplicate payment.authorized → 200 OK (not rejected)
  ✅ Duplicate payment.authorized → status=duplicate
  ✅ Duplicate order.paid → 200 OK (not rejected)
  ✅ Duplicate order.paid → status=duplicate

SCENARIO 3: Re-serialised body — the #1 HMAC bug
  ✅ Re-serialised body → 400 Bad Request
  ✅ Response contains diagnostic field
  ✅ Diagnostic mentions re-serialisation or raw bytes

  ── Diagnostic Message ──────────────────────────────────
  🔴 CONFIRMED RE-SERIALISATION BUG DETECTED:
    The signature matches the re-serialised JSON, NOT the raw bytes.
    ...

SCENARIO 4: Out-of-order events — order.paid before payment.authorized
  ✅ order.paid (out of order) → 200 OK
  ✅ order.paid (out of order) → status=accepted
  ✅ payment.authorized (late) → 200 OK
  ✅ payment.authorized (late) → status=accepted

🎉 All 15 assertions passed! All 4 scenarios working correctly.
```

---

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/webhook` | Main webhook receiver |
| `GET` | `/health` | Health check + queue length |
| `GET` | `/events` | List recent 50 webhook events |

### Webhook Response Format

**200 OK (new event accepted):**
```json
{
  "status": "accepted",
  "event_id": "evt_abc123",
  "event_type": "payment.authorized",
  "elapsed_ms": 12,
  "request_id": "a1b2c3d4"
}
```

**200 OK (duplicate detected):**
```json
{
  "status": "duplicate",
  "message": "Event already processed. No action taken.",
  "event_id": "evt_abc123",
  "elapsed_ms": 8,
  "request_id": "e5f6g7h8"
}
```

**400 Bad Request (signature failed):**
```json
{
  "error": "Webhook signature verification failed",
  "reason": "Signature verification failed.",
  "diagnostic": "🔴 CONFIRMED RE-SERIALISATION BUG DETECTED:\n  ...",
  "request_id": "i9j0k1l2",
  "docs": "https://razorpay.com/docs/webhooks/validate-reconcile/payment-gateway/"
}
```

---

## Database Schema

```sql
CREATE TABLE webhook_events (
  event_id        VARCHAR(64)  PRIMARY KEY,    -- X-Razorpay-Event-Id (dedup key)
  event_type      VARCHAR(64),                 -- e.g. "payment.authorized"
  received_at     TIMESTAMP    DEFAULT now(),  -- When we received it
  signature_valid BOOLEAN      NOT NULL,       -- Was HMAC valid?
  processed       BOOLEAN      NOT NULL,       -- Has business logic run?
  raw_payload     TEXT,                        -- Full JSON (audit log)
  attempts        INTEGER      NOT NULL        -- How many times Razorpay tried
);
```

---

## DX Proposal

See [`docs/DX_PROPOSAL.md`](docs/DX_PROPOSAL.md) for:
- Proposed SDK error message text (tier 1, 2, 3 diagnostics)
- Design for an official offline simulator CLI
- CI integration example
- Proposed SDK changelog entry

---

## Submission note

Open Track, not one of the AI tracks, on purpose. This project fixes a documented backend reliability problem (webhook signature failures + duplicate processing), and both of those have exact, deterministic fixes. There's nothing here that would benefit from a model in the loop, so I didn't force one in just to check a box.

---

## License

MIT
