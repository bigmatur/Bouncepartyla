import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getBookingMarkerColor } from "@/lib/booking/marker-color";
type MarkerColorRow = Parameters<typeof getBookingMarkerColor>[0] & { id: string };

export type BookingMarkerColorMode = "bookings" | "calendar" | "routes" | "picking";

export async function loadBookingMarkerColors(supabase: SupabaseClient, authorizedBookingIds: readonly string[], mode: BookingMarkerColorMode = "bookings", canViewInternalNotes = false): Promise<Map<string, string>> {
  const colors = new Map<string, string>();
  const ids = [...new Set(authorizedBookingIds.filter(id => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))];
  const fields = ["id", "marker_color"];
  if (mode !== "picking" && canViewInternalNotes) fields.push("internal_notes");
  if (mode === "bookings") fields.push("booking_modifiers(modifiers(name))");
  if (mode === "calendar" || mode === "routes") fields.push("booking_modifiers(*)");
  if (mode === "bookings" || mode === "calendar") fields.push("booking_price_calculations(id,calculation_snapshot,created_at)");
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    const allowed = new Set(batch);
    try {
      const result = await supabase.from("bookings").select(fields.join(",")).in("id", batch).returns<MarkerColorRow[]>();
      if (result.error) { console.warn("[booking-marker-colors] lookup unavailable"); continue; }
      for (const row of result.data || []) {
        if (!allowed.has(row.id)) continue;
        colors.set(row.id, getBookingMarkerColor(row, row.booking_modifiers || []));
      }
    } catch {
      console.warn("[booking-marker-colors] lookup failed");
    }
  }
  return colors;
}
