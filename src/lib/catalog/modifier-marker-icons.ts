import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { requireStaffPermission } from "@/lib/auth/permission-guards";
import { ICON_BUCKET, ICON_PATH_PATTERN } from "@/lib/catalog/icon-image";

export type MarkerIconChoice = {
  id: string;
  name: string;
  active: boolean;
  publicUrl: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 200;
const MAX_PAGES = 50;

export async function loadMarkerIconChoices(
  supabase: SupabaseClient,
): Promise<{ available: boolean; choices: MarkerIconChoice[] }> {
  const choices: MarkerIconChoice[] = [];
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, error } = await supabase
        .from("icon_library")
        .select("id,name,active,storage_path")
        .order("name", { ascending: true })
        .order("id", { ascending: true })
        .range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);
      if (error) {
        console.warn("[modifier-marker-icons] library unavailable", error.code);
        return { available: false, choices: [] };
      }

      for (const row of data || []) {
        choices.push({
          id: String(row.id),
          name: String(row.name),
          active: row.active === true,
          publicUrl: ICON_PATH_PATTERN.test(String(row.storage_path))
            ? supabase.storage.from(ICON_BUCKET).getPublicUrl(row.storage_path).data.publicUrl
            : null,
        });
      }
      if ((data || []).length < PAGE_SIZE) return { available: true, choices };
    }
    // Never let a truncated library silently clear an existing assignment.
    return { available: false, choices: [] };
  } catch {
    return { available: false, choices: [] };
  }
}

// Undefined means the legacy form omitted this setting: do not write it.
// Null is an explicit request to remove the assignment.
export async function resolveMarkerIconSelection({
  supabase,
  formData,
  groupId,
  optionId,
}: {
  supabase: SupabaseClient;
  formData: FormData;
  groupId: string;
  optionId?: string;
}): Promise<string | null | undefined> {
  if (!formData.has("markerIconId")) return undefined;

  await requireStaffPermission(supabase, optionId ? "catalog.edit" : "catalog.create");

  const raw = formData.get("markerIconId");
  if (typeof raw !== "string") throw new Error("Invalid marker icon.");
  const selected = raw.trim().toLowerCase();
  if (selected && !UUID.test(selected)) throw new Error("Invalid marker icon.");

  if (optionId) {
    const existing = await supabase
      .from("modifier_group_options")
      .select("marker_icon_id")
      .eq("id", optionId)
      .eq("modifier_group_id", groupId)
      .maybeSingle();
    if (existing.error || !existing.data) {
      throw new Error("Could not verify the existing option icon.");
    }

    const current = String(existing.data.marker_icon_id || "").toLowerCase();
    // An existing archived icon remains assigned until explicitly changed.
    if (selected === current) return undefined;
  }

  if (!selected) return null;

  const icon = await supabase
    .from("icon_library")
    .select("id,active")
    .eq("id", selected)
    .maybeSingle();
  if (icon.error || !icon.data || icon.data.active !== true) {
    throw new Error("Select an active icon from the Icon Library.");
  }

  return selected;
}
