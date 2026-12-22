import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { parseAtomicPosRecoveryResult } from "../admin-pos-recovery-result";
import { isExactPendingAdminPosPayment, isPendingAdminPosPayment, type PendingAdminPosPayment } from "../admin-pos-pending-payment";

const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const BOOKING_ID = "22222222-2222-4222-8222-222222222222";
const PAYMENT_ID = "33333333-3333-4333-8333-333333333333";
const ACTOR_ID = "44444444-4444-4444-8444-444444444444";

function pending(overrides: Partial<PendingAdminPosPayment> = {}): PendingAdminPosPayment {
  return { version: 1, requestId: REQUEST_ID, actorId: ACTOR_ID, bookingId: BOOKING_ID, method: "cash", amount: 10, baseAmount: 10, tipAmount: 0, note: "", createdAt: "2026-12-19T00:00:00Z", expectedTotalAmount: 100, expectedAmountPaid: 90, expectedBalanceDue: 10, ...overrides };
}
function success() {
  return { success: true, code: "PAYMENT_RECORDED", terminal: true, authoritative: true, requestId: REQUEST_ID, bookingId: BOOKING_ID, paymentId: PAYMENT_ID };
}

test("actual SQL success contract is accepted", () => assert.equal(parseAtomicPosRecoveryResult(success(), REQUEST_ID, BOOKING_ID).success, true));
test("mismatched booking ID is rejected", () => assert.throws(() => parseAtomicPosRecoveryResult({ ...success(), bookingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, REQUEST_ID, BOOKING_ID)));
test("success string false is rejected", () => assert.throws(() => parseAtomicPosRecoveryResult({ ...success(), success: "false" }, REQUEST_ID, BOOKING_ID)));
test("stale explicit false semantics are rejected", () => assert.throws(() => parseAtomicPosRecoveryResult({ success: false, code: "STALE_FINANCIAL_STATE", terminal: false, authoritative: false, requestId: REQUEST_ID, bookingId: BOOKING_ID }, REQUEST_ID, BOOKING_ID)));
test("success unknown code is rejected", () => assert.throws(() => parseAtomicPosRecoveryResult({ ...success(), code: "UNKNOWN" }, REQUEST_ID, BOOKING_ID)));
test("cancellation replay requires authoritative terminal contract", () => {
  assert.equal(parseAtomicPosRecoveryResult({ success: false, code: "REQUEST_CANCELLED", terminal: true, authoritative: true, requestId: REQUEST_ID, bookingId: BOOKING_ID }, REQUEST_ID, BOOKING_ID).success, false);
  assert.throws(() => parseAtomicPosRecoveryResult({ success: false, code: "REQUEST_CANCELLED", terminal: false, authoritative: false, requestId: REQUEST_ID, bookingId: BOOKING_ID }, REQUEST_ID, BOOKING_ID));
});
test("REQUEST_NOT_REGISTERED is non-terminal", () => {
  const result = parseAtomicPosRecoveryResult({ success: false, code: "REQUEST_NOT_REGISTERED", terminal: false, authoritative: false, requestId: REQUEST_ID, bookingId: BOOKING_ID }, REQUEST_ID, BOOKING_ID);
  assert.equal(result.terminal, false);
  assert.equal(result.authoritative, false);
});
test("cross-tab replacement is rejected", () => {
  assert.equal(isExactPendingAdminPosPayment(pending(), ACTOR_ID, BOOKING_ID, REQUEST_ID), true);
  assert.equal(isExactPendingAdminPosPayment(pending({ requestId: "55555555-5555-4555-8555-555555555555" }), ACTOR_ID, BOOKING_ID, REQUEST_ID), false);
});
test("actor booking and payload conflicts rejected", () => {
  assert.equal(isPendingAdminPosPayment(pending({ actorId: "66666666-6666-4666-8666-666666666666" }), ACTOR_ID, BOOKING_ID), false);
  assert.equal(isPendingAdminPosPayment(pending({ bookingId: "77777777-7777-4777-8777-777777777777" }), ACTOR_ID, BOOKING_ID), false);
  assert.equal(isPendingAdminPosPayment(pending({ amount: 10.001 }), ACTOR_ID, BOOKING_ID), false);
});
test("partial snapshots, Stripe, and mismatched amount splits are rejected", () => {
  assert.equal(isPendingAdminPosPayment(pending({ expectedBalanceDue: undefined }), ACTOR_ID, BOOKING_ID), false);
  assert.equal(isPendingAdminPosPayment(pending({ method: "stripe" }), ACTOR_ID, BOOKING_ID), false);
  assert.equal(isPendingAdminPosPayment(pending({ baseAmount: 9 }), ACTOR_ID, BOOKING_ID), false);
});
test("retry exact snapshot clears without nested lock acquisition", async () => {
  const storage = new Map<string, string>();
  const key = `admin-pos-pending:v1:${ACTOR_ID}:${BOOKING_ID}`;
  storage.set(key, JSON.stringify(pending()));
  Object.defineProperty(globalThis, "window", { value: { localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
  } }, configurable: true });
  Object.defineProperty(globalThis, "navigator", { value: { locks: { request: async (_k: string, op: () => unknown | Promise<unknown>) => op() } }, configurable: true });
  const { withAdminPosPaymentLock, clearPendingAdminPosPaymentUnlocked } = await import("../admin-pos-pending-payment");
  await Promise.race([
    withAdminPosPaymentLock(ACTOR_ID, BOOKING_ID, () => clearPendingAdminPosPaymentUnlocked(ACTOR_ID, BOOKING_ID, REQUEST_ID)),
    new Promise((_, reject) => setTimeout(() => reject(new Error("lock timeout")), 1000)),
  ]);
  assert.equal(storage.has(key), false);
});
test("replacement before clear is not removed", async () => {
  const storage = new Map<string, string>();
  const key = `admin-pos-pending:v1:${ACTOR_ID}:${BOOKING_ID}`;
  storage.set(key, JSON.stringify(pending({ requestId: "55555555-5555-4555-8555-555555555555" })));
  Object.defineProperty(globalThis, "window", { value: { localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); }, removeItem: (k: string) => { storage.delete(k); } } }, configurable: true });
  const { clearPendingAdminPosPaymentUnlocked } = await import("../admin-pos-pending-payment");
  assert.equal(clearPendingAdminPosPaymentUnlocked(ACTOR_ID, BOOKING_ID, REQUEST_ID), false);
  assert.equal(storage.has(key), true);
});
test("migration 198 canonical note and authoritative terminal contract", () => {
  const sql = fs.readFileSync(path.resolve(process.cwd(), "supabase/migrations/198_fin_fix_006d_atomic_pos_payment_recovery_and_cancellation.sql"), "utf8");
  assert.match(sql, /jsonb_typeof\(v_request\.request_payload -> 'note'\)/);
  assert.match(sql, /btrim\(v_request\.request_payload ->> 'note'\)/);
  assert.match(sql, /PAYMENT_RECORDED/);
  assert.match(sql, /REQUEST_CANCELLED/);
  assert.match(sql, /authoritative', true/);
});