import { NextResponse } from "next/server";

import { parseAtomicPosRecoveryResult } from "@/lib/booking/admin-pos-recovery-result";

type MobileAccess = {
  user: unknown;
  isActive: boolean;
  role: string | null;
  can: (permission: string) => boolean;
};

type MobileSupabaseClient = {
  auth: {
    getUser: (token?: string) => Promise<{
      data: { user: unknown };
      error: unknown;
    }>;
  };
  rpc: (name: string, params: Record<string, unknown>) => Promise<{
    data: unknown;
    error: { message?: string } | null;
  }>;
  from: (table: string) => any;
};

type MobilePosApiDependencies = {
  createClient: (url: string, anonKey: string, options: Record<string, unknown>) => unknown;
  getUnifiedAccess: (supabase: unknown) => Promise<MobileAccess>;
  isStaffRole: (role: unknown) => boolean;
  addBookingPaymentCore: (input: Record<string, unknown>) => Promise<unknown>;
};

type AuthenticationResult =
  | { response: NextResponse }
  | { supabase: MobileSupabaseClient; access: MobileAccess };

type AtomicPaymentPayload = {
  requestId: string;
  bookingId: string;
  amount: number;
  method: string;
  tipAmount: number;
  note: string;
  expectedTotalAmount: number;
  expectedAmountPaid: number;
  expectedBalanceDue: number;
};

const ATOMIC_FIELDS = [
  "requestId", "expectedTotalAmount", "expectedAmountPaid", "expectedBalanceDue",
] as const;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

function unauthorized(message = "Unauthorized") {
  return NextResponse.json({ success: false, error: message }, { status: 401 });
}

