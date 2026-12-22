import { validateCustomerOptionTexts } from "./customer-option-text";

type Item = { productId: string };
type Selection = {
  productSelectionIndex: number;
  productId: string;
  modifierGroupId: string;
  modifierOptionId: string;
};
type ExistingItem = { id: string; product_id: string };
type ExistingModifier = {
  booking_item_id?: string | null;
  modifier_group_id?: string | null;
  modifier_group_option_id?: string | null;
  custom_text?: string | null;
};
type Settings = {
  id: string;
  custom_text_enabled: boolean;
  custom_text_required: boolean;
  custom_text_label: string | null;
  custom_text_max_length: number;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function editTextKey(item: number | string, group: string, option: string) {
  return JSON.stringify([item, group, option]);
}

function singleString(form: FormData, name: string): string | undefined {
  const values = form.getAll(name);
  if (!values.length) return undefined;
  if (values.length !== 1 || typeof values[0] !== "string") {
    throw new Error("Invalid duplicate or non-text booking option field.");
  }
  return values[0];
}

export async function validateEditOptionTexts(params: {
  supabase: any;
  formData: FormData;
  items: Item[];
  modifiers: Selection[];
  existingItems: ExistingItem[];
  existingModifiers: ExistingModifier[];
}): Promise<Map<string, string>> {
  const { supabase, formData, items, modifiers, existingItems, existingModifiers } = params;
  const existingById = new Map(existingItems.map(row => [row.id, row.product_id]));
  const prior = new Map<string, string>();
  const historicCounts = new Map<string, number>();
  for (const row of existingModifiers) {
    const key = editTextKey(row.booking_item_id || "", row.modifier_group_id || "", row.modifier_group_option_id || "");
    historicCounts.set(key, (historicCounts.get(key) || 0) + 1);
    if (row.custom_text == null || row.custom_text === "") continue;
    if (!row.booking_item_id || !existingById.has(row.booking_item_id) ||
        !row.modifier_group_id || !row.modifier_group_option_id ||
        typeof row.custom_text !== "string" || prior.has(key)) {
      throw new Error("Stored option text cannot be safely matched. Refresh or contact support.");
    }
    prior.set(key, row.custom_text);
  }
  for (const key of prior.keys()) {
    if (historicCounts.get(key) !== 1) throw new Error("Duplicate stored option text cannot be safely matched.");
  }

  const version = singleString(formData, "modifierCustomTextEditVersion");
  if (version !== undefined && version !== "1") throw new Error("Invalid option text edit version.");
  if (prior.size && version !== "1") throw new Error("Refresh the booking editor before saving existing option text.");
  const sourceIds = new Map<number, string>();
  const used = new Set<string>();
  for (const [index, item] of items.entries()) {
    const source = singleString(formData, "itemOriginalId_" + index);
    if (source === undefined || source === "") continue;
    if (!UUID.test(source) || used.has(source) || existingById.get(source) !== item.productId) {
      throw new Error("Booking item changed. Refresh the editor before saving.");
    }
    sourceIds.set(index, source);
    used.add(source);
  }

  const selectionByKey = new Map<string, Selection>();
  for (const row of modifiers) {
    const key = editTextKey(row.productSelectionIndex, row.modifierGroupId, row.modifierOptionId);
    if (items[row.productSelectionIndex]?.productId !== row.productId || selectionByKey.has(key)) {
      throw new Error("Invalid duplicate or mismatched option selection.");
    }
    selectionByKey.set(key, row);
  }

  const supplied = new Map<string, string>();
  for (const name of new Set(Array.from(formData.keys()))) {
    if (!name.startsWith("modifierCustomText_")) continue;
    const suffix = name.slice("modifierCustomText_".length);
    if (!/^(0|[1-9][0-9]{0,2})$/.test(suffix) || Number(suffix) >= 600 || version !== "1") {
      throw new Error("Invalid custom text option index.");
    }
    const rawIndex = singleString(formData, "modifierItemIndex_" + suffix);
    const group = singleString(formData, "modifierGroupId_" + suffix);
    const option = singleString(formData, "modifierOptionId_" + suffix);
    if (rawIndex === undefined || !/^(0|[1-9][0-9]{0,2})$/.test(rawIndex) ||
        !group || !UUID.test(group) || !option || !UUID.test(option)) {
      throw new Error("Invalid custom text option selection.");
    }
    const key = editTextKey(Number(rawIndex), group, option);
    const value = singleString(formData, name)!;
    if (!selectionByKey.has(key) || supplied.has(key) || Array.from(value).length > 2000) {
      throw new Error("Invalid duplicate, unselected or oversized custom text.");
    }
    supplied.set(key, value);
  }

  const ids = Array.from(new Set(modifiers.map(row => row.modifierOptionId)));
  const config = new Map<string, Settings>();
  let schemaMissing = false;
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase.from("modifier_group_options")
      .select("id,custom_text_enabled,custom_text_required,custom_text_label,custom_text_max_length")
      .in("id", ids.slice(i, i + 100));
    if (error) {
      if (["42703", "PGRST204"].includes(String(error.code)) &&
          /custom_text_(enabled|required|label|max_length)/i.test(error.message || "") &&
          !supplied.size && !prior.size) {
        schemaMissing = true;
        break;
      }
      throw new Error("Custom text option configuration is unavailable. Please try again.");
    }
    for (const row of data || []) config.set(row.id, row);
  }
  if (schemaMissing) return new Map();

  const result = new Map<string, string>();
  for (const [key, row] of selectionByKey) {
    const settings = config.get(row.modifierOptionId);
    if (!settings) throw new Error("Custom text option configuration is unavailable. Please try again.");
    const oldId = sourceIds.get(row.productSelectionIndex);
    const oldKey = oldId ? editTextKey(oldId, row.modifierGroupId, row.modifierOptionId) : "";
    const old = prior.get(oldKey);
    const input = supplied.get(key);
    // Existing text survives omission or unchanged submission, even after catalog limits change.
    if (old !== undefined && (input === undefined || input === old)) {
      result.set(key, old);
      continue;
    }
    const validated = validateCustomerOptionTexts(
      [row.modifierOptionId], [settings],
      input === undefined ? {} : { [row.modifierOptionId]: input },
    );
    const value = validated.get(row.modifierOptionId);
    if (value !== undefined) result.set(key, value);
  }
  return result;
}
