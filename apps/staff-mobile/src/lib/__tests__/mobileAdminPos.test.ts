import assert from "node:assert/strict";
import test from "node:test";
import { createMobilePaymentOperationState, financialSnapshotsMatch, isMobilePaymentContextCurrent, mobilePaymentActorMatches, parseFinancialSnapshot, parseMobileAtomicEnvelope, type MobileAtomicOutcome, type MobilePendingAdminPayment } from "../mobileAdminPosContract";
import { createMobileAdminPosPendingStore, type AsyncKeyValueStorage } from "../mobileAdminPosPending";
import { createMobileAdminPosCoordinator, refreshAfterTerminalOutcome } from "../mobileAdminPosCoordinator";

const ENVIRONMENT = "https://mobile.example|https://project.supabase.co";
const ACTOR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOOKING = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const REQUEST = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const PAYMENT = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const pending = (): MobilePendingAdminPayment => ({ version: 1, environmentKey: ENVIRONMENT, actorId: ACTOR, bookingId: BOOKING, createdAt: "2026-12-20T00:00:00.000Z", payload: { bookingId: BOOKING, requestId: REQUEST, amount: 10, baseAmount: 10, tipAmount: 0, method: "cash", note: "counter", expectedTotalAmount: 100, expectedAmountPaid: 90, expectedBalanceDue: 10 } });
const recorded = (): MobileAtomicOutcome => ({ success: true, code: "PAYMENT_RECORDED", terminal: true, authoritative: true, requestId: REQUEST, bookingId: BOOKING, paymentId: PAYMENT });
class MemoryStorage implements AsyncKeyValueStorage {
  values = new Map<string, string>();
  failRemovals = false;
  async getItem(key: string) { return this.values.get(key) ?? null; }
  async setItem(key: string, value: string) { this.values.set(key, value); }
  async removeItem(key: string) { if (this.failRemovals) throw new Error("remove unavailable"); this.values.delete(key); }
}
function harness(storage = new MemoryStorage(), execute: (p: MobilePendingAdminPayment) => Promise<MobileAtomicOutcome> = async () => recorded()) {
  const store = createMobileAdminPosPendingStore(storage, ENVIRONMENT);
  const calls: MobilePendingAdminPayment[] = [];
  const coordinator = createMobileAdminPosCoordinator(store, {
    execute: async p => { calls.push(p); return execute(p); },
    status: async () => ({ success: false, code: "REQUEST_IN_PROGRESS", terminal: false, authoritative: true, requestId: REQUEST, bookingId: BOOKING }),
    cancel: async () => ({ success: false, code: "REQUEST_CANCELLED", terminal: true, authoritative: true, requestId: REQUEST, bookingId: BOOKING }),
  });
  return { store, coordinator, calls, storage };
}
test("snapshot parsing fails closed and compares every financial field", () => {
  const baseline = parseFinancialSnapshot({ totalAmount: "100.00", amountPaid: 90, balanceDue: "10" });
  assert.throws(() => parseFinancialSnapshot({ totalAmount: 100, amountPaid: null, balanceDue: 0 }));
  assert.equal(financialSnapshotsMatch(baseline, { ...baseline }), true);
  for (const field of ["totalAmount", "amountPaid", "balanceDue"] as const) assert.equal(financialSnapshotsMatch(baseline, { ...baseline, [field]: baseline[field] + 1 }), false);
});
test("authoritative response and actor identities must match", () => {
  assert.equal(mobilePaymentActorMatches(ACTOR, ACTOR), true);
  assert.equal(mobilePaymentActorMatches(ACTOR, OTHER), false);
  assert.equal(parseMobileAtomicEnvelope({ success: true, data: recorded() }, REQUEST, BOOKING).success, true);
  assert.throws(() => parseMobileAtomicEnvelope({ success: true, data: { ...recorded(), bookingId: OTHER } }, REQUEST, BOOKING));
  assert.throws(() => parseMobileAtomicEnvelope({ success: true, data: { ...recorded(), authoritative: false } }, REQUEST, BOOKING));
});
test("snapshot drift rejects before storage or transport", async () => {
  const h = harness();
  const result = await h.coordinator.beginIfSnapshotMatches(pending(), { totalAmount: 100, amountPaid: 90, balanceDue: 10 }, { totalAmount: 101, amountPaid: 90, balanceDue: 10 });
  assert.equal(result.snapshotChanged, true); assert.equal(h.calls.length, 0); assert.equal(await h.store.getActive(ACTOR), null);
});
test("lost response retains exact immutable request across restart and retry", async () => {
  const storage = new MemoryStorage();
  const first = harness(storage, async () => { throw new Error("response lost"); });
  const result = await first.coordinator.begin(pending());
  assert.deepEqual(result.pending, pending());
  const restarted = harness(storage);
  const restored = await restarted.coordinator.getActive(ACTOR);
  const recovered = await restarted.coordinator.recover(ACTOR, BOOKING, "retry", restored!);
  assert.deepEqual(restarted.calls[0], pending()); assert.equal(recovered.outcome?.success, true); assert.equal(recovered.pending, null);
});
test("pending request blocks another booking and Stripe", async () => {
  const h = harness(new MemoryStorage(), async () => { throw new Error("offline"); });
  await h.coordinator.begin(pending());
  const other = pending(); other.bookingId = OTHER; other.payload.bookingId = OTHER;
  assert.match((await h.coordinator.begin(other)).error || "", /existing pending/i);
  assert.equal((await h.coordinator.runIfNoPending(ACTOR, async () => true)).started, false);
  assert.equal(h.calls.length, 1);
});
test("confirmed outcome survives storage removal and refresh failures", async () => {
  const storage = new MemoryStorage(); storage.failRemovals = true;
  const h = harness(storage); const result = await h.coordinator.begin(pending());
  assert.equal(result.outcome?.success, true); assert.deepEqual(result.pending, pending()); assert.match(result.error || "", /remove unavailable/);
  const refreshed = await refreshAfterTerminalOutcome(recorded(), async () => { throw new Error("offline"); });
  assert.equal(refreshed.outcome.success, true); assert.equal(refreshed.refreshError, "offline");
});
test("booking ABA invalidates queued work and busy owners", () => {
  const operations = createMobilePaymentOperationState(BOOKING); const epoch = operations.epoch;
  const token = operations.begin("payment")!;
  operations.updateBooking(OTHER); operations.updateBooking(BOOKING);
  assert.equal(operations.finish("payment", token), false);
  assert.equal(isMobilePaymentContextCurrent({ actorId: ACTOR, bookingId: BOOKING, epoch }, { actorId: ACTOR, bookingId: BOOKING, epoch: operations.epoch }, true), false);
});
test("queued begin cannot persist or send after the captured context changes", async () => {
  const h = harness(); const operations = createMobilePaymentOperationState(BOOKING); const epoch = operations.epoch;
  let release!: () => void; let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const holding = h.coordinator.withActorOperation(ACTOR, async () => { started(); await waiting; });
  await ready;
  const baseline = { totalAmount: 100, amountPaid: 90, balanceDue: 10 };
  const submission = h.coordinator.beginIfSnapshotMatches(pending(), baseline, baseline, () => { if (operations.epoch !== epoch) throw new Error("inactive booking context"); });
  operations.invalidate(); release(); await holding;
  const result = await submission;
  assert.match(result.error || "", /inactive booking context/); assert.equal(h.calls.length, 0); assert.equal(await h.store.getActive(ACTOR), null);
});
test("recovery retains an unresolved request and clears an authoritative cancellation", async () => {
  const h = harness(new MemoryStorage(), async () => { throw new Error("offline"); });
  const initial = await h.coordinator.begin(pending());
  const status = await h.coordinator.recover(ACTOR, BOOKING, "status", initial.pending!);
  assert.equal(status.outcome?.code, "REQUEST_IN_PROGRESS"); assert.deepEqual(status.pending, pending());
  const cancelled = await h.coordinator.recover(ACTOR, BOOKING, "cancel", status.pending!);
  assert.equal(cancelled.outcome?.code, "REQUEST_CANCELLED"); assert.equal(cancelled.pending, null);
});
test("duplicate submissions share one flight and different payloads are rejected", async () => {
  let release!: (outcome: MobileAtomicOutcome) => void; let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const response = new Promise<MobileAtomicOutcome>(resolve => { release = resolve; });
  const h = harness(new MemoryStorage(), async () => { started(); return response; });
  const first = h.coordinator.begin(pending()); const same = h.coordinator.begin(pending());
  assert.equal(first, same); await ready;
  const different = pending(); different.payload.amount = 11; different.payload.baseAmount = 11;
  assert.match((await h.coordinator.begin(different)).error || "", /different payment request/i);
  assert.equal(h.calls.length, 1); release(recorded()); await Promise.all([first, same]);
});
test("malformed or mismatched server outcomes retain the request", async () => {
  const h = harness(new MemoryStorage(), async () => ({ ...recorded(), bookingId: OTHER }));
  const result = await h.coordinator.begin(pending());
  assert.equal(result.outcome, null); assert.deepEqual(result.pending, pending());
  assert.match(result.error || "", /identity mismatch/i);
});
test("foreground and connectivity listeners trigger pending status recovery", async () => {
  const fs = await import("node:fs"); const path = await import("node:path");
  const source = fs.readFileSync(path.resolve(process.cwd(), "apps/staff-mobile/src/admin/screens/AdminBookingsScreen.tsx"), "utf8");
  assert.match(source, /AppState\.addEventListener\("change"/); assert.match(source, /NetInfo\.addEventListener/); assert.match(source, /checkPendingStatus\(\)/);
});