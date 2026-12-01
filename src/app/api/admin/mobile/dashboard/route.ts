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

  if (!access.user || !access.isActive || !isStaffRole(access.role) || !access.can("dashboard.view")) {
    return { response: forbidden("Access denied. Missing permission: dashboard.view") } as const;
  }

  return {
    access,
    service: createServiceClient(),
  } as const;
}

function todayBounds() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(start);
  end.setDate(end.getDate() + 1);

  return {
    from: start.toISOString().slice(0, 10),
    to: end.toISOString().slice(0, 10),
  };
}

export async function GET(request: Request) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  const canViewFinancials = auth.access.can("bookings.view_financials");
  const canViewPayments = auth.access.can("payments.view");

  const { from, to } = todayBounds();

  const [bookingsResult, paymentsResult, routeStopsResult, inventoryResult] = await Promise.all([
    auth.service
      .from("bookings")
      .select("id, booking_number, status, event_date, total_amount, balance_due")
      .gte("event_date", from)
      .lt("event_date", to)
      .order("event_date", { ascending: true })
      .limit(100),
    canViewPayments
      ? auth.service
          .from("payments")
          .select("id, booking_id, amount, status, method, paid_at, created_at")
          .gte("created_at", `${from}T00:00:00.000Z`)
          .lt("created_at", `${to}T00:00:00.000Z`)
          .order("created_at", { ascending: false })
          .limit(100)
      : Promise.resolve({ data: [], error: null } as any),
    auth.service
      .from("route_stops")
      .select("id, stop_type, stop_date, status")
      .eq("stop_date", from)
      .limit(300),
    auth.service
      .from("inventory_units")
      .select("id, status")
      .limit(600),
  ]);

  if (bookingsResult.error) {
    return NextResponse.json({ success: false, error: bookingsResult.error.message }, { status: 400 });
  }

  if (paymentsResult.error) {
    return NextResponse.json({ success: false, error: paymentsResult.error.message }, { status: 400 });
  }

  if (routeStopsResult?.error) {
    return NextResponse.json({ success: false, error: routeStopsResult.error.message }, { status: 400 });
  }

  if (inventoryResult?.error) {
    return NextResponse.json({ success: false, error: inventoryResult.error.message }, { status: 400 });
  }

  const redactedBookings = (bookingsResult.data || []).map((booking: any) => ({
    ...booking,
    total_amount: canViewFinancials ? booking.total_amount : null,
    balance_due: canViewFinancials ? booking.balance_due : null,
  }));

  return NextResponse.json({
    success: true,
    data: {
      bookings: redactedBookings,
      payments: paymentsResult.data || [],
      routeStops: routeStopsResult?.data || [],
      inventoryUnits: inventoryResult?.data || [],
      permissions: {
        canViewFinancials,
        canViewPayments,
      },
    },
  });
}