function forbidden(message = "Access denied") {
  return NextResponse.json({ success: false, error: message }, { status: 403 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function owns(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isMoney(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) &&
    value >= 0 && Number(value.toFixed(2)) === value;
}

function classifyAtomicFields(body: Record<string, unknown>):
  | { kind: "legacy" }
  | { kind: "invalid" }
  | { kind: "atomic"; payload: AtomicPaymentPayload } {
  const present = ATOMIC_FIELDS.filter((field) => owns(body, field));
  if (present.length === 0) return { kind: "legacy" };
  if (present.length !== ATOMIC_FIELDS.length) return { kind: "invalid" };

  const { requestId, expectedTotalAmount, expectedAmountPaid, expectedBalanceDue } = body;
  if (
    typeof requestId !== "string" || !UUID_PATTERN.test(requestId) || requestId === ZERO_UUID ||
    !isMoney(expectedTotalAmount) || !isMoney(expectedAmountPaid) || !isMoney(expectedBalanceDue)
  ) return { kind: "invalid" };

  const bookingId = typeof body.bookingId === "string" ? body.bookingId : "";
  const method = typeof body.method === "string" ? body.method.trim().toLowerCase() : "";
  const amount = body.amount;
  const tipAmount = body.tipAmount === undefined ? 0 : body.tipAmount;
  const note = body.note === undefined || body.note === null ? "" : body.note;
  const baseAmount = body.baseAmount;
  if (
    !bookingId || !UUID_PATTERN.test(bookingId) || !method || method === "stripe" ||
    typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 ||
    Number(amount.toFixed(2)) !== amount ||
    typeof tipAmount !== "number" || !Number.isFinite(tipAmount) || tipAmount < 0 ||
    tipAmount > amount || Number(tipAmount.toFixed(2)) !== tipAmount ||
    typeof note !== "string" ||
    (baseAmount !== undefined && (
      typeof baseAmount !== "number" || !Number.isFinite(baseAmount) || baseAmount < 0 ||
      Number(baseAmount.toFixed(2)) !== baseAmount ||
      (baseAmount > 0 && Number((amount - tipAmount).toFixed(2)) !== baseAmount)
    ))
  ) return { kind: "invalid" };

  return { kind: "atomic", payload: {
    requestId, bookingId, amount, method, tipAmount, note: note.trim(),
    expectedTotalAmount, expectedAmountPaid, expectedBalanceDue,
  } };
}

function rpcParams(payload: AtomicPaymentPayload) {
  return {
    p_request_id: payload.requestId,
    p_booking_id: payload.bookingId,
    p_amount: payload.amount,
    p_method: payload.method,
    p_tip_amount: payload.tipAmount,
    p_note: payload.note || null,
    p_expected_total_amount: payload.expectedTotalAmount,
    p_expected_amount_paid: payload.expectedAmountPaid,
    p_expected_balance_due: payload.expectedBalanceDue,
  };
}

function isAtomicCoreError(
  error: unknown,
  code: "STALE_FINANCIAL_STATE" | "REQUEST_CANCELLED",
  payload: AtomicPaymentPayload,
): boolean {
  return isRecord(error) && error.code === code &&
    error.requestId === payload.requestId && error.bookingId === payload.bookingId;
}

export function createMobileAdminPosApi(dependencies: MobilePosApiDependencies) {
  async function authenticate(request: Request): Promise<AuthenticationResult> {
    const authHeader = String(request.headers.get("authorization") || "").trim();
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length).trim()
      : "";
    if (!token) return { response: unauthorized() };

    const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
    const anonKey = String(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();
    if (!url || !anonKey) {
      return { response: NextResponse.json(
        { success: false, error: "Server Supabase configuration is missing." },
        { status: 500 },
      ) };
    }

    const supabase = dependencies.createClient(url, anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    }) as MobileSupabaseClient;
    const userResult = await supabase.auth.getUser(token);
    if (userResult.error || !userResult.data.user) {
      return { response: unauthorized("Invalid or expired session.") };
    }

    const access = await dependencies.getUnifiedAccess(supabase);
    if (!access.user || !access.isActive || !dependencies.isStaffRole(access.role) ||
      !access.can("payments.create")) {
      return { response: forbidden("Access denied. Missing permission: payments.create") };
    }
    return { supabase, access };
  }

  async function atomicPOST(request: Request): Promise<NextResponse> {
    const auth = await authenticate(request);
    if ("response" in auth) return auth.response;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ success: false, error: "Invalid request body." }, { status: 400 });
    }
    if (!isRecord(body)) {
      return NextResponse.json({ success: false, error: "Invalid request body." }, { status: 400 });
    }
    const operation = owns(body, "operation") ? body.operation : "execute";
    if (operation !== "execute" && operation !== "status" && operation !== "cancel") {
      return NextResponse.json({ success: false, error: "Invalid mobile POS operation." }, { status: 400 });
    }
    const atomic = classifyAtomicFields(body);
    if (atomic.kind !== "atomic") {
      return NextResponse.json({ success: false, error: "Invalid atomic POS request." }, { status: 400 });
    }
    if (!auth.access.can("bookings.view_financials")) {
      return forbidden("Access denied. Missing permission: bookings.view_financials");
    }

    const payload = atomic.payload;
    if (operation === "status" || operation === "cancel") {
      if (body.discountAmount !== undefined && body.discountAmount !== null) {
        return NextResponse.json(
          { success: false, error: "Atomic POS recovery does not accept discount changes." },
          { status: 400 },
        );
      }
      const { data, error } = operation === "status"
        ? await auth.supabase.rpc("get_admin_pos_payment_request_status_atomic", rpcParams(payload))
        : await auth.supabase.rpc("cancel_admin_pos_payment_request_atomic", {
            ...rpcParams(payload),
            p_reason: typeof body.reason === "string" ? body.reason.trim() || null : null,
          });
      if (error) {
        return NextResponse.json(
          { success: false, error: error.message || "Could not recover POS payment." },
          { status: 400 },
        );
      }
      try {
        const result = parseAtomicPosRecoveryResult(data, payload.requestId, payload.bookingId);
        return NextResponse.json({ success: true, data: result.success
          ? { ...result, code: "PAYMENT_RECORDED" }
          : result });
      } catch (error) {
        return NextResponse.json(
          { success: false, error: error instanceof Error ? error.message : "Invalid atomic POS response." },
          { status: 400 },
        );
      }
    }

    if (body.discountAmount !== undefined && body.discountAmount !== null) {
      return NextResponse.json(
        { success: false, error: "Atomic POS does not support discount changes." },
        { status: 400 },
      );
    }
    try {
      const result = await dependencies.addBookingPaymentCore({
        supabase: auth.supabase,
        bookingId: payload.bookingId,
        requestId: payload.requestId,
        expectedTotalAmount: payload.expectedTotalAmount,
        expectedAmountPaid: payload.expectedAmountPaid,
        expectedBalanceDue: payload.expectedBalanceDue,
        amount: payload.amount,
        method: payload.method,
        baseAmount: body.baseAmount as number | undefined,
        tipAmount: payload.tipAmount,
        note: payload.note,
        stripeSuccessPath: `/admin/bookings/${payload.bookingId}`,
        stripeCancelPath: `/admin/bookings/${payload.bookingId}`,
      });
      const normalized = parseAtomicPosRecoveryResult(result, payload.requestId, payload.bookingId);
      return NextResponse.json({ success: true, data: normalized.success
        ? { ...normalized, code: "PAYMENT_RECORDED" }
        : normalized });
    } catch (error) {
      for (const code of ["STALE_FINANCIAL_STATE", "REQUEST_CANCELLED"] as const) {
        if (isAtomicCoreError(error, code, payload)) {
          return NextResponse.json({ success: true, data: {
            success: false, code, requestId: payload.requestId, bookingId: payload.bookingId,
            terminal: true, authoritative: true,
          } });
        }
      }
      return NextResponse.json(
        { success: false, error: error instanceof Error ? error.message : "Could not add payment." },
        { status: 400 },
      );
    }
  }

  async function legacyPOST(request: Request): Promise<NextResponse> {
    const auth = await authenticate(request);
    if ("response" in auth) return auth.response;

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ success: false, error: "Invalid request body." }, { status: 400 });
    }
    if (isRecord(body) && (owns(body, "operation") || ATOMIC_FIELDS.some((field) => owns(body, field)))) {
      return NextResponse.json(
        { success: false, error: "Atomic POS requests must use the atomic payment endpoint." },
        { status: 400 },
      );
    }
    try {
      const bookingId = String(body.bookingId || "").trim();
      const result = await dependencies.addBookingPaymentCore({
        supabase: auth.supabase,
        bookingId,
        amount: Number(body.amount || 0),
        method: String(body.method || ""),
        baseAmount: Number(body.baseAmount || 0),
        tipAmount: Number(body.tipAmount || 0),
        note: String(body.note || ""),
        discountAmount: body.discountAmount === undefined ? undefined : Number(body.discountAmount),
        discountPassword: String(body.discountPassword || ""),
        stripeSuccessPath: `/admin/bookings/${bookingId}`,
        stripeCancelPath: `/admin/bookings/${bookingId}`,
      });
      return NextResponse.json({ success: true, data: result });
    } catch (error) {
      return NextResponse.json(
        { success: false, error: error instanceof Error ? error.message : "Could not add payment." },
        { status: 400 },
      );
    }
  }

  return { authenticate, legacyPOST, atomicPOST };
}