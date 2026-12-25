import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";
import { createServiceClient } from "@/lib/supabase/service";
import { isOptionDetailsDate, loadVisibleRouteOptionStops, loadOperationalOptionDetails, optionDetailsByStop } from "@/lib/booking/operational-option-details";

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
  if (!isOptionDetailsDate(date)) {
    return NextResponse.json({ success: false, error: "Valid date is required." }, { status: 400 });
  }

  try {
    const stops = await loadVisibleRouteOptionStops(auth.supabase, date);
    if (!stops.length) return NextResponse.json({ success: true, data: {} });
    const includeAllOptions = new URL(request.url).searchParams.get("includeAllOptions") === "1";
    const details = await loadOperationalOptionDetails(
      createServiceClient(), [...new Set(stops.map(stop => stop.booking_id!).filter(Boolean))], includeAllOptions, includeAllOptions,
    );
    return NextResponse.json({ success: true, data: optionDetailsByStop(stops, details) }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch {
    console.warn("[operational-option-details] admin route scope unavailable");
    return NextResponse.json({ success: true, data: {} });
  }
}

export async function GET(request: Request) {
  const response = await getRouteData(request);
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  response.headers.set("Vary", "Authorization");
  return response;
}
