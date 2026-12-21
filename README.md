# Pay on Complete with PayPal

Your agent said it is done. Is it?

Call Tribunl before you capture the buyer's PayPal authorization.
The deliverable is judged inside a TEE against a checklist locked
before the job started. Complete captures. Reject voids the hold.
Nothing moves on error, timeout, unsigned verdict, or pending
finality.

The flow is PayPal Orders API v2 with intent `AUTHORIZE`, then
Payments API v2 capture: the buyer's funds are reserved on your
PayPal account at agreement time, and only a final signed complete
verdict captures them. Reject voids the authorization, so there is
no charge and no refund to issue.

## Install

```bash
npm install @tribunl/sdk
```

No PayPal SDK dependency: the example talks to the PayPal REST API
over `fetch`. Credentials come from the environment only. Copy
`.env.example` to `.env` and use a sandbox app. The example
defaults to sandbox (`api-m.sandbox.paypal.com`) and refuses live
PayPal unless `TRIBUNL_EXAMPLE_ALLOW_LIVE=1` is set deliberately.

## 1. Authorize at agreement time

```js
import { authorizeAgreement, clientsFromEnv, createAgreementHold } from "./src/index.mjs";

const { paypal, client, sellerEmail } = await clientsFromEnv();

const hold = await createAgreementHold({
  paypal,
  agreementId: "job-100",
  amount: "500.00",
  sellerEmail,
  checklist: "core-research",
});
// Send the buyer to hold.approvalUrl. After they approve:
const { authorizationId } = await authorizeAgreement({
  paypal,
  orderId: hold.orderId,
  agreementId: "job-100",
  amount: "500.00",
});
// Funds reserved, not captured. Keep authorizationId.
```

## 2. Judge and settle at delivery

```js
import { settleOnComplete } from "./src/index.mjs";

const result = await settleOnComplete({
  paypal,
  client,
  authorizationId,
  agreementId: "job-100",
  amount: "500.00",
  sellerEmail,
  checklist: "core-research",
  brief, deliverable, sources,
  jobValueUsd: 500,
});

if (result.state === "released") {
  // Captured. result.receipt is the Release Signal.
} else if (result.state === "pending-finality") {
  // Complete, inside the 48 hour appeal window. Nothing captured.
  // After the deadline, or with a recorded appeal waiver:
  // await result.finalize();
} else if (result.paypalAction === "authorization-voided") {
  // Reject. Hold released, buyer never charged.
} else {
  // Held. result.receipt.reason says why. The authorization stays
  // in place so judging can be retried inside its validity window.
}
```

Before capturing or voiding, the example re-reads the
authorization and checks amount, currency, and agreement binding.
Any mismatch holds. Every PayPal call carries a derived
`PayPal-Request-Id` (`job-100:create-order`, `:authorize`,
`:capture`, `:void`), duplicate settles run once, and
`retryRelease()` after a partial failure captures only if a final
complete verdict already authorized release.

## 3. Webhooks reconcile, never release

```js
import { handlePayPalWebhook } from "./src/index.mjs";

app.post("/webhooks/paypal", express.json(), async (req, res) => {
  const result = await handlePayPalWebhook({
    paypal,
    headers: req.headers,
    event: req.body,
    webhookId: process.env.PAYPAL_WEBHOOK_ID,
    onEvent: async (event, summary) => updateOrderState(summary),
  });
  res.status(result.status).json(result);
});
```

Verification goes through PayPal's verify-webhook-signature API
with the transmission headers and your webhook id. Event ids are
deduped so retries and replays change nothing twice. A webhook
never captures or voids; only the verdict path does.

## Honest limits

- PayPal and your account hold the money, never Tribunl. Tribunl
  never holds funds, never signs payments, and takes no percentage
  of the job. The verdict fee is flat: $2 core and retail, $25 B2B.
  PayPal fees on capture are yours under your PayPal agreement.
- An authorization is a hold, not escrow. It is valid for up to
  29 days, but captures succeed most reliably inside the 3-day
  honor period. After day 3 you may reauthorize (days 4 to 29)
  before capturing; a reauthorization returns a new authorization
  id, and a late one may not buy a full fresh honor period because
  validity still ends at day 29. Plan the job plus the 48 hour
  appeal window inside the honor period where possible, or plan a
  reauthorization, or choose `finality: "immediate"` at agreement
  time, or capture up front and refund on reject instead.
- `AUTHORIZE` intent supports one purchase unit per order. This
  example is one agreement, one authorization, one final capture.
  Partial and milestone captures are a separate design.
- Sandbox authorizations do not expire after 29 days, so sandbox
  testing cannot prove expiry or honor-period behavior. Test those
  paths with PayPal negative testing and your own timers.
- Finality defaults to the 48 hour appeal window. `immediate` is
  explicit opt-in: it releases on complete, and a later appeal can
  change the record, not money already captured. Refund after
  capture is a separate merchant decision.
- This example is mock-tested. No PayPal account was used, no live
  or sandbox payment has been made with it yet, and it claims no
  PayPal listing or endorsement.

## Test

```bash
npm test
```

Mock judge, mock PayPal. No account, no spend, no signing. The test suite has 9 tests in `test/example.test.mjs`.

## License

MIT. See [LICENSE](LICENSE).
