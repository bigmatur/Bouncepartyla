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

  if (!access.user || !access.isActive || !isStaffRole(access.role)) {
    return { response: forbidden() } as const;
  }

  return {
    access,
    service: createServiceClient(),
  } as const;
}

async function getPayments(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  if (!auth.access.can("payments.view") && !auth.access.can("bookings.view_financials")) {
    return forbidden("Access denied. Missing permission: payments.view or bookings.view_financials");
  }

  const { id } = await context.params;

  const [bookingResult, paymentsResult] = await Promise.all([
    auth.service
      .from("bookings")
      .select("id, booking_number, total_amount, amount_paid, balance_due, payment_status")
      .eq("id", id)
      .maybeSingle(),
    auth.service
      .from("payments")
      .select("id, amount, method, status, paid_at, created_at, external_reference, note, tip_amount")
      .eq("booking_id", id)
      .order("created_at", { ascending: false }),
  ]);

  if (bookingResult.error) {
    return NextResponse.json({ success: false, error: bookingResult.error.message }, { status: 400 });
  }

  if (!bookingResult.data) {
    return NextResponse.json({ success: false, error: "Booking not found." }, { status: 404 });
  }

  if (paymentsResult.error) {
    return NextResponse.json({ success: false, error: paymentsResult.error.message }, { status: 400 });
  }

  return NextResponse.json({
    success: true,
    data: {
      booking: bookingResult.data,
      payments: paymentsResult.data || [],
    },
  });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const response = await getPayments(request, context);
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  return response;
}
