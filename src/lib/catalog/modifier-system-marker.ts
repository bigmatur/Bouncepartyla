import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireStaffPermission } from "@/lib/auth/permission-guards";
import { isSystemMarkerSource, type SystemMarkerSource } from "./system-marker-source";

export async function systemMarkerSourceAvailable(supabase: SupabaseClient, groupId: string) {
  try {
    const { error } = await supabase.from("modifier_group_options")
      .select("system_marker_source").eq("modifier_group_id", groupId).limit(1);
    return !error;
  } catch {
    return false;
  }
}

export async function resolveSystemMarkerSource({ supabase, formData, groupId, optionId }: {
  supabase: SupabaseClient;
  formData: FormData;
  groupId: string;
  optionId?: string;
}): Promise<SystemMarkerSource | null | undefined> {
  if (!formData.has("systemMarkerSource")) return undefined;
  await requireStaffPermission(supabase, optionId ? "catalog.edit" : "catalog.create");
  const values = formData.getAll("systemMarkerSource");
  if (values.length !== 1 || typeof values[0] !== "string" ||
      (values[0] !== "" && !isSystemMarkerSource(values[0]))) {
    throw new Error("Invalid system marker source.");
  }
  if (optionId) {
    const { data, error } = await supabase.from("modifier_group_options")
      .select("id").eq("id", optionId).eq("modifier_group_id", groupId).maybeSingle();
    if (error || !data) throw new Error("Could not verify the option in this modifier group.");
  }
  return values[0] === "" ? null : values[0] as SystemMarkerSource;
}
