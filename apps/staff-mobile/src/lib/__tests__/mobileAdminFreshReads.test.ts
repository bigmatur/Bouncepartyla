import assert from "node:assert/strict";
import test from "node:test";

import { createMobileReadGeneration, freshMobileAdminGet } from "../mobileAdminFreshReads";

test("financial and payment GETs bypass a native URL cache after a committed payment", async () => {
  let booking = { total: 430.95, paid: 423.25, balance: 7.70 };
  let payments = ["old-payment"];
  const nativeCache = new Map<string, unknown>();
  const cachedFetch = async (path: string) => {
    if (!nativeCache.has(path)) {
      nativeCache.set(path, path.includes("/payments") ? [...payments] : { ...booking });
    }
    return nativeCache.get(path);
  };
  const firstSnapshot = freshMobileAdminGet("/api/admin/mobile/bookings/list?bookingId=booking");
  const firstHistory = freshMobileAdminGet("/api/admin/mobile/bookings/booking/payments");
  assert.deepEqual(await cachedFetch(firstSnapshot.path), booking);
  assert.deepEqual(await cachedFetch(firstHistory.path), ["old-payment"]);

  booking = { total: 430.95, paid: 424.25, balance: 6.70 };
  payments = ["new-payment", "old-payment"];
  const nextSnapshot = freshMobileAdminGet("/api/admin/mobile/bookings/list?bookingId=booking");
  const nextHistory = freshMobileAdminGet("/api/admin/mobile/bookings/booking/payments");
  assert.notEqual(firstSnapshot.path, nextSnapshot.path);
  assert.notEqual(firstHistory.path, nextHistory.path);
  assert.deepEqual(await cachedFetch(nextSnapshot.path), booking);
  assert.deepEqual(await cachedFetch(nextHistory.path), payments);
  for (const request of [firstSnapshot, nextSnapshot, firstHistory, nextHistory]) {
    assert.equal(request.init.method, "GET");
    assert.equal(request.init.cache, "no-store");
    assert.match(new Headers(request.init.headers).get("cache-control") || "", /no-store/);
    const url = new URL(request.path, "https://mobile.example");
    assert.ok(url.searchParams.get("_fresh"));
    if (url.pathname.endsWith("/list")) assert.equal(url.searchParams.get("bookingId"), "booking");
  }
});

test("slow pre-payment reads cannot overwrite post-payment data", async () => {
  const snapshotReads = createMobileReadGeneration();
  const historyReads = createMobileReadGeneration();
  let snapshot = { paid: 423.25, balance: 7.70 };
  let history = ["old-payment"];
  let finishOld!: () => void;
  const delay = new Promise<void>((resolveDelay) => { finishOld = resolveDelay; });
  const oldSnapshot = snapshotReads.begin();
  const oldHistory = historyReads.begin();
  const oldLoad = (async () => {
    await delay;
    if (snapshotReads.isCurrent(oldSnapshot)) snapshot = { paid: 423.25, balance: 7.70 };
    if (historyReads.isCurrent(oldHistory)) history = ["old-payment"];
  })();
  const newSnapshot = snapshotReads.begin();
  historyReads.invalidate();
  if (snapshotReads.isCurrent(newSnapshot)) snapshot = { paid: 424.25, balance: 6.70 };
  history = ["new-payment", "old-payment"];
  finishOld();
  await oldLoad;
  assert.deepEqual(snapshot, { paid: 424.25, balance: 6.70 });
  assert.deepEqual(history, ["new-payment", "old-payment"]);
});