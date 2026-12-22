import { notFound, redirect } from "next/navigation";
import { requireAdminPermission } from "@/lib/auth/require-admin";
import { TEXT_ONLY_MAX_ROWS, TEXT_ONLY_UUID, type OptionTextSnapshot } from "@/lib/booking/text-only-option-edit";
import { saveBookingOptionTextOnly } from "./actions";
import OptionTextForm, { type OptionTextField } from "./OptionTextForm";

function one(row: any) { return Array.isArray(row) ? row[0] : row; }

export default async function EditBookingOptionTextPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!TEXT_ONLY_UUID.test(id)) notFound();
  const { supabase, access } = await requireAdminPermission("bookings.edit");
  if (!access.can("bookings.view")) redirect("/unauthorized");
  const booking = await supabase.from("bookings").select("id, booking_number").eq("id", id).maybeSingle();
  if (booking.error || !booking.data) notFound();
  const [mods, items] = await Promise.all([
    supabase.from("booking_modifiers").select("id,booking_item_id,modifier_group_id,modifier_group_option_id,custom_text")
      .eq("booking_id", id).order("id").limit(TEXT_ONLY_MAX_ROWS + 1),
    supabase.from("booking_items").select("id,products(name)").eq("booking_id", id)
      .order("created_at").order("id").limit(TEXT_ONLY_MAX_ROWS + 1),
  ]);
  const fields: OptionTextField[] = [];
  const snapshot: OptionTextSnapshot[] = [];
  let unavailable = !!mods.error || !!items.error ||
    (mods.data?.length || 0) > TEXT_ONLY_MAX_ROWS || (items.data?.length || 0) > TEXT_ONLY_MAX_ROWS;
  if (!unavailable) {
    const itemMap = new Map<string, { row: any; i: number }>((items.data || []).map((row, i) => [row.id, { row, i }]));
    const optionIds = Array.from(new Set((mods.data || []).map(row => row.modifier_group_option_id)
      .filter((value): value is string => typeof value === "string" && TEXT_ONLY_UUID.test(value))));
    const options = new Map<string, any>();
    for (let offset = 0; offset < optionIds.length; offset += 100) {
      const result = await supabase.from("modifier_group_options")
        .select("id,modifier_group_id,option_name,active,custom_text_enabled,custom_text_required,custom_text_label,custom_text_max_length")
        .in("id", optionIds.slice(offset, offset + 100));
      if (result.error) { unavailable = true; break; }
      for (const option of result.data || []) options.set(option.id, option);
    }
    if (!unavailable) for (const row of mods.data || []) {
      const item = itemMap.get(row.booking_item_id);
      const option = options.get(row.modifier_group_option_id);
      if (!item || !option || option.active !== true || option.custom_text_enabled !== true ||
          option.modifier_group_id !== row.modifier_group_id) continue;
      snapshot.push({ id: row.id, item_id: row.booking_item_id, group_id: row.modifier_group_id,
        option_id: row.modifier_group_option_id, expected_text: row.custom_text ?? null });
      fields.push({ id: row.id, itemLabel: `Item ${item.i + 1}: ${one(item.row.products)?.name || "Product"}`,
        optionLabel: option.option_name || "Option", fieldLabel: option.custom_text_label || "Additional details",
        value: row.custom_text ?? "", required: option.custom_text_required === true,
        maxLength: option.custom_text_max_length });
    }
  }
  const backHref = `/admin/bookings/${id}`;
  return (
    <section className="mx-auto max-w-3xl space-y-5 rounded-[30px] border border-black/5 bg-white p-6">
      <a href={backHref} className="text-sm font-semibold text-[#9a723e]">← Back to booking</a>
      <h1 className="text-2xl font-semibold">Edit option text</h1>
      <p className="text-sm text-[#6c6258]">Booking #{booking.data.booking_number || id.slice(0, 8)}. Save text without changing items, pricing, inventory or routes. Historical disabled options stay unchanged.</p>
      {unavailable ? <p role="alert">Option text editing is unavailable. No changes can be saved.</p> :
        fields.length ? <OptionTextForm fields={fields} backHref={backHref}
          action={saveBookingOptionTextOnly.bind(null, id, snapshot)} /> :
          <p className="text-sm">No editable custom text options are selected in this booking.</p>}
    </section>
  );
}
