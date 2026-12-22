export type PendingAdminPosPayment = {
  version: 1;
  expectedTotalAmount?: number;
  expectedAmountPaid?: number;
  expectedBalanceDue?: number;
  requestId: string;
  actorId: string;
  bookingId: string;
  method: string;
  amount: number;
  baseAmount: number;
  tipAmount: number;
  note: string;
  createdAt: string;
};

export function getPendingAdminPosPaymentKey(actorId: string, bookingId: string): string {
  return `admin-pos-pending:v1:${actorId}:${bookingId}`;
}

export function isPendingAdminPosPayment(
  value: unknown, actorId: string, bookingId: string,
): value is PendingAdminPosPayment {
  if (!value || typeof value !== "object") return false;
  const p = value as Partial<PendingAdminPosPayment>;
  return (
    p.version === 1 && p.actorId === actorId && p.bookingId === bookingId &&
    typeof p.requestId === "string" &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(p.requestId) &&
    p.requestId !== "00000000-0000-0000-0000-000000000000" &&
    typeof p.method === "string" && p.method.length > 0 && p.method !== "stripe" &&
    p.method === p.method.trim().toLowerCase() && typeof p.note === "string" &&
    typeof p.createdAt === "string" && Number.isFinite(Date.parse(p.createdAt)) &&
    hasValidPaymentAmounts(p) && hasValidExpectedAmounts(p)
  );
}

function hasValidPaymentAmounts(p: Partial<PendingAdminPosPayment>): boolean {
  const { amount, baseAmount, tipAmount } = p;
  if (typeof amount !== "number" || typeof baseAmount !== "number" || typeof tipAmount !== "number") return false;
  return (
    [amount, baseAmount, tipAmount].every(n => Number.isFinite(n) && Number(n.toFixed(2)) === n) &&
    amount > 0 && baseAmount >= 0 && tipAmount >= 0 &&
    Number((baseAmount + tipAmount).toFixed(2)) === amount
  );
}

function hasValidExpectedAmounts(p: Partial<PendingAdminPosPayment>): boolean {
  const values = [p.expectedTotalAmount, p.expectedAmountPaid, p.expectedBalanceDue];
  if (values.every(v => v === undefined)) return true;
  return values.every(v => typeof v === "number" && Number.isFinite(v) && Number(v.toFixed(2)) === v);
}

export function readPendingAdminPosPayment(actorId: string, bookingId: string): PendingAdminPosPayment | null {
  const raw = window.localStorage.getItem(getPendingAdminPosPaymentKey(actorId, bookingId));
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  if (!isPendingAdminPosPayment(value, actorId, bookingId)) throw new Error("Invalid stored POS payment.");
  return value;
}

export async function withAdminPosPaymentLock<T>(
  actorId: string, bookingId: string, operation: () => T | Promise<T>,
): Promise<T> {
  if (!navigator.locks) throw new Error("Secure POS locking is unavailable.");
  return navigator.locks.request(getPendingAdminPosPaymentKey(actorId, bookingId), operation);
}

export function isExactPendingAdminPosPayment(
  value: PendingAdminPosPayment | null, actorId: string, bookingId: string, requestId: string,
): value is PendingAdminPosPayment {
  return value !== null && isPendingAdminPosPayment(value, actorId, bookingId) && value.requestId === requestId;
}

export function clearPendingAdminPosPaymentUnlocked(actorId: string, bookingId: string, confirmedRequestId: string): boolean {
  const pending = readPendingAdminPosPayment(actorId, bookingId);
  if (!pending || pending.requestId !== confirmedRequestId) return false;
  window.localStorage.removeItem(getPendingAdminPosPaymentKey(actorId, bookingId));
  return true;
}

export async function clearPendingAdminPosPayment(actorId: string, bookingId: string, confirmedRequestId: string): Promise<boolean> {
  return withAdminPosPaymentLock(actorId, bookingId, () => clearPendingAdminPosPaymentUnlocked(actorId, bookingId, confirmedRequestId));
}

export async function savePendingAdminPosPayment(payment: PendingAdminPosPayment): Promise<void> {
  return withAdminPosPaymentLock(payment.actorId, payment.bookingId, () => {
    const { actorId, bookingId } = payment;
    if (!isPendingAdminPosPayment(payment, actorId, bookingId)) throw new Error("Invalid pending POS payment.");
    if (readPendingAdminPosPayment(actorId, bookingId)) throw new Error("An unresolved POS payment already exists.");
    window.localStorage.setItem(getPendingAdminPosPaymentKey(actorId, bookingId), JSON.stringify(payment));
  });
}