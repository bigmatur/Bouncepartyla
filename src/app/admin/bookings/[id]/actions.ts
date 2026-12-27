"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getAdminTemporaryHoldMinutes } from "@/lib/booking/temporary-hold-config";
import { createServiceClient } from "@/lib/supabase/service";
import { requireStaffPermission } from "@/lib/auth/permission-guards";
import { createStripeCheckoutSession, retrieveStripeCheckoutSession, syncStripeCheckoutSessionPayment, retrieveStripePaymentIntent } from "@/lib/payments/stripe";
import { processNotificationQueueBestEffort } from "@/lib/notifications/engine";
import { verifyBookingDiscountPassword } from "@/lib/booking/discount-password";
import { addBookingPaymentCore } from "@/lib/booking/admin-booking-payment";
import { updateBookingDiscountCore } from "@/lib/booking/admin-booking-discount";
import {
  warnOnChecklistReconciliationConflicts,
  reconcileBookingChecklistFromCurrentState,
  refreshUnsignedHandoverSnapshotForBooking,
  syncRouteStopItemsSummaryFromCurrentBooking,
} from "@/lib/booking/operational-equipment";
import { checkBookingItemAvailabilityAction } from "../new/availability-actions";
import { scryptSync, timingSafeEqual } from "node:crypto";
import {
  resolveAuthoritativeModifierInventorySelections,
  type ModifierInventorySelectionInput,
} from "@/lib/booking/modifier-inventory-resolver";
import { editTextKey, validateEditOptionTexts } from '@/lib/booking/edit-option-text';
import { getBookingMarkerColor } from "@/lib/booking/marker-color";

function getString(formData: FormData, key: string) {
  const value = formData.get(key);

  if (typeof value !== "string") {
    return "";
  }

  return value.trim();
}

function getNumber(formData: FormData, key: string, fallback = 0) {
  const raw = getString(formData, key);
  if (!raw) return fallback;

  const parsed = Number(raw.replace(",", "."));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeTimeValue(value: string) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  if (/^\d{2}:\d{2}:\d{2}$/.test(raw)) {
    return raw.slice(0, 5);
  }

  if (/^\d{2}:\d{2}$/.test(raw)) {
    return raw;
  }

  return raw.slice(0, 5);
}

function timeToMinutes(value: string) {
  const [hoursRaw, minutesRaw] = String(value || "00:00").split(":");
  const hours = Number(hoursRaw || 0);
  const minutes = Number(minutesRaw || 0);
  return hours * 60 + minutes;
}

function buildReservationWindow(params: {
  eventDate: string;
  eventStartTime: string;
  eventEndTime: string;
}) {
  const start = new Date(`${params.eventDate}T${params.eventStartTime}:00`);
  const end = new Date(`${params.eventDate}T${params.eventEndTime}:00`);

  if (end <= start) {
    end.setDate(end.getDate() + 1);
  }

  return {
    reservedFrom: start.toISOString(),
    reservedUntil: end.toISOString(),
  };
}

function isMissingColumnError(error: any, tableName: string, columnName: string) {
  const message = String(error?.message || "").toLowerCase();
  const code = String(error?.code || "").toLowerCase();

  if (code === "42703") {
    return true;
  }

  return (
    message.includes("column") &&
    message.includes(String(columnName).toLowerCase()) &&
    message.includes(String(tableName).toLowerCase())
  );
}

function isMissingTableError(error: any) {
  const message = String(error?.message || "").toLowerCase();
  const code = String(error?.code || "").toLowerCase();

  return (
    code === "42p01" ||
    message.includes("could not find the table") ||
    message.includes("schema cache") ||
    message.includes("relation")
  );
}

function isContractsAuditColumnError(error: any) {
  const message = String(error?.message || "").toLowerCase();

  return (
    isMissingColumnError(error, "contracts", "rendered_html") ||
    isMissingColumnError(error, "contracts", "template_version") ||
    isMissingColumnError(error, "contracts", "signature_text") ||
    isMissingColumnError(error, "contracts", "signature_date") ||
    isMissingColumnError(error, "contracts", "signer_ip") ||
    isMissingColumnError(error, "contracts", "signer_user_agent") ||
    isMissingColumnError(error, "contracts", "signature_metadata") ||
    (message.includes("contracts") && message.includes("schema cache") && message.includes("column"))
  );
}

function isValidPasswordHash(stored: string | null | undefined, candidate: string) {
  if (!stored || !candidate) {
    return false;
  }

  const [salt, savedHash] = String(stored).split(":");

  if (!salt || !savedHash) {
    return false;
  }

  const computedHash = scryptSync(candidate, salt, 64).toString("hex");

  try {
    return timingSafeEqual(Buffer.from(savedHash, "hex"), Buffer.from(computedHash, "hex"));
  } catch {
    return false;
  }
}

async function bookingNeedsApprovalReset(params: {
  supabase: any;
  bookingId: string;
}) {
  const trustedSupabase = createServiceClient();

  const result = await trustedSupabase
    .from("bookings")
    .select("booking_source, status, payment_status, amount_paid")
    .eq("id", params.bookingId)
    .maybeSingle();

  if (result.error || !result.data) {
    return false;
  }

  const source = String((result.data as any).booking_source || "").toLowerCase();
  const status = String((result.data as any).status || "").toLowerCase();
  const paymentStatus = String((result.data as any).payment_status || "").toLowerCase();
  const amountPaid = Number((result.data as any).amount_paid || 0);

  if (source !== "customer_self_service") {
    return false;
  }

  if (["booked", "closed", "cancelled", "refunded"].includes(status)) {
    return false;
  }

  if (["paid", "partial"].includes(paymentStatus) || amountPaid > 0) {
    return false;
  }

  return status === "pending_deposit";
}

async function releaseActiveCheckoutAttemptsForBooking(params: {
  supabase: any;
  bookingId: string;
  reason: string;
}) {
  const attemptsResult = await params.supabase
    .from("booking_checkout_attempts")
    .select("id, stripe_checkout_session_id")
    .eq("booking_id", params.bookingId)
    .in("state", ["holding", "stripe_bound"]);

  if (attemptsResult.error) {
    throw new Error(attemptsResult.error.message);
  }

  for (const attempt of attemptsResult.data || []) {
    await params.supabase.rpc("release_booking_checkout_attempt_hold", {
      p_booking_id: params.bookingId,
      p_attempt_id: String((attempt as any).id || ""),
      p_stripe_checkout_session_id: (attempt as any).stripe_checkout_session_id || null,
      p_reason: params.reason,
    });
  }
}

async function resetApprovalForAdminWithFallback(params: {
  supabase: any;
  bookingId: string;
  reason: string;
  snapshot?: Record<string, unknown>;
}) {
  const resetResult = await params.supabase.rpc("reset_customer_booking_approval_for_admin", {
    p_booking_id: params.bookingId,
    p_reason: params.reason,
    p_snapshot: params.snapshot || {},
    p_invalidate_attempts: true,
  });

  if (resetResult.error) {
    throw new Error(resetResult.error.message);
  }

  const payload = (Array.isArray(resetResult.data)
    ? resetResult.data[0]
    : resetResult.data) as
    | { success?: boolean; status?: string; applied?: boolean }
    | null;

  if (!payload?.success) {
    throw new Error(`reset_customer_booking_approval_for_admin failed: ${payload?.status || "unknown"}`);
  }

  if (payload.applied === false && payload.status !== "not_self_service") {
    throw new Error(`reset_customer_booking_approval_for_admin not applied: ${payload.status || "unknown"}`);
  }
}

async function getDiscountSecuritySettings() {
  const supabase = await createClient();

  // Reads via a security-definer RPC: the table's own RLS only allows
  // super_admin to SELECT it directly, which would silently hide the row
  // (and the password requirement) from other staff roles.
  const { data, error } = await supabase
    .rpc("get_discount_security_settings")
    .maybeSingle();

  if (error && !isMissingTableError(error)) {
    throw new Error(error.message);
  }

  return (
    (data as { discount_password_enabled: boolean; discount_password_hash: string | null } | null) || {
      discount_password_enabled: false,
      discount_password_hash: null,
    }
  );
}

