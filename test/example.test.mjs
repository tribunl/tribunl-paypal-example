import assert from "node:assert/strict";
import test from "node:test";

import { TribunlClient } from "@tribunl/sdk";
import {
  authorizeAgreement,
  clientsFromEnv,
  createAgreementHold,
  createMemoryStore,
  handlePayPalWebhook,
  retryRelease,
  settleOnComplete,
} from "../src/index.mjs";

const AGREEMENT = "job-100";
const AMOUNT = "500.00";

function mockBridge(verdict = "complete", judgedHoursAgo = 49) {
  return async (_url, init) => {
    const reply = (json) => ({ status: 200, text: async () => JSON.stringify(json) });
    if ((init?.method ?? "GET") === "POST") return reply({ result: { task: { id: "task-1" } } });
    return reply({
      id: "task-1",
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [
        { name: "tribunl-verdict-text", parts: [{ text: `${verdict}: summary` }] },
        { name: "tribunl-verdict-data", parts: [{ data: {
          verdict,
          leaf: "0x" + "ab".repeat(32),
          rubricVersion: "core@1.0.0",
          receiptUrl: "https://thetribunl.com/verdicts/task-1",
          tvfSigner: "0x2e00640fb3a1bef2a12dbe6c77a995178c782f43",
          evidenceBundle: {
            jobId: 9000000012, verdict,
            evidenceHash: "0x" + "11".repeat(32),
            evaluator: "0xEE06d152480b1D5A99047E803018F0B4B8ccd1d1",
            judgedAt: new Date(Date.now() - judgedHoursAgo * 3600 * 1000).toISOString(),
            checks: [{ id: "claims-cited", result: "pass", detail: "ok" }],
          },
        } }] },
      ],
    });
  };
}

function mockPayPal(overrides = {}) {
  const calls = [];
  const authorization = {
    id: "AUTH-123",
    status: "CREATED",
    amount: { currency_code: "USD", value: AMOUNT },
    custom_id: AGREEMENT,
    ...overrides.authorization,
  };
  return {
    calls,
    authorization,
    createOrder: async (body, requestId) => {
      calls.push({ method: "createOrder", body, requestId });
      return { id: "ORDER-123", status: "CREATED", links: [{ rel: "approve", href: "https://sandbox.example/approve" }] };
    },
    authorizeOrder: async (orderId, requestId) => {
      calls.push({ method: "authorizeOrder", orderId, requestId });
      return { id: orderId, status: "COMPLETED", purchase_units: [{ payments: { authorizations: [authorization] } }] };
    },
    getAuthorization: async (id) => {
      calls.push({ method: "getAuthorization", id });
      return authorization;
    },
    captureAuthorization: async (id, body, requestId) => {
      calls.push({ method: "captureAuthorization", id, body, requestId });
      if (overrides.captureError) throw new Error(overrides.captureError);
      authorization.status = "CAPTURED";
      return { id: "CAP-123", status: "COMPLETED", amount: body.amount };
    },
    voidAuthorization: async (id, requestId) => {
      calls.push({ method: "voidAuthorization", id, requestId });
      authorization.status = "VOIDED";
      return {};
    },
    verifyWebhookSignature: async (body) => {
      calls.push({ method: "verifyWebhookSignature", body });
      return { verification_status: body.transmission_sig === "good" ? "SUCCESS" : "FAILURE" };
    },
  };
}

const baseInput = (overrides = {}) => ({
  paypal: mockPayPal(),
  client: new TribunlClient({ apiKey: "test-key", fetch: mockBridge() }),
  authorizationId: "AUTH-123",
  agreementId: AGREEMENT,
  amount: AMOUNT,
  brief: "Research memo",
  deliverable: "Memo text",
  sources: [],
  jobValueUsd: 500,
  store: createMemoryStore(),
  ...overrides,
});

const methods = (paypal) => paypal.calls.map((c) => c.method);

test("hold creates AUTHORIZE order with agreement binding", async () => {
  const paypal = mockPayPal();
  const hold = await createAgreementHold({
    paypal, agreementId: AGREEMENT, amount: AMOUNT, sellerEmail: "seller@example.com",
  });
  assert.equal(hold.orderId, "ORDER-123");
  assert.equal(hold.approvalUrl, "https://sandbox.example/approve");
  const create = paypal.calls[0];
  assert.equal(create.body.intent, "AUTHORIZE");
  assert.equal(create.body.purchase_units.length, 1);
  assert.equal(create.body.purchase_units[0].custom_id, AGREEMENT);
  assert.equal(create.body.purchase_units[0].amount.value, AMOUNT);
  assert.equal(create.requestId, `${AGREEMENT}:create-order`);
});

test("authorize extracts authorization and checks amount", async () => {
  const paypal = mockPayPal();
  const result = await authorizeAgreement({
    paypal, orderId: "ORDER-123", agreementId: AGREEMENT, amount: AMOUNT,
  });
  assert.equal(result.authorizationId, "AUTH-123");
  await assert.rejects(
    authorizeAgreement({ paypal: mockPayPal(), orderId: "ORDER-123", agreementId: AGREEMENT, amount: "900.00" }),
    /amount mismatch/,
  );
});

