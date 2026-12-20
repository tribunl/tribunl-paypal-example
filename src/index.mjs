// Pay on Complete for PayPal authorize/capture.
//
// Trigger: call settleOnComplete BEFORE you capture the buyer's
// authorization. Tribunl judges the deliverable against a checklist
// locked before the job started. Final complete captures. Reject
// voids the authorization and releases the hold. Error, timeout,
// unsigned, and pending-finality move no money.
//
// Flow (Orders API v2 AUTHORIZE + Payments API v2):
//   1. createAgreementHold: order with intent "AUTHORIZE" on YOUR
//      PayPal account. Buyer approves via the approval link.
//   2. authorizeAgreement: authorize the approved order. Funds are
//      reserved, not captured. You get an authorization id.
//   3. settleOnComplete: judge first. Only a final signed complete
//      captures the authorization (final_capture true). Reject
//      voids it, so there is no charge and no refund to issue.
//
// Honest limits: PayPal and your account hold the money, never
// Tribunl. Tribunl never holds funds, never signs payments, and
// takes no percentage of the job. An authorization is a hold, not
// escrow: it is valid up to 29 days, but captures succeed most
// reliably inside the 3-day honor period. After day 3, reauthorize
// (days 4-29) before capturing, and note a late reauthorization
// may not buy a full fresh honor period because validity still
// ends at day 29. The job plus the 48 hour appeal window should
// fit the honor period where possible, or plan a reauthorization,
// or choose finality "immediate" at agreement time. Sandbox
// authorizations do not expire after 29 days, so sandbox cannot
// prove expiry behavior. Webhooks reconcile state only; a webhook
// never captures.

export const WEBHOOK_EVENT_TYPES = new Set([
  "CHECKOUT.ORDER.APPROVED",
  "PAYMENT.AUTHORIZATION.CREATED",
  "PAYMENT.AUTHORIZATION.VOIDED",
  "PAYMENT.CAPTURE.COMPLETED",
  "PAYMENT.CAPTURE.DENIED",
  "PAYMENT.CAPTURE.REFUNDED",
]);

export const SANDBOX_BASE_URL = "https://api-m.sandbox.paypal.com";
export const LIVE_BASE_URL = "https://api-m.paypal.com";

/** In-memory dedupe store. Use your database in production. */
export function createMemoryStore() {
  const map = new Map();
  return {
    get: (key) => map.get(key),
    set: (key, value) => map.set(key, value),
  };
}

const sharedStore = createMemoryStore();

function requireFields(input, fields) {
  for (const field of fields) {
    if (input[field] === undefined || input[field] === null || input[field] === "") {
      throw new Error(`${field} is required`);
    }
  }
}

function validateMoney({ amount, currency = "USD" }) {
  if (typeof amount !== "string" || !/^\d+\.\d{2}$/.test(amount) || Number(amount) <= 0) {
    throw new Error('amount must be a positive decimal string with two places, e.g. "500.00"');
  }
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("currency must be an uppercase ISO code");
}

/**
 * Step 1, at agreement time: create an AUTHORIZE order on your
 * PayPal account. Send the buyer to approvalUrl. Nothing is
 * reserved until they approve and you authorize (step 2), and
 * nothing is captured until a final complete verdict (step 3).
 * One purchase unit only: PayPal does not support AUTHORIZE intent
 * with more than one purchase unit.
 */
export async function createAgreementHold({
  paypal,
  agreementId,
  amount,
  currency = "USD",
  sellerEmail,
  checklist = "core-research",
  returnUrl,
  cancelUrl,
}) {
  requireFields({ paypal, agreementId }, ["paypal", "agreementId"]);
  validateMoney({ amount, currency });
  const order = await paypal.createOrder(
    {
      intent: "AUTHORIZE",
      purchase_units: [
        {
          reference_id: agreementId,
          custom_id: agreementId,
          invoice_id: agreementId,
          description: `Tribunl Pay on Complete agreement ${agreementId}, checklist ${checklist}`,
          amount: { currency_code: currency, value: amount },
          ...(sellerEmail ? { payee: { email_address: sellerEmail } } : {}),
        },
      ],
      ...(returnUrl || cancelUrl
        ? {
            application_context: {
              ...(returnUrl ? { return_url: returnUrl } : {}),
              ...(cancelUrl ? { cancel_url: cancelUrl } : {}),
            },
          }
        : {}),
    },
    `${agreementId}:create-order`,
  );
  const approvalUrl = order.links?.find((link) => link.rel === "approve")?.href ?? null;
  return { order, orderId: order.id, approvalUrl };
}