async function queueContractResignIfNeeded(params: {
  bookingId: string;
  hasMaterialChanges: boolean;
  editedBy: string;
}) {
  if (!params.hasMaterialChanges) {
    return false;
  }

  const supabase = createServiceClient();

  const latestContractResult = await supabase
    .from("contracts")
    .select(
      "id, status, signer_name, signer_email, provider, template_version, rendered_html"
    )
    .eq("booking_id", params.bookingId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (latestContractResult.error) {
    if (isMissingTableError(latestContractResult.error)) {
      return false;
    }

    console.warn("Failed reading contracts while queuing re-sign", {
      bookingId: params.bookingId,
      error: latestContractResult.error.message,
    });
    return false;
  }

  const latestContract = latestContractResult.data as any;

  if (!latestContract) {
    return false;
  }

  const latestStatus = String(latestContract.status || "").toLowerCase();
  const shouldQueue = latestStatus === "signed";

  if (!shouldQueue) {
    return false;
  }

  const now = new Date().toISOString();
  const reasonText =
    params.editedBy === "customer"
      ? "Booking was changed by customer. Contract requires re-signature."
      : "Booking was changed by admin/cashier. Contract requires re-signature.";

  let { error: contractInsertError } = await supabase.from("contracts").insert({
    booking_id: params.bookingId,
    status: "sent",
    signer_name: latestContract.signer_name || null,
    signer_email: latestContract.signer_email || null,
    provider: latestContract.provider || "internal_esign",
    sent_at: now,
    viewed_at: null,
    signed_at: null,
    template_version: latestContract.template_version || "v1",
    rendered_html:
      latestContract.rendered_html ||
      `<p>${reasonText}</p><p>Please open booking and sign updated contract.</p>`,
  });

  if (contractInsertError && isContractsAuditColumnError(contractInsertError)) {
    const fallbackResult = await supabase.from("contracts").insert({
      booking_id: params.bookingId,
      status: "sent",
      signer_name: latestContract.signer_name || null,
      signer_email: latestContract.signer_email || null,
      provider: latestContract.provider || "internal_esign",
      sent_at: now,
    });

    contractInsertError = fallbackResult.error;
  }

  if (contractInsertError) {
    console.warn("Failed to queue contract re-sign", {
      bookingId: params.bookingId,
      error: contractInsertError.message,
    });
    return false;
  }

  const bookingContractStatusResult = await supabase
    .from("bookings")
    .update({
      contract_status: "sent",
    })
    .eq("id", params.bookingId);

  if (bookingContractStatusResult.error) {
    console.warn("Failed updating booking contract status", {
      bookingId: params.bookingId,
      error: bookingContractStatusResult.error.message,
    });
  }

  return true;
}

async function rebuildInventoryReservationsForBookingEdit(params: {
  bookingId: string;
  items: Array<{
    productId: string;
    quantity: number;
  }>;
  modifiers: Array<{
    itemIndex: number;
    optionId: string;
    optionName: string;
    inventoryItemId: string | null;
    inventoryQuantity: number;
    trackInventory: boolean;
    inventoryBehavior: "reusable" | "consumable";
  }>;
  bookingItemIdsByIndex: Map<number, string>;
  eventDate: string;
  eventStartTime: string;
  eventEndTime: string;
}) {
  type InventoryReservationRebuildResult = {
    complete: boolean;
    warnings: number;
    reason?: "missing_event_window" | "inventory_reservations_unavailable";
  };

  const supabase = await createClient();
  let warnings = 0;

  if (!params.eventDate || !params.eventStartTime || !params.eventEndTime) {
    return {
      complete: false,
      warnings: 1,
      reason: "missing_event_window",
    } satisfies InventoryReservationRebuildResult;
  }

  const deleteReservationsResult = await supabase
    .from("inventory_reservations")
    .delete()
    .eq("booking_id", params.bookingId)
    .eq("status", "reserved");

  if (deleteReservationsResult.error) {
    if (!isMissingTableError(deleteReservationsResult.error)) {
      throw new Error(deleteReservationsResult.error.message);
    }
    return {
      complete: false,
      warnings: 1,
      reason: "inventory_reservations_unavailable",
    } satisfies InventoryReservationRebuildResult;
  }

  const availabilityByItemIndex = new Map<
    number,
    { reservedFrom: string; reservedUntil: string; components: any[] }
  >();

  for (let index = 0; index < params.items.length; index += 1) {
    try {
      const item = params.items[index];
      const checkFormData = new FormData();
      checkFormData.set("productId", item.productId);
      checkFormData.set("quantity", String(item.quantity));
      checkFormData.set("eventDate", params.eventDate);
      checkFormData.set("eventStartTime", params.eventStartTime);
      checkFormData.set("eventEndTime", params.eventEndTime);
      checkFormData.set("bookingActor", "cashier");

      const availability = await checkBookingItemAvailabilityAction(checkFormData);

      if (availability.available) {
        const reservedFrom = String(availability.reservedFrom || "");
        const reservedUntil = String(availability.reservedUntil || "");

        if (!reservedFrom || !reservedUntil) {
          throw new Error("Missing reservation window for product components.");
        }

        availabilityByItemIndex.set(index, {
          reservedFrom,
          reservedUntil,
          components: Array.isArray(availability.components) ? availability.components : [],
        });
        continue;
      }

      const message = String(availability.message || "").toLowerCase();
      const isOvernightWindow =
        message.includes("end time must be later than start time") ||
        timeToMinutes(params.eventEndTime) <= timeToMinutes(params.eventStartTime);

      if (!isOvernightWindow) {
        throw new Error(
          availability.message ||
            "Product inventory is not available for updated date/time."
        );
      }

      const fallbackWindow = buildReservationWindow({
        eventDate: params.eventDate,
        eventStartTime: params.eventStartTime,
        eventEndTime: params.eventEndTime,
      });

      const componentsResult = await supabase
        .from("product_inventory_components")
        .select(
          `
          component_name,
          quantity,
          quantity_required,
          required,
          inventory_behavior,
          inventory_item_id,
          inventory_items (
            id,
            tracking_type
          )
        `
        )
        .eq("product_id", item.productId)
        .order("sort_order", { ascending: true });

      if (componentsResult.error) {
        throw new Error(componentsResult.error.message);
      }

      const fallbackComponents: any[] = [];

      for (const component of componentsResult.data || []) {
        if ((component as any).required === false) {
          continue;
        }

        const inventoryItemId = String((component as any).inventory_item_id || "");
        if (!inventoryItemId) {
          continue;
        }

        const quantityPerProduct = Number(
          (component as any).quantity || (component as any).quantity_required || 1
        );
        const quantityNeeded = Math.max(0, quantityPerProduct * item.quantity);
        if (quantityNeeded <= 0) {
          continue;
        }

        const inventoryItem = Array.isArray((component as any).inventory_items)
          ? (component as any).inventory_items[0]
          : (component as any).inventory_items;

        const trackingType = String(inventoryItem?.tracking_type || "serialized");

        let availableUnitIds: string[] = [];

        if (trackingType !== "quantity" && trackingType !== "consumable") {
          const overlappingResult = await supabase
            .from("inventory_reservations")
            .select("inventory_unit_id")
            .eq("inventory_item_id", inventoryItemId)
            .in("status", ["reserved", "picked", "loaded", "installed"])
            .lt("reserved_from", fallbackWindow.reservedUntil)
            .gt("reserved_until", fallbackWindow.reservedFrom);

          if (overlappingResult.error) {
            throw new Error(overlappingResult.error.message);
          }

          const reservedUnitIds = new Set(
            (overlappingResult.data || [])
              .map((row: any) => row.inventory_unit_id)
              .filter(Boolean)
              .map(String)
          );

          const unitsResult = await supabase
            .from("inventory_units")
            .select("id, status, retired_at")
            .eq("inventory_item_id", inventoryItemId)
            .is("retired_at", null)
            .not("status", "in", "(retired,lost,damaged,maintenance)");

          if (unitsResult.error) {
            throw new Error(unitsResult.error.message);
          }

          availableUnitIds = (unitsResult.data || [])
            .filter((unit: any) => !reservedUnitIds.has(String(unit.id)))
            .slice(0, quantityNeeded)
            .map((unit: any) => String(unit.id));
        }

        fallbackComponents.push({
          componentName: (component as any).component_name || "Component",
          inventoryItemId,
          quantityNeeded,
          trackingType,
          inventoryBehavior: (component as any).inventory_behavior === "consumable" ? "consumable" : "reusable",
          availableUnitIds,
        });
      }

      availabilityByItemIndex.set(index, {
        reservedFrom: fallbackWindow.reservedFrom,
        reservedUntil: fallbackWindow.reservedUntil,
        components: fallbackComponents,
      });
    } catch (error: any) {
      warnings += 1;
      console.warn("Skipping inventory rebuild for item", {
        bookingId: params.bookingId,
        itemIndex: index,
        error: error?.message || "Unknown error",
      });
      continue;
    }
  }

  for (let index = 0; index < params.items.length; index += 1) {
    const availability = availabilityByItemIndex.get(index);
    const bookingItemId = params.bookingItemIdsByIndex.get(index);

    if (!availability || !bookingItemId) {
      if (!availability) {
        warnings += 1;
      }
      continue;
    }

    for (const component of availability.components || []) {
      try {
        if (component?.isRequired === false) {
          continue;
        }

      const inventoryItemId = String(component?.inventoryItemId || "");
      if (!inventoryItemId) {
        continue;
      }

      const quantityNeeded = Math.max(0, Number(component?.quantityNeeded || 0));
      if (quantityNeeded <= 0) {
        continue;
      }

      const trackingType = String(component?.trackingType || "serialized");

      if (trackingType === "quantity" || trackingType === "consumable") {
        const result = await supabase.from("inventory_reservations").insert({
          booking_id: params.bookingId,
          booking_item_id: bookingItemId,
          inventory_item_id: inventoryItemId,
          inventory_unit_id: null,
          quantity: quantityNeeded,
          status: "reserved",
          inventory_behavior: component?.inventoryBehavior === "consumable" ? "consumable" : "reusable",
          reserved_from: availability.reservedFrom,
          reserved_until: availability.reservedUntil,
          notes: `Product component: ${component?.componentName || "item"}`,
        });

        if (result.error) {
          throw new Error(result.error.message);
        }

        continue;
      }

      const availableUnitIds = Array.isArray(component?.availableUnitIds)
        ? component.availableUnitIds.slice(0, quantityNeeded)
        : [];

      if (availableUnitIds.length < quantityNeeded) {
        throw new Error(
          `Not enough serialized units for component "${
            component?.componentName || "item"
          }".`
        );
      }

      const insertRows = availableUnitIds.map((unitId: string) => ({
        booking_id: params.bookingId,
        booking_item_id: bookingItemId,
        inventory_item_id: inventoryItemId,
        inventory_unit_id: unitId,
        quantity: 1,
        status: "reserved",
        inventory_behavior: "reusable",
        reserved_from: availability.reservedFrom,
        reserved_until: availability.reservedUntil,
        notes: `Product component: ${component?.componentName || "item"}`,
      }));

      const result = await supabase.from("inventory_reservations").insert(insertRows);

      if (result.error) {
        throw new Error(result.error.message);
      }
      } catch (error: any) {
        warnings += 1;
        console.warn("Skipping component reservation insert", {
          bookingId: params.bookingId,
          itemIndex: index,
          componentName: component?.componentName || "Component",
          error: error?.message || "Unknown error",
        });
        continue;
      }
    }
  }

  for (const modifier of params.modifiers) {
    try {
      if (!modifier.trackInventory || !modifier.inventoryItemId) {
        continue;
      }

    const item = params.items[modifier.itemIndex];
    const availability = availabilityByItemIndex.get(modifier.itemIndex);

    if (!item || !availability) {
      continue;
    }

    const quantityNeeded = Math.max(0, modifier.inventoryQuantity * item.quantity);
    if (quantityNeeded <= 0) {
      continue;
    }

    const inventoryItemResult = await supabase
      .from("inventory_items")
      .select("id, tracking_type")
      .eq("id", modifier.inventoryItemId)
      .maybeSingle();

    if (inventoryItemResult.error) {
      throw new Error(inventoryItemResult.error.message);
    }

    const trackingType = String(
      (inventoryItemResult.data as any)?.tracking_type || "serialized"
    );
    const { data: optionRow, error: optionRowError } = await supabase
      .from("modifier_group_options")
      .select("id, inventory_behavior")
      .eq("id", modifier.optionId)
      .maybeSingle();

    if (optionRowError && !isMissingColumnError(optionRowError, "modifier_group_options", "inventory_behavior")) {
      throw new Error(optionRowError.message);
    }

    const inventoryBehavior =
      (optionRow as any)?.inventory_behavior === "consumable" || modifier.inventoryBehavior === "consumable"
        ? "consumable"
        : "reusable";

    if (trackingType === "quantity" || trackingType === "consumable") {
      const insertResult = await supabase.from("inventory_reservations").insert({
        booking_id: params.bookingId,
        inventory_item_id: modifier.inventoryItemId,
        quantity: quantityNeeded,
        status: "reserved",
        inventory_behavior: inventoryBehavior,
        reserved_from: availability.reservedFrom,
        reserved_until: availability.reservedUntil,
        notes: `Modifier option: ${modifier.optionName}`,
      });

      if (insertResult.error) {
        throw new Error(insertResult.error.message);
      }

      continue;
    }

    const overlappingResult = await supabase
      .from("inventory_reservations")
      .select("inventory_unit_id")
      .eq("inventory_item_id", modifier.inventoryItemId)
      .in("status", ["reserved", "picked", "loaded", "installed"])
      .lt("reserved_from", availability.reservedUntil)
      .gt("reserved_until", availability.reservedFrom);

    if (overlappingResult.error) {
      throw new Error(overlappingResult.error.message);
    }

    const reservedUnitIds = new Set(
      (overlappingResult.data || [])
        .map((row: any) => row.inventory_unit_id)
        .filter(Boolean)
        .map(String)
    );

    const unitsResult = await supabase
      .from("inventory_units")
      .select("id, status, retired_at")
      .eq("inventory_item_id", modifier.inventoryItemId)
      .is("retired_at", null)
      .not("status", "in", "(retired,lost,damaged,maintenance)");

    if (unitsResult.error) {
      throw new Error(unitsResult.error.message);
    }

    const availableUnitIds = (unitsResult.data || [])
      .filter((unit: any) => !reservedUnitIds.has(String(unit.id)))
      .slice(0, quantityNeeded)
      .map((unit: any) => String(unit.id));

    if (availableUnitIds.length < quantityNeeded) {
      throw new Error(
        `Not enough inventory units for option "${modifier.optionName}".`
      );
    }

    const insertRows = availableUnitIds.map((unitId) => ({
      booking_id: params.bookingId,
      inventory_item_id: modifier.inventoryItemId,
      inventory_unit_id: unitId,
      quantity: 1,
      status: "reserved",
      inventory_behavior: "reusable",
      reserved_from: availability.reservedFrom,
      reserved_until: availability.reservedUntil,
      notes: `Modifier option: ${modifier.optionName}`,
    }));

    const insertResult = await supabase.from("inventory_reservations").insert(insertRows);

    if (insertResult.error) {
      throw new Error(insertResult.error.message);
    }
    } catch (error: any) {
      warnings += 1;
      console.warn("Skipping modifier reservation insert", {
        bookingId: params.bookingId,
        optionName: modifier.optionName,
        error: error?.message || "Unknown error",
      });
      continue;
    }
  }

  return {
    complete: warnings === 0,
    warnings,
  } satisfies InventoryReservationRebuildResult;
}

function parseBookingItemsForEdit(formData: FormData) {
  const items: Array<{
    productId: string;
    quantity: number;
    unitPrice: number;
    notes: string | null;
  }> = [];

  for (let index = 0; index < 300; index += 1) {
    const productId = getString(formData, `itemProductId_${index}`);

    if (!productId) {
      break;
    }

    const quantity = Math.max(1, getNumber(formData, `itemQuantity_${index}`, 1));
    const unitPrice = Math.max(0, getNumber(formData, `itemUnitPrice_${index}`, 0));
    const notesRaw = getString(formData, `itemNotes_${index}`);

    items.push({
      productId,
      quantity,
      unitPrice,
      notes: notesRaw ? notesRaw : null,
    });
  }

  return items;
}

function parseBookingModifiersForEdit(formData: FormData) {
  const rows: Array<{
    itemIndex: number;
    groupId: string;
    groupName: string;
    optionId: string;
    optionName: string;
    priceDelta: number;
    inventoryItemId: string | null;
    inventoryQuantity: number;
    trackInventory: boolean;
    inventoryBehavior: "reusable" | "consumable";
  }> = [];

  for (let index = 0; index < 600; index += 1) {
    const optionId = getString(formData, `modifierOptionId_${index}`);
    const groupId = getString(formData, `modifierGroupId_${index}`);
    const itemIndexRaw = getString(formData, `modifierItemIndex_${index}`);

    if (!optionId || !groupId || !itemIndexRaw) {
      break;
    }

    const itemIndex = Number(itemIndexRaw);
    if (!Number.isInteger(itemIndex) || itemIndex < 0) {
      continue;
    }

    rows.push({
      itemIndex,
      groupId,
      groupName: getString(formData, `modifierGroupName_${index}`),
      optionId,
      optionName: getString(formData, `modifierOptionName_${index}`),
      priceDelta: Math.max(0, getNumber(formData, `modifierPriceDelta_${index}`, 0)),
      inventoryItemId: getString(formData, `modifierInventoryItemId_${index}`) || null,
      inventoryQuantity: Math.max(
        0,
        getNumber(formData, `modifierInventoryQuantity_${index}`, 1)
      ),
      trackInventory:
        ["1", "true", "on"].includes(
          getString(formData, `modifierTrackInventory_${index}`).toLowerCase()
        ),
      inventoryBehavior:
        getString(formData, `modifierInventoryBehavior_${index}`) === "consumable"
          ? "consumable"
          : "reusable",
    });
  }

  return rows;
}

async function insertBookingItemWithFallback(params: {
  bookingId: string;
  productId: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  notes: string | null;
}) {
  const supabase = await createClient();

  let { data, error } = await supabase
    .from("booking_items")
    .insert({
      booking_id: params.bookingId,
      product_id: params.productId,
      quantity: params.quantity,
      unit_price: params.unitPrice,
      subtotal: params.subtotal,
      notes: params.notes,
    })
    .select("id")
    .single();

  if (error && isMissingColumnError(error, "booking_items", "subtotal")) {
    const fallbackResult = await supabase
      .from("booking_items")
      .insert({
        booking_id: params.bookingId,
        product_id: params.productId,
        quantity: params.quantity,
        unit_price: params.unitPrice,
        line_total: params.subtotal,
        notes: params.notes,
      })
      .select("id")
      .single();

    data = fallbackResult.data;
    error = fallbackResult.error;
  }

  if (error && isMissingColumnError(error, "booking_items", "notes")) {
    const fallbackResult = await supabase
      .from("booking_items")
      .insert({
        booking_id: params.bookingId,
        product_id: params.productId,
        quantity: params.quantity,
        unit_price: params.unitPrice,
        line_total: params.subtotal,
      })
      .select("id")
      .single();

    data = fallbackResult.data;
    error = fallbackResult.error;
  }

  if (error) {
    throw new Error(error.message);
  }

  return String((data as any).id);
}

async function resolveLegacyModifierIdsForOptions(params: {
  supabase: any;
  options: Array<{
    optionId: string;
    optionName: string;
  }>;
  initialByOptionId?: Map<string, string>;
}) {
  const resolvedByOptionId = new Map<string, string>(params.initialByOptionId || []);

  const optionsById = new Map<string, string>();

  for (const option of params.options) {
    const optionId = String(option.optionId || "").trim();
    if (!optionId) {
      continue;
    }

    if (!optionsById.has(optionId)) {
      optionsById.set(optionId, String(option.optionName || "").trim());
    }
  }

  const optionIds = Array.from(optionsById.keys());

  if (optionIds.length === 0) {
    return resolvedByOptionId;
  }

  let optionRowsResult: any = await params.supabase
    .from("modifier_group_options")
    .select("id, modifier_id, option_name")
    .in("id", optionIds);

  if (
    optionRowsResult.error &&
    isMissingColumnError(optionRowsResult.error, "modifier_group_options", "modifier_id")
  ) {
    optionRowsResult = await params.supabase
      .from("modifier_group_options")
      .select("id, option_name")
      .in("id", optionIds);
  }

  if (optionRowsResult.error) {
    throw new Error(optionRowsResult.error.message);
  }

  const optionRowsById = new Map<string, any>();

  for (const row of optionRowsResult.data || []) {
    const optionId = String((row as any).id || "").trim();
    if (!optionId) {
      continue;
    }

    optionRowsById.set(optionId, row);

    const linkedModifierId = String((row as any).modifier_id || "").trim();
    if (linkedModifierId) {
      resolvedByOptionId.set(optionId, linkedModifierId);
    }
  }

  for (const optionId of optionIds) {
    if (resolvedByOptionId.has(optionId)) {
      continue;
    }

    const optionRow = optionRowsById.get(optionId);
    const optionName =
      optionsById.get(optionId) ||
      String((optionRow as any)?.option_name || "Option").trim();

    const slugBase = `auto-opt-${optionId.replace(/[^a-zA-Z0-9]+/g, "").slice(0, 16)}`;

    let legacyModifierId = "";

    let existingBySlugResult: any = await params.supabase
      .from("modifiers")
      .select("id")
      .eq("slug", slugBase)
      .maybeSingle();

    if (existingBySlugResult.error) {
      if (isMissingColumnError(existingBySlugResult.error, "modifiers", "slug")) {
        existingBySlugResult = { data: null, error: null };
      } else {
        throw new Error(existingBySlugResult.error.message);
      }
    }

    if (existingBySlugResult.data?.id) {
      legacyModifierId = String((existingBySlugResult.data as any).id);
    }

    if (!legacyModifierId) {
      let createResult: any = await params.supabase
        .from("modifiers")
        .insert({
          name: optionName || "Option",
          slug: slugBase,
          base_price: 0,
          taxable: true,
          active: true,
          sort_order: 0,
        })
        .select("id")
        .single();

      if (createResult.error && isMissingColumnError(createResult.error, "modifiers", "slug")) {
        createResult = await params.supabase
          .from("modifiers")
          .insert({
            name: optionName || "Option",
            base_price: 0,
            taxable: true,
            active: true,
            sort_order: 0,
          })
          .select("id")
          .single();
      }

      if (createResult.error) {
        throw new Error(createResult.error.message);
      }

      legacyModifierId = String((createResult.data as any)?.id || "");
    }

    if (!legacyModifierId) {
      throw new Error(`Failed to resolve modifier_id for option ${optionId}`);
    }

    resolvedByOptionId.set(optionId, legacyModifierId);

    const linkResult = await params.supabase
      .from("modifier_group_options")
      .update({ modifier_id: legacyModifierId })
      .eq("id", optionId);

    if (linkResult.error && !isMissingColumnError(linkResult.error, "modifier_group_options", "modifier_id")) {
      throw new Error(linkResult.error.message);
    }
  }

  const unresolvedOptionIds = optionIds.filter((optionId) => !resolvedByOptionId.get(optionId));

  if (unresolvedOptionIds.length > 0) {
    throw new Error(
      `Failed to resolve modifier_id for options: ${Array.from(new Set(unresolvedOptionIds)).join(", ")}`
    );
  }

  return resolvedByOptionId;
}

async function insertBookingModifiersWithFallback(params: {
  bookingId: string;
  modifiers: Array<{
    itemIndex: number;
    bookingItemId: string;
    productId: string;
    quantity: number;
    groupId: string;
    groupName: string;
    optionId: string;
    optionName: string;
    priceDelta: number;
    inventoryItemId: string | null;
    inventoryQuantity: number;
    trackInventory: boolean;
  }>;
  preResolvedLegacyModifierIdByOptionId?: Map<string, string>;
  customTexts: Map<string, string>;
}) {
  const supabase = await createClient();

  if (params.modifiers.length === 0) return;

  let resolvedLegacyModifierIdByOptionId = await resolveLegacyModifierIdsForOptions({
    supabase,
    options: params.modifiers.map((item) => ({
      optionId: item.optionId,
      optionName: item.optionName,
    })),
    initialByOptionId: params.preResolvedLegacyModifierIdByOptionId,
  });

  const fkModifierIdConstraint = "booking_modifiers_modifier_id_fkey";

  const modifierNote = (item: {
    itemIndex: number;
    groupId: string;
    optionId: string;
    groupName: string;
    optionName: string;
  }) =>
    `[idx:${item.itemIndex}][gid:${item.groupId}][oid:${item.optionId}] ${item.groupName}: ${item.optionName}`;

  function buildStrictRows() {
    const unresolvedOptionIds = params.modifiers
      .filter((item) => !resolvedLegacyModifierIdByOptionId.get(item.optionId))
      .map((item) => item.optionId);

    if (unresolvedOptionIds.length > 0) {
      throw new Error(
        `Failed to resolve modifier_id for options: ${Array.from(
          new Set(unresolvedOptionIds)
        ).join(", ")}`
      );
    }

    return params.modifiers.map((item) => ({
      booking_id: params.bookingId,
      booking_item_id: item.bookingItemId,

      // Keep compatibility with the existing modifier schema.
      modifier_id: resolvedLegacyModifierIdByOptionId.get(item.optionId)!,

      // Preserve the selected option and inventory relationship.
      modifier_group_id: item.groupId,
      modifier_group_option_id: item.optionId,
      ...(params.customTexts.has(editTextKey(item.itemIndex, item.groupId, item.optionId)) ? {
        custom_text: params.customTexts.get(editTextKey(item.itemIndex, item.groupId, item.optionId)),
      } : {}),
      inventory_item_id: item.inventoryItemId,
      inventory_quantity: item.inventoryQuantity * item.quantity,
      track_inventory: item.trackInventory,

      quantity: item.quantity,
      unit_price: item.priceDelta,
      price_delta: item.priceDelta,
      subtotal: Number((item.priceDelta * item.quantity).toFixed(2)),
      taxable: true,
      notes: modifierNote(item),
    }));
  }

  let strictRows = buildStrictRows();

  let { error } = await supabase.from("booking_modifiers").insert(strictRows);

  if (
    error &&
    String(error?.message || "").toLowerCase().includes(fkModifierIdConstraint)
  ) {
    resolvedLegacyModifierIdByOptionId = await resolveLegacyModifierIdsForOptions({
      supabase,
      options: params.modifiers.map((item) => ({
        optionId: item.optionId,
        optionName: item.optionName,
      })),
      initialByOptionId: resolvedLegacyModifierIdByOptionId,
    });

    strictRows = buildStrictRows();

    const retryResult = await supabase.from("booking_modifiers").insert(strictRows);

    error = retryResult.error;
  }

  if (error) {
    throw new Error(`Failed to save booking options: ${error.message}`);
  }
}


export async function updateBookingDiscountAction(formData: FormData) {
  const supabase = await createClient();
  await requireStaffPermission(supabase, "payments.edit");

  const bookingId = getString(formData, "bookingId");
  const discountAmount = getNumber(formData, "discountAmount", 0);
  const discountPassword = getString(formData, "discountPassword");

  await updateBookingDiscountCore({
    supabase,
    bookingId,
    discountAmount,
    discountPassword,
  });

  revalidatePath(`/admin/bookings/${bookingId}`);
  revalidatePath("/admin/bookings");
  redirect(`/admin/bookings/${bookingId}?saved=discount-updated`);
}

export async function addPaymentAction(formData: FormData) {
  const supabase = await createClient();
  await requireStaffPermission(supabase, "payments.create");

  const bookingId = getString(formData, "bookingId");
  const amountRaw = getString(formData, "amount");
  const method = getString(formData, "method").toLowerCase();
  const baseAmount = Math.max(0, getNumber(formData, "baseAmount", 0));
  const tipAmount = Math.max(0, getNumber(formData, "tipAmount", 0));
  const note = getString(formData, "note");
  const discountAmountInput = getNumber(formData, "discountAmount", 0);
  const discountPassword = getString(formData, "discountPassword");
  const amount = Number(String(amountRaw || "").replace(",", "."));

  const result = await addBookingPaymentCore({
    supabase,
    bookingId,
    amount,
    method,
    baseAmount,
    tipAmount,
    note,
    discountAmount: discountAmountInput,
    discountPassword,
    stripeSuccessPath: `/admin/bookings/${bookingId}`,
    stripeCancelPath: `/admin/bookings/${bookingId}`,
  });

  revalidatePath(`/admin/bookings/${bookingId}`);

  if (result.stripeCheckoutUrl) {
    redirect(result.stripeCheckoutUrl);
  }

  revalidatePath("/admin/bookings");
  revalidatePath("/admin/routes");

  redirect(`/admin/bookings/${bookingId}?saved=payment-added`);
}

export async function resendUpdatedContractManualAction(formData: FormData) {
  const supabase = await createClient();
  await requireStaffPermission(supabase, "contracts.send");
  const trustedSupabase = createServiceClient();

  const bookingId = getString(formData, "bookingId");

  if (!bookingId) {
    throw new Error("Booking ID is required.");
  }

  const latestContractResult = await trustedSupabase
    .from("contracts")
    .select(
      "id, status, signer_name, signer_email, provider, template_version, rendered_html"
    )
    .eq("booking_id", bookingId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (latestContractResult.error) {
    if (isMissingTableError(latestContractResult.error)) {
      throw new Error("Contracts table is not available.");
    }

    throw new Error(latestContractResult.error.message);
  }

  const latestContract = latestContractResult.data as any;

  if (!latestContract) {
    throw new Error("No contract found for this booking.");
  }

  const now = new Date().toISOString();

  if (String(latestContract.status || "").toLowerCase() === "sent") {
    const resendResult = await trustedSupabase
      .from("contracts")
      .update({
        sent_at: now,
      })
      .eq("id", latestContract.id);

    if (resendResult.error) {
      throw new Error(resendResult.error.message);
    }
  } else {
    let { error: contractInsertError } = await trustedSupabase.from("contracts").insert({
      booking_id: bookingId,
      status: "sent",
      signer_name: latestContract.signer_name || null,
      signer_email: latestContract.signer_email || null,
      provider: latestContract.provider || "internal_esign",
      sent_at: now,
      viewed_at: null,
      signed_at: null,
      template_version: latestContract.template_version || "v1",
      rendered_html: latestContract.rendered_html || null,
    });

    if (contractInsertError && isContractsAuditColumnError(contractInsertError)) {
      const fallbackResult = await trustedSupabase.from("contracts").insert({
        booking_id: bookingId,
        status: "sent",
        signer_name: latestContract.signer_name || null,
        signer_email: latestContract.signer_email || null,
        provider: latestContract.provider || "internal_esign",
        sent_at: now,
      });

      contractInsertError = fallbackResult.error;
    }

    if (contractInsertError) {
      throw new Error(contractInsertError.message);
    }
  }

  const bookingUpdateResult = await trustedSupabase
    .from("bookings")
    .update({
      contract_status: "sent",
    })
    .eq("id", bookingId);

  if (bookingUpdateResult.error) {
    console.warn("Failed updating booking contract status during manual resend", {
      bookingId,
      error: bookingUpdateResult.error.message,
    });
  }

  revalidatePath(`/admin/bookings/${bookingId}`);
  revalidatePath("/admin/settings");

  redirect(`/admin/bookings/${bookingId}?saved=contract-resend`);
}

export async function updateBookingItemsAction(formData: FormData) {
  const supabase = await createClient();
  await requireStaffPermission(supabase, "bookings.edit");
  const trustedSupabase = createServiceClient();

  const bookingId = getString(formData, "bookingId");
  const editedBy = getString(formData, "editedBy") || "admin_cashier";
  const hasMaterialChanges = ["1", "true", "on"].includes(
    getString(formData, "hasMaterialChanges").toLowerCase()
  );

  if (hasMaterialChanges) {
    await requireStaffPermission(supabase, "contracts.edit");
  }

  if (!bookingId) {
    throw new Error("Booking ID is required.");
  }

  const items = parseBookingItemsForEdit(formData);

  if (items.length === 0) {
    throw new Error("Add at least one item.");
  }

  const modifiers = parseBookingModifiersForEdit(formData);

  const [existingModifierRowsResult, existingItemsResult] = await Promise.all([
    supabase.from("booking_modifiers").select("*").eq("booking_id", bookingId),
    supabase.from("booking_items").select("id, product_id").eq("booking_id", bookingId),
  ]);

  if (existingModifierRowsResult.error) throw new Error(existingModifierRowsResult.error.message);
  if (existingItemsResult.error) throw new Error(existingItemsResult.error.message);

  const existingProductByItem = new Map(
    (existingItemsResult.data || []).map(row => [String(row.id), String(row.product_id)]),
  );
  const legacySelectionKeys = new Set<string>();

  for (const row of existingModifierRowsResult.data || []) {
    const productId = String(existingProductByItem.get(String(row.booking_item_id || "")) || "").trim();
    const groupId = String((row as any).modifier_group_id || "").trim();
    const optionId = String((row as any).modifier_group_option_id || "").trim();

    if (!productId || !groupId || !optionId) {
      continue;
    }

    legacySelectionKeys.add(`${productId}::${groupId}::${optionId}`);
  }

  const modifierInputs: ModifierInventorySelectionInput[] = modifiers
    .map((modifier) => {
      const item = items[modifier.itemIndex];
      if (!item) {
        return null;
      }

      return {
        productId: item.productId,
        productSelectionIndex: modifier.itemIndex,
        modifierGroupId: modifier.groupId,
        modifierGroupName: modifier.groupName,
        modifierOptionId: modifier.optionId,
        modifierOptionName: modifier.optionName,
        quantity: 1,
        priceDelta: modifier.priceDelta,
      };
    })
    .filter(Boolean) as ModifierInventorySelectionInput[];

  const resolvedModifiers = await resolveAuthoritativeModifierInventorySelections({
    supabase,
    items,
    modifiers: modifierInputs,
    preserveLegacySelectionKeys: legacySelectionKeys,
  });

  // Complete text validation before rescheduling, deleting or recreating any rows.
  const customTexts = await validateEditOptionTexts({
    supabase, formData, items, modifiers: resolvedModifiers,
    existingItems: existingItemsResult.data || [],
    existingModifiers: existingModifierRowsResult.data || [],
  });

  const preflightLegacyModifierIdByOptionId = await resolveLegacyModifierIdsForOptions({
    supabase,
    options: resolvedModifiers.map((modifier) => ({
      optionId: modifier.modifierOptionId,
      optionName: modifier.modifierOptionName,
    })),
  });

  const { data: booking, error: bookingError } = await trustedSupabase
    .from("bookings")
    .select(
      "id, event_date, discount_amount, delivery_fee, tax_rate, deposit_amount, internal_notes"
    )
    .eq("id", bookingId)
    .maybeSingle();

  if (bookingError) {
    throw new Error(bookingError.message);
  }

  if (!booking) {
    throw new Error("Booking not found.");
  }

  const originalEventDate = getString(formData, "originalEventDate");
  if (!originalEventDate || originalEventDate !== booking.event_date) throw new Error("Booking date changed. Refresh the page before saving.");
  const eventDate = getString(formData, "eventDate");
  const eventStartTime = normalizeTimeValue(getString(formData, "eventStartTime"));
  const eventEndTime = normalizeTimeValue(getString(formData, "eventEndTime"));
  if (!eventDate || !eventStartTime || !eventEndTime) throw new Error("Date and times are required.");

  const productSubtotal = Number(
    items
      .reduce((sum, item) => sum + item.quantity * item.unitPrice, 0)
      .toFixed(2)
  );

  const modifiersSubtotal = Number(
    resolvedModifiers
      .reduce((sum, modifier) => {
        const item = items[modifier.productSelectionIndex];
        const qty = item?.quantity || 1;
        return sum + modifier.priceDelta * qty;
      }, 0)
      .toFixed(2)
  );

  const subtotal = Number((productSubtotal + modifiersSubtotal).toFixed(2));
  const discountAmountInput = getNumber(
    formData,
    "discountAmount",
    Number((booking as any).discount_amount || 0)
  );
  const discountPassword = getString(formData, "discountPassword");
  const deliveryFeeInput = getNumber(
    formData,
    "deliveryFee",
    Number((booking as any).delivery_fee || 0)
  );
  const taxRateInput = getNumber(
    formData,
    "taxRate",
    Number((booking as any).tax_rate || 0)
  );

  const discountAmount = Number(
    Math.max(0, Math.min(discountAmountInput, subtotal)).toFixed(2)
  );
  const existingDiscountAmount = Number((booking as any).discount_amount || 0);
  const discountChanged =
    existingDiscountAmount.toFixed(2) !== discountAmount.toFixed(2);

  if (discountChanged && discountAmount > 0) {
    const discountAuthorization =
      await verifyBookingDiscountPassword({
        supabase,
        password: discountPassword,
      });

    if (!discountAuthorization.ok) {
      throw new Error(discountAuthorization.message);
    }
  }

  const deliveryFee = Number(Math.max(0, deliveryFeeInput).toFixed(2));
  const taxRate = Number(Math.max(0, taxRateInput).toFixed(4));
  const depositAmount = Number((booking as any).deposit_amount || 0);

  const taxableSubtotal = Number((subtotal - discountAmount).toFixed(2));
  const taxAmount = Number(
    ((taxableSubtotal + deliveryFee) * (taxRate / 100)).toFixed(2)
  );
  const totalAmount = Number((taxableSubtotal + deliveryFee + taxAmount).toFixed(2));
  const balanceDue = Number((totalAmount - depositAmount).toFixed(2));
  const markerModifiers = resolvedModifiers.map((modifier) => ({
    modifier_group_name: modifier.modifierGroupName,
    modifier_group_option_name: modifier.modifierOptionName,
    name: modifier.modifierOptionName,
  }));
  const markerColor = getBookingMarkerColor(
    { internal_notes: (booking as any).internal_notes || null },
    markerModifiers
  );

  if (eventDate !== originalEventDate) {
    await requireStaffPermission(supabase, "contracts.edit");
    const rescheduleResult = await supabase.rpc("admin_reschedule_booking_with_route_stops", {
      p_booking_id: bookingId,
      p_expected_event_date: originalEventDate,
      p_event_date: eventDate,
      p_event_start_time: eventStartTime,
      p_event_end_time: eventEndTime,
    });
    if (rescheduleResult.error) throw new Error(rescheduleResult.error.message);
  }

  const deleteModifiersResult = await supabase
    .from("booking_modifiers")
    .delete()
    .eq("booking_id", bookingId);

  if (deleteModifiersResult.error) {
    throw new Error(deleteModifiersResult.error.message);
  }

  const deleteItemsResult = await supabase
    .from("booking_items")
    .delete()
    .eq("booking_id", bookingId);

  if (deleteItemsResult.error) {
    throw new Error(deleteItemsResult.error.message);
  }

  const bookingItemIdsByIndex = new Map<number, string>();

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const subtotal = Number((item.quantity * item.unitPrice).toFixed(2));

    const bookingItemId = await insertBookingItemWithFallback({
      bookingId,
      productId: item.productId,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      subtotal,
      notes: item.notes,
    });

    bookingItemIdsByIndex.set(index, bookingItemId);
  }

  await insertBookingModifiersWithFallback({
    bookingId,
    preResolvedLegacyModifierIdByOptionId: preflightLegacyModifierIdByOptionId,
    customTexts,
    modifiers: resolvedModifiers
      .map((modifier) => {
        const bookingItemId = bookingItemIdsByIndex.get(modifier.productSelectionIndex);

        if (!bookingItemId) {
          return null;
        }

        return {
          itemIndex: modifier.productSelectionIndex,
          bookingItemId,
          productId: modifier.productId,
          quantity: items[modifier.productSelectionIndex]?.quantity || 1,
          groupId: modifier.modifierGroupId,
          groupName: modifier.modifierGroupName,
          optionId: modifier.modifierOptionId,
          optionName: modifier.modifierOptionName,
          priceDelta: modifier.priceDelta,
          inventoryItemId: modifier.inventoryItemId,
          inventoryQuantity: modifier.inventoryQuantity,
          trackInventory: modifier.trackInventory,
        };
      })
      .filter(Boolean) as Array<{
      itemIndex: number;
      bookingItemId: string;
      productId: string;
      quantity: number;
      groupId: string;
      groupName: string;
      optionId: string;
      optionName: string;
      priceDelta: number;
      inventoryItemId: string | null;
      inventoryQuantity: number;
      trackInventory: boolean;
    }>,
  });

  const setupAddress = getString(formData, "setupAddress");
  const setupCity = getString(formData, "setupCity");
  const setupState = getString(formData, "setupState") || "CA";
  const setupZip = getString(formData, "setupZip");

  let inventoryRebuildWarning = false;
  let operationalReconciliationWarning = false;
  let inventoryRebuildComplete = false;
  let inventoryRebuildWarningsCount = 0;
  const shouldResetApproval = await bookingNeedsApprovalReset({
    supabase,
    bookingId,
  });

  try {
    const inventoryRebuildResult = await rebuildInventoryReservationsForBookingEdit({
      bookingId,
      items: items.map((item) => ({
        productId: item.productId,
        quantity: item.quantity,
      })),
      modifiers: resolvedModifiers.map((modifier) => ({
        itemIndex: modifier.productSelectionIndex,
        optionId: modifier.modifierOptionId,
        optionName: modifier.modifierOptionName,
        inventoryItemId: modifier.inventoryItemId,
        inventoryQuantity: modifier.inventoryQuantity,
        trackInventory: modifier.trackInventory,
        inventoryBehavior: modifier.inventoryBehavior,
      })),
      bookingItemIdsByIndex,
      eventDate,
      eventStartTime,
      eventEndTime,
    });

    inventoryRebuildComplete = inventoryRebuildResult.complete;
    inventoryRebuildWarningsCount = inventoryRebuildResult.warnings;

    if (!inventoryRebuildResult.complete) {
      inventoryRebuildWarning = true;
      operationalReconciliationWarning = true;
      console.warn("Inventory reservation rebuild is incomplete after booking edit", {
        bookingId,
        warnings: inventoryRebuildResult.warnings,
        reason: inventoryRebuildResult.reason || null,
      });
    }
  } catch (error: any) {
    inventoryRebuildWarning = true;
    operationalReconciliationWarning = true;
    console.warn("Inventory reservation rebuild skipped after booking edit", {
      bookingId,
      error: error?.message || "Unknown error",
    });
  }

  const reservationWindows: Record<string, string> = {};
  if (inventoryRebuildComplete) {
    const { data: reservations, error: windowError } = await supabase.from("inventory_reservations").select("reserved_from, reserved_until").eq("booking_id", bookingId).eq("status", "reserved");
    if (windowError || !reservations?.length) {
      operationalReconciliationWarning = true;
    } else {
      const from = reservations.map(r => r.reserved_from).filter(Boolean).sort()[0];
      const until = reservations.map(r => r.reserved_until).filter(Boolean).sort().at(-1);
      if (from && until) {
        reservationWindows.delivery_window_start = from;
        reservationWindows.delivery_window_end = from;
        reservationWindows.pickup_window_start = until;
        reservationWindows.pickup_window_end = until;
      } else {
        operationalReconciliationWarning = true;
      }
    }
  }

  const { error: updateError } = await supabase
    .from("bookings")
    .update({
      ...reservationWindows,
      event_start_time: eventStartTime || null,
      event_end_time: eventEndTime || null,
      setup_address: setupAddress || null,
      setup_city: setupCity || null,
      setup_state: setupState || null,
      setup_zip: setupZip || null,
      subtotal,
      discount_amount: discountAmount,
      delivery_fee: deliveryFee,
      tax_rate: taxRate,
      tax_amount: taxAmount,
      total_amount: totalAmount,
      balance_due: balanceDue,
      marker_color: markerColor,
    })
    .eq("id", bookingId);

  if (updateError) {
    throw new Error(updateError.message);
  }

  if (shouldResetApproval) {
    await resetApprovalForAdminWithFallback({
      supabase,
      bookingId,
      reason: "booking_updated_requires_new_approval",
      snapshot: {
        source: "updateBookingItemsAction",
        event_date: eventDate || null,
        event_start_time: eventStartTime || null,
        event_end_time: eventEndTime || null,
      },
    });
  }

  const { error: routeStopSyncError } = await supabase
    .from("route_stops")
    .update({
      address: setupAddress || null,
      city: setupCity || null,
      state: setupState || null,
      zip: setupZip || null,
      updated_at: new Date().toISOString(),
    })
    .eq("booking_id", bookingId)
    .in("stop_type", ["delivery", "pickup"]);

  if (routeStopSyncError && !isMissingTableError(routeStopSyncError)) {
    throw new Error(routeStopSyncError.message);
  }

  const { error: routeBalanceSyncError } = await supabase
    .from("route_stops")
    .update({
      balance_due: balanceDue,
      updated_at: new Date().toISOString(),
    })
    .eq("booking_id", bookingId)
    .eq("stop_type", "delivery")
    .eq("payment_collected", false);

  if (routeBalanceSyncError && !isMissingTableError(routeBalanceSyncError)) {
    throw new Error(routeBalanceSyncError.message);
  }

  try {
    await syncRouteStopItemsSummaryFromCurrentBooking({
      supabase,
      bookingId,
    });
  } catch (error: any) {
    operationalReconciliationWarning = true;

    console.warn("Route summary reconciliation failed after booking edit", {
      bookingId,
      error: error?.message || "Unknown error",
    });
  }

  if (inventoryRebuildComplete) {
    try {
      const checklistReconcileResult = await reconcileBookingChecklistFromCurrentState({
        supabase,
        bookingId,
      });

      if (
        warnOnChecklistReconciliationConflicts({
          bookingId,
          conflicts: checklistReconcileResult.conflicts,
        })
      ) {
        operationalReconciliationWarning = true;
      }

      await refreshUnsignedHandoverSnapshotForBooking({
        supabase,
        bookingId,
      });
    } catch (error: any) {
      operationalReconciliationWarning = true;

      console.warn("Operational equipment reconciliation failed after booking edit", {
        bookingId,
        error: error?.message || "Unknown error",
      });
    }
  } else {
    console.warn("Skipping checklist/handover reconciliation because inventory rebuild is incomplete", {
      bookingId,
      warnings: inventoryRebuildWarningsCount,
    });
    operationalReconciliationWarning = true;
  }

  const resignQueued = await queueContractResignIfNeeded({
    bookingId,
    hasMaterialChanges,
    editedBy,
  });

  revalidatePath(`/admin/bookings/${bookingId}`);
  revalidatePath(`/admin/bookings/${bookingId}/edit-items`);
  revalidatePath("/admin/bookings");
  revalidatePath("/admin/routes");

  redirect(
    `/admin/bookings/${bookingId}?saved=booking-updated${
      resignQueued ? "&resign=1" : ""
    }${inventoryRebuildWarning ? "&inventory=warning" : ""}${
      operationalReconciliationWarning ? "&operational=warning" : ""
    }`
  );
}

export async function updateBookingScheduleQuickAction(formData: FormData) {
  const supabase = await createClient();
  await requireStaffPermission(supabase, "bookings.edit");

  const bookingId = getString(formData, "bookingId");
  const originalEventDate = getString(formData, "originalEventDate");
  const eventDate = getString(formData, "eventDate");
  const eventStartTime = normalizeTimeValue(getString(formData, "eventStartTime"));
  const eventEndTime = normalizeTimeValue(getString(formData, "eventEndTime"));
  const editedBy = "admin_cashier";

  await requireStaffPermission(supabase, "contracts.edit");

  if (!bookingId) {
    throw new Error("Booking ID is required.");
  }

  if (!eventDate || !eventStartTime || !eventEndTime) {
    throw new Error("Date, start time and end time are required.");
  }

  const shouldResetApproval = await bookingNeedsApprovalReset({
    supabase,
    bookingId,
  });

  const updateResult = await supabase.rpc(
    "admin_reschedule_booking_with_route_stops",
    {
      p_booking_id: bookingId,
      p_expected_event_date: originalEventDate,
      p_event_date: eventDate,
      p_event_start_time: eventStartTime,
      p_event_end_time: eventEndTime,
    },
  );

  if (updateResult.error) {
    throw new Error(updateResult.error.message);
  }

  const { error: routeStopDateSyncError } = await supabase
    .from("route_stops")
    .update({
      stop_date: eventDate,
      updated_at: new Date().toISOString(),
    })
    .eq("booking_id", bookingId)
    .in("stop_type", ["delivery", "pickup"]);

  if (routeStopDateSyncError && !isMissingTableError(routeStopDateSyncError)) {
    throw new Error(routeStopDateSyncError.message);
  }

  if (shouldResetApproval) {
    await resetApprovalForAdminWithFallback({
      supabase,
      bookingId,
      reason: "schedule_updated_requires_new_approval",
      snapshot: {
        source: "updateBookingScheduleQuickAction",
        event_date: eventDate,
        event_start_time: eventStartTime,
        event_end_time: eventEndTime,
      },
    });
  }

  const resignQueued = await queueContractResignIfNeeded({
    bookingId,
    hasMaterialChanges: true,
    editedBy,
  });

  revalidatePath(`/admin/bookings/${bookingId}`);
  revalidatePath("/admin/bookings");
  revalidatePath("/admin/routes");

  redirect(
    `/admin/bookings/${bookingId}?saved=schedule-updated${
      resignQueued ? "&resign=1" : ""
    }`
  );
}

export async function updateBookingCustomerAction(formData: FormData) {
  const supabase = await createClient();
  await requireStaffPermission(supabase, "customers.edit");
  await requireStaffPermission(supabase, "customers.view_contact_data");

  const bookingId = getString(formData, "bookingId");
  const selectedCustomerId = getString(formData, "selectedCustomerId");
  const customerName = getString(formData, "customerName");
  const customerPhone = getString(formData, "customerPhone");
  const customerEmail = getString(formData, "customerEmail");

  if (!bookingId) {
    throw new Error("Booking ID is required.");
  }

  const shouldResetApproval = await bookingNeedsApprovalReset({
    supabase,
    bookingId,
  });

  const bookingResult = await supabase
    .from("bookings")
    .select("id, customer_id, booking_source")
    .eq("id", bookingId)
    .maybeSingle();

  if (bookingResult.error) {
    throw new Error(bookingResult.error.message);
  }

  if (!bookingResult.data) {
    throw new Error("Booking not found.");
  }

  const booking = bookingResult.data as any;
  const bookingSource = String((booking as any).booking_source || "").toLowerCase();

  if (selectedCustomerId) {
    const selectedCustomerResult = await supabase
      .from("customers")
      .select("id, auth_user_id")
      .eq("id", selectedCustomerId)
      .maybeSingle();

    if (selectedCustomerResult.error) {
      throw new Error(selectedCustomerResult.error.message);
    }

    if (!selectedCustomerResult.data) {
      throw new Error("Selected customer was not found.");
    }

    const selectedAuthUserId = String((selectedCustomerResult.data as any).auth_user_id || "").trim();

    if (bookingSource === "customer_self_service" && !selectedAuthUserId) {
      throw new Error("Self-service bookings can only be linked to a customer with a login account.");
    }

    const relinkResult = await supabase
      .from("bookings")
      .update({
        customer_id: selectedCustomerId,
      })
      .eq("id", bookingId);

    if (relinkResult.error) {
      throw new Error(relinkResult.error.message);
    }

    if (shouldResetApproval) {
      await resetApprovalForAdminWithFallback({
        supabase,
        bookingId,
        reason: "customer_relinked_requires_new_approval",
        snapshot: {
          source: "updateBookingCustomerAction",
          selected_customer_id: selectedCustomerId,
        },
      });
    }

    revalidatePath(`/admin/bookings/${bookingId}`);
    revalidatePath("/admin/bookings");

    redirect(`/admin/bookings/${bookingId}?saved=customer-linked`);
  }

  if (!customerName) {
    throw new Error("Customer name is required.");
  }

  let customerId = String(booking.customer_id || "");

  if (!customerId) {
    if (bookingSource === "customer_self_service") {
      throw new Error("Self-service bookings can only be linked to an existing customer login account.");
    }

    const createCustomerResult = await supabase
      .from("customers")
      .insert({
        full_name: customerName,
        phone: customerPhone || null,
        email: customerEmail || null,
      })
      .select("id")
      .single();

    if (createCustomerResult.error) {
      throw new Error(createCustomerResult.error.message);
    }

    customerId = String((createCustomerResult.data as any).id);

    const updateBookingResult = await supabase
      .from("bookings")
      .update({
        customer_id: customerId,
      })
      .eq("id", bookingId);

    if (updateBookingResult.error) {
      throw new Error(updateBookingResult.error.message);
    }

    if (shouldResetApproval) {
      await resetApprovalForAdminWithFallback({
        supabase,
        bookingId,
        reason: "customer_relinked_requires_new_approval",
        snapshot: {
          source: "updateBookingCustomerAction",
          created_customer_id: customerId,
        },
      });
    }
  } else {
    const updateCustomerResult = await supabase
      .from("customers")
      .update({
        full_name: customerName,
        phone: customerPhone || null,
        email: customerEmail || null,
      })
      .eq("id", customerId);

    if (updateCustomerResult.error) {
      throw new Error(updateCustomerResult.error.message);
    }
  }

  revalidatePath(`/admin/bookings/${bookingId}`);
  revalidatePath("/admin/bookings");

  redirect(`/admin/bookings/${bookingId}?saved=customer-updated`);
}

export async function updateBookingPrivateNotesAction(formData: FormData) {
  const supabase = await createClient();
  await requireStaffPermission(supabase, "bookings.view_internal_notes");

  const bookingId = getString(formData, "bookingId");
  const driverNotesRaw = getString(formData, "driverNotes");
  const officeNotesRaw = getString(formData, "officeNotes");

  if (!bookingId) {
    throw new Error("Booking ID is required.");
  }

  const driverNotes = driverNotesRaw || null;
  const officeNotes = officeNotesRaw || null;

  const bookingUpdateResult = await supabase
    .from("bookings")
    .update({
      internal_notes: officeNotes,
      updated_at: new Date().toISOString(),
    })
    .eq("id", bookingId);

  if (bookingUpdateResult.error) {
    throw new Error(bookingUpdateResult.error.message);
  }

  // Keep driver-private notes separate from stop-specific setup/pickup notes.
  const routeStopUpdateResult = await supabase
    .from("route_stops")
    .update({
      driver_notes: driverNotes,
      updated_at: new Date().toISOString(),
    })
    .eq("booking_id", bookingId)
    .in("stop_type", ["delivery", "pickup"]);

  if (
    routeStopUpdateResult.error &&
    !isMissingTableError(routeStopUpdateResult.error)
  ) {
    throw new Error(routeStopUpdateResult.error.message);
  }

  revalidatePath(`/admin/bookings/${bookingId}`);
  revalidatePath(`/admin/bookings/${bookingId}/routes`);
  revalidatePath("/admin/bookings");
  revalidatePath("/admin/routes");

  redirect(`/admin/bookings/${bookingId}?saved=private-notes-updated`);
}

export async function resumeAdminInitialStripeCheckoutAction(formData: FormData) {
  const supabase = await createClient();
  await requireStaffPermission(supabase, "payments.create");
  const bookingId = getString(formData, "bookingId");
  const bookingResult = await supabase.from("bookings").select("id, booking_source, admin_stripe_checkout_pending, status, admin_stripe_expected_amount, admin_stripe_expected_tip, customer_id").eq("id", bookingId).single();
  if (bookingResult.error || !bookingResult.data) throw new Error("Booking not found.");
  if (bookingResult.data.booking_source !== "admin" || bookingResult.data.admin_stripe_checkout_pending !== true || bookingResult.data.status !== "pending_deposit") throw new Error("No pending initial Stripe checkout.");
  const trusted = createServiceClient();
  const attempts = await trusted.from("booking_checkout_attempts").select("id, state, attempt_kind, stripe_checkout_session_id, hold_expires_at, admin_stripe_retry_verified_at, created_at").eq("booking_id", bookingId).order("created_at", { ascending: false });
  if (attempts.error) throw new Error("Unable to verify checkout attempt.");
  const history = attempts.data ?? [];
  if (history.some((a) => a.attempt_kind !== "admin_initial_hold")) throw new Error("Unexpected checkout attempt type.");
  const unverified = history.filter((a) => !a.admin_stripe_retry_verified_at);
  if (unverified.length > 1) throw new Error("Multiple unverified checkout attempts. Reconciliation required.");
  const attempt = unverified[0] ?? history[0] ?? null;
  if (history.some((a) => a.id !== attempt?.id && (!a.admin_stripe_retry_verified_at || !a.stripe_checkout_session_id || !["released", "expired"].includes(a.state)))) throw new Error("Previous checkout requires reconciliation.");
  if (!attempt?.stripe_checkout_session_id) throw new Error("Stripe checkout requires reconciliation. Do not create another payment.");
  const baseAmount = Number(bookingResult.data.admin_stripe_expected_amount);
  const tipAmount = Number(bookingResult.data.admin_stripe_expected_tip);
  const baseCents = Math.round(baseAmount * 100);
  const tipCents = Math.round(tipAmount * 100);
  if (bookingResult.data.admin_stripe_expected_amount == null || bookingResult.data.admin_stripe_expected_tip == null || !Number.isFinite(baseAmount) || !Number.isFinite(tipAmount) || !Number.isSafeInteger(baseCents) || !Number.isSafeInteger(tipCents) || baseCents <= 0 || tipCents < 0 || !Number.isSafeInteger(baseCents + tipCents)) throw new Error("Invalid saved Stripe payment amount.");
  const session = await retrieveStripeCheckoutSession(attempt.stripe_checkout_session_id);
  if (session.id !== attempt.stripe_checkout_session_id || session.metadata?.booking_id !== bookingId || session.metadata?.booking_checkout_attempt_id !== attempt.id || session.metadata?.source !== "admin_new_booking" || session.metadata?.flow !== "admin_initial_checkout_v1") throw new Error("Stripe checkout identity mismatch.");
  if (session.payment_status === "paid") {
    const result = await syncStripeCheckoutSessionPayment({ sessionId: session.id, expectedBookingId: bookingId });
    if (result.success !== true) throw new Error("Payment received. Booking requires reconciliation.");
    revalidatePath(`/admin/bookings/${bookingId}`);
    revalidatePath("/admin/bookings");
    revalidatePath("/admin/routes");
    redirect(`/admin/bookings/${bookingId}?saved=payment-added`);
  }
  if (session.mode !== "payment" || session.currency !== "usd" || session.amount_total !== baseCents + tipCents || session.metadata?.base_amount !== baseAmount.toFixed(2) || session.metadata?.tip_amount !== tipAmount.toFixed(2)) throw new Error("Stripe checkout amount or currency mismatch. Reconciliation required.");
  if (session.status === "open" && session.payment_status === "unpaid" && attempt.state === "stripe_bound" && Date.parse(attempt.hold_expires_at) > Date.now() && Number(session.expires_at) * 1000 > Date.now() && typeof session.url === "string" && session.url.startsWith("https://checkout.stripe.com/")) {
    const existingPayments = await trusted.from("payments").select("id").eq("booking_id", bookingId).limit(1);
    if (existingPayments.error || existingPayments.data?.length !== 0) throw new Error("Existing payment requires reconciliation.");
    const requirements = await trusted.from("booking_inventory_requirements").select("booking_item_id, inventory_item_id, requirement_key, quantity, reserved_from, reserved_until, inventory_behavior, requirement_type").eq("booking_id", bookingId);
    if (requirements.error || !requirements.data?.length) throw new Error("Unable to verify inventory requirements.");
    const reservations = await trusted.from("inventory_reservations").select("id, booking_id, booking_item_id, inventory_item_id, hold_requirement_key, quantity, reserved_from, reserved_until, hold_expires_at, hold_attempt_id, inventory_behavior, requirement_type").eq("hold_attempt_id", attempt.id).eq("status", "reserved");
    if (reservations.error || !reservations.data?.length) throw new Error("Unable to verify inventory reservations.");
    if (reservations.data.some((r) => r.booking_id !== bookingId || r.hold_attempt_id !== attempt.id)) throw new Error("Inventory reservation identity mismatch.");
    const requiredHoldUntil = Number(session.expires_at) * 1000 + 10 * 60 * 1000;
    if (!Number.isFinite(requiredHoldUntil) || !(Date.parse(attempt.hold_expires_at) >= requiredHoldUntil) || reservations.data.some((r) => !(Date.parse(r.hold_expires_at) >= requiredHoldUntil))) throw new Error("Inventory hold expires too early.");
    const matchesRequirement = (r: typeof reservations.data[number], q: typeof requirements.data[number]) => r.booking_item_id === q.booking_item_id && r.inventory_item_id === q.inventory_item_id && r.hold_requirement_key === q.requirement_key && r.inventory_behavior === q.inventory_behavior && r.requirement_type === q.requirement_type && Date.parse(r.reserved_from) <= Date.parse(q.reserved_from) && Date.parse(r.reserved_until) >= Date.parse(q.reserved_until);
    if (reservations.data.some((r) => !Number.isFinite(Number(r.quantity)) || Number(r.quantity) <= 0 || requirements.data.filter((q) => matchesRequirement(r, q)).length !== 1)) throw new Error("Unexpected inventory reservation. Reconciliation required.");
    for (const requirement of requirements.data) {
      const expected = Math.round(Number(requirement.quantity) * 100);
      const actual = reservations.data.filter((r) => matchesRequirement(r, requirement)).reduce((sum, r) => sum + Math.round(Number(r.quantity) * 100), 0);
      if (!Number.isSafeInteger(expected) || expected <= 0 || !Number.isSafeInteger(actual) || actual !== expected) throw new Error("Incomplete inventory hold. Reconciliation required.");
    }
    if (!(Number(session.expires_at) * 1000 > Date.now())) throw new Error("Stripe checkout expired during verification.");
    redirect(session.url);
  }
  if (session.status !== "expired" || session.payment_status !== "unpaid" || !["stripe_bound", "released", "expired"].includes(attempt.state)) throw new Error("Checkout cannot be retried safely.");
  if (session.payment_intent !== null) {
    if (typeof session.payment_intent !== "string") throw new Error("Unexpected Stripe Payment Intent.");
    const intent = await retrieveStripePaymentIntent(session.payment_intent);
    if (intent.currency !== "usd" || intent.amount !== baseCents + tipCents || intent.metadata?.booking_id !== bookingId || intent.metadata?.booking_checkout_attempt_id !== attempt.id || intent.metadata?.source !== "admin_new_booking" || intent.metadata?.flow !== "admin_initial_checkout_v1") throw new Error("Stripe Payment Intent identity mismatch.");
    if (intent.status !== "canceled" || intent.amount_received !== 0) throw new Error("Stripe Payment Intent requires reconciliation.");
  }
  const retryResult = await trusted.rpc("retry_admin_initial_stripe_checkout", {
    p_booking_id: bookingId,
    p_attempt_id: attempt.id,
    p_session_id: session.id,
    p_hold_minutes: Math.max(60, getAdminTemporaryHoldMinutes()),
  });
  if (retryResult.error || retryResult.data?.status !== "ok") throw new Error(`Stripe retry could not acquire inventory: ${retryResult.error?.message || retryResult.data?.status || "unknown_error"}`);
  const retryHold = retryResult.data;
  if (typeof retryHold.attempt_id !== "string" || !retryHold.attempt_id || retryHold.attempt_id === attempt.id || retryHold.reused === true || retryHold.stripe_checkout_session_id || typeof retryHold.hold_expires_at !== "string") throw new Error("Invalid new Stripe checkout hold.");
  const holdExpiresAtMs = Date.parse(retryHold.hold_expires_at);
  const stripeExpiresAt = Math.floor(holdExpiresAtMs / 1000) - 25 * 60;
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(holdExpiresAtMs) || stripeExpiresAt < nowSeconds + 31 * 60 || stripeExpiresAt > nowSeconds + 23 * 60 * 60) throw new Error("Insufficient inventory hold duration for Stripe retry.");
  const retrySession = await createStripeCheckoutSession({
    bookingId,
    amount: (baseCents + tipCents) / 100,
    baseAmount: baseCents / 100,
    tipAmount: tipCents / 100,
    source: "admin_new_booking",
    successPath: `/admin/bookings/${bookingId}`,
    cancelPath: `/admin/bookings/${bookingId}`,
    expiresAt: stripeExpiresAt,
    idempotencyKey: `admin-initial-checkout-v1:${retryHold.attempt_id}`,
    description: `Bounce Party LA booking #${bookingId.slice(0, 8)}`,
    metadata: {
      flow: "admin_initial_checkout_v1",
      booking_checkout_attempt_id: retryHold.attempt_id,
    },
  });
  if (!retrySession.id.startsWith("cs_") || !retrySession.url.startsWith("https://checkout.stripe.com/") || retrySession.id === session.id) throw new Error("Invalid Stripe retry session. Reconciliation required.");
  const bindResult = await trusted.rpc("bind_booking_checkout_attempt_to_stripe_session", {
    p_booking_id: bookingId,
    p_attempt_id: retryHold.attempt_id,
    p_stripe_checkout_session_id: retrySession.id,
    p_stripe_expires_at: new Date(stripeExpiresAt * 1000).toISOString(),
  });
  if (bindResult.error || bindResult.data?.status !== "ok") throw new Error("Stripe retry session requires reconciliation. Do not create another payment.");
  revalidatePath(`/admin/bookings/${bookingId}`);
  revalidatePath("/admin/bookings");
  redirect(retrySession.url);
}