test("final complete captures once, duplicate settle does not recapture", async () => {
  const input = baseInput();
  const result = await settleOnComplete(input);
  assert.equal(result.state, "released");
  assert.equal(result.paypalAction, "captured");
  const capture = input.paypal.calls.find((c) => c.method === "captureAuthorization");
  assert.equal(capture.body.amount.value, AMOUNT);
  assert.equal(capture.body.final_capture, true);
  assert.equal(capture.requestId, `${AGREEMENT}:capture`);
  const again = await settleOnComplete(input);
  assert.equal(again.state, "released");
  assert.equal(methods(input.paypal).filter((m) => m === "captureAuthorization").length, 1);
});

test("complete inside appeal window captures nothing until finalize", async () => {
  const input = baseInput({
    client: new TribunlClient({ apiKey: "test-key", fetch: mockBridge("complete", 1) }),
  });
  const result = await settleOnComplete(input);
  assert.equal(result.state, "pending-finality");
  assert.equal(result.paypalAction, "none-pending-finality");
  assert.deepEqual(methods(input.paypal), []);
  const finalized = await result.finalize({ appealWaived: true });
  assert.equal(finalized.state, "released");
  assert.equal(finalized.paypalAction, "captured");
  assert.equal(methods(input.paypal).filter((m) => m === "captureAuthorization").length, 1);
});

test("reject voids the authorization, never captures", async () => {
  const input = baseInput({
    client: new TribunlClient({ apiKey: "test-key", fetch: mockBridge("reject") }),
  });
  const result = await settleOnComplete(input);
  assert.equal(result.state, "held");
  assert.equal(result.paypalAction, "authorization-voided");
  assert.ok(methods(input.paypal).includes("voidAuthorization"));
  assert.ok(!methods(input.paypal).includes("captureAuthorization"));
});

test("binding mismatch holds: no capture, no void", async () => {
  const paypal = mockPayPal({ authorization: { amount: { currency_code: "USD", value: "900.00" } } });
  const result = await settleOnComplete(baseInput({ paypal }));
  assert.equal(result.state, "release-failed");
  assert.match(result.error, /amount mismatch/);
  assert.ok(!methods(paypal).includes("captureAuthorization"));
  assert.ok(!methods(paypal).includes("voidAuthorization"));
});

test("capture failure retries after final complete, gate fails closed otherwise", async () => {
  const store = createMemoryStore();
  const failing = mockPayPal({ captureError: "authorization expired" });
  const result = await settleOnComplete(baseInput({ paypal: failing, store }));
  assert.equal(result.state, "release-failed");
  const retryPayPal = mockPayPal();
  const record = await retryRelease({
    paypal: retryPayPal, authorizationId: "AUTH-123", agreementId: AGREEMENT, amount: AMOUNT, store,
  });
  assert.equal(record.captureId, "CAP-123");
  await assert.rejects(
    retryRelease({
      paypal: mockPayPal(), authorizationId: "AUTH-123", agreementId: "never-judged",
      amount: AMOUNT, store: createMemoryStore(),
    }),
    /never authorized/,
  );
});

test("webhook verifies via PayPal, dedupes replay, rejects forgery", async () => {
  const paypal = mockPayPal();
  const store = createMemoryStore();
  const event = {
    id: "WH-1", event_type: "PAYMENT.AUTHORIZATION.CREATED",
    resource: { id: "AUTH-123", custom_id: AGREEMENT },
  };
  const headers = {
    "paypal-auth-algo": "SHA256withRSA", "paypal-cert-url": "https://api.sandbox.paypal.com/cert",
    "paypal-transmission-id": "t-1", "paypal-transmission-sig": "good",
    "paypal-transmission-time": "2026-12-20T00:00:00Z",
  };
  const first = await handlePayPalWebhook({ paypal, headers, event, webhookId: "WHID", store });
  assert.equal(first.ok, true);
  assert.equal(first.agreementId, AGREEMENT);
  const replay = await handlePayPalWebhook({ paypal, headers, event, webhookId: "WHID", store });
  assert.equal(replay.duplicate, true);
  const forged = await handlePayPalWebhook({
    paypal, headers: { ...headers, "paypal-transmission-sig": "bad" },
    event: { ...event, id: "WH-2" }, webhookId: "WHID", store,
  });
  assert.equal(forged.ok, false);
  assert.equal(forged.status, 400);
});

test("env clients default sandbox and refuse live without override", async () => {
  const env = { PAYPAL_CLIENT_ID: "id", PAYPAL_CLIENT_SECRET: "secret", TRIBUNL_API_KEY: "k" };
  const { paypal } = await clientsFromEnv(env, async () => { throw new Error("no network in test"); });
  assert.equal(paypal.baseUrl, "https://api-m.sandbox.paypal.com");
  await assert.rejects(clientsFromEnv({ ...env, PAYPAL_ENV: "live" }), /refusing live PayPal/);
});
