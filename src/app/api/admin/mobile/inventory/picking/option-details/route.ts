import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";
import { createServiceClient } from "@/lib/supabase/service";
import { isOptionDetailsDate } from "@/lib/booking/operational-option-details";
import { loadPickingOperationalOptionDetails } from "@/lib/booking/picking-operational-option-details";

export const dynamic = "force-dynamic";

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, {
    status, headers: { "Cache-Control": "private, no-store", "Vary": "Authorization" },
  });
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
  const anonKey = String(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();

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
  let auth: Awaited<ReturnType<typeof authenticate>>;
  try {
    auth = await authenticate(request);
  } catch {
    return json({ success: false, error: "Picking authorization unavailable." }, 503);
  }
  if ("response" in auth) return auth.response;
  const date = String(new URL(request.url).searchParams.get("date") || "").trim();
  if (!isOptionDetailsDate(date)) {
    return json({ success: false, error: "Valid date is required." }, 400);
  }

  // The date is the only input. Booking and stop identity comes from RLS reads.
  const includeAllOptions = new URL(request.url).searchParams.get("includeAllOptions") === "1";
  const data = await loadPickingOperationalOptionDetails(auth.supabase, createServiceClient, date, undefined, includeAllOptions);
  return json({ success: true, date, data });
}
