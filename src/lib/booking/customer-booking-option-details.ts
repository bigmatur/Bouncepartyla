import { loadOperationalOptionDetails, type OperationalOptionDetail } from "./operational-option-details";
import type { CustomerIdentityState } from "@/lib/auth/customer-identity";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Call only after the session user has passed the existing customer booking
// loader. The service reader is necessary for legacy profile-only accounts
// whose modifier SELECT policy may not recognize their canonical customer ID.
// Independently verify the exact owner before any modifier/catalog reads.
export async function loadCustomerBookingOptionDetails(
  serviceFactory: () => any,
  identity: CustomerIdentityState,
  requestedBookingId: string,
  authorizedBooking: { id: string; customer_id?: unknown },
): Promise<OperationalOptionDetail[]> {
  if (identity.state === "none" || identity.state === "conflict" ||
      !UUID.test(identity.customerId) || !UUID.test(requestedBookingId) ||
      authorizedBooking?.id !== requestedBookingId ||
      (authorizedBooking.customer_id != null && authorizedBooking.customer_id !== identity.customerId)) return [];

  try {
    const service = serviceFactory();
    const owner = await service.from("bookings")
      .select("id, customer_id")
      .eq("id", requestedBookingId)
      .eq("customer_id", identity.customerId)
      .maybeSingle();
    if (owner.error || owner.data?.id !== requestedBookingId ||
        owner.data?.customer_id !== identity.customerId) return [];

    const options = await loadOperationalOptionDetails(service, [requestedBookingId]);
    return options.get(requestedBookingId) || [];
  } catch {
    console.warn("[customer-option-details] owner or option lookup unavailable");
    return [];
  }
}

// Preview has its own existing permission guard and booking RLS. Never use
// the customer ownership fallback for a staff preview.
export async function loadPreviewBookingOptionDetails(
  session: any, requestedBookingId: string, authorizedBookingId: string,
): Promise<OperationalOptionDetail[]> {
  if (!UUID.test(requestedBookingId) || requestedBookingId !== authorizedBookingId) return [];
  const options = await loadOperationalOptionDetails(session, [requestedBookingId]);
  return options.get(requestedBookingId) || [];
}
