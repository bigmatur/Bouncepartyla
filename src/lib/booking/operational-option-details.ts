export type OperationalOptionDetail = {
  id: string;
  bookingItemId: string | null;
  productName: string | null;
  label: string;
  text: string;
  quantity?: number;
  groupName?: string;
};

export type ScopedOptionStop = { id: string; booking_id: string | null };
export type StopOptionDetails = { bookingId: string; details: OperationalOptionDetail[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uniqueIds(values: unknown[]) {
  return [...new Set(values.filter((id): id is string => typeof id === "string" && UUID.test(id)))];
}
function chunks<T>(values: T[], size = 100) {
  const result: T[][] = [];
  for (let i = 0; i < values.length; i += size) result.push(values.slice(i, i + size));
  return result;
}

export function isOptionDetailsDate(date: string) {
  const parsed = new Date(date + "T00:00:00.000Z");
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === date;
}

// A session-bound client must resolve scope before the service client is used.
export async function loadVisibleRouteOptionStops(
  supabase: any, date: string, requestedStopIds?: string[],
): Promise<ScopedOptionStop[]> {
  if (!isOptionDetailsDate(date)) return [];
  const batches = requestedStopIds === undefined ? [undefined] : chunks(uniqueIds(requestedStopIds));
  const result: ScopedOptionStop[] = [];
  for (const ids of batches) {
    for (let offset = 0; offset < 10000; offset += 500) {
      let query = supabase.from("route_stops")
        .select("id, booking_id").eq("stop_date", date)
        .in("stop_type", ["delivery", "pickup"]).order("id", { ascending: true });
      if (ids) query = query.in("id", ids);
      const page = await query.range(offset, offset + 499);
      if (page.error) throw new Error("Route option scope unavailable");
      const rows = page.data || [];
      result.push(...rows.filter((row: ScopedOptionStop) => UUID.test(row.id) &&
        typeof row.booking_id === "string" && UUID.test(row.booking_id) &&
        (!ids || ids.includes(row.id))));
      if (rows.length < 500) break;
      if (offset === 9500) throw new Error("Route option scope exceeds limit");
    }
  }
  return result;
}

// Only pass booking IDs derived from an already authorized view/stop scope.
// Failure is isolated from routing, payments, pricing, and other operations.
export async function loadOperationalOptionDetails(
  service: any, scopedBookingIds: string[], includeAllOptions = false, includeGroupNames = false, throwOnError = false,
): Promise<Map<string, OperationalOptionDetail[]>> {
  const ids = uniqueIds(scopedBookingIds);
  const output = new Map<string, OperationalOptionDetail[]>();
  if (!ids.length) return output;
  try {
    const rows: Array<{ id: string; booking_id: string; booking_item_id: string | null; modifier_group_option_id: string | null; custom_text: string | null; quantity?: number | string | null; modifier_id?: string | null; modifier_group_id?: string | null }> = [];
    for (const batch of chunks(ids, 25)) {
      for (let offset = 0; offset < 20000; offset += 500) {
        const baseFields = "id, booking_id, booking_item_id, modifier_group_option_id";
        const allFields = baseFields + ", quantity, modifier_id" +
          (includeGroupNames ? ", modifier_group_id" : "");
        const read = (hasText: boolean) => {
          let query = service.from("booking_modifiers")
            .select(includeAllOptions
              ? allFields + (hasText ? ", custom_text" : "")
              : baseFields + ", custom_text")
            .in("booking_id", batch);
          if (!includeAllOptions) query = query.not("custom_text", "is", null);
          return query.order("id", { ascending: true }).range(offset, offset + 499);
        };
        let page = await read(true);
        if (includeAllOptions && page.error &&
            ["42703", "PGRST204"].includes(String(page.error.code)) &&
            /custom_text/i.test(String(page.error.message || ""))) {
          page = await read(false);
        }
        if (page.error) throw new Error("Option lookup unavailable");
        const data = page.data || [];
        rows.push(...data.filter((row: typeof rows[number]) =>
          batch.includes(row.booking_id) && (includeAllOptions ||
            (typeof row.custom_text === "string" && Boolean(row.custom_text.trim()) &&
              Array.from(row.custom_text).length <= 1000))));
        if (data.length < 500) break;
        if (offset === 19500) throw new Error("Option text exceeds limit");
      }
    }
    if (!rows.length) return output;
    const labels = new Map<string, string>();
    for (const batch of chunks(uniqueIds(rows.map(row => row.modifier_group_option_id)))) {
      try {
        const result = await service.from("modifier_group_options")
          .select(includeAllOptions ? "id, option_name" : "id, option_name, custom_text_label").in("id", batch);
        if (!result.error) for (const row of result.data || []) {
          if (!batch.includes(row.id)) continue;
          const label = includeAllOptions ? String(row.option_name || "").trim()
            : [row.option_name, row.custom_text_label].filter(Boolean).join(" · ");
          if (label || !includeAllOptions) labels.set(row.id, label || "Option details");
        }
      } catch { /* Historical text remains useful without label metadata. */ }
    }
    const legacyLabels = new Map<string, string>();
    if (includeAllOptions) {
      const unresolved = rows.filter(row => !labels.has(row.modifier_group_option_id || ""));
      for (const batch of chunks(uniqueIds(unresolved.map(row => row.modifier_id)))) {
        try {
          const result = await service.from("modifiers").select("id, name").in("id", batch);
          if (!result.error) for (const row of result.data || []) {
            if (batch.includes(row.id) && typeof row.name === "string") legacyLabels.set(row.id, row.name);
          }
        } catch { /* Preserve the option even if the old catalog no longer exists. */ }
      }
    }
    // Picking needs the actual group title, not a guess from the selected value.
    // Keep catalog enrichment optional so missing metadata never hides the choices.
    const optionGroupIds = new Map<string, string>();
    const groupNames = new Map<string, string>();
    if (includeAllOptions && includeGroupNames) {
      for (const batch of chunks(uniqueIds(rows.map(row => row.modifier_group_option_id)))) {
        try {
          const result = await service.from("modifier_group_options")
            .select("id, modifier_group_id").in("id", batch);
          if (!result.error) for (const row of result.data || []) {
            if (batch.includes(row.id) && typeof row.modifier_group_id === "string" &&
                UUID.test(row.modifier_group_id)) optionGroupIds.set(row.id, row.modifier_group_id);
          }
        } catch { /* Keep the selected option label if group metadata is unavailable. */ }
      }
      const groupIds = uniqueIds(rows.map(row =>
        row.modifier_group_id || optionGroupIds.get(row.modifier_group_option_id || "")));
      for (const batch of chunks(groupIds)) {
        try {
          const result = await service.from("modifier_groups").select("id, name").in("id", batch);
          if (!result.error) for (const row of result.data || []) {
            if (batch.includes(row.id) && typeof row.name === "string" && row.name.trim()) {
              groupNames.set(row.id, row.name.trim());
            }
          }
        } catch { /* Keep the selected option label if group metadata is unavailable. */ }
      }
    }
    const items = new Map<string, { bookingId: string; name: string | null }>();
    const itemIdsByBooking = new Map<string, string[]>();
    for (const row of rows) {
      if (!row.booking_item_id || !UUID.test(row.booking_item_id)) continue;
      const list = itemIdsByBooking.get(row.booking_id) || [];
      list.push(row.booking_item_id);
      itemIdsByBooking.set(row.booking_id, list);
    }
    // Batch by both authorized booking IDs and referenced item IDs, never by globally supplied IDs.
    for (const bookingBatch of chunks([...itemIdsByBooking.keys()], 25)) {
      const itemIds = uniqueIds(bookingBatch.flatMap(id => itemIdsByBooking.get(id) || []));
      for (const batch of chunks(itemIds)) {
        try {
          const result = await service.from("booking_items")
            .select("id, booking_id, products(name)").in("id", batch).in("booking_id", bookingBatch);
          if (!result.error) for (const row of result.data || []) {
            if (!batch.includes(row.id) || !bookingBatch.includes(row.booking_id)) continue;
            const product = Array.isArray(row.products) ? row.products[0] : row.products;
            items.set(row.id, { bookingId: row.booking_id, name: typeof product?.name === "string" ? product.name : null });
          }
        } catch { /* No product label is preferable to guessing. */ }
      }
    }
    const seen = new Set<string>();
    for (const row of rows) {
      const key = JSON.stringify([row.booking_id, row.id]);
      if (seen.has(key)) continue;
      seen.add(key);
      const product = items.get(row.booking_item_id || "");
      const exactItem = product?.bookingId === row.booking_id;
      const groupName = groupNames.get(row.modifier_group_id ||
        optionGroupIds.get(row.modifier_group_option_id || "") || "");
      const detail = {
        ...(groupName ? { groupName } : {}),
        id: row.id,
        bookingItemId: exactItem ? row.booking_item_id : null,
        productName: exactItem ? product?.name || null : null,
        label: includeAllOptions
          ? labels.get(row.modifier_group_option_id || "") ||
              legacyLabels.get(row.modifier_id || "") || "Option"
          : labels.get(row.modifier_group_option_id || "") || "Option details",
        text: typeof row.custom_text === "string" && row.custom_text.trim() &&
          Array.from(row.custom_text).length <= 1000 ? row.custom_text : "",
        ...(includeAllOptions ? { quantity: Number(row.quantity) > 0 && Number.isFinite(Number(row.quantity)) ? Number(row.quantity) : 1 } : {}),
      };
      const values = output.get(row.booking_id) || [];
      values.push(detail);
      output.set(row.booking_id, values);
    }
    return output;
  } catch {
    console.warn("[operational-option-details] lookup unavailable");
    if (throwOnError) throw new Error("Option details unavailable");
    return new Map();
  }
}

export function optionDetailsByStop(
  stops: ScopedOptionStop[], byBooking: Map<string, OperationalOptionDetail[]>,
): Record<string, StopOptionDetails> {
  return Object.fromEntries(stops.filter(stop => stop.booking_id).map(stop => [
    stop.id, { bookingId: stop.booking_id!, details: byBooking.get(stop.booking_id!) || [] },
  ]));
}
