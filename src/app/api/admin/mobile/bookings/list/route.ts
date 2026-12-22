import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";
import { createServiceClient } from "@/lib/supabase/service";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

function unauthorized(message = "Unauthorized") {
  return NextResponse.json({ success: false, error: message }, { status: 401 });
}

function forbidden(message = "Access denied") {
  return NextResponse.json({ success: false, error: message }, { status: 403 });
}

async function authenticate(request: Request) {
  const authHeader = String(request.headers.get("authorization") || "").trim();
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : "";

  if (!token) return { response: unauthorized() } as const;

  const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const anonKey = String(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();

  if (!url || !anonKey) {
    return {
      response: NextResponse.json(
        { success: false, error: "Server Supabase configuration is missing." },
        { status: 500 },
      ),
    } as const;
  }

  const supabase = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  const userResult = await supabase.auth.getUser(token);

  if (userResult.error || !userResult.data.user) {
    return { response: unauthorized("Invalid or expired session.") } as const;
  }

  const access = await getUnifiedAccess(supabase);

  if (
    !access.user ||
    !access.isActive ||
    !isStaffRole(access.role) ||
    !access.can("bookings.view")
  ) {
    return { response: forbidden("Access denied. Missing permission: bookings.view") } as const;
  }

  return {
    access,
    service: createServiceClient(),
  } as const;
}

function sanitizeBooking(row: any, access: ReturnType<typeof getUnifiedAccess> extends Promise<infer T> ? T : any) {
  const canViewFinancials = access.can("bookings.view_financials");
  const canViewContactData = access.can("customers.view_contact_data");
  const canViewInternalNotes = access.can("bookings.view_internal_notes");

  const customer = Array.isArray(row.customers) ? row.customers[0] || null : row.customers || null;

  return {
    ...row,
    internal_notes: canViewInternalNotes ? row.internal_notes : null,
    subtotal: canViewFinancials ? row.subtotal : null,
    delivery_fee: canViewFinancials ? row.delivery_fee : null,
    tax_rate: canViewFinancials ? row.tax_rate : null,
    tax_amount: canViewFinancials ? row.tax_amount : null,
    total_amount: canViewFinancials ? row.total_amount : null,
    deposit_amount: canViewFinancials ? row.deposit_amount : null,
    amount_paid: canViewFinancials ? row.amount_paid : null,
    balance_due: canViewFinancials ? row.balance_due : null,
    discount_amount: canViewFinancials ? row.discount_amount : null,
    payment_status: canViewFinancials ? row.payment_status : null,
    customers: customer
      ? [{
          ...customer,
          phone: canViewContactData ? customer.phone : null,
          email: canViewContactData ? customer.email : null,
        }]
      : null,
  };
}

async function getBookings(request: Request) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  const { searchParams } = new URL(request.url);
  const eventDate = String(searchParams.get("eventDate") || "").trim();
  const bookingId = String(searchParams.get("bookingId") || "").trim();

  let query = auth.service
    .from("bookings")
    .select(`
      id,
      booking_number,
      status,
      event_date,
      event_start_time,
      event_end_time,
      setup_address,
      setup_city,
      setup_state,
      setup_zip,
      internal_notes,
      subtotal,
      delivery_fee,
      tax_rate,
      tax_amount,
      total_amount,
      deposit_amount,
      amount_paid,
      balance_due,
      discount_amount,
      payment_status,
      archived_at,
      created_at,
      customers (
        id,
        full_name,
        phone,
        email
      ),
      booking_items (
        id,
        quantity,
        unit_price,
        subtotal,
        products (
          id,
          name,
          image_url
        )
      )
    `)
    .order("event_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(300);

  if (bookingId) {
    query = query.eq("id", bookingId);
  } else if (eventDate) {
    query = query.eq("event_date", eventDate);
  }

  const result = await query;

  if (result.error) {
    return NextResponse.json({ success: false, error: result.error.message }, { status: 400 });
  }

  const bookings = (result.data || []).map((row: any) => sanitizeBooking(row, auth.access));

  return NextResponse.json({
    success: true,
    data: {
      bookings,
      permissions: {
        canViewFinancials: auth.access.can("bookings.view_financials"),
        canViewInternalNotes: auth.access.can("bookings.view_internal_notes"),
        canViewContactData: auth.access.can("customers.view_contact_data"),
      },
    },
  });
}

export async function GET(request: Request) {
  const response = await getBookings(request);
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  return response;
}
