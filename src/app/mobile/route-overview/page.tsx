import { loadBookingMarkerIcons, type BookingMarkerInput, type BookingMarkerIcon } from "@/lib/booking/booking-marker-icons";
import { isOptionDetailsDate, loadOperationalOptionDetails, type OperationalOptionDetail } from "@/lib/booking/operational-option-details";
import RouteOverviewClient from "./RouteOverviewClient";
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getUnifiedAccess } from "@/lib/auth/access";


export const dynamic = "force-dynamic";

function unauthorized(message = "Unauthorized") {
  return NextResponse.json({ success: false, error: message }, { status: 401 });
}

function forbidden(message = "Access denied") {
  return NextResponse.json({ success: false, error: message }, { status: 403 });
}

function fullAddress(stop: {
  address?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
}) {
  return [stop.address, stop.city, stop.state, stop.zip]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(", ");
}

async function authenticate() {
  const authHeader = String((await headers()).get("authorization") || "").trim();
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

  if (driverResult.error || !driverResult.data?.name?.trim() || driverResult.data.id !== access.driverId || driverResult.data.auth_user_id !== userResult.data.user.id || driverResult.data.active !== true || driverResult.data.deleted_at) {
    return { response: forbidden("Driver route access required.") } as const;
  }

  return { supabase, driverId: driverResult.data.id, driverName: driverResult.data.name } as const;
}


import { headers } from "next/headers";
import { createServiceClient } from "@/lib/supabase/service";
import { resolveIntegrationConnection } from "@/lib/integrations/connections";

export default async function RouteOverviewPage({
  searchParams,
}: {
  searchParams?: Promise<{ date?: string }>;
}) {
  const auth = await authenticate();

  if ("response" in auth) {
    return <p>Driver access denied. Please sign in again.</p>;
  }

  const params = await searchParams;
  const date = String(params?.date || "");

  if (!isOptionDetailsDate(date)) {
    return <p>Invalid route date.</p>;
  }

  const { supabase, driverId, driverName } = auth;

  const { data: stops, error } = await supabase
    .from("route_stops")
    .select("id,address,city,state,zip,stop_type,stop_date,scheduled_start_time,sort_order,items_summary,booking_id,driver_name,status,customer_name,setup_notes")
    .eq("driver_name", driverName)
    .eq("stop_date", date)
    .in("stop_type", ["delivery", "pickup"])
    .or("status.is.null,status.neq.cancelled")
    .order("sort_order", { ascending: true, nullsFirst: false })
    .order("scheduled_start_time", { ascending: true, nullsFirst: false })
    .order("created_at", { ascending: true });

  if (error) {
    return <p>Unable to load route.</p>;
  }

  const visibleStops = (stops || []).filter(stop => stop.driver_name === driverName && stop.stop_date === date && ["delivery", "pickup"].includes(stop.stop_type) && !["cancelled", "canceled"].includes(String(stop.status || "").toLowerCase()));

  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const isBreakLabel = (value: unknown) => /^break(?:\s*(?:\(\s*)?\d{1,3}\s*(?:min|mins|minutes)(?:\s*\))?)?$/i.test(String(value || "").trim());
  const scopedStops = visibleStops.filter(stop =>
    uuid.test(String(stop.id || "")) &&
    uuid.test(String(stop.booking_id || "")) &&
    stop.driver_name === driverName && stop.stop_date === date &&
    ["delivery", "pickup"].includes(stop.stop_type) &&
    !["cancelled", "canceled"].includes(String(stop.status || "").toLowerCase()) &&
    !isBreakLabel(stop.customer_name) && !isBreakLabel(stop.items_summary) &&
    !/(?:^|\s)break[_\s-]*minutes\s*[:=]\s*\d{1,3}(?:\s|$)/i.test(String(stop.setup_notes || ""))
  );
  const stopIdentities = new Map<string, string>();
  const inconsistentScope = scopedStops.some(stop => {
    const previous = stopIdentities.get(stop.id);
    stopIdentities.set(stop.id, stop.booking_id);
    return previous !== undefined && previous !== stop.booking_id;
  });
  if (inconsistentScope) scopedStops.length = 0;

  const bookingIds = [...new Set<string>(scopedStops.map(stop => String(stop.booking_id)))];

  let iconsByBooking = new Map<string, BookingMarkerIcon[]>();
  if (bookingIds.length) {
    try {
      const service = createServiceClient();
      const inputs: BookingMarkerInput[] = [];
      for (let offset = 0; offset < bookingIds.length; offset += 100) {
        const batch = bookingIds.slice(offset, offset + 100);
        const result = await service.from("bookings")
          .select("id, venue_type, generator_required, booking_modifiers(modifier_group_option_id)")
          .in("id", batch);
        if (result.error) throw new Error("Marker lookup unavailable");
        inputs.push(...((result.data || []) as BookingMarkerInput[]).filter(row => batch.includes(row.id)));
      }
      iconsByBooking = (await loadBookingMarkerIcons(service, inputs)).byBookingId;
    } catch {
      console.warn("[route-overview] marker lookup unavailable");
    }
  }

  let detailsByBooking = new Map<string, OperationalOptionDetail[]>();
  if (bookingIds.length) {
    try {
      detailsByBooking = await loadOperationalOptionDetails(createServiceClient(), bookingIds, true, true);
    } catch {
      console.warn("[route-overview] option details unavailable");
    }
  }

  const markerIconsByStop = Object.fromEntries(scopedStops.map(stop => [stop.id, iconsByBooking.get(String(stop.booking_id)) || []]));
  const optionDetailsByStop = Object.fromEntries(scopedStops.map(stop => [stop.id, detailsByBooking.get(String(stop.booking_id)) || []]));


  const integration = await resolveIntegrationConnection("google_maps");
  const credentials = integration.credentials as Record<string, string>;
  const apiKey = credentials.browser_api_key || process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY || "";
  const mapStops = visibleStops.map((stop, index) => ({ id: stop.id, address: stop.address, city: stop.city, state: stop.state, zip: stop.zip, items_summary: stop.items_summary, stopType: stop.stop_type, stopDate: stop.stop_date, scheduledStartTime: stop.scheduled_start_time, sequenceNumber: index + 1 }));
  const groups = [{ driverId, driverName, color: "#2563eb", stops: mapStops }];
  const settings = await supabase.from("system_settings").select("warehouse_address,warehouse_city,warehouse_state,warehouse_zip").limit(1).maybeSingle();
  const warehouseOriginAddress = Object.values(settings.data || {}).filter(Boolean).join(", ");
  return (
    <div>
      <h1>{driverName}</h1>
      <p>{date}</p>
      <RouteOverviewClient markerIconsByStop={markerIconsByStop} optionDetailsByStop={optionDetailsByStop} apiKey={apiKey} groups={groups} warehouseOriginAddress={warehouseOriginAddress} />
    </div>
  );
}
