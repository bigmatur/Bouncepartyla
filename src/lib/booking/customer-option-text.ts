import type { SupabaseClient } from "@supabase/supabase-js";

type TextMap = Record<string, string>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIX = "modifierCustomText_";

export function parseCustomerOptionTexts(
  formData: FormData, productIds: string[], maxItems = 500,
): Map<string, TextMap> {
  const products = new Set(productIds);
  const result = new Map<string, TextMap>();
  for (const key of new Set(Array.from(formData.keys()))) {
    if (!key.startsWith(PREFIX)) continue;
    const index = key.slice(PREFIX.length);
    if (!/^(0|[1-9][0-9]{0,2})$/.test(index) || Number(index) >= maxItems) {
      throw new Error("Invalid custom text option index.");
    }
    const values = formData.getAll(key);
    const product = formData.getAll("modifierProductId_" + index);
    const option = formData.getAll("modifierOptionId_" + index);
    if (values.length !== 1 || typeof values[0] !== "string" ||
        product.length !== 1 || typeof product[0] !== "string" ||
        option.length !== 1 || typeof option[0] !== "string" ||
        !products.has(product[0]) || !UUID.test(option[0])) {
      throw new Error("Invalid custom text option selection.");
    }
    const productId = product[0];
    if (productIds.filter(id => id === productId).length !== 1) {
      throw new Error("Invalid duplicate product selection for custom text.");
    }
    const text = values[0].trim();
    if (Array.from(text).length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
      throw new Error("Custom text must contain at most 1000 valid characters.");
    }
    const map: TextMap = result.get(productId) || Object.create(null);
    if (Object.prototype.hasOwnProperty.call(map, option[0])) {
      throw new Error("Invalid duplicate custom text option.");
    }
    map[option[0]] = text;
    result.set(productId, map);
  }
  return result;
}

type Settings = {
  id: string;
  custom_text_enabled: boolean;
  custom_text_required: boolean;
  custom_text_label: string | null;
  custom_text_max_length: number;
};

// Match the authoritative final options, including defaults, not client labels or flags.
export function validateCustomerOptionTexts(
  selectedIds: string[],
  rows: Settings[],
  supplied: TextMap = {},
): Map<string, string> {
  const selected = new Set(selectedIds);
  const byId = new Map(rows.map(row => [String(row.id), row]));
  for (const id of Object.keys(supplied)) {
    if (!selected.has(id) || byId.get(id)?.custom_text_enabled !== true) {
      throw new Error("Custom text is invalid for an unselected or disabled option.");
    }
  }
  const result = new Map<string, string>();
  for (const id of selected) {
    const row = byId.get(id);
    if (!row) throw new Error("Custom text option configuration is unavailable. Please try again.");
    if (row.custom_text_enabled !== true) continue;
    const label = row.custom_text_label || "Additional details";
    const max = row.custom_text_max_length;
    if (!Number.isInteger(max) || max < 1 || max > 1000) {
      throw new Error("Custom text option configuration is invalid.");
    }
    const raw = Object.prototype.hasOwnProperty.call(supplied, id) ? supplied[id] : "";
    if (typeof raw !== "string") throw new Error("Invalid custom text.");
    const value = raw.trim();
    if (row.custom_text_required && !value) throw new Error("Custom text required: " + label);
    if (Array.from(value).length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
      throw new Error("Custom text must contain at most " + max + " valid characters: " + label);
    }
    if (value) result.set(id, value);
  }
  return result;
}

export async function loadAndValidateCustomerOptionTexts(
  supabase: SupabaseClient,
  selectedIds: string[],
  supplied: TextMap = {},
): Promise<Map<string, string>> {
  if (!selectedIds.length) return validateCustomerOptionTexts([], [], supplied);
  const { data, error } = await supabase.from("modifier_group_options")
    .select("id,custom_text_enabled,custom_text_required,custom_text_label,custom_text_max_length")
    .in("id", Array.from(new Set(selectedIds)));
  if (error) {
    // Only allow legacy deployments when the new columns really do not exist
    // and the request contains no custom-text input. Do not hide RLS/network failures.
    if (["42703", "PGRST204"].includes(String(error.code)) &&
        /custom_text_(enabled|required|label|max_length)/i.test(error.message || "") &&
        Object.keys(supplied).length === 0) {
      return new Map();
    }
    throw new Error("Custom text option configuration is unavailable. Please try again.");
  }
  return validateCustomerOptionTexts(selectedIds, (data || []) as Settings[], supplied);
}

// Staff creation uses a separate persistence path but the same validation rules.
export async function validateStaffOptionTexts(params: {
  supabase: SupabaseClient;
  formData: FormData;
  items: Array<{ productId: string }>;
  modifiers: Array<{ productId: string; modifierOptionId: string }>;
}): Promise<Map<string, Map<string, string>>> {
  const productIds = params.items.map(item => item.productId);
  // Match the existing admin modifier parser's 300-row limit.
  const supplied = parseCustomerOptionTexts(params.formData, productIds, 300);
  const result = new Map<string, Map<string, string>>();
  const selected = new Map<string, string[]>();
  for (const modifier of params.modifiers) {
    if (!productIds.includes(modifier.productId)) throw new Error("Invalid custom text product selection.");
    const ids = selected.get(modifier.productId) || [];
    ids.push(modifier.modifierOptionId);
    selected.set(modifier.productId, ids);
  }
  for (const productId of new Set([...selected.keys(), ...supplied.keys()])) {
    const values = await loadAndValidateCustomerOptionTexts(
      params.supabase, selected.get(productId) || [], supplied.get(productId),
    );
    if (values.size) result.set(productId, values);
  }
  return result;
}

// Bind mobile text to the trusted product/group/option lines, never a client index.
export function bindMobileOptionTexts(
  rawRows: Array<Record<string, unknown>>,
  trustedRows: Array<{ productId: string; groupId: string; optionId: string }>,
): Map<number, string> {
  const key = (row: { productId: unknown; groupId: unknown; optionId: unknown }) =>
    JSON.stringify([row.productId, row.groupId, row.optionId]);
  const trusted = new Map(trustedRows.map((row, index) => [key(row), index]));
  const seen = new Set<string>();
  const result = new Map<number, string>();
  for (const row of rawRows) {
    if (!row || typeof row !== "object") continue;
    const hasText = Object.prototype.hasOwnProperty.call(row, "customText");
    const ids = { productId: row.productId, groupId: row.groupId, optionId: row.optionId };
    const normalized = {
      productId: String(ids.productId || "").trim(),
      groupId: String(ids.groupId || "").trim(),
      optionId: String(ids.optionId || "").trim(),
    };
    const rowKey = key(normalized);
    const index = trusted.get(rowKey);
    if (seen.has(rowKey) && (hasText || (index !== undefined && result.has(index)))) {
      throw new Error("Invalid duplicate custom text option.");
    }
    seen.add(rowKey);
    if (!hasText) continue;
    if (Object.values(ids).some(id => typeof id !== "string" || !UUID.test(id)) ||
        index === undefined || index >= 300 || typeof row.customText !== "string") {
      throw new Error("Invalid custom text option selection.");
    }
    const value = row.customText.trim();
    if (Array.from(value).length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
      throw new Error("Custom text must contain at most 1000 valid characters.");
    }
    result.set(index, value);
  }
  return result;
}