/**
 * Step 2, after buyer approval: authorize the order. Funds are
 * reserved for up to 29 days, honor period 3 days. Returns the
 * authorization; keep its id for settleOnComplete.
 */
export async function authorizeAgreement({ paypal, orderId, agreementId, amount, currency = "USD" }) {
  requireFields({ paypal, orderId, agreementId }, ["paypal", "orderId", "agreementId"]);
  if (amount !== undefined) validateMoney({ amount, currency });
  const order = await paypal.authorizeOrder(orderId, `${agreementId}:authorize`);
  const authorization = order.purchase_units?.[0]?.payments?.authorizations?.[0];
  if (!authorization?.id) throw new Error("authorize response carried no authorization; holding");
  if (authorization.status !== "CREATED") {
    throw new Error(`authorization is ${authorization.status}, not CREATED; holding`);
  }
  if (amount !== undefined) {
    if (authorization.amount?.value !== amount || authorization.amount?.currency_code !== currency) {
      throw new Error("authorization amount mismatch; holding");
    }
  }
  return { order, authorization, authorizationId: authorization.id };
}

async function verifyAuthorizationBinding(paypal, expected) {
  const authorization = await paypal.getAuthorization(expected.authorizationId);
  const problems = [];
  if (authorization.amount?.value !== expected.amount) problems.push("amount mismatch");
  if (authorization.amount?.currency_code !== expected.currency) problems.push("currency mismatch");
  if (authorization.custom_id && authorization.custom_id !== expected.agreementId) {
    problems.push("agreement custom_id mismatch");
  }
  if (problems.length) throw new Error(`authorization binding check failed: ${problems.join(", ")}`);
  return authorization;
}

async function captureAuthorization(paypal, expected, store) {
  const key = `agreement:${expected.agreementId}`;
  const record = store.get(key) ?? {};
  if (record.captureId) return record;
  const authorization = await verifyAuthorizationBinding(paypal, expected);
  if (authorization.status !== "CREATED") {
    throw new Error(`authorization is ${authorization.status}, not CREATED; holding`);
  }
  const capture = await paypal.captureAuthorization(
    expected.authorizationId,
    {
      amount: { currency_code: expected.currency, value: expected.amount },
      final_capture: true,
      invoice_id: expected.agreementId,
      note_to_payer: "Captured on final signed Tribunl complete verdict.",
    },
    `${expected.agreementId}:capture`,
  );
  if (!capture?.id) throw new Error("capture returned no id; holding");
  record.captureId = capture.id;
  record.captureStatus = capture.status ?? null;
  store.set(key, record);
  return record;
}

/**
 * Step 3, at delivery: judge, then settle. Complete inside the
 * 48 hour appeal window returns pending-finality and captures
 * nothing; call result.finalize() after the deadline or with a
 * real appeal waiver. Reject voids the authorization. Any other
 * hold leaves the authorization in place so judging can be
 * retried inside its validity window. Duplicate calls with the
 * same agreementId settle once.
 */
