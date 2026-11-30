import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";
import { parseStaffMeta } from "@/lib/admin/access-management";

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
  if (!access.user || !access.isActive || !isStaffRole(access.role) || !access.can("staff.edit")) {
    return { error: response(403, { success: false, error: "You do not have permission to edit staff." }) };
  }
  return { supabase };
}

export async function PATCH(request: Request, context: { params: Promise<{ staffId: string }> }) {
  const auth = await authorizedClient(request);
  if ("error" in auth) return auth.error;
  const { staffId } = await context.params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(staffId)) return response(400, { success: false, error: "Invalid staff id." });
  let body: { name?: unknown; phone?: unknown };
  try { body = await request.json(); } catch { return response(400, { success: false, error: "Invalid request body." }); }
  const name = String(body.name || "").trim();
  if (!name) return response(400, { success: false, error: "Staff name is required." });
  const existing = await auth.supabase.from("route_drivers")
    .select("id,auth_user_id,account_email,color,sort_order,notes")
    .eq("id", staffId).is("deleted_at", null).maybeSingle();
  if (existing.error) return response(400, { success: false, error: existing.error.message });
  if (!existing.data) return response(404, { success: false, error: "Staff member was not found." });
  const role = parseStaffMeta(existing.data.notes).role || "driver";
  const saved = await auth.supabase.rpc("admin_save_staff_member", {
    p_route_driver_id: staffId,
    p_name: name,
    p_phone: String(body.phone || "").trim() || null,
    p_account_email: existing.data.account_email || null,
    p_explicit_auth_user_id: existing.data.auth_user_id || null,
    p_color: existing.data.color || "#23313f",
    p_sort_order: existing.data.sort_order ?? 100,
    p_notes: existing.data.notes || null,
    p_role: role,
  });
  if (saved.error) return response(400, { success: false, error: saved.error.message });
  return response(200, { success: true });
}
