"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireStaffPermission } from "@/lib/auth/permission-guards";
import {
  addBookingPaymentCore,
  AtomicPosPaymentCancelledError,
  AtomicPosPaymentRejectedError,
} from "@/lib/booking/admin-booking-payment";
import { isPendingAdminPosPayment, type PendingAdminPosPayment } from "@/lib/booking/admin-pos-pending-payment";
import {
  normalizeLegacy197Or196StatusPayload,
  type AtomicPosRecoveryResult as AtomicPosActionResult,
} from "@/lib/booking/admin-pos-recovery-result";

function assertAtomicContext(payment: PendingAdminPosPayment, actorId: string) {
  if (!actorId || !payment?.bookingId) throw new Error("Invalid POS payment context.");
  if (!isPendingAdminPosPayment(payment, actorId, payment.bookingId)) throw new Error("Invalid POS payment request.");
}

function rpcParamsFromPending(payment: PendingAdminPosPayment) {
  return {
    p_request_id: payment.requestId,
    p_booking_id: payment.bookingId,
    p_amount: payment.amount,
    p_method: payment.method,
    p_tip_amount: payment.tipAmount,
    p_note: payment.note || null,
    p_expected_total_amount: payment.expectedTotalAmount ?? null,
    p_expected_amount_paid: payment.expectedAmountPaid ?? null,
    p_expected_balance_due: payment.expectedBalanceDue ?? null,
  };
}

export async function addAtomicPosPaymentAction(payment: PendingAdminPosPayment) {
  const supabase = await createClient();
  const access = await requireStaffPermission(supabase, "payments.create");
  assertAtomicContext(payment, String(access.user?.id || ""));

  const outcome = await addBookingPaymentCore({
    supabase,
    bookingId: payment.bookingId,
    requestId: payment.requestId,
    expectedTotalAmount: payment.expectedTotalAmount,
    expectedAmountPaid: payment.expectedAmountPaid,
    expectedBalanceDue: payment.expectedBalanceDue,
    method: payment.method,
    amount: payment.amount,
    baseAmount: payment.baseAmount,
    tipAmount: payment.tipAmount,
    note: payment.note,
    stripeSuccessPath: "",
    stripeCancelPath: "",
  }).catch((error: unknown) => {
    if (error instanceof AtomicPosPaymentRejectedError || error instanceof AtomicPosPaymentCancelledError) {
      return {
        success: false as const,
        code: error.code,
        requestId: error.requestId,
        bookingId: error.bookingId,
        terminal: true,
        authoritative: true,
      };
    }
    throw error;
  });

  if (typeof outcome === "object" && "success" in outcome && outcome.success === false) {
    revalidatePath(`/admin/bookings/${payment.bookingId}`);
    return outcome;
  }
  const result = outcome as { bookingId: string; paymentId: string | null; stripeCheckoutUrl: string | null };
  if (!result.paymentId || result.stripeCheckoutUrl !== null) throw new Error("Invalid atomic payment result.");
  revalidatePath(`/admin/bookings/${payment.bookingId}`);
  revalidatePath("/admin/bookings");
  revalidatePath("/admin/routes");
  return {
    success: true as const,
    terminal: true as const,
    authoritative: true as const,
    requestId: payment.requestId,
    bookingId: payment.bookingId,
    paymentId: result.paymentId,
  };
}

export async function getAtomicPosPaymentRequestStatusAction(payment: PendingAdminPosPayment): Promise<AtomicPosActionResult> {
  const supabase = await createClient();
  const access = await requireStaffPermission(supabase, "payments.create");
  assertAtomicContext(payment, String(access.user?.id || ""));
  const { data, error } = await supabase.rpc("get_admin_pos_payment_request_status_atomic", rpcParamsFromPending(payment));
  if (error) throw new Error(error.message);
  return normalizeLegacy197Or196StatusPayload(data, payment.requestId, payment.bookingId);
}

export async function cancelAtomicPosPaymentRequestAction(payment: PendingAdminPosPayment, reason?: string): Promise<AtomicPosActionResult> {
  const supabase = await createClient();
  const access = await requireStaffPermission(supabase, "payments.create");
  assertAtomicContext(payment, String(access.user?.id || ""));
  const { data, error } = await supabase.rpc("cancel_admin_pos_payment_request_atomic", {
    ...rpcParamsFromPending(payment),
    p_reason: String(reason || "").trim() || null,
  });
  if (error) throw new Error(error.message);
  return normalizeLegacy197Or196StatusPayload(data, payment.requestId, payment.bookingId);
}

export async function getAtomicPosFinancialStateAction(bookingId: string) {
  const supabase = await createClient();
  await requireStaffPermission(supabase, "payments.create");
  if (typeof bookingId !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(bookingId)) {
    throw new Error("Invalid booking ID.");
  }
  // Match the booking page's authenticated RLS/column-grant boundary.
  const { data, error } = await supabase
    .from("bookings")
    .select("total_amount, amount_paid, balance_due")
    .eq("id", bookingId)
    .single();
  if (error || !data) throw new Error("Unable to verify financial state.");
  const amounts = [data.total_amount, data.amount_paid, data.balance_due];
  if (!amounts.every(value => typeof value === "number" && Number.isFinite(value) && Number(value.toFixed(2)) === value)) {
    throw new Error("Invalid financial state.");
  }
  return {
    bookingId,
    totalAmount: Number(data.total_amount),
    amountPaid: Number(data.amount_paid),
    balanceDue: Number(data.balance_due),
  };
}