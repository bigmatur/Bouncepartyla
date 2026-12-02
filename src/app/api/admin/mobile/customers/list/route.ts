import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";
import { createServiceClient } from "@/lib/supabase/service";

export const dynamic = "force-dynamic";

function unauthorized(message = "Unauthorized") {
  return NextResponse.json({ success: false, error: message }, { status: 401 });
}

function forbidden(message = "Access denied") {
  return NextResponse.json({ success: false, error: message }, { status: 403 });
}

function isMissingColumnError(error: any) {
  const code = String(error?.code || "").toLowerCase();
  const message = String(error?.message || "").toLowerCase();

  return (
    code === "42703" ||
    message.includes("does not exist")
  );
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
    !access.can("customers.view")
  ) {
    return { response: forbidden("Access denied. Missing permission: customers.view") } as const;
  }

  return {
    access,
    service: createServiceClient(),
  } as const;
}

export async function GET(request: Request) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  const canViewContactData = auth.access.can("customers.view_contact_data");
  const canViewSensitive = auth.access.can("customers.edit");
  const canViewFinancials = auth.access.can("bookings.view_financials");

  const { searchParams } = new URL(request.url);
  const query = String(searchParams.get("q") || "").trim();

  let customersQuery = auth.service
    .from("customers")
    .select(`
      id,
      full_name,
      first_name,
      last_name,
      email,
      phone,
      sms_opt_in,
      email_opt_in,
      internal_notes,
      created_at,
      updated_at,
      bookings (
        id,
        booking_number,
        event_date,
        total_amount,
        balance_due,
        setup_city
      )
    `)
    .order("full_name", { ascending: true })
    .limit(500);

  if (query.length > 0) {
    customersQuery = customersQuery.or(
      `full_name.ilike.%${query}%,email.ilike.%${query}%,phone.ilike.%${query}%`,
    );
  }

  let result: any = await customersQuery;

  if (result.error && isMissingColumnError(result.error)) {
    let fallbackQuery = auth.service
      .from("customers")
      .select(`
        id,
        full_name,
        email,
        phone,
        bookings (
          id,
          booking_number,
          event_date,
          total_amount,
          balance_due,
          setup_city
        )
      `)
      .order("full_name", { ascending: true })
      .limit(500);

    if (query.length > 0) {
      fallbackQuery = fallbackQuery.or(
        `full_name.ilike.%${query}%,email.ilike.%${query}%,phone.ilike.%${query}%`,
      );
    }

    result = await fallbackQuery;
  }

  if (result.error) {
    return NextResponse.json({ success: false, error: result.error.message }, { status: 400 });
  }

  const rows = (result.data || []).map((customer: any) => ({
    ...customer,
    email: canViewContactData ? customer.email : null,
    phone: canViewContactData ? customer.phone : null,
    internal_notes: canViewSensitive ? customer.internal_notes : null,
    bookings: Array.isArray(customer.bookings)
      ? customer.bookings.map((booking: any) => ({
          ...booking,
          total_amount: canViewFinancials ? booking.total_amount : null,
          balance_due: canViewFinancials ? booking.balance_due : null,
        }))
      : [],
  }));

  return NextResponse.json({
    success: true,
    data: {
      customers: rows,
      permissions: {
        canViewContactData,
        canViewSensitive,
        canViewFinancials,
      },
    },
  });
}
