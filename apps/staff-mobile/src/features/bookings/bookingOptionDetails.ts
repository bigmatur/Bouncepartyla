export type BookingOptionDetail = {
  id: string;
  bookingItemId: string | null;
  label: string;
  text: string;
};

export type BookingOptionDetailResult = {
  details: BookingOptionDetail[];
  unavailable: boolean;
};

// Read only the currently opened booking using the staff session and its RLS.
export async function loadBookingOptionDetails(
  supabase: any,
  bookingId: string,
): Promise<BookingOptionDetailResult> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bookingId)) {
    return { details: [], unavailable: true };
  }

  try {
    const result = await supabase
      .from("booking_modifiers")
      .select("id, booking_item_id, modifier_group_option_id, custom_text")
      .eq("booking_id", bookingId)
      .not("custom_text", "is", null)
      .order("id", { ascending: true })
      .limit(601);

    if (result.error) {
      // Legacy installations have no custom_text yet. All other errors remain visible.
      const missing = ["42703", "PGRST204"].includes(String(result.error.code)) &&
        /custom_text/i.test(String(result.error.message || ""));
      return { details: [], unavailable: !missing };
    }

    const allRows = (result.data || []) as Array<{
      id: string;
      booking_item_id: string | null;
      modifier_group_option_id: string | null;
      custom_text: string | null;
    }>;
    const rows = allRows.slice(0, 600).filter(row =>
      typeof row.custom_text === "string" && Boolean(row.custom_text.trim()),
    );
    const ids = Array.from(new Set(rows.map(row => row.modifier_group_option_id).filter((id): id is string => Boolean(id))));
    const names = new Map<string, string>();
    // Label lookup is optional. Never discard saved text if catalog access fails.
    for (let offset = 0; offset < ids.length; offset += 100) {
      try {
        const options = await supabase.from("modifier_group_options")
          .select("id, option_name, custom_text_label")
          .in("id", ids.slice(offset, offset + 100));
        if (options.error) continue;
        for (const row of options.data || []) {
          const optionName = String(row.option_name || "").trim();
          const textLabel = String(row.custom_text_label || "").trim();
          names.set(String(row.id), [optionName, textLabel].filter(Boolean).join(" · ") || "Option details");
        }
      } catch {
        // Generic label is sufficient for historical values.
      }
    }
    return {
      details: rows.map(row => ({
        id: row.id,
        bookingItemId: row.booking_item_id || null,
        label: names.get(row.modifier_group_option_id || "") || "Option details",
        text: row.custom_text!,
      })),
      unavailable: allRows.length > 600,
    };
  } catch {
    return { details: [], unavailable: true };
  }
}
