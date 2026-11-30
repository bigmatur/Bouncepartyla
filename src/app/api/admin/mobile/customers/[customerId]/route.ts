import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";

export const dynamic = "force-dynamic";

function response(status: number, body: object) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store, max-age=0" } });
}

async function authorizedClient(request: Request) {
  const header = String(request.headers.get("authorization") || "").trim();
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return { error: response(401, { success: false, error: "Unauthorized" }) };
  const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const key = String(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();
  if (!url || !key) return { error: response(500, { success: false, error: "Server configuration is missing." }) };
  const supabase = createClient(url, key, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const user = await supabase.auth.getUser(token);
  if (user.error || !user.data.user) return { error: response(401, { success: false, error: "Invalid or expired session." }) };
  const access = await getUnifiedAccess(supabase);
  if (!access.user || !access.isActive || !isStaffRole(access.role) || !access.can("customers.edit")) {
    return { error: response(403, { success: false, error: "You do not have permission to edit customers." }) };
  }
  return { supabase };
}

export async function PATCH(request: Request, context: { params: Promise<{ customerId: string }> }) {
  const auth = await authorizedClient(request);
  if ("error" in auth) return auth.error;
  const { customerId } = await context.params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(customerId)) return response(400, { success: false, error: "Invalid customer id." });
  let body: { fullName?: unknown; phone?: unknown; email?: unknown; notes?: unknown };
  try { body = await request.json(); } catch { return response(400, { success: false, error: "Invalid request body." }); }
  const fullName = String(body.fullName || "").trim();
  if (!fullName) return response(400, { success: false, error: "Customer name is required." });
  const result = await auth.supabase.from("customers").update({
    full_name: fullName,
    phone: String(body.phone || "").trim() || null,
    email: String(body.email || "").trim().toLowerCase() || null,
    notes: String(body.notes || "").trim() || null,
  }).eq("id", customerId).select("id,full_name,phone,email,notes").maybeSingle();
  if (result.error) return response(400, { success: false, error: result.error.message });
  if (!result.data) return response(404, { success: false, error: "Customer was not found." });
  return response(200, { success: true, data: result.data });
}
