"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireStaffPermission } from "@/lib/auth/permission-guards";
import { buildTextOnlyChanges, TEXT_ONLY_UUID, type OptionTextSnapshot } from "@/lib/booking/text-only-option-edit";

export async function saveBookingOptionTextOnly(
  bookingId: string, snapshot: OptionTextSnapshot[], formData: FormData,
): Promise<{ ok: boolean; message: string }> {
  try {
    const supabase = await createClient();
    await requireStaffPermission(supabase, "bookings.view");
    await requireStaffPermission(supabase, "bookings.edit");
    if (!TEXT_ONLY_UUID.test(bookingId)) return { ok: false, message: "Invalid booking." };
    const changes = buildTextOnlyChanges(snapshot, formData);
    if (!changes.length) return { ok: true, message: "No text changes." };
    const { data, error } = await supabase.rpc("admin_update_booking_option_texts", {
      p_booking_id: bookingId, p_changes: changes,
    });
    if (error) {
      if (error.code === "40001") return { ok: false, message: "Booking options changed. Reload before saving." };
      if (error.code === "22023") return { ok: false, message: "Text is no longer valid for the selected option. Check the current rules." };
      if (error.code === "42501") return { ok: false, message: "Booking option unavailable or access denied." };
      return { ok: false, message: "Text could not be saved. Check the deployment or try again." };
    }
    // Other consumers compute current details from booking_modifiers, not snapshots.
    try {
      revalidatePath("/admin/bookings");
      revalidatePath(`/admin/bookings/${bookingId}`);
      revalidatePath(`/admin/bookings/${bookingId}/edit-items`);
      revalidatePath(`/admin/bookings/${bookingId}/edit-option-text`);
      revalidatePath("/admin/routes", "layout");
      revalidatePath("/admin/inventory/picking");
      revalidatePath("/account/bookings", "layout");
      revalidatePath("/driver/routes", "layout");
    } catch {
      // Database commit already succeeded; do not misreport a cache failure as rollback.
      console.warn("[option-text-only] cache revalidation unavailable");
    }
    return { ok: true, message: Number(data) ? "Option text saved." : "No text changes." };
  } catch {
    return { ok: false, message: "Text could not be saved. Check access and the entered values." };
  }
}
