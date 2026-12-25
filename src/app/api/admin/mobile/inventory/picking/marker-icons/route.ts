import { loadBookingMarkerColors } from "@/lib/booking/booking-marker-colors";
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";
import { createServiceClient } from "@/lib/supabase/service";
import { loadBookingMarkerIcons, type BookingMarkerInput } from "@/lib/booking/booking-marker-icons";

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

  if (
    !access.user ||
    !access.isActive ||
    !isStaffRole(access.role) ||
    !access.can("inventory.view")
  ) {
    return { response: forbidden("Access denied. Missing permission: inventory.view") } as const;
  }

  return {
    access,
    supabase,
  } as const;
}

export async function GET(request: Request) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  const date = String(new URL(request.url).searchParams.get("date") || "").trim();
  const parsed = new Date(date + "T00:00:00.000Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return NextResponse.json({ success: false, error: "Valid date is required." }, { status: 400 });
  }

  // Match the mobile picking screen: visible delivery stops, followed by
  // a caller-scoped booking read excluding cancelled/refunded bookings.
  const stopsResult = await auth.supabase.from("route_stops")
    .select("id, booking_id")
    .eq("stop_date", date)
    .eq("stop_type", "delivery");
  if (stopsResult.error) {
    return NextResponse.json({ success: false, error: "Could not load picking markers." }, { status: 500 });
  }

  const stops = stopsResult.data || [];
  const ids = [...new Set(stops.map(stop => stop.booking_id)
    .filter((id): id is string => typeof id === "string" && Boolean(id)))];
  if (!ids.length) return NextResponse.json({ success: true, data: {} });

  let markerColors: Record<string, string> = {};
  try {
    const visibleIds: string[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const visible = await auth.supabase.from("bookings")
        .select("id")
        .in("id", ids.slice(i, i + 100))
        .not("status", "in", "(cancelled,refunded)");
      if (visible.error) throw new Error("Picking booking scope unavailable");
      visibleIds.push(...(visible.data || []).map(row => String(row.id)));
    }
    if (!visibleIds.length) return NextResponse.json({ success: true, data: {} });

    const service = createServiceClient();
    const colors = await loadBookingMarkerColors(service, visibleIds, "picking");
    markerColors = Object.fromEntries(colors);
    const inputs: BookingMarkerInput[] = [];
    for (let i = 0; i < visibleIds.length; i += 100) {
      const result = await service.from("bookings")
        .select("id, venue_type, generator_required, booking_modifiers(modifier_group_option_id)")
        .in("id", visibleIds.slice(i, i + 100));
      if (result.error) throw new Error("Marker input lookup failed");
      inputs.push(...(result.data || []) as BookingMarkerInput[]);
    }
    const resolved = await loadBookingMarkerIcons(service, inputs);
    return NextResponse.json({
      success: true,
      markerColors,
      data: Object.fromEntries(visibleIds.map(id => [id, resolved.byBookingId.get(id) || []])),
    });
  } catch {
    console.warn("[booking-marker-icons] picking marker lookup unavailable");
    return NextResponse.json({ success: true, data: {}, markerColors });
  }
}
