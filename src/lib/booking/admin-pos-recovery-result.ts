export type AtomicPosFailureCode =
  | "STALE_FINANCIAL_STATE"
  | "REQUEST_CANCELLED"
  | "REQUEST_IN_PROGRESS"
  | "REQUEST_NOT_REGISTERED";

export type AtomicPosSuccessResult = {
  success: true;
  terminal: true;
  authoritative: true;
  requestId: string;
  bookingId: string;
  paymentId: string;
};

export type AtomicPosFailureResult = {
  success: false;
  code: AtomicPosFailureCode;
  requestId: string;
  bookingId: string;
  terminal: boolean;
  authoritative: boolean;
};

export type AtomicPosRecoveryResult = AtomicPosSuccessResult | AtomicPosFailureResult;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) && value !== "00000000-0000-0000-0000-000000000000";
}

export function parseAtomicPosRecoveryResult(
  value: unknown, expectedRequestId: string, expectedBookingId: string,
): AtomicPosRecoveryResult {
  if (!isUuid(expectedRequestId) || !isUuid(expectedBookingId) || !isRecord(value)) {
    throw new Error("Malformed atomic POS response.");
  }
  if (typeof value.success !== "boolean") throw new Error("Malformed atomic POS success field.");
  if (typeof value.requestId !== "string" || typeof value.bookingId !== "string") throw new Error("Malformed atomic POS identity fields.");
  if (!isUuid(value.requestId) || !isUuid(value.bookingId)) throw new Error("Malformed atomic POS identity UUID.");
  if (value.requestId !== expectedRequestId || value.bookingId !== expectedBookingId) throw new Error("Atomic POS response mismatch.");

  if (value.success === true) {
    if (value.code !== "PAYMENT_RECORDED") throw new Error("Unknown success response code.");
    if (value.terminal !== true || value.authoritative !== true) throw new Error("Non-terminal or non-authoritative success response.");
    if (typeof value.paymentId !== "string" || !isUuid(value.paymentId)) throw new Error("Malformed atomic POS payment ID.");
    return { success: true, terminal: true, authoritative: true, requestId: value.requestId, bookingId: value.bookingId, paymentId: value.paymentId };
  }

  if (typeof value.code !== "string") throw new Error("Malformed atomic POS failure code.");
  if (value.code === "REQUEST_NOT_REGISTERED" && value.terminal === false && value.authoritative === false) {
    return { success: false, code: value.code, requestId: value.requestId, bookingId: value.bookingId, terminal: false, authoritative: false };
  }
  if (value.code === "REQUEST_IN_PROGRESS" && value.terminal === false && value.authoritative === true) {
    return { success: false, code: value.code, requestId: value.requestId, bookingId: value.bookingId, terminal: false, authoritative: true };
  }
  if ((value.code === "STALE_FINANCIAL_STATE" || value.code === "REQUEST_CANCELLED") && value.terminal === true && value.authoritative === true) {
    return { success: false, code: value.code, requestId: value.requestId, bookingId: value.bookingId, terminal: true, authoritative: true };
  }
  throw new Error("Malformed, unknown or non-authoritative atomic POS failure response.");
}

// Compatibility is owned by migration 198 SQL; historical unnormalized payloads are rejected.
export function normalizeLegacy197Or196StatusPayload(
  value: unknown, expectedRequestId: string, expectedBookingId: string,
): AtomicPosRecoveryResult {
  return parseAtomicPosRecoveryResult(value, expectedRequestId, expectedBookingId);
}