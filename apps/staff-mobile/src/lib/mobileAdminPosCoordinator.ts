import { financialSnapshotsMatch, isValidPendingMobileAdminPayment, parseMobileAtomicOutcome, type MobileAtomicOutcome, type MobilePendingAdminPayment } from "./mobileAdminPosContract";
import type { MobileAdminPosPendingStore } from "./mobileAdminPosPending";
type RecoveryAction = "retry" | "status" | "cancel";
type AtomicPaymentApi = { execute: (p: MobilePendingAdminPayment, actor: string) => Promise<MobileAtomicOutcome>; status: (p: MobilePendingAdminPayment, actor: string) => Promise<MobileAtomicOutcome>; cancel: (p: MobilePendingAdminPayment, actor: string) => Promise<MobileAtomicOutcome> };
export type MobileAdminPosOperationResult = { outcome: MobileAtomicOutcome | null; pending: MobilePendingAdminPayment | null; error?: string; snapshotChanged?: boolean };
export type TerminalRefreshResult = { outcome: MobileAtomicOutcome; refreshError?: string };
const isTerminal = (outcome: MobileAtomicOutcome) => outcome.terminal === true && outcome.authoritative === true;
export async function refreshAfterTerminalOutcome(outcome: MobileAtomicOutcome, refresh: () => Promise<unknown>): Promise<TerminalRefreshResult> {
  if (!isTerminal(outcome)) throw new Error("Only an authoritative terminal outcome can be finalized.");
  try { await refresh(); return { outcome }; } catch (error) { return { outcome, refreshError: error instanceof Error ? error.message : "Booking refresh failed." }; }
}
const locks = new Map<string, Promise<void>>();
const flights = new Map<string, { fingerprint: string; promise: Promise<MobileAdminPosOperationResult> }>();
const scopeKey = (env: string, actor: string) => `${env}:${actor}`;
async function runScopedOperation<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) || Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  const queued = previous.catch(() => undefined).then(() => turn);
  locks.set(key, queued);
  await previous.catch(() => undefined);
  try { return await operation(); } finally { release(); if (locks.get(key) === queued) locks.delete(key); }
}
export function createMobileAdminPosCoordinator(store: MobileAdminPosPendingStore, api: AtomicPaymentApi) {
  async function applyOutcome(pending: MobilePendingAdminPayment, outcome: MobileAtomicOutcome): Promise<MobileAdminPosOperationResult> {
    const checked = parseMobileAtomicOutcome(outcome, pending.payload.requestId, pending.bookingId);
    if (!isTerminal(checked)) return { outcome: checked, pending };
    try {
      if (await store.clearExact(pending)) return { outcome: checked, pending: null };
      return { outcome: checked, pending: await store.getActive(pending.actorId), error: "The server returned a terminal result, but the local pending request changed and was retained." };
    } catch (error) {
      return { outcome: checked, pending, error: `The server result is confirmed, but local pending storage could not be verified: ${error instanceof Error ? error.message : "storage unavailable"}. Do not start another payment until storage is verified.` };
    }
  }
  async function keepPendingAfterError(actor: string, error: unknown): Promise<MobileAdminPosOperationResult> {
    try { return { outcome: null, pending: await store.getActive(actor), error: error instanceof Error ? error.message : "Payment outcome is not confirmed." }; }
    catch (storageError) { return { outcome: null, pending: null, error: storageError instanceof Error ? storageError.message : "Pending payment storage is unavailable." }; }
  }
  async function beginOnce(payment: MobilePendingAdminPayment, assertCurrent?: () => void): Promise<MobileAdminPosOperationResult> {
    return runScopedOperation(scopeKey(payment.environmentKey, payment.actorId), async () => {
      if (!isValidPendingMobileAdminPayment(payment, store.environmentKey, payment.actorId, payment.bookingId)) return { outcome: null, pending: null, error: "Payment request snapshot is invalid." };
      let pending: MobilePendingAdminPayment;
      try {
        assertCurrent?.();
        const existing = await store.getActive(payment.actorId);
        assertCurrent?.();
        if (existing) return { outcome: null, pending: existing, error: "Resolve the existing pending payment before starting another." };
        pending = JSON.parse(JSON.stringify(payment)) as MobilePendingAdminPayment;
        Object.freeze(pending.payload); Object.freeze(pending);
        await store.create(pending);
      } catch (error) { return keepPendingAfterError(payment.actorId, error); }
      try { assertCurrent?.(); return await applyOutcome(pending, await api.execute(pending, payment.actorId)); }
      catch (error) { return keepPendingAfterError(payment.actorId, error); }
    });
  }
  function begin(payment: MobilePendingAdminPayment, assertCurrent?: () => void): Promise<MobileAdminPosOperationResult> {
    const scope = scopeKey(payment.environmentKey, payment.actorId);
    const p = payment.payload;
    const fingerprint = JSON.stringify([payment.bookingId, p.requestId, p.amount, p.baseAmount, p.tipAmount, p.method, p.note, p.expectedTotalAmount, p.expectedAmountPaid, p.expectedBalanceDue]);
    const existing = flights.get(scope);
    if (existing) return existing.fingerprint === fingerprint ? existing.promise : Promise.resolve({ outcome: null, pending: null, error: "A different payment request is already being submitted for this account and environment." });
    const promise = beginOnce(payment, assertCurrent);
    flights.set(scope, { fingerprint, promise });
    const clear = () => { if (flights.get(scope)?.promise === promise) flights.delete(scope); };
    void promise.then(clear, clear);
    return promise;
  }
  return {
    getActive: (actor: string) => store.getActive(actor), begin,
    beginIfSnapshotMatches(payment: MobilePendingAdminPayment, editor: { totalAmount: number; amountPaid: number; balanceDue: number } | null, fresh: { totalAmount: number; amountPaid: number; balanceDue: number }, assertCurrent?: () => void): Promise<MobileAdminPosOperationResult> {
      if (!financialSnapshotsMatch(editor, fresh)) return Promise.resolve({ outcome: null, pending: null, error: "Booking financial state changed since the payment editor opened.", snapshotChanged: true });
      return begin(payment, assertCurrent);
    },
    withActorOperation<T>(actor: string, operation: () => Promise<T>) { return runScopedOperation(scopeKey(store.environmentKey, actor), operation); },
    runIfNoPending<T>(actor: string, operation: () => Promise<T>): Promise<{ started: true; value: T } | { started: false; pending: MobilePendingAdminPayment }> {
      return runScopedOperation(scopeKey(store.environmentKey, actor), async () => {
        const pending = await store.getActive(actor);
        return pending ? { started: false as const, pending } : { started: true as const, value: await operation() };
      });
    },
    recover(actor: string, bookingId: string, action: RecoveryAction, expected: MobilePendingAdminPayment, assertCurrent?: () => void): Promise<MobileAdminPosOperationResult> {
      return runScopedOperation(scopeKey(store.environmentKey, actor), async () => {
        let pending: MobilePendingAdminPayment | null;
        try { pending = await store.getActive(actor); } catch (error) { return { outcome: null, pending: null, error: error instanceof Error ? error.message : "Pending payment storage is unavailable." }; }
        if (!pending) return { outcome: null, pending: null };
        if (pending.actorId !== actor || pending.bookingId !== bookingId || pending.environmentKey !== expected.environmentKey || pending.payload.requestId !== expected.payload.requestId || JSON.stringify(pending) !== JSON.stringify(expected)) return { outcome: null, pending, error: pending.actorId !== actor ? "The signed-in account does not own this pending payment." : pending.bookingId !== bookingId ? "Resolve the pending payment on its original booking first." : "The pending request changed after it was displayed. No operation was sent." };
        try { assertCurrent?.(); return await applyOutcome(pending, await api[action === "retry" ? "execute" : action](pending, actor)); }
        catch (error) { return keepPendingAfterError(actor, error); }
      });
    },
  };
}