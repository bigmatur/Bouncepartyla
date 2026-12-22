import assert from "node:assert/strict";
import test from "node:test";

import { createMobileAdminPosApi } from "../mobile-admin-pos-api";

const bookingId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const requestId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const paymentId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const payload = {
  bookingId, requestId, amount: 10, method: "cash", baseAmount: 10, tipAmount: 0,
  note: "front desk", expectedTotalAmount: 100, expectedAmountPaid: 90, expectedBalanceDue: 10,
};
const success = {
  success: true, code: "PAYMENT_RECORDED", terminal: true, authoritative: true,
  requestId, bookingId, paymentId, totalAmount: 100,
};

function harness(options: {
  active?: boolean;
  role?: string;
  permissions?: readonly string[];
  result?: unknown;
  error?: unknown;
  rpcResult?: unknown;
  rpcError?: { message: string };
} = {}) {
  const calls: { core: Record<string, unknown>[]; rpc: { name: string; params: Record<string, unknown> }[]; client?: unknown } = {
    core: [], rpc: [],
  };
  const client = {
    auth: { getUser: async (token: string) => ({
      data: { user: token === "valid" ? { id: "actor" } : null },
      error: token === "valid" ? null : new Error("invalid"),
    }) },
    rpc: async (name: string, params: Record<string, unknown>) => {
      calls.rpc.push({ name, params });
      return { data: options.rpcResult ?? success, error: options.rpcError || null };
    },
    from: () => { throw new Error("Unexpected table access"); },
  };
  const api = createMobileAdminPosApi({
    createClient: (_url, _key, config) => { calls.client = config; return client; },
    getUnifiedAccess: async () => ({
      user: { id: "actor" }, isActive: options.active !== false, role: options.role || "admin",
      can: (permission) => (options.permissions || ["payments.create", "bookings.view_financials"]).includes(permission),
    }),
    isStaffRole: (role) => role === "admin",
    addBookingPaymentCore: async (input) => {
      calls.core.push(input);
      if (options.error) throw options.error;
      return options.result ?? success;
    },
  });
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
  return { api, calls, client };
}

function request(body: unknown, token: string | null = "valid") {
  const headers = new Headers({ "content-type": "application/json" });
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  return new Request("https://example.com", { method: "POST", headers, body: JSON.stringify(body) });
}

