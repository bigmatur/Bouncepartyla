import { isCanonicalUuid, isValidPendingMobileAdminPayment, type MobilePendingAdminPayment } from "./mobileAdminPosContract";

export type AsyncKeyValueStorage = { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void>; removeItem(key: string): Promise<void> };
const actorLocks = new Map<string, Promise<void>>();
async function runActorExclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = actorLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  const queued = previous.catch(() => undefined).then(() => turn);
  actorLocks.set(key, queued);
  await previous.catch(() => undefined);
  try { return await operation(); } finally { release(); if (actorLocks.get(key) === queued) actorLocks.delete(key); }
}
export function createMobileAdminPosPendingStore(storage: AsyncKeyValueStorage, environmentKey: string) {
  if (!environmentKey) throw new Error("Mobile payment environment is required.");
  const scope = (actorId: string) => `mobile-admin-pos:v1:${encodeURIComponent(environmentKey)}:${encodeURIComponent(actorId)}`;
  const key = (actorId: string) => `${scope(actorId)}:active`;
  async function read(actorId: string): Promise<MobilePendingAdminPayment | null> {
    if (!isCanonicalUuid(actorId)) throw new Error("Invalid payment actor identity.");
    const raw = await storage.getItem(key(actorId));
    if (raw === null) return null;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw new Error("Pending payment record is corrupted. Do not start another payment."); }
    if (!isValidPendingMobileAdminPayment(value, environmentKey, actorId, value && typeof value === "object" ? (value as MobilePendingAdminPayment).bookingId : "")) throw new Error("Pending payment record is invalid. Do not start another payment.");
    return value;
  }
  return {
    environmentKey,
    getActive(actorId: string) { return runActorExclusive(scope(actorId), () => read(actorId)); },
    async create(payment: MobilePendingAdminPayment) {
      if (!isValidPendingMobileAdminPayment(payment, environmentKey, payment.actorId, payment.bookingId)) throw new Error("Invalid pending payment cannot be persisted.");
      await runActorExclusive(scope(payment.actorId), async () => {
        if (await read(payment.actorId)) throw new Error("Resolve the existing pending payment before starting another.");
        await storage.setItem(key(payment.actorId), JSON.stringify(payment));
      });
    },
    clearExact(expected: MobilePendingAdminPayment) {
      return runActorExclusive(scope(expected.actorId), async () => {
        const current = await read(expected.actorId);
        if (!current || current.actorId !== expected.actorId || current.bookingId !== expected.bookingId || current.environmentKey !== expected.environmentKey || current.payload.requestId !== expected.payload.requestId || JSON.stringify(current.payload) !== JSON.stringify(expected.payload)) return false;
        await storage.removeItem(key(expected.actorId));
        return true;
      });
    },
  };
}
export type MobileAdminPosPendingStore = ReturnType<typeof createMobileAdminPosPendingStore>;