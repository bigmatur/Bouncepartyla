import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";

export const dynamic = "force-dynamic";

function errorResponse(status: number, error: string) {
  return NextResponse.json({ success: false, error }, { status });
}

function validDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export async function GET(request: Request) {
  const authHeader = String(request.headers.get("authorization") || "").trim();
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) return errorResponse(401, "Unauthorized");

  const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const anonKey = String(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();
  if (!url || !anonKey) return errorResponse(500, "Server Supabase configuration is missing.");

  const supabase = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const userResult = await supabase.auth.getUser(token);
  if (userResult.error || !userResult.data.user) return errorResponse(401, "Invalid or expired session.");

  const access = await getUnifiedAccess(supabase);
  if (!access.user || !access.isActive || !isStaffRole(access.role) || !access.can("business_intelligence.view")) {
    return errorResponse(403, "Your account cannot access business intelligence.");
  }

  const requestUrl = new URL(request.url);
  const from = requestUrl.searchParams.get("from") || "";
  const to = requestUrl.searchParams.get("to") || "";
  if (!validDate(from) || !validDate(to) || from > to) return errorResponse(400, "Choose a valid date range.");

  const [bookingsResult, paymentsResult] = await Promise.all([
    supabase.from("bookings").select("id,status,total_amount,balance_due,customer_id,event_date").gte("event_date", from).lte("event_date", to),
    supabase.from("payments").select("id,amount,status,paid_at").gte("paid_at", `${from}T00:00:00`).lte("paid_at", `${to}T23:59:59.999`),
  ]);
  if (bookingsResult.error) return errorResponse(400, bookingsResult.error.message);
  if (paymentsResult.error) return errorResponse(400, paymentsResult.error.message);

  const bookings = bookingsResult.data || [];
  const payments = paymentsResult.data || [];
  const revenue = bookings.reduce((sum, row) => sum + Number(row.total_amount || 0), 0);
  const balanceDue = bookings.reduce((sum, row) => sum + Number(row.balance_due || 0), 0);
  const collected = payments.filter((row) => !["failed", "void", "refunded"].includes(String(row.status || "").toLowerCase())).reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const customers = new Set(bookings.map((row) => row.customer_id).filter(Boolean)).size;
  const statusCounts = bookings.reduce<Record<string, number>>((counts, row) => {
    const key = String(row.status || "unknown").toLowerCase();
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});

  return NextResponse.json({ success: true, data: {
    from, to, bookings: bookings.length, customers, revenue, collected, balanceDue,
    averageBooking: bookings.length ? revenue / bookings.length : 0, statusCounts,
  } }, { headers: { "Cache-Control": "no-store, max-age=0" } });
}
