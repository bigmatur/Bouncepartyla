import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { ICON_BUCKET, ICON_PATH_PATTERN } from "@/lib/catalog/icon-image";

export type BookingMarkerIcon = {
  id: string;
  publicUrl: string;
  label: string;
};

export type BookingMarkerInput = {
  id: string;
  venue_type?: string | null;
  generator_required?: boolean | null;
  booking_modifiers?: Array<{
    modifier_group_option_id?: string | null;
  }> | null;
};

type OptionRow = {
  id: string;
  option_name?: string | null;
  label_override?: string | null;
  marker_icon_id?: string | null;
};
type RuleRow = {
  venue_type: string | null;
  generator_required: boolean;
  icon_id: string;
};
type IconRow = {
  id: string;
  name: string;
  storage_path: string;
};

type MarkerResult = {
  available: boolean;
  byBookingId: Map<string, BookingMarkerIcon[]>;
};

const CHUNK_SIZE = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uniqueIds(values: Array<string | null | undefined>) {
  return [...new Set(values.filter((id): id is string =>
    typeof id === "string" && UUID.test(id)))];
}

function chunks<T>(items: T[]): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK_SIZE) {
    result.push(items.slice(i, i + CHUNK_SIZE));
  }
  return result;
}

function venueLabel(value: string) {
  return value.replace(/_/g, " ").replace(/\b\w/g, letter => letter.toUpperCase());
}

/**
 * Server-only. Pass booking rows already authorized by the calling view/API.
 * This does not grant booking access or accept arbitrary booking IDs from clients.
 * A trusted catalog reader can resolve inactive/deactivated option metadata;
 * it is intentionally scoped to option IDs in the authorized input.
 */
export async function loadBookingMarkerIcons(
  supabase: SupabaseClient,
  bookings: readonly BookingMarkerInput[],
): Promise<MarkerResult> {
  const empty = new Map<string, BookingMarkerIcon[]>();
  for (const booking of bookings) empty.set(booking.id, []);
  if (!bookings.length) return { available: true, byBookingId: empty };

  try {
    const optionIds = uniqueIds(bookings.flatMap(booking =>
      (booking.booking_modifiers || []).map(modifier => modifier.modifier_group_option_id)));
    const hasSystemSource = bookings.some(booking =>
      Boolean(booking.venue_type) || booking.generator_required === true);

    const [optionResults, ruleResult] = await Promise.all([
      Promise.all(chunks(optionIds).map(ids =>
        supabase.from("modifier_group_options")
          .select("id,option_name,label_override,marker_icon_id")
          .in("id", ids))),
      hasSystemSource
        ? supabase.from("booking_icon_rules")
          .select("venue_type,generator_required,icon_id")
          .eq("active", true)
        : Promise.resolve({ data: [], error: null }),
    ]);

    if (ruleResult.error || optionResults.some(result => result.error)) {
      console.warn("[booking-marker-icons] catalog/rule lookup unavailable");
      return { available: false, byBookingId: empty };
    }

    const options = new Map<string, OptionRow>();
    for (const result of optionResults) {
      for (const option of (result.data || []) as OptionRow[]) options.set(option.id, option);
    }
    const rules = (ruleResult.data || []) as RuleRow[];

    // Avoid loading unrelated rule icons if no displayed booking matches.
    const neededVenueTypes = new Set(bookings.map(b => b.venue_type).filter(Boolean));
    const needsGenerator = bookings.some(b => b.generator_required === true);
    const relevantRules = rules.filter(rule =>
      (rule.venue_type && neededVenueTypes.has(rule.venue_type)) ||
      (rule.generator_required && needsGenerator));
    const iconIds = uniqueIds([
      ...Array.from(options.values(), option => option.marker_icon_id),
      ...relevantRules.map(rule => rule.icon_id),
    ]);

    const iconResults = await Promise.all(chunks(iconIds).map(ids =>
      supabase.from("icon_library")
        .select("id,name,storage_path")
        .in("id", ids)));
    if (iconResults.some(result => result.error)) {
      console.warn("[booking-marker-icons] image metadata lookup unavailable");
      return { available: false, byBookingId: empty };
    }

    const iconsById = new Map<string, { name: string; url: string }>();
    for (const result of iconResults) {
      for (const icon of (result.data || []) as IconRow[]) {
        if (!ICON_PATH_PATTERN.test(icon.storage_path)) continue;
        const url = supabase.storage.from(ICON_BUCKET).getPublicUrl(icon.storage_path).data.publicUrl;
        if (url) iconsById.set(icon.id, { name: icon.name, url });
      }
    }

    const venueIcons = new Map<string, string>();
    let generatorIcon: string | null = null;
    for (const rule of relevantRules) {
      if (rule.venue_type) venueIcons.set(rule.venue_type, rule.icon_id);
      else if (rule.generator_required) generatorIcon = rule.icon_id;
    }

    const byBookingId = new Map<string, BookingMarkerIcon[]>();
    for (const booking of bookings) {
      // Insertion order: location, generator, selected options.
      // One image per icon ID; combine labels if multiple selections share it.
      const resolved = new Map<string, { url: string; labels: Set<string> }>();
      function add(iconId: string | null | undefined, label?: string) {
        if (!iconId) return;
        const icon = iconsById.get(iconId);
        if (!icon) return;
        const entry = resolved.get(iconId) || { url: icon.url, labels: new Set<string>() };
        entry.labels.add(label?.trim() || icon.name);
        resolved.set(iconId, entry);
      }

      if (booking.venue_type) {
        add(venueIcons.get(booking.venue_type), venueLabel(booking.venue_type));
      }
      if (booking.generator_required === true) add(generatorIcon, "Generator required");

      const selectedOptions = uniqueIds((booking.booking_modifiers || [])
        .map(modifier => modifier.modifier_group_option_id))
        .map(id => options.get(id))
        .filter((option): option is OptionRow => Boolean(option))
        .sort((left, right) =>
          String(left.label_override || left.option_name || "").localeCompare(
            String(right.label_override || right.option_name || "")) ||
          left.id.localeCompare(right.id));
      for (const option of selectedOptions) {
        add(option.marker_icon_id, option.label_override || option.option_name || undefined);
      }

      byBookingId.set(booking.id, Array.from(resolved, ([id, entry]) => ({
        id,
        publicUrl: entry.url,
        label: Array.from(entry.labels).join(" · "),
      })));
    }

    return { available: true, byBookingId };
  } catch {
    // Missing migration or temporary catalog outage must not break booking flows.
    console.warn("[booking-marker-icons] lookup failed");
    return { available: false, byBookingId: empty };
  }
}
