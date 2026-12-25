import assert from "node:assert/strict";
import test from "node:test";
import { createMobileReadGeneration } from "../../lib/mobileAdminFreshReads";

import {
  consumeBookingOpenRequest,
  createNextBookingOpenRequest,
  shouldApplyResolvedBookingRequest,
  shouldIgnoreBookingOpenRequest,
  type BookingOpenRequest,
} from "../bookingOpenRequestLifecycle";

type AsyncResolution = {
  token: number;
  bookingId: string;
  read: number;
};

class BookingOpenLifecycleHarness {
  private token = 0;
  private targetReads = createMobileReadGeneration();
  private request: BookingOpenRequest | null = null;
  private lastConsumedToken = 0;
  private latestRequestToken = 0;
  private dismissedToken = 0;
  private activeRequestToken = 0;
  selectedBookingId: string | null = null;

  openFromEntryPoint(bookingId: string) {
    const next = createNextBookingOpenRequest(this.token, bookingId);
    this.token = next.nextToken;
    if (!next.request) {
      return;
    }

    this.request = next.request;
    this.latestRequestToken = next.request.token;
  }

  cancelPendingOpen() {
    this.targetReads.invalidate();
    const token = Math.max(
      this.latestRequestToken,
      this.request?.token ?? 0,
    );
    this.dismissedToken = Math.max(this.dismissedToken, token);
    if (token > this.lastConsumedToken) {
      this.consume(token);
    }
    this.activeRequestToken = 0;
  }

  openDirectlyFromList(bookingId: string) {
    this.cancelPendingOpen();
    this.selectedBookingId = bookingId;
  }

  closeBooking() {
    this.cancelPendingOpen();
    this.selectedBookingId = null;
  }

  consume(token: number) {
    this.lastConsumedToken = Math.max(this.lastConsumedToken, token);
    this.request = consumeBookingOpenRequest(this.request, token);
  }

  handleRequestFromLoadedList(loadedIds: string[]) {
    if (!this.request) {
      return null;
    }

    if (shouldIgnoreBookingOpenRequest(this.request.token, this.lastConsumedToken)) {
      return null;
    }

    if (loadedIds.includes(this.request.bookingId)) {
      this.activeRequestToken = this.request.token;
      this.selectedBookingId = this.request.bookingId;
      this.consume(this.request.token);
      return null;
    }

    return {
      token: this.request.token,
      bookingId: this.request.bookingId,
      read: this.targetReads.begin(),
    } as AsyncResolution;
  }

  resolveAsyncRequest(resolution: AsyncResolution, outcome: "found" | "missing" | "error") {
    const canApply = shouldApplyResolvedBookingRequest({
      requestToken: resolution.token,
      lastConsumedToken: this.lastConsumedToken,
      latestRequestToken: this.latestRequestToken,
      dismissedRequestToken: this.dismissedToken,
      readIsCurrent: this.targetReads.isCurrent(resolution.read),
    });

    if (!canApply) {
      return;
    }

    if (outcome === "missing" || outcome === "error") {
      this.consume(resolution.token);
      return;
    }

    this.activeRequestToken = resolution.token;
    this.selectedBookingId = resolution.bookingId;
    this.consume(resolution.token);
  }

  getRequest() {
    return this.request;
  }

  getLastConsumedToken() {
    return this.lastConsumedToken;
  }
}

for (const entryPoint of [
  "calendar",
  "unread notification",
  "read notification",
  "tasks",
  "customer card",
  "handover",
]) {
  test(`${entryPoint}: open booking then close remains closed`, () => {
    const h = new BookingOpenLifecycleHarness();
    h.openFromEntryPoint("booking-1");
    h.handleRequestFromLoadedList(["booking-1"]);
    assert.equal(h.selectedBookingId, "booking-1");

    h.closeBooking();
    assert.equal(h.selectedBookingId, null);

    // Re-processing with no new explicit action must not reopen.
    h.handleRequestFromLoadedList(["booking-1"]);
    assert.equal(h.selectedBookingId, null);
  });
}

test("direct booking list open then close remains closed", () => {
  const h = new BookingOpenLifecycleHarness();
  h.openDirectlyFromList("booking-1");
  assert.equal(h.selectedBookingId, "booking-1");
  h.closeBooking();
  assert.equal(h.selectedBookingId, null);
});

test("same booking can be opened twice with separate explicit actions", () => {
  const h = new BookingOpenLifecycleHarness();
  h.openFromEntryPoint("booking-1");
  h.handleRequestFromLoadedList(["booking-1"]);
  h.closeBooking();

  h.openFromEntryPoint("booking-1");
  h.handleRequestFromLoadedList(["booking-1"]);
  assert.equal(h.selectedBookingId, "booking-1");
});

