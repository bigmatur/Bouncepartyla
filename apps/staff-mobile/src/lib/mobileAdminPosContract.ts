export type MobileFinancialSnapshot = { totalAmount: number; amountPaid: number; balanceDue: number };
export type MobileAtomicPaymentPayload = {
  bookingId: string; requestId: string; amount: number; baseAmount: number; tipAmount: number;
  method: string; note: string; expectedTotalAmount: number; expectedAmountPaid: number; expectedBalanceDue: number;
};
export type MobileAtomicOutcome =
  | { success: true; code: "PAYMENT_RECORDED"; terminal: true; authoritative: true; requestId: string; bookingId: string; paymentId: string }
  | { success: false; code: "REQUEST_IN_PROGRESS" | "REQUEST_NOT_REGISTERED"; terminal: false; authoritative: boolean; requestId: string; bookingId: string }
  | { success: false; code: "STALE_FINANCIAL_STATE" | "REQUEST_CANCELLED"; terminal: true; authoritative: true; requestId: string; bookingId: string };
export type MobilePendingAdminPayment = {
  version: 1; environmentKey: string; actorId: string; bookingId: string; createdAt: string; payload: MobileAtomicPaymentPayload;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MONEY_LIMIT = 1_000_000_000;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const isCanonicalUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value) && value !== "00000000-0000-0000-0000-000000000000";
export const mobilePaymentActorMatches = (expected: string, actual: unknown) => isCanonicalUuid(expected) && isCanonicalUuid(actual) && expected === actual;
export const authEventChangesActor = (previous: string | null, next: string | null) => previous !== next;
export type MobilePaymentContext = { actorId: string; bookingId: string; epoch: number };
export function isMobilePaymentContextCurrent(expected: MobilePaymentContext, current: MobilePaymentContext, mounted: boolean) {
  return mounted && expected.actorId === current.actorId && expected.bookingId === current.bookingId && expected.epoch === current.epoch;
}
export function createMobilePaymentOperationState(initialBookingId: string | null) {
  let bookingId = initialBookingId, epoch = 0;
  const owners: { payment: symbol | null; recovery: symbol | null } = { payment: null, recovery: null };
  const invalidate = () => { epoch++; owners.payment = null; owners.recovery = null; };
  return {
    get epoch() { return epoch; },
    updateBooking(next: string | null) { if (bookingId !== next) { bookingId = next; invalidate(); } },
    invalidate,
    isBusy(kind: "payment" | "recovery") { return owners[kind] !== null; },
    begin(kind: "payment" | "recovery") { if (owners[kind]) return null; return owners[kind] = Symbol(kind); },
    finish(kind: "payment" | "recovery", token: symbol) { if (owners[kind] !== token) return false; owners[kind] = null; return true; },
  };
}
export function parseFinancialSnapshot(value: unknown): MobileFinancialSnapshot {
  if (!isRecord(value)) throw new Error("Fresh booking financial state is unavailable.");
  const result = {} as MobileFinancialSnapshot;
  for (const field of ["totalAmount", "amountPaid", "balanceDue"] as const) {
    const raw = value[field];
    const number = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
    if (typeof number !== "number" || !Number.isFinite(number) || number < 0 || number > MONEY_LIMIT || Number(number.toFixed(2)) !== number) throw new Error(`Fresh booking financial state is missing or invalid (${field}).`);
    result[field] = number;
  }
  return result;
}
export function financialSnapshotsMatch(a: MobileFinancialSnapshot | null | undefined, b: MobileFinancialSnapshot | null | undefined) {
  return !!a && !!b && a.totalAmount === b.totalAmount && a.amountPaid === b.amountPaid && a.balanceDue === b.balanceDue;
}
export function parseMobileAtomicOutcome(value: unknown, requestId: string, bookingId: string): MobileAtomicOutcome {
  if (!isRecord(value) || !isCanonicalUuid(requestId) || !isCanonicalUuid(bookingId)) throw new Error("Malformed atomic payment response.");
  if (value.requestId !== requestId || value.bookingId !== bookingId) throw new Error("Atomic payment response identity mismatch.");
  if (value.success === true && value.code === "PAYMENT_RECORDED" && value.terminal === true && value.authoritative === true && isCanonicalUuid(value.paymentId)) return { success: true, code: "PAYMENT_RECORDED", terminal: true, authoritative: true, requestId, bookingId, paymentId: value.paymentId };
  if (value.success === false && value.code === "REQUEST_IN_PROGRESS" && value.terminal === false && value.authoritative === true) return { success: false, code: "REQUEST_IN_PROGRESS", terminal: false, authoritative: true, requestId, bookingId };
  if (value.success === false && value.code === "REQUEST_NOT_REGISTERED" && value.terminal === false && value.authoritative === false) return { success: false, code: "REQUEST_NOT_REGISTERED", terminal: false, authoritative: false, requestId, bookingId };
  if (value.success === false && (value.code === "STALE_FINANCIAL_STATE" || value.code === "REQUEST_CANCELLED") && value.terminal === true && value.authoritative === true) return { success: false, code: value.code, terminal: true, authoritative: true, requestId, bookingId };
  throw new Error("Atomic payment outcome was unknown or non-authoritative.");
}
export function parseMobileAtomicEnvelope(value: unknown, requestId: string, bookingId: string) {
  if (!isRecord(value) || value.success !== true || !isRecord(value.data)) throw new Error("Atomic payment API envelope is invalid.");
  return parseMobileAtomicOutcome(value.data, requestId, bookingId);
}
export function isValidPendingMobileAdminPayment(value: unknown, environmentKey: string, actorId: string, bookingId: string): value is MobilePendingAdminPayment {
  if (!isRecord(value) || value.version !== 1 || value.environmentKey !== environmentKey || value.actorId !== actorId || value.bookingId !== bookingId || !isCanonicalUuid(actorId) || !isCanonicalUuid(bookingId) || typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt)) || !isRecord(value.payload)) return false;
  const p = value.payload;
  if (p.bookingId !== bookingId || !isCanonicalUuid(p.requestId) || typeof p.method !== "string" || !p.method || p.method !== p.method.trim().toLowerCase() || p.method === "stripe" || typeof p.note !== "string") return false;
  const amounts = [p.amount, p.baseAmount, p.tipAmount];
  if (!amounts.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MONEY_LIMIT && Number(v.toFixed(2)) === v)) return false;
  if (typeof p.amount !== "number" || typeof p.baseAmount !== "number" || typeof p.tipAmount !== "number" || p.amount <= 0 || Number((p.baseAmount + p.tipAmount).toFixed(2)) !== p.amount) return false;
  try {
    const s = parseFinancialSnapshot({ totalAmount: p.expectedTotalAmount, amountPaid: p.expectedAmountPaid, balanceDue: p.expectedBalanceDue });
    return s.totalAmount === p.expectedTotalAmount && s.amountPaid === p.expectedAmountPaid && s.balanceDue === p.expectedBalanceDue;
  } catch { return false; }
}