export async function settleOnComplete({
  paypal,
  client,
  apiKey,
  authorizationId,
  agreementId,
  amount,
  currency = "USD",
  sellerEmail,
  checklist = "core-research",
  brief,
  deliverable,
  sources,
  jobValueUsd,
  finality = "appeal-window",
  appealWaived = false,
  store = sharedStore,
}) {
  requireFields(
    { paypal, authorizationId, agreementId, brief, deliverable },
    ["paypal", "authorizationId", "agreementId", "brief", "deliverable"],
  );
  validateMoney({ amount, currency });
  const expected = { authorizationId, agreementId, amount, currency };
  const key = `agreement:${agreementId}`;
  const prior = store.get(key);
  if (prior?.settledResult) return prior.settledResult;
  if (prior?.settling) return prior.settling;

  const settling = (async () => {
    const tribunl = client ?? new (await import("@tribunl/sdk")).TribunlClient({ apiKey });
    const result = await tribunl.payOnComplete({
      checklist,
      brief,
      deliverable,
      sources,
      jobValueUsd,
      finality,
      appealWaived,
      agreementId,
      idempotencyKey: agreementId,
      rail: "paypal",
      railJobId: authorizationId,
      seller: sellerEmail ?? null,
      release: async () => {
        const record = store.get(key) ?? {};
        record.releaseAuthorized = true;
        store.set(key, record);
        return captureAuthorization(paypal, expected, store);
      },
    });

    let paypalAction = "none";
    if (result.state === "released") paypalAction = "captured";
    if (result.state === "pending-finality") paypalAction = "none-pending-finality";
    if (result.state === "held" && result.verdict?.verdict === "reject") {
      try {
        const authorization = await verifyAuthorizationBinding(paypal, expected);
        if (authorization.status === "CREATED") {
          await paypal.voidAuthorization(authorizationId, `${agreementId}:void`);
        }
        paypalAction = "authorization-voided";
      } catch (error) {
        paypalAction = "void-failed";
        result.error = [result.error, `void failed: ${error.message}`].filter(Boolean).join("; ");
      }
    }

    const wrapped = {
      ...result,
      paypalAction,
      finalize: async (options) => {
        const finalized = await result.finalize(options);
        return {
          ...finalized,
          paypalAction: finalized.state === "released" ? "captured" : paypalAction,
        };
      },
    };
    if (result.state === "released" || paypalAction === "authorization-voided") {
      const record = store.get(key) ?? {};
      record.settledResult = wrapped;
      store.set(key, record);
    }
    return wrapped;
  })();

  const record = store.get(key) ?? {};
  record.settling = settling;
  store.set(key, record);
  try {
    return await settling;
  } finally {
    const current = store.get(key) ?? {};
    delete current.settling;
    store.set(key, current);
  }
}

/**
 * Retry capture after release-failed. Fails closed unless the
 * release callback already ran, which only happens on a final
 * signed complete verdict. Never re-judges. If the honor period
 * has passed, reauthorize first (days 4-29) and retry against
 * the new authorization id PayPal returns.
 */
export async function retryRelease({
  paypal,
  authorizationId,
  agreementId,
  amount,
  currency = "USD",
  store = sharedStore,
}) {
  requireFields({ paypal, authorizationId, agreementId }, ["paypal", "authorizationId", "agreementId"]);
  validateMoney({ amount, currency });
  const record = store.get(`agreement:${agreementId}`);
  if (!record?.releaseAuthorized) {
    throw new Error("release was never authorized by a final complete verdict; holding");
  }
  return captureAuthorization(paypal, { authorizationId, agreementId, amount, currency }, store);
}

/**
 * Webhook helper. Verifies the event through PayPal's
 * verify-webhook-signature API using the transmission headers and
 * your webhook id, dedupes by event id, and reconciles only.
 * A webhook never captures or voids; only the verdict path does.
 */
export async function handlePayPalWebhook({ paypal, headers, event, webhookId, store = sharedStore, onEvent }) {
  requireFields({ paypal, headers, event, webhookId }, ["paypal", "headers", "event", "webhookId"]);
  const lower = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  let verification;
  try {
    verification = await paypal.verifyWebhookSignature({
      auth_algo: lower["paypal-auth-algo"],
      cert_url: lower["paypal-cert-url"],
      transmission_id: lower["paypal-transmission-id"],
      transmission_sig: lower["paypal-transmission-sig"],
      transmission_time: lower["paypal-transmission-time"],
      webhook_id: webhookId,
      webhook_event: event,
    });
  } catch (error) {
    return { ok: false, status: 400, reason: `signature verification failed: ${error.message}` };
  }
  if (verification?.verification_status !== "SUCCESS") {
    return { ok: false, status: 400, reason: "signature verification failed" };
  }
  const key = `webhook:${event.id}`;
  if (store.get(key)) return { ok: true, status: 200, duplicate: true, type: event.event_type };
  store.set(key, { receivedAt: new Date().toISOString() });
  const resource = event.resource ?? {};
  const summary = {
    ok: true,
    status: 200,
    duplicate: false,
    type: event.event_type,
    known: WEBHOOK_EVENT_TYPES.has(event.event_type),
    resourceId: resource.id ?? null,
    agreementId: resource.custom_id ?? resource.invoice_id ?? null,
  };
  if (summary.known && onEvent) await onEvent(event, summary);
  return summary;
}

