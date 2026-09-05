# Razorpay Webhook Reliability & DX Toolkit

> **Open Track Submission** — Solving the two most documented Razorpay webhook pain points: signature mismatch due to JSON re-serialisation, and duplicate event processing from at-least-once delivery.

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

### Bug #1: Signature Mismatch (the most common Razorpay issue)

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

This toolkit's verifier **detects** this bug and tells you exactly what went wrong.

### Bug #2: Duplicate Processing

Razorpay uses at-least-once delivery. Without deduplication, the same event can be processed multiple times (e.g., double-crediting a payment). This toolkit uses a PostgreSQL `PRIMARY KEY` constraint for atomic, race-condition-free deduplication.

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
│   └── DX_PROPOSAL.md  # Proposed SDK error messages + simulator design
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

## Submission Note

This is an **Open Track** submission addressing real backend reliability gaps:

- **Project 2** solves the documented #1 Razorpay webhook pain point (re-serialisation causing HMAC failures) and the #2 pain point (duplicate processing from at-least-once delivery)
- AI was not incorporated because these problems are fundamentally about precise error messages and test tooling — engineering problems with clear, deterministic solutions that don't benefit from probabilistic inference

---

## License

MIT
