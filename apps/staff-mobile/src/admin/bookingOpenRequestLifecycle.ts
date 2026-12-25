export type BookingOpenRequest = {
  bookingId: string;
  token: number;
};

export function normalizeBookingId(value: string) {
  return String(value || "").trim();
}

export function createNextBookingOpenRequest(
  currentToken: number,
  bookingId: string,
): {
  nextToken: number;
  request: BookingOpenRequest | null;
} {
  const normalized = normalizeBookingId(bookingId);

  if (!normalized) {
    return {
      nextToken: currentToken,
      request: null,
    };
  }

  const nextToken = currentToken + 1;

  return {
    nextToken,
    request: {
      bookingId: normalized,
      token: nextToken,
    },
  };
}

export function consumeBookingOpenRequest(
  current: BookingOpenRequest | null,
  consumedToken: number,
): BookingOpenRequest | null {
  return current && current.token === consumedToken ? null : current;
}

export function shouldIgnoreBookingOpenRequest(
  requestToken: number,
  lastConsumedToken: number,
) {
  return requestToken <= lastConsumedToken;
}

export function shouldApplyResolvedBookingRequest(params: {
  requestToken: number;
  lastConsumedToken: number;
  latestRequestToken: number;
  dismissedRequestToken: number;
  readIsCurrent: boolean;
}) {
  const {
    requestToken,
    lastConsumedToken,
    latestRequestToken,
    dismissedRequestToken,
    readIsCurrent,
  } = params;

  if (!readIsCurrent) {
    return false;
  }

  if (requestToken <= lastConsumedToken) {
    return false;
  }

  if (latestRequestToken !== requestToken) {
    return false;
  }

  if (dismissedRequestToken >= requestToken) {
    return false;
  }

  return true;
}
