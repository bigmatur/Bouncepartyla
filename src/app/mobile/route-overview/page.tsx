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
    .select("id, name")
    .eq("id", access.driverId)
    .eq("auth_user_id", userResult.data.user.id)
    .eq("active", true)
    .is("deleted_at", null)
    .order("sort_order", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (driverResult.error || !driverResult.data?.name) {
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

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return <p>Invalid route date.</p>;
  }

  const { supabase, driverId, driverName } = auth;

  const { data: stops, error } = await supabase
    .from("route_stops")
    .select("id,address,city,state,zip,stop_type,stop_date,scheduled_start_time,sort_order")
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

  const integration = await resolveIntegrationConnection("google_maps");
  const credentials = integration.credentials as Record<string, string>;
  const apiKey = credentials.browser_api_key || process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY || "";
  const mapStops = (stops || []).map((stop, index) => ({ ...stop, stopType: stop.stop_type, stopDate: stop.stop_date, scheduledStartTime: stop.scheduled_start_time, sequenceNumber: index + 1 }));
  const groups = [{ driverId, driverName, color: "#2563eb", stops: mapStops }];
  const settings = await supabase.from("system_settings").select("warehouse_address,warehouse_city,warehouse_state,warehouse_zip").limit(1).maybeSingle();
  const warehouseOriginAddress = Object.values(settings.data || {}).filter(Boolean).join(", ");
  return (
    <div>
      <h1>{driverName}</h1>
      <p>{date}</p>
      <RouteOverviewClient apiKey={apiKey} groups={groups} warehouseOriginAddress={warehouseOriginAddress} />
    </div>
  );
}