test("legacy POST preserves inputs and response including Stripe and discount", async () => {
  const result = { bookingId, paymentId: null, stripeCheckoutUrl: "https://stripe.example/checkout" };
  const { api, calls, client } = harness({ result });
  const response = await api.legacyPOST(request({
    bookingId: ` ${bookingId} `, amount: "10", method: "stripe", baseAmount: "8",
    tipAmount: "2", note: "note", discountAmount: "3", discountPassword: "password",
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, data: result });
  assert.deepEqual(calls.core[0], {
    supabase: client, bookingId, amount: 10, method: "stripe", baseAmount: 8,
    tipAmount: 2, note: "note", discountAmount: 3, discountPassword: "password",
    stripeSuccessPath: `/admin/bookings/${bookingId}`, stripeCancelPath: `/admin/bookings/${bookingId}`,
  });
  assert.equal(calls.rpc.length, 0);
});

test("atomic fields never fall back to the legacy payment path", async () => {
  for (const body of [payload, { requestId }, { operation: "status" }, { expectedBalanceDue: null }]) {
    const { api, calls } = harness();
    assert.equal((await api.legacyPOST(request(body))).status, 400);
    assert.equal(calls.core.length, 0);
    assert.equal(calls.rpc.length, 0);
  }
});

test("atomic requests require bearer auth, active staff and both permissions", async () => {
  for (const [options, token, status] of [
    [{}, null, 401], [{}, "expired", 401], [{ active: false }, "valid", 403],
    [{ role: "customer" }, "valid", 403], [{ permissions: [] }, "valid", 403],
    [{ permissions: ["payments.create"] }, "valid", 403],
  ] as const) {
    const { api, calls } = harness(options);
    assert.equal((await api.atomicPOST(request(payload, token))).status, status);
    assert.equal(calls.core.length, 0);
    assert.equal(calls.rpc.length, 0);
  }
  const { api, calls } = harness();
  assert.equal((await api.atomicPOST(request(payload))).status, 200);
  assert.match(JSON.stringify(calls.client), /Bearer valid/);
});

test("atomic execute validates the complete immutable snapshot and narrows its result", async () => {
  for (const body of [
    {}, { requestId }, { ...payload, requestId: null }, { ...payload, requestId: requestId.toUpperCase() },
    { ...payload, bookingId: bookingId.toUpperCase() }, { ...payload, expectedAmountPaid: "90" },
    { ...payload, expectedBalanceDue: -1 }, { ...payload, expectedTotalAmount: 100.001 },
    { ...payload, method: "stripe" }, { ...payload, amount: 0 }, { ...payload, tipAmount: 11 },
    { ...payload, discountAmount: 1 }, { ...payload, operation: "other" },
  ]) {
    const { api, calls } = harness();
    assert.equal((await api.atomicPOST(request(body))).status, 400, JSON.stringify(body));
    assert.equal(calls.core.length, 0);
    assert.equal(calls.rpc.length, 0);
  }
  const { api, calls } = harness();
  const response = await api.atomicPOST(request({ ...payload, actorId: "untrusted" }));
  assert.deepEqual(await response.json(), { success: true, data: {
    success: true, terminal: true, authoritative: true, requestId, bookingId, paymentId, code: "PAYMENT_RECORDED",
  } });
  assert.equal(calls.core[0].requestId, requestId);
  assert.equal(calls.core[0].expectedBalanceDue, 10);
  assert.equal("actorId" in calls.core[0], false);
});

test("status and cancellation use the original snapshot with the bearer client", async () => {
  for (const operation of ["status", "cancel"] as const) {
    const result = { success: false, code: "REQUEST_CANCELLED", terminal: true, authoritative: true, requestId, bookingId };
    const { api, calls } = harness({ rpcResult: result });
    const response = await api.atomicPOST(request({ ...payload, operation, reason: " operator " }));
    assert.deepEqual(await response.json(), { success: true, data: result });
    assert.deepEqual(calls.rpc[0], {
      name: operation === "status" ? "get_admin_pos_payment_request_status_atomic" : "cancel_admin_pos_payment_request_atomic",
      params: {
        p_request_id: requestId, p_booking_id: bookingId, p_amount: 10, p_method: "cash",
        p_tip_amount: 0, p_note: "front desk", p_expected_total_amount: 100,
        p_expected_amount_paid: 90, p_expected_balance_due: 10,
        ...(operation === "cancel" ? { p_reason: "operator" } : {}),
      },
    });
    assert.equal(calls.core.length, 0);
  }
});

test("atomic errors are authoritative only with matching identities; invalid recovery is rejected", async () => {
  for (const code of ["STALE_FINANCIAL_STATE", "REQUEST_CANCELLED"] as const) {
    const error = Object.assign(new Error("conflict"), { code, requestId, bookingId });
    const { api } = harness({ error });
    assert.deepEqual(await (await api.atomicPOST(request(payload))).json(), { success: true, data: {
      success: false, code, requestId, bookingId, terminal: true, authoritative: true,
    } });
    const wrongIdentity = harness({ error: Object.assign(new Error("conflict"), { code, requestId, bookingId: "other" }) });
    assert.equal((await wrongIdentity.api.atomicPOST(request(payload))).status, 400);
  }
  const mismatch = harness({ rpcResult: { ...success, bookingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });
  assert.equal((await mismatch.api.atomicPOST(request({ ...payload, operation: "status" }))).status, 400);
  const conflict = harness({ rpcError: { message: "Payment request ID conflict." } });
  assert.equal((await conflict.api.atomicPOST(request({ ...payload, operation: "status" }))).status, 400);
});