test("open booking A then close then open booking B", () => {
  const h = new BookingOpenLifecycleHarness();
  h.openFromEntryPoint("booking-A");
  h.handleRequestFromLoadedList(["booking-A"]);
  h.closeBooking();

  h.openFromEntryPoint("booking-B");
  h.handleRequestFromLoadedList(["booking-B"]);
  assert.equal(h.selectedBookingId, "booking-B");
});

test("rapid consecutive requests for different booking IDs keeps newest", () => {
  const h = new BookingOpenLifecycleHarness();
  h.openFromEntryPoint("booking-A");
  const asyncA = h.handleRequestFromLoadedList([]);
  assert.ok(asyncA);

  h.openFromEntryPoint("booking-B");
  h.handleRequestFromLoadedList(["booking-B"]);
  assert.equal(h.selectedBookingId, "booking-B");

  h.resolveAsyncRequest(asyncA as AsyncResolution, "found");
  assert.equal(h.selectedBookingId, "booking-B");
});

test("older request consumption does not clear a newer request", () => {
  const first: BookingOpenRequest = { bookingId: "A", token: 1 };
  const newer: BookingOpenRequest = { bookingId: "B", token: 2 };
  const consumedOlder = consumeBookingOpenRequest(newer, first.token);
  assert.deepEqual(consumedOlder, newer);
  const consumedCurrent = consumeBookingOpenRequest(newer, newer.token);
  assert.equal(consumedCurrent, null);
});

test("failed booking fetch consumes request and avoids reopen loop", () => {
  const h = new BookingOpenLifecycleHarness();
  h.openFromEntryPoint("booking-1");
  const pending = h.handleRequestFromLoadedList([]);
  assert.ok(pending);

  h.resolveAsyncRequest(pending as AsyncResolution, "error");
  assert.equal(h.getRequest(), null);
  assert.equal(h.getLastConsumedToken(), 1);

  h.handleRequestFromLoadedList(["booking-1"]);
  assert.equal(h.selectedBookingId, null);
});

test("late async response after dismissal does not reopen", () => {
  const h = new BookingOpenLifecycleHarness();
  h.openFromEntryPoint("booking-1");
  const pending = h.handleRequestFromLoadedList([]);
  assert.ok(pending);

  // A newer explicit action opens and then dismisses a booking.
  h.openFromEntryPoint("booking-2");
  h.handleRequestFromLoadedList(["booking-2"]);
  h.closeBooking();
  assert.equal(h.selectedBookingId, null);

  h.resolveAsyncRequest(pending as AsyncResolution, "found");
  assert.equal(h.selectedBookingId, null);
});

test("component remount does not replay consumed request", () => {
  const h = new BookingOpenLifecycleHarness();
  h.openFromEntryPoint("booking-1");
  h.handleRequestFromLoadedList(["booking-1"]);
  h.closeBooking();
  assert.equal(h.getRequest(), null);

  const remounted = new BookingOpenLifecycleHarness();
  remounted.handleRequestFromLoadedList(["booking-1"]);
  assert.equal(remounted.selectedBookingId, null);
});

test("booking list and target reads remain independent", () => {
  const listReads = createMobileReadGeneration();
  const targetReads = createMobileReadGeneration();

  const listRead = listReads.begin();
  const targetRead = targetReads.begin();

  assert.equal(listReads.isCurrent(listRead), true);
  assert.equal(targetReads.isCurrent(targetRead), true);

  targetReads.invalidate();

  assert.equal(listReads.isCurrent(listRead), true);
  assert.equal(targetReads.isCurrent(targetRead), false);
});

test("manual booking selection cancels pending automatic open", () => {
  const h = new BookingOpenLifecycleHarness();
  h.openFromEntryPoint("booking-A");

  const pending = h.handleRequestFromLoadedList([]);
  assert.ok(pending);

  h.openDirectlyFromList("booking-B");
  h.resolveAsyncRequest(pending, "found");

  assert.equal(h.selectedBookingId, "booking-B");
  assert.equal(h.getRequest(), null);
});

for (const outcome of ["found", "missing", "error"] as const) {
  test(`cancelled request ignores late ${outcome} result`, () => {
    const h = new BookingOpenLifecycleHarness();
    h.openFromEntryPoint("booking-A");

    const pending = h.handleRequestFromLoadedList([]);
    assert.ok(pending);

    h.closeBooking();
    h.resolveAsyncRequest(pending, outcome);

    assert.equal(h.selectedBookingId, null);
    assert.equal(h.getRequest(), null);
    assert.equal(h.getLastConsumedToken(), 1);
  });
}
