import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { ICON_BUCKET, ICON_PATH_PATTERN } from "@/lib/catalog/icon-image";

import { SYSTEM_MARKER_SOURCES, isSystemMarkerSource } from "@/lib/catalog/system-marker-source";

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
  system_marker_source?: string | null;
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
    // The booking flags are legacy/default values in current writers. Only
    // selected, explicitly classified catalog options can produce system icons.
    const optionBatches = chunks(optionIds);
    let optionResults: Array<{ data: unknown; error: { code?: string; message?: string } | null }> = await Promise.all(optionBatches.map(ids =>
      supabase.from("modifier_group_options")
        .select("id,option_name,label_override,marker_icon_id,system_marker_source")
        .in("id", ids)));
    if (optionResults.some(result => result.error)) {
      const errors = optionResults.filter(result => result.error).map(result => result.error!);
      if (errors.every(error => ["42703", "PGRST204"].includes(String(error.code)) &&
          /system_marker_source/i.test(error.message || ""))) {
        // Before migration 202, preserve existing direct option icons only.
        optionResults = await Promise.all(optionBatches.map(ids =>
          supabase.from("modifier_group_options")
            .select("id,option_name,label_override,marker_icon_id")
            .in("id", ids)));
      }
      if (optionResults.some(result => result.error)) {
        console.warn("[booking-marker-icons] catalog lookup unavailable");
        return { available: false, byBookingId: empty };
      }
    }

    const options = new Map<string, OptionRow>();
    for (const result of optionResults) {
      for (const option of (result.data || []) as unknown as OptionRow[]) options.set(option.id, option);
    }
    const neededSources = new Set([...options.values()].map(option => option.system_marker_source)
      .filter(isSystemMarkerSource));
    const ruleResult = neededSources.size
      ? await supabase.from("booking_icon_rules")
          .select("venue_type,generator_required,icon_id").eq("active", true)
      : { data: [], error: null };
    // A rule outage must not hide otherwise valid direct option icons.
    if (ruleResult.error) console.warn("[booking-marker-icons] rule lookup unavailable");
    const rules = (ruleResult.error ? [] : ruleResult.data || []) as RuleRow[];
    const ruleIcons = new Map<string, string>();
    for (const rule of rules) {
      const source = rule.generator_required ? "generator" : rule.venue_type;
      if (isSystemMarkerSource(source) && neededSources.has(source)) ruleIcons.set(source, rule.icon_id);
    }
    const iconIds = uniqueIds([
      ...Array.from(options.values(), option => option.marker_icon_id),
      ...ruleIcons.values(),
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

      const selectedOptions = uniqueIds((booking.booking_modifiers || [])
        .map(modifier => modifier.modifier_group_option_id))
        .map(id => options.get(id))
        .filter((option): option is OptionRow => Boolean(option))
        .sort((left, right) =>
          String(left.label_override || left.option_name || "").localeCompare(
            String(right.label_override || right.option_name || "")) ||
          left.id.localeCompare(right.id));
      const selectedSources = new Set(selectedOptions.map(option => option.system_marker_source)
        .filter(isSystemMarkerSource));
      for (const [source, label] of SYSTEM_MARKER_SOURCES) {
        if (selectedSources.has(source)) add(ruleIcons.get(source), label);
      }
      for (const option of selectedOptions) {
        add(option.marker_icon_id, option.label_override || option.option_name || undefined);
      }

      byBookingId.set(booking.id, Array.from(resolved, ([id, entry]) => ({
        id,
        publicUrl: entry.url,
        label: Array.from(entry.labels).join(" · "),
      })));
    }

    return { available: !ruleResult.error, byBookingId };
  } catch {
    // Missing migration or temporary catalog outage must not break booking flows.
    console.warn("[booking-marker-icons] lookup failed");
    return { available: false, byBookingId: empty };
  }
}