/** Minimal PayPal REST client over fetch. No PayPal SDK dependency. */
export function createPayPalClient({ clientId, clientSecret, baseUrl = SANDBOX_BASE_URL, fetchImpl = fetch }) {
  requireFields({ clientId, clientSecret }, ["clientId", "clientSecret"]);
  let token = null;
  async function accessToken() {
    if (token) return token;
    const response = await fetchImpl(`${baseUrl}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });
    const json = await response.json();
    if (!response.ok || !json.access_token) {
      throw new Error(`PayPal OAuth failed: ${response.status} ${json.error ?? ""}`.trim());
    }
    token = json.access_token;
    return token;
  }
  async function request(method, path, body, requestId) {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await accessToken()}`,
        "Content-Type": "application/json",
        ...(requestId ? { "PayPal-Request-Id": requestId } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 204) return {};
    const json = await response.json();
    if (!response.ok) {
      throw new Error(`PayPal ${method} ${path} failed: ${response.status} ${json.name ?? ""} ${json.message ?? ""}`.trim());
    }
    return json;
  }
  return {
    baseUrl,
    createOrder: (body, requestId) => request("POST", "/v2/checkout/orders", body, requestId),
    authorizeOrder: (orderId, requestId) =>
      request("POST", `/v2/checkout/orders/${orderId}/authorize`, {}, requestId),
    getAuthorization: (authorizationId) => request("GET", `/v2/payments/authorizations/${authorizationId}`),
    captureAuthorization: (authorizationId, body, requestId) =>
      request("POST", `/v2/payments/authorizations/${authorizationId}/capture`, body, requestId),
    voidAuthorization: (authorizationId, requestId) =>
      request("POST", `/v2/payments/authorizations/${authorizationId}/void`, {}, requestId),
    reauthorizeAuthorization: (authorizationId, body, requestId) =>
      request("POST", `/v2/payments/authorizations/${authorizationId}/reauthorize`, body, requestId),
    verifyWebhookSignature: (body) => request("POST", "/v1/notifications/verify-webhook-signature", body),
  };
}

/**
 * Build clients from environment only. Sandbox by default;
 * refuses live PayPal unless TRIBUNL_EXAMPLE_ALLOW_LIVE=1 is set
 * deliberately, so the example cannot spend real money by accident.
 */
export async function clientsFromEnv(env = process.env, fetchImpl = fetch) {
  if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_CLIENT_SECRET) {
    throw new Error("PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET are required (sandbox app for this example)");
  }
  const live = (env.PAYPAL_ENV ?? "sandbox").toLowerCase() === "live";
  if (live && env.TRIBUNL_EXAMPLE_ALLOW_LIVE !== "1") {
    throw new Error("refusing live PayPal; set TRIBUNL_EXAMPLE_ALLOW_LIVE=1 to override deliberately");
  }
  if (!env.TRIBUNL_API_KEY) throw new Error("TRIBUNL_API_KEY is required");
  const { TribunlClient } = await import("@tribunl/sdk");
  return {
    paypal: createPayPalClient({
      clientId: env.PAYPAL_CLIENT_ID,
      clientSecret: env.PAYPAL_CLIENT_SECRET,
      baseUrl: live ? LIVE_BASE_URL : SANDBOX_BASE_URL,
      fetchImpl,
    }),
    client: new TribunlClient({ apiKey: env.TRIBUNL_API_KEY }),
    webhookId: env.PAYPAL_WEBHOOK_ID ?? null,
    sellerEmail: env.PAYPAL_SELLER_EMAIL ?? null,
  };
}
