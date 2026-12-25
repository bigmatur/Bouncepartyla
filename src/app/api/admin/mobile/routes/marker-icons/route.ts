import { loadBookingMarkerColors } from "@/lib/booking/booking-marker-colors";
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";
import { createServiceClient } from "@/lib/supabase/service";
import { loadBookingMarkerIcons, type BookingMarkerInput } from "@/lib/booking/booking-marker-icons";

import { loadVisibleRouteOptionStops } from "@/lib/booking/operational-option-details";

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
    access.user.id !== userResult.data.user.id ||
    !access.isActive ||
    !isStaffRole(access.role) ||
    !access.can("routes.view")
  ) {
    return { response: forbidden("Access denied. Missing permission: routes.view") } as const;
  }

  return {
    access,
    supabase,
  } as const;
}

async function getRouteData(request: Request) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  const date = String(new URL(request.url).searchParams.get("date") || "").trim();
  const parsed = new Date(date + "T00:00:00.000Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return NextResponse.json({ success: false, error: "Valid date is required." }, { status: 400 });
  }

  // Match AdminRoutesScreen: all visible delivery/pickup stops on the date.
  // The user's own RLS session determines the scope, never the service role.
  let stops: Awaited<ReturnType<typeof loadVisibleRouteOptionStops>>;
  try {
    stops = await loadVisibleRouteOptionStops(auth.supabase, date);
  } catch {
    return NextResponse.json({ success: false, error: "Could not load route markers." }, { status: 500 });
  }

  const ids = [...new Set(stops.map(stop => stop.booking_id)
    .filter((id): id is string => typeof id === "string" && Boolean(id)))];
  if (!ids.length) return NextResponse.json({ success: true, data: {} });

  let markerColors: Record<string, string | undefined> = {};
  try {
    const service = createServiceClient();
    const colors = await loadBookingMarkerColors(service, ids, "routes", auth.access.can("bookings.view_internal_notes"));
    markerColors = Object.fromEntries(stops.filter(stop => colors.has(String(stop.booking_id))).map(stop => [String(stop.id), colors.get(String(stop.booking_id))]));
    const inputs: BookingMarkerInput[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const result = await service.from("bookings")
        .select("id, venue_type, generator_required, booking_modifiers(modifier_group_option_id)")
        .in("id", ids.slice(i, i + 100));
      if (result.error) throw new Error("Marker input lookup failed");
      inputs.push(...(result.data || []) as BookingMarkerInput[]);
    }
    const resolved = await loadBookingMarkerIcons(service, inputs);
    return NextResponse.json({
      success: true,
      markerColors,
      data: Object.fromEntries(stops
        .filter(stop => typeof stop.booking_id === "string" && Boolean(stop.booking_id))
        .map(stop => [String(stop.id), resolved.byBookingId.get(String(stop.booking_id)) || []])),
    });
  } catch {
    console.warn("[booking-marker-icons] admin route marker lookup unavailable");
    return NextResponse.json({ success: true, data: {}, markerColors });
  }
}

export async function GET(request: Request) {
  const response = await getRouteData(request);
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  response.headers.set("Vary", "Authorization");
  return response;
}
