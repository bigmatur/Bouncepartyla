import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getUnifiedAccess } from "@/lib/auth/access";
import { createServiceClient } from "@/lib/supabase/service";
import { loadBookingMarkerIcons, type BookingMarkerInput } from "@/lib/booking/booking-marker-icons";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  const anonKey = String(
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "",
  ).trim();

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
    access.user?.id !== userResult.data.user.id ||
    !access.profileId ||
    !access.isActive ||
    !access.can("preview.driver") ||
    !access.availableInterfaces.includes("driver") ||
    !access.driverId
  ) {
    return { response: forbidden("Active driver access is required.") } as const;
  }

  const driverResult = await supabase
    .from("route_drivers")
    .select("id, name, auth_user_id, active, deleted_at")
    .eq("id", access.driverId)
    .eq("auth_user_id", userResult.data.user.id)
    .eq("active", true)
    .is("deleted_at", null)
    .order("sort_order", { ascending: true })
    .limit(1)
    .maybeSingle();

  const driver = driverResult.data;
  if (driverResult.error || !driver || driver.id !== access.driverId ||
      driver.auth_user_id !== userResult.data.user.id || driver.active !== true ||
      driver.deleted_at || typeof driver.name !== "string" || !driver.name.trim()) {
    return { response: forbidden("Driver route access required.") } as const;
  }

  return { supabase, driverId: driver.id as string, driverName: driver.name as string } as const;
}

async function getRouteData(request: Request) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  const params = new URL(request.url).searchParams;
  const date = String(params.get("date") || "").trim();
  const parsed = new Date(date + "T00:00:00.000Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return NextResponse.json({ success: false, error: "Valid date is required." }, { status: 400 });
  }

  const empty = () => NextResponse.json(params.get("includeBookingIdentity") === "1"
    ? { success: true, driverId: auth.driverId, date, data: {} }
    : { success: true, data: {} });

  // No caller-provided driver name, stop IDs or booking IDs are accepted.
  // First scope stops with both the driver's RLS client and server-verified assignment.
  try {
    const scoped = new Map<string, { id: string; booking_id: string }>();
    for (let offset = 0; offset < 10000; offset += 500) {
      const page = await auth.supabase.from("route_stops")
        .select("id, booking_id, stop_date, stop_type, status, driver_name")
        .eq("stop_date", date)
        .eq("driver_name", auth.driverName)
        .in("stop_type", ["delivery", "pickup"])
        .order("id", { ascending: true })
        .range(offset, offset + 499);
      if (page.error) {
        if (params.get("includeBookingIdentity") === "1") return empty();
        return NextResponse.json({ success: false, error: "Could not load route markers." }, { status: 500 });
      }
      const rows = page.data || [];
      for (const stop of rows) {
        if (typeof stop.id !== "string" || !UUID.test(stop.id) ||
            typeof stop.booking_id !== "string" || !UUID.test(stop.booking_id) ||
            stop.stop_date !== date || stop.driver_name !== auth.driverName ||
            !["delivery", "pickup"].includes(stop.stop_type) ||
            ["cancelled", "canceled"].includes(String(stop.status || "").toLowerCase())) continue;
        if (scoped.has(stop.id) && scoped.get(stop.id)?.booking_id !== stop.booking_id) {
          throw new Error("Inconsistent stop scope");
        }
        scoped.set(stop.id, { id: stop.id, booking_id: stop.booking_id });
      }
      if (rows.length < 500) break;
      if (offset === 9500) throw new Error("Driver option scope exceeds limit");
    }
    const stops = [...scoped.values()];
    const bookingIds = [...new Set(stops
      .map(stop => stop.booking_id)
      .filter((id): id is string => typeof id === "string" && Boolean(id)))];

    if (!bookingIds.length) return empty();

    // Only the booking IDs found above may reach the trusted catalog reader.
    // Never return raw booking/option rows or financial/customer information.
    const service = createServiceClient();
    const inputs: BookingMarkerInput[] = [];
    for (let offset = 0; offset < bookingIds.length; offset += 100) {
      const result = await service
        .from("bookings")
        .select("id, venue_type, generator_required, booking_modifiers(modifier_group_option_id)")
        .in("id", bookingIds.slice(offset, offset + 100));
      if (result.error) throw new Error("Marker input lookup failed");
      inputs.push(...(result.data || []) as BookingMarkerInput[]);
    }
    const resolved = await loadBookingMarkerIcons(service, inputs);
    const entries = stops
      .filter(stop => typeof stop.booking_id === "string" && Boolean(stop.booking_id))
      .map(stop => [String(stop.id), resolved.byBookingId.get(String(stop.booking_id)) || []] as const);
    if (params.get("includeBookingIdentity") === "1") {
      const data = Object.fromEntries(stops.map(stop => [stop.id, {
        bookingId: stop.booking_id,
        icons: resolved.byBookingId.get(stop.booking_id) || [],
      }]));
      return NextResponse.json({ success: true, driverId: auth.driverId, date, data });
    }
    return NextResponse.json({ success: true, data: Object.fromEntries(entries) });
  } catch {
    console.warn("[booking-marker-icons] assigned driver marker lookup unavailable");
    return empty();
  }
}

export async function GET(request: Request) {
  const response = await getRouteData(request);
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  response.headers.set("Vary", "Authorization");
  return response;
}
