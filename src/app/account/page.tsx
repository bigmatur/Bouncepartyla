import Link from "next/link";
import { redirect } from "next/navigation";

import CustomerShell from "@/components/account/CustomerShell";
import { getUnifiedAccess } from "@/lib/auth/access";
import { resolveCustomerIdentityContext } from "@/lib/auth/customer-identity";
import {
  customerDisplayStatusLabel,
  resolveCustomerDisplayStatus,
  type CustomerDisplayStatusCode,
} from "@/lib/booking/customer-display-status";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

type SearchParams = Promise<{
  customerId?: string;
}>;

type CustomerProfile = {
  customer_id: string;
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
};

type CustomerBooking = {
  id: string;
  booking_number: string | null;
  status: string;
  booking_source?: string | null;
  customer_approval_state?: string | null;
  customer_approval_revision?: number | null;
  customer_approval_expires_at?: string | null;

  event_date: string;
  event_start_time: string | null;
  event_end_time: string | null;

  setup_city: string | null;
  setup_state: string | null;
  setup_zip: string | null;

  total_amount: number | string;
  amount_paid: number | string;
  balance_due: number | string;

  payment_status: string;
  contract_status: string;

  delivery_status: string | null;
  pickup_status: string | null;

  created_at: string;
};

function formatMoney(
  value: number | string | null | undefined,
) {
  const amount = Number(value || 0);

  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(amount);
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(new Date(`${value}T12:00:00`));
}

function formatTime(value: string | null) {
  if (!value) {
    return null;
  }

  const [hoursString, minutesString] =
    value.split(":");

  const date = new Date();

  date.setHours(
    Number(hoursString),
    Number(minutesString),
    0,
    0,
  );

  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function formatDateTime(value: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(value));
}

function bookingStatusLabel(value: CustomerDisplayStatusCode) {
  return customerDisplayStatusLabel(value);
}

function paymentStatusLabel(value: string) {
  const labels: Record<string, string> = {
    unpaid: "Payment due",
    partial: "Partially paid",
    paid: "Paid",
    refunded: "Refunded",
    failed: "Payment failed",
  };

  return labels[value] || value;
}

function contractStatusLabel(value: string) {
  const labels: Record<string, string> = {
    not_sent: "Contract not sent",
    sent: "Contract sent",
    viewed: "Contract viewed",
    signed: "Contract signed",
    expired: "Contract expired",
    cancelled: "Contract cancelled",
  };

  return labels[value] || value;
}

function getStatusClass(status: CustomerDisplayStatusCode) {
  switch (status) {
    case "awaiting_approval":
      return "bg-sky-50 text-sky-700";

    case "approval_approved":
      return "bg-blue-50 text-blue-700";

    case "approval_rejected":
      return "bg-red-50 text-red-700";

    case "approval_expired":
      return "bg-amber-50 text-amber-700";

    case "cancelled":
    case "refunded":
      return "bg-red-50 text-red-700";

    case "closed":
    case "returned":
    case "picked_up":
      return "bg-emerald-50 text-emerald-700";

    case "installed":
    case "out_for_delivery":
    case "loaded":
      return "bg-blue-50 text-blue-700";

    case "pending_deposit":
    case "quote":
    case "draft":
      return "bg-amber-50 text-amber-700";

    default:
      return "bg-black/[0.05] text-black/70";
  }
}

