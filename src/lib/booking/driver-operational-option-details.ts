import {
  isOptionDetailsDate, loadOperationalOptionDetails, optionDetailsByStop,
  type ScopedOptionStop, type StopOptionDetails,
} from "./operational-option-details";

type DriverOptionAccess = {
  user?: { id: string; email?: string | null } | null;
  isActive: boolean;
  role?: string | null;
  can: (permission: "routes.view") => boolean;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function loadDriverOperationalOptionDetails(
  supabase: any, serviceFactory: () => any, access: DriverOptionAccess,
  date: string, candidates: ScopedOptionStop[], includeAllOptions = false,
): Promise<Record<string, StopOptionDetails>> {
  if (!access.user?.id || !access.isActive || !isOptionDetailsDate(date)) return {};
  if (access.role !== "driver" && !access.can("routes.view")) return {};
  const expected = new Map(candidates.filter(stop => UUID.test(stop.id) &&
    typeof stop.booking_id === "string" && UUID.test(stop.booking_id))
    .map(stop => [stop.id, stop.booking_id]));
  if (!expected.size) return {};

  try {
    let driverName: string | undefined;
    if (access.role === "driver") {
      // Match the authenticated user to a unique, active driver record.
      // A legacy email-only or ambiguous assignment is not sufficient for new text.
      const linked = await supabase.from("route_drivers")
        .select("name, auth_user_id, active, deleted_at")
        .eq("auth_user_id", access.user.id).eq("active", true)
        .is("deleted_at", null).maybeSingle();
      const driver = linked.data;
      if (linked.error || !driver || driver.auth_user_id !== access.user.id ||
          driver.active !== true || driver.deleted_at ||
          typeof driver.name !== "string" || !driver.name.trim()) return {};
      driverName = driver.name;
    }

    const scoped: ScopedOptionStop[] = [];
    const ids = [...expected.keys()];
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = ids.slice(offset, offset + 100);
      let query = supabase.from("route_stops")
        .select("id, booking_id, stop_date, stop_type, status, driver_name")
        .eq("stop_date", date).in("id", batch)
        .in("stop_type", ["delivery", "pickup"]);
      if (driverName !== undefined) query = query.eq("driver_name", driverName);
      const result = await query;
      if (result.error) throw new Error("Driver option scope unavailable");
      for (const row of result.data || []) {
        if (!batch.includes(row.id) || expected.get(row.id) !== row.booking_id ||
            row.stop_date !== date || !["delivery", "pickup"].includes(row.stop_type) ||
            ["cancelled", "canceled"].includes(String(row.status || "").toLowerCase()) ||
            (driverName !== undefined && row.driver_name !== driverName)) continue;
        scoped.push({ id: row.id, booking_id: row.booking_id });
      }
    }
    if (!scoped.length) return {};
    const details = await loadOperationalOptionDetails(
      serviceFactory(), scoped.map(stop => stop.booking_id!), includeAllOptions,
    );
    return optionDetailsByStop(scoped, details);
  } catch {
    console.warn("[operational-option-details] driver scope unavailable");
    return {};
  }
}
