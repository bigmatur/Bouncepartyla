import {
  isOptionDetailsDate, loadOperationalOptionDetails, optionDetailsByStop,
  type ScopedOptionStop, type StopOptionDetails,
} from "./operational-option-details";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const inactive = (status: unknown) =>
  ["cancelled", "canceled", "refunded"].includes(String(status || "").toLowerCase());

// The caller must already have inventory.view. Always use the session client
// for scope, including when the existing admin screen uses a data client.
export async function loadPickingOperationalOptionDetails(
  session: any, serviceFactory: () => any, date: string,
  candidates?: ScopedOptionStop[], includeAllOptions = false,
): Promise<Record<string, StopOptionDetails>> {
  if (!isOptionDetailsDate(date)) return {};
  const expected = candidates === undefined ? undefined : new Map(
    candidates.filter(row => UUID.test(row.id) && typeof row.booking_id === "string" &&
      UUID.test(row.booking_id)).map(row => [row.id, row.booking_id]),
  );
  if (expected && !expected.size) return {};

  try {
    const scoped = new Map<string, ScopedOptionStop>();
    for (let offset = 0; offset < 10000; offset += 500) {
      const page = await session.from("route_stops")
        .select("id, booking_id, stop_date, stop_type, status")
        .eq("stop_date", date).eq("stop_type", "delivery")
        .order("id", { ascending: true }).range(offset, offset + 499);
      if (page.error) throw new Error("Picking stop scope unavailable");
      const rows = page.data || [];
      for (const row of rows) {
        if (typeof row.id !== "string" || !UUID.test(row.id) ||
            typeof row.booking_id !== "string" || !UUID.test(row.booking_id) ||
            row.stop_date !== date || row.stop_type !== "delivery" || inactive(row.status) ||
            (expected && expected.get(row.id) !== row.booking_id)) continue;
        if (scoped.has(row.id) && scoped.get(row.id)?.booking_id !== row.booking_id) {
          throw new Error("Inconsistent picking stop");
        }
        scoped.set(row.id, { id: row.id, booking_id: row.booking_id });
      }
      if (rows.length < 500) break;
      if (offset === 9500) throw new Error("Picking stop scope exceeds limit");
    }

    const ids = [...new Set([...scoped.values()].map(row => row.booking_id!))];
    const visible = new Set<string>();
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      const result = await session.from("bookings").select("id, status")
        .in("id", batch).not("status", "in", "(cancelled,refunded)");
      if (result.error) throw new Error("Picking booking scope unavailable");
      for (const row of result.data || []) {
        if (batch.includes(row.id) && row.status != null && !inactive(row.status)) visible.add(row.id);
      }
    }
    const stops = [...scoped.values()].filter(row => visible.has(row.booking_id!));
    if (!stops.length) return {};
    const details = await loadOperationalOptionDetails(
      serviceFactory(), [...visible], includeAllOptions, includeAllOptions,
    );
    return optionDetailsByStop(stops, details);
  } catch {
    console.warn("[operational-option-details] picking scope unavailable");
    return {};
  }
}