function CustomerPreviewEmptyState({
  userEmail,
  reason,
}: {
  userEmail: string;
  reason: string;
}) {
  return (
    <main className="mx-auto w-full max-w-4xl px-5 py-10">
      <section className="rounded-[30px] border border-black/10 bg-white p-8 shadow-[0_20px_60px_rgba(0,0,0,0.05)] sm:p-10">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-black/40">
          Customer interface
        </p>

        <h1 className="mt-3 text-3xl font-semibold tracking-[-0.04em] sm:text-4xl">
          No customer profile linked
        </h1>

        <p className="mt-3 text-sm leading-6 text-black/60">
          This account can preview the customer interface, but it is not linked to a customer profile yet.
        </p>

        <p className="mt-2 text-xs text-black/45">
          Signed in as {userEmail}. {reason}
        </p>

        <div className="mt-7 flex flex-wrap gap-3">
          <Link
            href="/admin/customers"
            className="inline-flex min-h-11 items-center justify-center rounded-2xl bg-[#1d1d1b] px-5 text-sm font-semibold text-white transition hover:bg-black"
          >
            Open customers
          </Link>

          <Link
            href="/admin"
            className="inline-flex min-h-11 items-center justify-center rounded-2xl border border-black/10 bg-white px-5 text-sm font-semibold text-[#1d1d1b] transition hover:bg-black/[0.03]"
          >
            Back to admin
          </Link>
        </div>
      </section>
    </main>
  );
}

function CustomerIdentityConflictState({
  userEmail,
}: {
  userEmail: string;
}) {
  return (
    <main className="mx-auto w-full max-w-4xl px-5 py-10">
      <section className="rounded-[30px] border border-red-200 bg-white p-8 shadow-[0_20px_60px_rgba(0,0,0,0.05)] sm:p-10">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-red-500">
          Customer interface
        </p>

        <h1 className="mt-3 text-3xl font-semibold tracking-[-0.04em] sm:text-4xl">
          Account linkage needs review
        </h1>

        <p className="mt-3 text-sm leading-6 text-black/60">
          We could not safely resolve your customer account linkage. For your security,
          booking access is temporarily blocked until support confirms the account mapping.
        </p>

        <p className="mt-2 text-xs text-black/45">
          Signed in as {userEmail}.
        </p>
      </section>
    </main>
  );
}

