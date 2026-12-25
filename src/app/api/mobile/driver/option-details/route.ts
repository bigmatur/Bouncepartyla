import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getUnifiedAccess } from "@/lib/auth/access";
import { createServiceClient } from "@/lib/supabase/service";
import { isOptionDetailsDate, loadOperationalOptionDetails, optionDetailsByStop, type ScopedOptionStop } from "@/lib/booking/operational-option-details";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const privateHeaders = { "Cache-Control": "private, no-store", "Vary": "Authorization" };

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: privateHeaders });
}

function unauthorized(message = "Unauthorized") {
  return json({ success: false, error: message }, 401);
}

function forbidden(message = "Access denied") {
  return json({ success: false, error: message }, 403);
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
      response: json(
        { success: false, error: "Server Supabase configuration is missing." },
        500,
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
    .maybeSingle();

  const driver = driverResult.data;
  if (driverResult.error || !driver || driver.id !== access.driverId ||
      driver.auth_user_id !== userResult.data.user.id || driver.active !== true ||
      driver.deleted_at || typeof driver.name !== "string" || !driver.name.trim()) {
    return { response: forbidden("Driver route access required.") } as const;
  }

  return { supabase, driverId: driver.id as string, driverName: driver.name as string } as const;
}

export async function GET(request: Request) {
  let auth: Awaited<ReturnType<typeof authenticate>>;
  try {
    auth = await authenticate(request);
  } catch {
    return json({ success: false, error: "Driver authorization unavailable." }, 503);
  }
  if ("response" in auth) return auth.response;

  const date = String(new URL(request.url).searchParams.get("date") || "").trim();
  if (!isOptionDetailsDate(date)) {
    return json({ success: false, error: "Valid date is required." }, 400);
  }

  const empty = () => json({ success: true, driverId: auth.driverId, date, data: {} });

  try {
    // Do not accept driver, booking or stop IDs from the caller. Staff preview
    // users with routes.view are also restricted to their linked driver profile.
    // Both session RLS and exact driver assignment must permit each stop.
    const scoped = new Map<string, ScopedOptionStop>();
    for (let offset = 0; offset < 10000; offset += 500) {
      const page = await auth.supabase.from("route_stops")
        .select("id, booking_id, stop_date, stop_type, status, driver_name")
        .eq("stop_date", date)
        .eq("driver_name", auth.driverName)
        .in("stop_type", ["delivery", "pickup"])
        .order("id", { ascending: true })
        .range(offset, offset + 499);
      if (page.error) throw new Error("Driver option scope unavailable");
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
    if (!stops.length) return empty();

    // Only stop-derived booking IDs may reach the service reader.
    const includeAllOptions = new URL(request.url).searchParams.get("includeAllOptions") === "1";
    const details = await loadOperationalOptionDetails(
      createServiceClient(), [...new Set(stops.map(stop => stop.booking_id!))], includeAllOptions, includeAllOptions,
    );
    return json({
      success: true, driverId: auth.driverId, date, data: optionDetailsByStop(stops, details),
    });
  } catch {
    console.warn("[operational-option-details] assigned driver lookup unavailable");
    return empty();
  }
}
