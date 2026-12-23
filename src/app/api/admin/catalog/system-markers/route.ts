import "server-only";

import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireAnyStaffPermission, requireStaffPermission } from "@/lib/auth/permission-guards";
import { ICON_PATH_PATTERN } from "@/lib/catalog/icon-image";

export const dynamic = "force-dynamic";

const SOURCES = ["backyard", "park", "indoor_venue", "school", "church", "other", "generator"] as const;
const FIELDS = "id,venue_type,generator_required,icon_id,active,updated_at";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
function fail(error: string, status = 400) {
  return json({ success: false, error }, status);
}
function conflict() {
  return fail("Marker changed. Refresh and try again.", 409);
}
function dbError(error: { code?: string } | null) {
  if (error?.code === "23505" || error?.code === "23503") return conflict();
  if (error?.code === "42501") return fail("Access denied.", 403);
  console.warn("[system-markers] database operation unavailable", error?.code);
  return fail("System marker configuration is unavailable.", 500);
}

export async function GET() {
  try {
    const supabase = await createClient();
    try {
      await requireAnyStaffPermission(supabase, ["catalog.view", "catalog.create", "catalog.edit", "catalog.delete"]);
    } catch {
      return fail("Access denied.", 403);
    }
    const { data, error } = await supabase.from("booking_icon_rules").select(FIELDS);
    if (error) return dbError(error);
    return json({ success: true, data: data || [] });
  } catch {
    return fail("System marker configuration is unavailable.", 500);
  }
}

export async function POST(request: Request) {
  try {
    if (request.headers.get("origin") !== new URL(request.url).origin) return fail("Invalid request origin.", 403);
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      return fail("JSON request required.", 415);
    }
    const supabase = await createClient();
    try {
      await requireAnyStaffPermission(supabase, ["catalog.create", "catalog.edit", "catalog.delete"]);
    } catch {
      return fail("Access denied.", 403);
    }

    let body: any;
    try {
      const raw = await request.text();
      if (raw.length > 4096) return fail("Request too large.", 413);
      body = JSON.parse(raw);
    } catch {
      return fail("Invalid JSON request.");
    }
    if (!body || !SOURCES.includes(body.source) || !["assign", "remove"].includes(body.operation)) {
      return fail("Invalid system marker operation.");
    }
    const { source, operation, iconId, expectedRuleId, expectedUpdatedAt } = body;
    if (expectedRuleId !== null && (typeof expectedRuleId !== "string" || !UUID.test(expectedRuleId))) {
      return fail("Invalid rule ID.");
    }
    if (expectedRuleId === null ? expectedUpdatedAt !== null :
        typeof expectedUpdatedAt !== "string" || !Number.isFinite(Date.parse(expectedUpdatedAt))) {
      return fail("Invalid rule version.");
    }
    if (operation === "assign" && (typeof iconId !== "string" || !UUID.test(iconId))) {
      return fail("Invalid icon ID.");
    }
    if (operation === "remove" && expectedRuleId === null) return fail("No marker assignment to remove.");

    // Choose write permission from the requested operation, then verify the
    // optimistic-concurrency precondition. The RLS client performs all writes.
    const permission = operation === "remove" ? "catalog.delete" :
      expectedRuleId === null ? "catalog.create" : "catalog.edit";
    try {
      await requireStaffPermission(supabase, permission);
    } catch {
      return fail("Access denied.", 403);
    }

    const generator = source === "generator";
    let read = supabase.from("booking_icon_rules").select(FIELDS);
    read = generator ? read.eq("generator_required", true) : read.eq("venue_type", source);
    const existing = await read.maybeSingle();
    if (existing.error) return dbError(existing.error);
    const current = existing.data;
    if ((current?.id || null) !== expectedRuleId || (current?.updated_at || null) !== expectedUpdatedAt) return conflict();

    if (operation === "remove") {
      const result = await supabase.from("booking_icon_rules").delete()
        .eq("id", current!.id).eq("updated_at", current!.updated_at)
        .select("id").maybeSingle();
      if (result.error) return dbError(result.error);
      if (!result.data) return conflict();
      return json({ success: true });
    }

    // Existing archived icons remain visible, but cannot be newly assigned.
    if (current?.active === true && current.icon_id === iconId) {
      return json({ success: true, data: current });
    }
    const icon = await supabase.from("icon_library").select("id,active,storage_path")
      .eq("id", iconId).maybeSingle();
    if (icon.error) return dbError(icon.error);
    if (!icon.data || icon.data.active !== true || !ICON_PATH_PATTERN.test(String(icon.data.storage_path))) {
      return fail("Select an active icon from the Icon Library.");
    }

    if (!current) {
      const result = await supabase.from("booking_icon_rules").insert({
        venue_type: generator ? null : source,
        generator_required: generator,
        icon_id: iconId,
        active: true,
      }).select(FIELDS).single();
      if (result.error || !result.data) return dbError(result.error);
      return json({ success: true, data: result.data }, 201);
    }
    // Ensure a fresh version even if requests land in the same millisecond.
    const nextVersion = new Date(Math.max(Date.now(), Date.parse(current.updated_at) + 1)).toISOString();
    const result = await supabase.from("booking_icon_rules")
      .update({ icon_id: iconId, active: true, updated_at: nextVersion })
      .eq("id", current.id).eq("updated_at", current.updated_at)
      .select(FIELDS).maybeSingle();
    if (result.error) return dbError(result.error);
    if (!result.data) return conflict();
    return json({ success: true, data: result.data });
  } catch {
    return fail("System marker operation failed.", 500);
  }
}