export default async function AccountPage({
  searchParams,
}: {
  searchParams?: SearchParams;
}) {
  const params = searchParams ? await searchParams : {};
  const requestedPreviewCustomerId = String(params.customerId || "").trim();
  const supabase = await createClient();

  const access = await getUnifiedAccess(supabase);
  const user = access.user || null;

  if (!user) {
    redirect("/account/login");
  }

  const canPreviewCustomer = access.role !== "customer" && access.can("preview.customer");
  const userEmail = String(user.email || user.id || "staff");

  if (canPreviewCustomer) {
    const previewCustomersResult = await supabase
      .from("customers")
      .select(
        `
        id,
        full_name,
        phone,
        email,
        bookings (
          id,
          booking_number,
          status,
          booking_source,
          customer_approval_state,
          customer_approval_revision,
          customer_approval_expires_at,
          event_date,
          event_start_time,
          event_end_time,
          setup_city,
          setup_state,
          setup_zip,
          total_amount,
          amount_paid,
          balance_due,
          payment_status,
          contract_status,
          delivery_status,
          pickup_status,
          created_at
        )
      `
      )
      .order("full_name", { ascending: true })
      .limit(300);

    if (previewCustomersResult.error) {
      return (
        <CustomerPreviewEmptyState
          userEmail={userEmail}
          reason={`Could not load customers for preview: ${previewCustomersResult.error.message}`}
        />
      );
    }

    const previewCustomers = (previewCustomersResult.data || []) as Array<{
      id: string;
      full_name: string | null;
      phone: string | null;
      email: string | null;
      bookings?: CustomerBooking[] | null;
    }>;

    if (previewCustomers.length === 0) {
      return (
        <CustomerPreviewEmptyState
          userEmail={userEmail}
          reason="There are no customers in the database yet."
        />
      );
    }

    const selectedCustomer =
      previewCustomers.find((customer) => customer.id === requestedPreviewCustomerId) ||
      previewCustomers[0];

    const selectedCustomerName =
      selectedCustomer.full_name ||
      selectedCustomer.email ||
      "Customer";

    const selectedCustomerBookings = [
      ...((selectedCustomer.bookings || []) as CustomerBooking[]),
    ].sort((left, right) => {
      const leftDate = String(left.event_date || "");
      const rightDate = String(right.event_date || "");
      return rightDate.localeCompare(leftDate);
    });

    const upcomingBookings = selectedCustomerBookings.filter(
      (booking) =>
        booking.status !== "cancelled" &&
        booking.status !== "refunded" &&
        booking.status !== "closed" &&
        booking.status !== "returned",
    );

    const completedBookings = selectedCustomerBookings.filter(
      (booking) =>
        booking.status === "closed" ||
        booking.status === "returned" ||
        booking.status === "cancelled" ||
        booking.status === "refunded",
    );

    return (
      <CustomerShell
        displayName={access.displayName}
        userEmail={access.user?.email || null}
        role={access.role}
        defaultInterface={access.defaultInterface}
        availableInterfaces={access.availableInterfaces}
        grantedPermissions={access.grantedPermissions}
        previewMode
      >
      <main className="mx-auto w-full max-w-6xl px-4 py-5 sm:px-5 sm:py-10">
        <section className="rounded-[22px] border border-black/10 bg-white p-4 shadow-[0_20px_60px_rgba(0,0,0,0.05)] sm:rounded-[30px] sm:p-9">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.2em] text-black/40">
                Customer interface preview
              </p>

              <h1 className="mt-3 text-3xl font-semibold tracking-[-0.04em] sm:text-4xl">
                {selectedCustomerName}
              </h1>

              <div className="mt-3 flex flex-wrap gap-2 text-sm text-black/55">
                {selectedCustomer.email ? <span>{selectedCustomer.email}</span> : null}
                {selectedCustomer.phone ? <span>{selectedCustomer.phone}</span> : null}
              </div>
            </div>

            <form className="w-full max-w-sm">
              <label className="block">
                <span className="mb-1 block text-xs font-semibold uppercase tracking-[0.12em] text-black/45">
                  Preview customer
                </span>

                <select
                  name="customerId"
                  defaultValue={selectedCustomer.id}
                  className="w-full rounded-2xl border border-black/10 bg-white px-4 py-3 text-sm"
                >
                  {previewCustomers.map((customer) => {
                    const name = customer.full_name || customer.email || "Customer";

                    return (
                      <option key={customer.id} value={customer.id}>
                        {name}
                      </option>
                    );
                  })}
                </select>
              </label>

              <button
                type="submit"
                className="mt-3 inline-flex min-h-10 items-center justify-center rounded-xl border border-black/10 px-4 text-sm font-semibold transition hover:bg-black/[0.03]"
              >
                Switch preview
              </button>
            </form>
          </div>
        </section>

        <section className="mt-5 sm:mt-8">
          <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.2em] text-black/40">
                Reservations
              </p>

              <h2 className="mt-2 text-2xl font-semibold tracking-[-0.03em]">
                Customer bookings
              </h2>
            </div>

            <div className="flex gap-3 text-xs text-black/45 sm:text-sm">
              <span>{upcomingBookings.length} active</span>
              <span aria-hidden="true">·</span>
              <span>{completedBookings.length} completed</span>
            </div>
          </div>

          {selectedCustomerBookings.length === 0 ? (
            <div className="mt-5 rounded-[26px] border border-dashed border-black/15 bg-white/60 px-6 py-12 text-center">
              <p className="font-semibold">No bookings found</p>

              <p className="mt-2 text-sm text-black/50">
                This customer has no bookings yet.
              </p>
            </div>
          ) : (
            <div className="mt-5 grid gap-4">
              {selectedCustomerBookings.map((booking) => {
                const startTime = formatTime(
                  booking.event_start_time,
                );

                const displayStatus = resolveCustomerDisplayStatus({
                  bookingStatus: booking.status,
                  bookingSource: booking.booking_source,
                  customerApprovalState: booking.customer_approval_state,
                  customerApprovalExpiresAt: booking.customer_approval_expires_at,
                  paymentStatus: booking.payment_status,
                });

                const endTime = formatTime(
                  booking.event_end_time,
                );

                const eventTime =
                  startTime && endTime
                    ? `${startTime} – ${endTime}`
                    : startTime || endTime;

                const location = [
                  booking.setup_city,
                  booking.setup_state,
                  booking.setup_zip,
                ]
                  .filter(Boolean)
                  .join(", ");

                return (
                  <article
                    key={booking.id}
                    className="rounded-[20px] border border-black/10 bg-white p-4 shadow-[0_12px_35px_rgba(0,0,0,0.04)] sm:rounded-[26px] sm:p-6"
                  >
                    <div className="flex flex-col justify-between gap-5 sm:flex-row sm:items-start">
                      <div>
                        <div className="flex flex-wrap items-center gap-3">
                          <h3 className="text-lg font-semibold">
                            {booking.booking_number ||
                              "Booking"}
                          </h3>

                          <span
                            className={`rounded-full px-3 py-1 text-xs font-semibold ${getStatusClass(
                              displayStatus,
                            )}`}
                          >
                            {bookingStatusLabel(
                              displayStatus,
                            )}
                          </span>
                        </div>

                        <p className="mt-4 text-base font-semibold">
                          {formatDate(
                            booking.event_date,
                          )}
                        </p>

                        {eventTime ? (
                          <p className="mt-1 text-sm text-black/55">
                            {eventTime}
                          </p>
                        ) : null}

                        {location ? (
                          <p className="mt-1 text-sm capitalize text-black/55">
                            {location}
                          </p>
                        ) : null}

                        <div className="mt-4 hidden flex-wrap gap-2 sm:flex">
                          <span className="rounded-full bg-black/[0.04] px-3 py-1 text-xs font-medium text-black/55">
                            {paymentStatusLabel(
                              booking.payment_status,
                            )}
                          </span>

                          <span className="rounded-full bg-black/[0.04] px-3 py-1 text-xs font-medium text-black/55">
                            {contractStatusLabel(
                              booking.contract_status,
                            )}
                          </span>
                        </div>
                      </div>

                      <div className="min-w-48 rounded-2xl bg-[#f7f4ef] px-4 py-3 sm:text-right">
                        <p className="text-xs font-semibold uppercase tracking-[0.15em] text-black/40">
                          Balance due
                        </p>

                        <p className="mt-1 text-xl font-semibold">
                          {formatMoney(
                            booking.balance_due,
                          )}
                        </p>

                        <p className="mt-1 text-xs text-black/45">
                          Paid{" "}
                          {formatMoney(
                            booking.amount_paid,
                          )}{" "}
                          of{" "}
                          {formatMoney(
                            booking.total_amount,
                          )}
                        </p>
                      </div>
                    </div>

                    <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-t border-black/[0.07] pt-4">
                      <p className="text-xs text-black/40">
                        Admin preview mode for customer booking details.
                      </p>

                      <Link
                        href={`/account/bookings/${booking.id}?preview=admin`}
                        className="inline-flex min-h-10 items-center justify-center rounded-xl border border-black/10 px-4 text-sm font-semibold transition hover:bg-black/[0.03]"
                      >
                        View details
                      </Link>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </main>
      </CustomerShell>
    );
  }

  const identity = await resolveCustomerIdentityContext({
    supabase,
    authUserId: user.id,
  });

  if (identity.state === "conflict") {
    return (
      <CustomerIdentityConflictState
        userEmail={userEmail}
      />
    );
  }

  if (identity.state === "none") {
    if (canPreviewCustomer) {
      return (
        <CustomerPreviewEmptyState
          userEmail={userEmail}
          reason="No customer record is associated with the current account."
        />
      );
    }

    redirect("/account/login");
  }

  let profile: CustomerProfile | null = null;

  if (
    identity.state === "consistent" ||
    identity.state === "profile_only"
  ) {
    const {
      data: profileRows,
      error: profileError,
    } = await supabase.rpc(
      "get_my_customer_profile"
    );

    if (profileError) {
      console.error(
        "Customer profile error:",
        profileError.message,
      );
    }

    profile =
      (profileRows?.[0] as
        | CustomerProfile
        | undefined) || null;
  }

  if (!profile) {
    const customerProfileFallbackResult = await supabase
      .from("customers")
      .select(
        "id,full_name,first_name,last_name,email,phone",
      )
      .eq("id", identity.customerId)
      .maybeSingle();

    if (customerProfileFallbackResult.error) {
      console.error(
        "Customer profile fallback error:",
        customerProfileFallbackResult.error.message,
      );
    } else if (customerProfileFallbackResult.data) {
      const row = customerProfileFallbackResult.data as any;
      profile = {
        customer_id: String(row.id),
        full_name: row.full_name ? String(row.full_name) : null,
        first_name: row.first_name ? String(row.first_name) : null,
        last_name: row.last_name ? String(row.last_name) : null,
        email: row.email ? String(row.email) : null,
        phone: row.phone ? String(row.phone) : null,
      };
    }
  }

  if (!profile) {
    redirect("/account/login");
  }

  let bookings: CustomerBooking[] = [];
  if (
    identity.state === "customer_only"
  ) {
    const customerBookingsResult = await supabase
      .from("bookings")
      .select(
        "id,booking_number,status,booking_source,customer_approval_state,customer_approval_revision,customer_approval_expires_at,event_date,event_start_time,event_end_time,setup_city,setup_state,setup_zip,total_amount,amount_paid,balance_due,payment_status,contract_status,delivery_status,pickup_status,created_at",
      )
      .eq("customer_id", identity.customerId)
      .order("event_date", { ascending: false })
      .order("created_at", { ascending: false });

    if (customerBookingsResult.error) {
      console.error(
        "Customer bookings table error:",
        customerBookingsResult.error.message,
      );
    } else {
      bookings =
        (customerBookingsResult.data as CustomerBooking[] | null) || [];
    }
  } else {
    const rpcBookingsResult = await supabase.rpc("get_my_bookings");

    if (rpcBookingsResult.error) {
      console.error(
        "Customer bookings RPC error:",
        rpcBookingsResult.error.message,
      );
    } else {
      bookings =
        (rpcBookingsResult.data as CustomerBooking[] | null) || [];
    }
  }

  // A self-service Stripe row in pending_deposit is an inventory/payment
  // checkout hold, not a finalized customer booking. Keep it out of My Bookings
  // if the browser is closed before Stripe finishes. It is removed by the
  // cancel/expiry flow and becomes visible normally once finalized as booked.
  const pendingBookingIds = bookings
    .filter((booking) => String(booking.status || "").toLowerCase() === "pending_deposit")
    .map((booking) => booking.id);

  if (pendingBookingIds.length > 0) {
    const sourceRows = await supabase
      .from("bookings")
      .select("id, booking_source, customer_approval_state, customer_approval_revision, customer_approval_expires_at, amount_paid, payment_status")
      .in("id", pendingBookingIds);

    if (!sourceRows.error) {
      const stateById = new Map(
        (sourceRows.data || []).map((row: any) => [
          String(row.id),
          {
            booking_source: String(row.booking_source || ""),
            customer_approval_state: row.customer_approval_state ? String(row.customer_approval_state) : null,
            customer_approval_revision: Number(row.customer_approval_revision || 0),
            customer_approval_expires_at: row.customer_approval_expires_at ? String(row.customer_approval_expires_at) : null,
            amount_paid: Number(row.amount_paid || 0),
            payment_status: String(row.payment_status || ""),
          },
        ]),
      );

      bookings = bookings.map((booking) => {
        const state = stateById.get(booking.id);
        return {
          ...booking,
          booking_source: booking.booking_source || state?.booking_source || null,
          customer_approval_state: booking.customer_approval_state || state?.customer_approval_state || null,
          customer_approval_revision:
            Number(booking.customer_approval_revision || 0) > 0
              ? Number(booking.customer_approval_revision || 0)
              : Number(state?.customer_approval_revision || 0),
          customer_approval_expires_at:
            booking.customer_approval_expires_at || state?.customer_approval_expires_at || null,
          amount_paid: state ? state.amount_paid : booking.amount_paid,
          payment_status: state?.payment_status || booking.payment_status,
        };
      });
    }
  }

  bookings = bookings.filter(
    (booking) =>
      !(
        String(booking.status || "").toLowerCase() === "pending_deposit" &&
        String(booking.booking_source || "").toLowerCase() === "customer_self_service" &&
        !["pending", "approved", "rejected", "expired"].includes(String(booking.customer_approval_state || "").toLowerCase()) &&
        Number(booking.customer_approval_revision || 0) <= 0 &&
        Number(booking.amount_paid || 0) <= 0 &&
        ["", "unpaid"].includes(String(booking.payment_status || "").toLowerCase())
      ),
  );

  const bookingsWithDisplayStatus = bookings.map((booking) => ({
    booking,
    displayStatus: resolveCustomerDisplayStatus({
      bookingStatus: booking.status,
      bookingSource: booking.booking_source,
      customerApprovalState: booking.customer_approval_state,
      customerApprovalExpiresAt: booking.customer_approval_expires_at,
      paymentStatus: booking.payment_status,
    }),
  }));

  const actionRequiredBookings = bookingsWithDisplayStatus
    .map((item) => item.booking)
    .filter((booking) => {
    return (
      String(booking.booking_source || "").toLowerCase() === "admin" &&
      String(booking.status || "").toLowerCase() === "pending_deposit"
    );
  });

  const actionRequiredBookingIds = actionRequiredBookings.map((booking) => booking.id);
  const holdMetaByBookingId = new Map<
    string,
    { hasTemporaryRows: boolean; activeHoldExpiresAt: string | null; fullyCovered: boolean }
  >();

  if (actionRequiredBookingIds.length > 0) {
    const holdStateResult = await supabase.rpc(
      "get_my_action_required_booking_hold_state",
      { p_booking_ids: actionRequiredBookingIds },
    );

    if (!holdStateResult.error && Array.isArray(holdStateResult.data)) {
      for (const row of holdStateResult.data as Array<Record<string, unknown>>) {
        const bookingId = String(row.booking_id || "").trim();
        if (!bookingId) continue;

        const activeHoldExpiresAt = String(row.hold_expires_at || "").trim() || null;
        const hasActiveHold = Boolean(row.has_active_hold);

        holdMetaByBookingId.set(bookingId, {
          hasTemporaryRows: hasActiveHold,
          activeHoldExpiresAt,
          fullyCovered: hasActiveHold,
        });
      }
    }
  }

  const ordinaryBookings = bookingsWithDisplayStatus.filter(
    (item) => !actionRequiredBookingIds.includes(item.booking.id),
  );

  const customerName =
    profile.full_name ||
    [profile.first_name, profile.last_name]
      .filter(Boolean)
      .join(" ") ||
    "Customer";

  const upcomingBookings = bookingsWithDisplayStatus.filter(
    (item) => {
      const status = String(item.booking.status || "").toLowerCase();
      return (
        status !== "cancelled" &&
        status !== "refunded" &&
        status !== "closed" &&
        status !== "returned"
      );
    },
  );

  const completedBookings = bookingsWithDisplayStatus.filter(
    (item) => {
      const status = String(item.booking.status || "").toLowerCase();
      return (
        status === "closed" ||
        status === "returned" ||
        status === "cancelled" ||
        status === "refunded"
      );
    },
  );

  return (
    <CustomerShell
      displayName={access.displayName}
      userEmail={access.user?.email || null}
      role={access.role}
      defaultInterface={access.defaultInterface}
      availableInterfaces={access.availableInterfaces}
      grantedPermissions={access.grantedPermissions}
    >
    <main className="mx-auto w-full max-w-6xl px-5 py-8 sm:py-10">
      <section className="rounded-[30px] border border-black/10 bg-white p-7 shadow-[0_20px_60px_rgba(0,0,0,0.05)] sm:p-9">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-black/40">
          Customer account
        </p>

        <h1 className="mt-2 text-2xl font-semibold tracking-[-0.04em] sm:mt-3 sm:text-4xl">
          Welcome, {customerName}
        </h1>

        <div className="mt-3 hidden flex-wrap gap-x-7 gap-y-2 text-sm text-black/55 sm:flex">
          {profile.email ? (
            <span>{profile.email}</span>
          ) : null}

          {profile.phone ? (
            <span>{profile.phone}</span>
          ) : null}
        </div>
      </section>

      <section className="mt-8">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-black/40">
              Reservations
            </p>

            <h2 className="mt-1 text-xl font-semibold tracking-[-0.03em] sm:mt-2 sm:text-2xl">
              My bookings
            </h2>
          </div>

          <div className="flex gap-3 text-sm text-black/45">
            <span>
              {upcomingBookings.length} active
            </span>

            <span aria-hidden="true">·</span>

            <span>
              {completedBookings.length} completed
            </span>
          </div>
        </div>

        {actionRequiredBookings.length > 0 ? (
          <div className="mt-5 rounded-[26px] border border-amber-300/70 bg-amber-50 p-4 sm:p-6">
            <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-end">
              <div>
                <p className="text-xs font-semibold uppercase tracking-[0.2em] text-amber-800/75">
                  Action required
                </p>
                <h3 className="mt-1 text-lg font-semibold tracking-[-0.02em] text-[#1f1e1b] sm:text-xl">
                  Complete your booking
                </h3>
              </div>

              <p className="text-xs text-amber-900/70 sm:text-sm">
                {actionRequiredBookings.length} booking{actionRequiredBookings.length === 1 ? "" : "s"} need your contract and deposit.
              </p>
            </div>

            <div className="mt-4 grid gap-3">
              {actionRequiredBookings.map((booking) => {
                const holdMeta = holdMetaByBookingId.get(booking.id);
                const activeHoldLabel = holdMeta?.activeHoldExpiresAt
                  ? formatDateTime(holdMeta.activeHoldExpiresAt)
                  : null;

                return (
                  <article
                    key={`action-required-${booking.id}`}
                    className="rounded-2xl border border-amber-300/70 bg-white p-4 shadow-[0_8px_20px_rgba(0,0,0,0.04)]"
                  >
                    <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h4 className="text-base font-semibold text-[#1f1e1b]">
                            {booking.booking_number || "Booking"}
                          </h4>
                          <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-900">
                            Action required
                          </span>
                        </div>

                        <p className="mt-2 text-sm text-black/70">
                          {activeHoldLabel && holdMeta?.fullyCovered
                            ? `Inventory is temporarily held until ${activeHoldLabel}.`
                            : "Your inventory hold is not active anymore. Availability will be checked when you continue."}
                        </p>
                      </div>

                      <Link
                        href={`/account/bookings/${booking.id}?complete=1`}
                        className="inline-flex min-h-10 items-center justify-center rounded-xl bg-[#1d1d1b] px-4 text-sm font-semibold text-white transition hover:bg-black"
                      >
                        Complete booking
                      </Link>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        ) : null}

        {ordinaryBookings.length === 0 ? (
          <div className="mt-5 rounded-[26px] border border-dashed border-black/15 bg-white/60 px-6 py-12 text-center">
            <p className="font-semibold">
              No other bookings yet
            </p>

            <p className="mt-2 text-sm text-black/50">
              Confirmed bookings will appear here once your action-required booking is completed.
            </p>
          </div>
        ) : (
            <div className="mt-5 grid gap-4">
              {ordinaryBookings.map(({ booking, displayStatus }) => {
              const startTime = formatTime(
                booking.event_start_time,
              );

              const endTime = formatTime(
                booking.event_end_time,
              );

              const eventTime =
                startTime && endTime
                  ? `${startTime} – ${endTime}`
                  : startTime || endTime;

              const location = [
                booking.setup_city,
                booking.setup_state,
                booking.setup_zip,
              ]
                .filter(Boolean)
                .join(", ");

              return (
                <article
                  key={booking.id}
                  className="rounded-[26px] border border-black/10 bg-white p-6 shadow-[0_12px_35px_rgba(0,0,0,0.04)]"
                >
                  <div className="flex flex-col justify-between gap-5 sm:flex-row sm:items-start">
                    <div>
                      <div className="flex flex-wrap items-center gap-3">
                        <h3 className="text-base font-semibold sm:text-lg">
                          {booking.booking_number ||
                            "Booking"}
                        </h3>

                        <span
                          className={`rounded-full px-3 py-1 text-xs font-semibold ${getStatusClass(
                              displayStatus,
                          )}`}
                        >
                          {bookingStatusLabel(
                              displayStatus,
                          )}
                        </span>
                      </div>

                      <p className="mt-3 text-base font-semibold sm:mt-4">
                        {formatDate(
                          booking.event_date,
                        )}
                      </p>

                      {eventTime ? (
                        <p className="mt-1 text-sm text-black/55">
                          {eventTime}
                        </p>
                      ) : null}

                      {location ? (
                        <p className="mt-1 text-sm capitalize text-black/55">
                          {location}
                        </p>
                      ) : null}

                      <div className="mt-4 flex flex-wrap gap-2">
                        <span className="rounded-full bg-black/[0.04] px-3 py-1 text-xs font-medium text-black/55">
                          {paymentStatusLabel(
                            booking.payment_status,
                          )}
                        </span>

                        <span className="rounded-full bg-black/[0.04] px-3 py-1 text-xs font-medium text-black/55">
                          {contractStatusLabel(
                            booking.contract_status,
                          )}
                        </span>
                      </div>
                    </div>

                    <div className="min-w-0 rounded-2xl bg-[#f7f4ef] px-4 py-3 sm:min-w-48 sm:text-right">
                      <div className="flex items-center justify-between gap-3 sm:block">
                        <div>
                          <p className="text-[10px] font-semibold uppercase tracking-[0.15em] text-black/40 sm:text-xs">
                            Balance due
                          </p>

                          <p className="mt-1 text-xl font-semibold">
                            {formatMoney(
                              booking.balance_due,
                            )}
                          </p>
                        </div>

                        <div className="text-right sm:mt-1">
                          <p className="text-[10px] font-medium uppercase tracking-[0.1em] text-black/35 sm:hidden">
                            Paid
                          </p>
                          <p className="text-sm font-semibold sm:hidden">
                            {formatMoney(Math.max(
                              Number(booking.amount_paid || 0),
                              Number(booking.total_amount || 0) - Number(booking.balance_due || 0),
                            ))}
                          </p>
                        </div>
                      </div>

                        <p className="mt-1 hidden text-xs text-black/45 sm:block">
                          Paid{" "}
                          {formatMoney(
                            Math.max(
                              Number(booking.amount_paid || 0),
                              Number(booking.total_amount || 0) - Number(booking.balance_due || 0),
                            ),
                          )}{" "}
                          of{" "}
                          {formatMoney(
                            booking.total_amount,
                          )}
                        </p>
                    </div>
                  </div>

                  <div className="mt-4 border-t border-black/[0.07] pt-3 sm:mt-5 sm:flex sm:flex-wrap sm:items-center sm:justify-between sm:gap-4 sm:pt-4">
                    <p className="hidden text-xs text-black/40 sm:block">
                      Booking details, equipment,
                      payments and contract
                    </p>

                    <Link
                      href={`/account/bookings/${booking.id}`}
                      className="inline-flex min-h-11 w-full items-center justify-center rounded-xl bg-[#1d1d1b] px-4 text-sm font-semibold text-white transition hover:bg-black sm:min-h-10 sm:w-auto sm:border sm:border-black/10 sm:bg-white sm:text-[#1d1d1b] sm:hover:bg-black/[0.03]"
                    >
                      View booking
                    </Link>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </main>
    </CustomerShell>
  );
}