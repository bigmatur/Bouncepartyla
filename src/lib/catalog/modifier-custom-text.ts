import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { requireStaffPermission } from "@/lib/auth/permission-guards";

export type CustomTextSettings = {
  custom_text_enabled: boolean;
  custom_text_required: boolean;
  custom_text_label: string | null;
  custom_text_placeholder: string | null;
  custom_text_max_length: number;
};

const FIELDS = "custom_text_enabled,custom_text_required,custom_text_label,custom_text_placeholder,custom_text_max_length";
const INPUTS = ["customTextMode", "customTextLabel", "customTextPlaceholder", "customTextMaxLength"] as const;

export async function customTextSettingsAvailable(supabase: SupabaseClient, groupId: string): Promise<boolean> {
  try {
    const { error } = await supabase.from("modifier_group_options")
      .select(FIELDS).eq("modifier_group_id", groupId).limit(1);
    if (error) {
      console.warn("[modifier-custom-text] configuration unavailable", error.code);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function readOne(formData: FormData, key: string): string {
  const values = formData.getAll(key);
  if (values.length !== 1 || typeof values[0] !== "string") {
    throw new Error("Invalid custom text setting: " + key);
  }
  return values[0];
}

function optionalText(raw: string, max: number, label: string): string | null {
  const value = raw.trim();
  if (Array.from(value).length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(label + " must be a single line of at most " + max + " characters.");
  }
  return value || null;
}

export function parseCustomTextSettings(formData: FormData): CustomTextSettings | undefined {
  if (!INPUTS.some(key => formData.has(key))) return undefined;
  const mode = readOne(formData, "customTextMode");
  if (mode !== "disabled" && mode !== "optional" && mode !== "required") {
    throw new Error("Invalid custom text mode.");
  }
  const label = optionalText(readOne(formData, "customTextLabel"), 120, "Field label");
  const placeholder = optionalText(readOne(formData, "customTextPlaceholder"), 250, "Field placeholder");
  const rawMax = readOne(formData, "customTextMaxLength");
  const max = Number(rawMax);
  if (!/^[0-9]{1,4}$/.test(rawMax) || !Number.isInteger(max) || max < 1 || max > 1000) {
    throw new Error("Maximum text length must be an integer between 1 and 1000.");
  }
  return {
    custom_text_enabled: mode !== "disabled",
    custom_text_required: mode === "required",
    custom_text_label: label,
    custom_text_placeholder: placeholder,
    custom_text_max_length: max,
  };
}

export async function resolveCustomTextSettings({ supabase, formData, groupId, optionId }: {
  supabase: SupabaseClient;
  formData: FormData;
  groupId: string;
  optionId?: string;
}): Promise<CustomTextSettings | undefined> {
  // Old forms contain none of these fields; leave all saved settings intact.
  const settings = parseCustomTextSettings(formData);
  if (!settings) return undefined;
  await requireStaffPermission(supabase, optionId ? "catalog.edit" : "catalog.create");
  if (optionId) {
    const { data, error } = await supabase.from("modifier_group_options")
      .select("id").eq("id", optionId).eq("modifier_group_id", groupId).maybeSingle();
    if (error || !data) throw new Error("Could not verify the option in this modifier group.");
  }
  return settings;
}
