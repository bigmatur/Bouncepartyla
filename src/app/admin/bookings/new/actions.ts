"use server";

import { createHash, scryptSync, timingSafeEqual } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { createClient as createSupabaseJsClient } from "@supabase/supabase-js";
import nodemailer from "nodemailer";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";

import { createClient as createServerClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { getUnifiedAccess, hasStaffPermission } from "@/lib/auth/access";
import {
  createStripeCheckoutSession,
  getApplicationOrigin,
} from "@/lib/payments/stripe";
import {
  enqueueBookingNotification,
  enqueueStaffBookingNotification,
  processNotificationQueueBestEffort,
} from "@/lib/notifications/engine";
import { validateBookingItemsAvailability } from "@/features/booking/server/validate-booking-items-availability";
import { insertBookingIdempotently } from "@/features/booking/server/booking-persistence";
import { createBookingCompletionSession } from "@/features/booking/server/booking-completion-session";
import { prepareAdminNewBookingSelection } from "@/lib/booking/admin-new-booking-selection";
import { bindMobileOptionTexts, validateStaffOptionTexts } from "@/lib/booking/customer-option-text";
import {
  attachAvailabilityToBookingItems,
  groupModifierSelectionsByProductId,
  normalizeBookingItemRequests,
} from "@/features/booking/server/normalize-booking-request";
import {
  getChecklistInitializationRecoveryProcedure,
  runChecklistInitializationBestEffort,
} from "@/lib/booking/checklist-initializer";
import {
  getBookingFormBoolean as getBooleanString,
  getBookingFormNullableString as getNullableString,
  getBookingFormNumber as getNumber,
  getBookingFormString as getString,
  parseBookingModifierItems,
  parseBookingProductItems,
  type ParsedBookingModifierItem,
  type ParsedBookingProductItem,
} from "@/lib/booking/form-data";
import {
  resolveAuthoritativeModifierInventorySelections,
  type ResolvedModifierInventorySelection,
} from "@/lib/booking/modifier-inventory-resolver";
import {
  getAdminTemporaryHoldMinutes,
} from "@/lib/booking/temporary-hold-config";
import { buildBookingItemsSummaryFromCurrentBooking } from "@/lib/booking/operational-equipment";

type ParsedBookingItem = ParsedBookingProductItem;
type ParsedModifierItem = ParsedBookingModifierItem;

type TemporaryInventoryRequirementRow = {
  booking_id: string;
  booking_item_id: string;
  inventory_item_id: string;
  quantity: number;
  reserved_from: string;
  reserved_until: string;
  requirement_key: string;
  requirement_type: "product" | "modifier";
  product_id: string | null;
  modifier_group_id: string | null;
  modifier_option_id: string | null;
  inventory_behavior: "reusable" | "consumable";
};

type BookingExecutionContext = {
  supabase?: any;
  returnResult?: boolean;
  isMobileApiRequest?: boolean;
  requestOrigin?: string | null;
  trustedPricing?: {
    subtotal: number;
    deliveryFee: number;
    taxRate: number;
    taxAmount: number;
    totalAmount: number;
    depositAmount: number;
    balanceDue: number;
  } | null;
};

const bookingExecutionContext =
  new AsyncLocalStorage<BookingExecutionContext>();

async function createClient() {
  const scopedSupabase =
    bookingExecutionContext.getStore()?.supabase;

  if (scopedSupabase) {
    return scopedSupabase;
  }

  return createServerClient();
}

type BookingActor = "customer" | "cashier";

type BookingStatus =
  | "draft"
  | "quote"
  | "pending_deposit"
  | "booked"
  | "scheduled"
  | "inventory_reserved"
  | "picking"
  | "loaded"
  | "out_for_delivery"
  | "installed"
  | "pickup_scheduled"
  | "picked_up"
  | "returned"
  | "cleaning"
  | "closed"
  | "cancelled"
  | "refunded";

const PARK_VENUE_MARKER_COLOR = "#2f6fa3";

function calculateBookingWindow({
  eventDate,
  eventStartTime,
  eventEndTime,
}: {
  eventDate: string;
  eventStartTime: string;
  eventEndTime: string;
}) {
  return {
    reservedFrom: `${eventDate}T${eventStartTime}:00`,
    reservedUntil: `${eventDate}T${eventEndTime}:00`,
  };
}

function timeToMinutes(value: string) {
  const [hoursRaw, minutesRaw] = String(value || "00:00").split(":");
  const hours = Number(hoursRaw || 0);
  const minutes = Number(minutesRaw || 0);

  return hours * 60 + minutes;
}

function isValidTimeString(value: string) {
  return /^\d{2}:\d{2}$/.test(value);
}

function isValidEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
    String(value || "").trim(),
  );
}

function parseBookingActor(value: string): BookingActor {
  return value === "customer" ? "customer" : "cashier";
}

function normalizeBookingStatus(value: string): BookingStatus {
  const raw = String(value || "").trim().toLowerCase();

  if (raw === "pending") return "pending_deposit";
  if (raw === "confirmed") return "booked";
  if (raw === "paid") return "booked";
  if (raw === "completed") return "closed";
  if (raw === "failed") return "cancelled";

  const allowed: BookingStatus[] = [
    "draft",
    "quote",
    "pending_deposit",
    "booked",
    "scheduled",
    "inventory_reserved",
    "picking",
    "loaded",
    "out_for_delivery",
    "installed",
    "pickup_scheduled",
    "picked_up",
    "returned",
    "cleaning",
    "closed",
    "cancelled",
    "refunded",
  ];

  return allowed.includes(raw as BookingStatus)
    ? (raw as BookingStatus)
    : "inventory_reserved";
}

function normalizeMarkerText(value: string | null | undefined) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeHexColor(value: string | null | undefined) {
  const normalized = String(value || "").trim().toLowerCase();

  return /^#[0-9a-f]{6}$/.test(normalized) ? normalized : null;
}

async function resolveLocationMarkerColor(params: {
  supabase: any;
  modifiers: ParsedModifierItem[];
}) {
  const { supabase, modifiers } = params;

  const optionIds = Array.from(
    new Set(
      modifiers
        .map((modifier) =>
          String(modifier.modifierOptionId || "").trim(),
        )
        .filter(Boolean),
    ),
  );

  if (optionIds.length > 0) {
    const optionsResult = await supabase
      .from("modifier_group_options")
      .select("id, marker_color")
      .in("id", optionIds);

    if (optionsResult.error) {
      if (
        !isMissingColumnError(
          optionsResult.error,
          "modifier_group_options",
          "marker_color",
        )
      ) {
        throw new Error(optionsResult.error.message);
      }
    } else {
      for (const row of optionsResult.data || []) {
        const color = normalizeHexColor((row as any).marker_color);

        if (color) {
          return color;
        }
      }
    }
  }

  for (const modifier of modifiers) {
    const groupText = normalizeMarkerText(
      modifier.modifierGroupName,
    );
    const optionText = normalizeMarkerText(
      modifier.modifierOptionName,
    );
    const combinedText = `${groupText} ${optionText}`.trim();

    const isLocationGroup =
      groupText.includes("location") ||
      groupText.includes("venue") ||
      groupText.includes("setup");

    const isParkVenueOption =
      optionText.includes("park") ||
      optionText.includes("venue") ||
      combinedText.includes("park venue");

    if (isLocationGroup && isParkVenueOption) {
      return PARK_VENUE_MARKER_COLOR;
    }
  }

  return null;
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

function isMissingFunctionError(error: any, functionName?: string) {
  const message = String(error?.message || "").toLowerCase();
  const code = String(error?.code || "").toLowerCase();
  const target = String(functionName || "").toLowerCase();

  if (code === "42883") {
    if (!target) {
      return true;
    }

    return message.includes(target);
  }

  return (
    message.includes("function") &&
    message.includes("does not exist") &&
    (!target || message.includes(target))
  );
}

function isRefreshPaymentTotalsPermissionError(error: any) {
  const message = String(error?.message || "").toLowerCase();
  const code = String(error?.code || "").toLowerCase();

  return (
    code === "42501" &&
    message.includes("permission denied for function") &&
    message.includes("refresh_booking_payment_totals")
  );
}

function isUniqueConflictError(error: any) {
  const message = String(error?.message || "").toLowerCase();
  const code = String(error?.code || "").toLowerCase();

  return (
    code === "23505" ||
    message.includes("duplicate key value")
  );
}

function isMissingColumnError(
  error: any,
  tableName: string,
  columnName: string,
) {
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

function isContractsAuditColumnError(error: any) {
  const message = String(error?.message || "").toLowerCase();

  return (
    isMissingColumnError(
      error,
      "contracts",
      "rendered_html",
    ) ||
    isMissingColumnError(
      error,
      "contracts",
      "template_version",
    ) ||
    isMissingColumnError(
      error,
      "contracts",
      "signature_text",
    ) ||
    isMissingColumnError(
      error,
      "contracts",
      "signature_date",
    ) ||
    isMissingColumnError(
      error,
      "contracts",
      "signer_ip",
    ) ||
    isMissingColumnError(
      error,
      "contracts",
      "signer_user_agent",
    ) ||
    isMissingColumnError(
      error,
      "contracts",
      "signature_metadata",
    ) ||
    (
      message.includes("contracts") &&
      message.includes("schema cache") &&
      message.includes("column")
    )
  );
}

async function insertInventoryReservationsCompat(params: {
  supabase: any;
  payload: Record<string, any> | Array<Record<string, any>>;
}) {
  const { supabase, payload } = params;

  let result = await supabase
    .from("inventory_reservations")
    .insert(payload);

  if (
    result.error &&
    isMissingColumnError(
      result.error,
      "inventory_reservations",
      "inventory_behavior",
    )
  ) {
    const stripInventoryBehavior = (
      row: Record<string, any>,
    ) => {
      const {
        inventory_behavior,
        ...legacyRow
      } = row;

      void inventory_behavior;

      return legacyRow;
    };

    const fallbackPayload =
      Array.isArray(payload)
        ? payload.map(
            stripInventoryBehavior,
          )
        : stripInventoryBehavior(payload);

    result = await supabase
      .from("inventory_reservations")
      .insert(fallbackPayload);
  }

  return result;
}

function isValidPasswordHash(
  stored: string | null | undefined,
  candidate: string,
) {
  if (!stored || !candidate) {
    return false;
  }

  const [salt, savedHash] = String(stored).split(":");

  if (!salt || !savedHash) {
    return false;
  }

  const computedHash = scryptSync(
    candidate,
    salt,
    64,
  ).toString("hex");

  try {
    return timingSafeEqual(
      Buffer.from(savedHash, "hex"),
      Buffer.from(computedHash, "hex"),
    );
  } catch {
    return false;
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

  if (
    error &&
    !isMissingTableError(error) &&
    !isMissingFunctionError(error, "get_discount_security_settings")
  ) {
    throw new Error(error.message);
  }

  return (
    (data as { discount_password_enabled: boolean; discount_password_hash: string | null } | null) || {
      discount_password_enabled: false,
      discount_password_hash: null,
    }
  );
}

async function getContractSettings() {
  // The caller has already verified bookings.create. Configuration tables are
  // intentionally not exposed to every authenticated staff role, so read them
  // through the server-only boundary used by the new-booking bootstrap.
  const supabase = createServiceClient();

  const { data, error } = await supabase
    .from("booking_contract_settings")
    .select(
      "template_html, require_contract_before_payment, require_typed_signature, signature_label",
    )
    .limit(1)
    .maybeSingle();

  if (error && !isMissingTableError(error)) {
    throw new Error(error.message);
  }

  return (
    data || {
      template_html:
        "<h2>Rental Agreement</h2><p>Customer: {{customer_name}}</p><p>Event date: {{event_date}}</p><p>Total: {{total_amount}}</p><p>{{signature_label}}: {{signature_name}}</p><p>Date: {{signature_date}}</p>",
      require_contract_before_payment: true,
      require_typed_signature: true,
      signature_label: "Client signature",
    }
  );
}

async function getReceiptDesignSettings() {
  // Keep receipt configuration private while allowing an authorized booking
  // creator to finish the server-side workflow.
  const supabase = createServiceClient();

  const { data, error } = await supabase
    .from("booking_receipt_design_settings")
    .select(
      "logo_url, brand_name, accent_color, receipt_title, footer_text",
    )
    .limit(1)
    .maybeSingle();

  if (error && !isMissingTableError(error)) {
    throw new Error(error.message);
  }

  return (
    data || {
      logo_url: null,
      brand_name: "Bounce Party LA",
      accent_color: "#23313f",
      receipt_title: "Payment Receipt",
      footer_text: "Thank you for booking with us!",
    }
  );
}

function money(value: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(Number.isFinite(value) ? value : 0);
}

function escapeHtml(value: string) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function sendEmail(params: {
  to: string;
  subject: string;
  html: string;
}) {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 465);
  const secure =
    String(process.env.SMTP_SECURE || "true").toLowerCase() ===
    "true";
  const user = process.env.SMTP_USER;
  const password = process.env.SMTP_PASSWORD;
  const from =
    process.env.BOOKING_FROM_EMAIL ||
    process.env.FROM_EMAIL ||
    user;

  if (
    !host ||
    !user ||
    !password ||
    !from ||
    !params.to
  ) {
    throw new Error(
      "SMTP email sending is not configured",
    );
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: {
      user,
      pass: password,
    },
  });

  await transporter.sendMail({
    from,
    to: params.to,
    subject: params.subject,
    html: params.html,
  });
}

function buildReceiptHtml(params: {
  design: {
    logo_url?: string | null;
    brand_name?: string | null;
    accent_color?: string | null;
    receipt_title?: string | null;
    footer_text?: string | null;
  };
  bookingNumber: string;
  customerName: string;
  customerEmail: string;
  eventDate: string;
  paymentMethod: string;
  paymentReference: string;
  paymentAmount: number;
  tipAmount: number;
  totalPaid: number;
}) {
  const accent =
    params.design.accent_color || "#23313f";

  const logo = params.design.logo_url
    ? `<img src="${escapeHtml(
        params.design.logo_url,
      )}" alt="logo" style="height:44px;width:44px;border-radius:10px;object-fit:cover;" />`
    : "";

  return `
    <div style="font-family:Arial,sans-serif;background:#f8f6f3;padding:24px;color:#221f1b;">
      <div style="max-width:680px;margin:0 auto;background:#fff;border:1px solid #e7ddd0;border-radius:16px;overflow:hidden;">
        <div style="padding:18px 20px;background:${escapeHtml(
          accent,
        )};color:#fff;display:flex;align-items:center;gap:12px;">
          ${logo}
          <div>
            <div style="font-size:18px;font-weight:700;">${escapeHtml(
              params.design.brand_name ||
                "Bounce Party LA",
            )}</div>
            <div style="font-size:12px;opacity:0.85;">${escapeHtml(
              params.design.receipt_title ||
                "Payment Receipt",
            )}</div>
          </div>
        </div>

        <div style="padding:18px 20px;">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:13px;color:#4a433a;">
            <div><strong>Booking:</strong> ${escapeHtml(
              params.bookingNumber,
            )}</div>
            <div><strong>Event date:</strong> ${escapeHtml(
              params.eventDate,
            )}</div>
            <div><strong>Customer:</strong> ${escapeHtml(
              params.customerName,
            )}</div>
            <div><strong>Email:</strong> ${escapeHtml(
              params.customerEmail,
            )}</div>
            <div><strong>Payment method:</strong> ${escapeHtml(
              params.paymentMethod,
            )}</div>
            <div><strong>Reference:</strong> ${escapeHtml(
              params.paymentReference || "-",
            )}</div>
          </div>

          <div style="margin-top:14px;border-top:1px solid #e7ddd0;padding-top:12px;font-size:14px;color:#2b251f;display:grid;gap:6px;">
            <div style="display:flex;justify-content:space-between;"><span>Payment amount</span><strong>${money(
              params.paymentAmount,
            )}</strong></div>
            <div style="display:flex;justify-content:space-between;"><span>Tip</span><strong>${money(
              params.tipAmount,
            )}</strong></div>
            <div style="display:flex;justify-content:space-between;font-size:16px;"><span>Total paid</span><strong>${money(
              params.totalPaid,
            )}</strong></div>
          </div>

          <div style="margin-top:16px;font-size:12px;color:#6a6156;">
            ${escapeHtml(
              params.design.footer_text ||
                "Thank you for booking with us!",
            )}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderContractTemplate({
  template,
  values,
}: {
  template: string;
  values: Record<string, string>;
}) {
  return template.replace(
    /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
    (_, key) => {
      return values[key] ?? "";
    },
  );
}

function isPngDataUrl(value: string) {
  return /^data:image\/png;base64,[a-zA-Z0-9+/=]+$/.test(
    String(value || ""),
  );
}

function toSha256(value: string) {
  return createHash("sha256")
    .update(String(value || ""))
    .digest("hex");
}

async function validateBookingTimePolicy(params: {
  bookingActor: BookingActor;
  eventDate: string;
  eventStartTime: string;
  eventEndTime: string;
}) {
  if (!params.eventDate) {
    throw new Error("Choose event date.");
  }

  if (
    !isValidTimeString(params.eventStartTime) ||
    !isValidTimeString(params.eventEndTime)
  ) {
    throw new Error(
      "Choose valid start and end time.",
    );
  }

  const startMinutes = timeToMinutes(
    params.eventStartTime,
  );
  const endMinutes = timeToMinutes(
    params.eventEndTime,
  );

  if (endMinutes <= startMinutes) {
    throw new Error(
      "End time must be later than start time.",
    );
  }

  if (
    startMinutes % 30 !== 0 ||
    endMinutes % 30 !== 0
  ) {
    throw new Error(
      "Time must be selected in 30-minute increments.",
    );
  }

  if (params.bookingActor !== "customer") {
    return;
  }

  // createBookingActionInternal has already authorized bookings.create. The
  // scheduling configuration stays private from browser roles and is read by
  // this server-side validation boundary.
  const supabase = createServiceClient();

  const {
    data: exception,
    error: exceptionError,
  } = await supabase
    .from("warehouse_working_hour_exceptions")
    .select("is_open, open_time, close_time")
    .eq("exception_date", params.eventDate)
    .maybeSingle();

  if (exceptionError) {
    throw new Error(exceptionError.message);
  }

  let isOpen = true;
  let openTime = "08:00";
  let closeTime = "21:00";

  if (exception) {
    isOpen = exception.is_open !== false;
    openTime = exception.open_time
      ? String(exception.open_time).slice(0, 5)
      : openTime;
    closeTime = exception.close_time
      ? String(exception.close_time).slice(0, 5)
      : closeTime;
  } else {
    const dayOfWeek = new Date(
      `${params.eventDate}T00:00:00`,
    ).getDay();

    const {
      data: workingHour,
      error: workingHourError,
    } = await supabase
      .from("warehouse_working_hours")
      .select("is_open, open_time, close_time")
      .eq("day_of_week", dayOfWeek)
      .maybeSingle();

    if (workingHourError) {
      throw new Error(workingHourError.message);
    }

    if (workingHour) {
      isOpen = workingHour.is_open !== false;
      openTime = workingHour.open_time
        ? String(workingHour.open_time).slice(0, 5)
        : openTime;
      closeTime = workingHour.close_time
        ? String(workingHour.close_time).slice(0, 5)
        : closeTime;
    }
  }

  if (!isOpen) {
    throw new Error(
      "Customer bookings are not available on this date.",
    );
  }

  const openMinutes = timeToMinutes(openTime);
  const closeMinutes = timeToMinutes(closeTime);

  if (
    startMinutes < openMinutes ||
    endMinutes > closeMinutes
  ) {
    throw new Error(
      `Customer bookings are only available from ${openTime} to ${closeTime}.`,
    );
  }
}

function normalizeCustomerNameForMatch(
  value: string,
) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normalizeCustomerEmailForMatch(
  value: string,
) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function normalizeCustomerPhoneForMatch(
  value: string,
) {
  return String(value || "").replace(
    /\D/g,
    "",
  );
}

type DuplicateCustomerCandidate = {
  id: string;
  full_name: string | null;
  phone: string | null;
  email: string | null;
  auth_user_id: string | null;
  created_at: string | null;
};

async function findHighConfidenceDuplicateCustomers(
  params: {
    supabase: any;
    fullName: string;
    customerPhone: string;
    customerEmail: string;
  },
) {
  const normalizedEmail =
    normalizeCustomerEmailForMatch(
      params.customerEmail,
    );
  const normalizedPhone =
    normalizeCustomerPhoneForMatch(
      params.customerPhone,
    );
  const normalizedName =
    normalizeCustomerNameForMatch(
      params.fullName,
    );

  if (
    !normalizedEmail ||
    !normalizedPhone
  ) {
    return [] as DuplicateCustomerCandidate[];
  }

  const { data, error } = await params.supabase
    .from("customers")
    .select(
      "id, full_name, phone, email, auth_user_id, created_at",
    )
    .ilike("email", normalizedEmail)
    .limit(25);

  if (error) {
    throw new Error(error.message);
  }

  const candidates = (
    (data || []) as DuplicateCustomerCandidate[]
  )
    .filter((row) => {
      const rowEmail =
        normalizeCustomerEmailForMatch(
          row.email || "",
        );
      const rowPhone =
        normalizeCustomerPhoneForMatch(
          row.phone || "",
        );
      const rowName =
        normalizeCustomerNameForMatch(
          row.full_name || "",
        );

      if (
        rowEmail !== normalizedEmail ||
        rowPhone !== normalizedPhone
      ) {
        return false;
      }

      if (!normalizedName || !rowName) {
        return true;
      }

      return rowName === normalizedName;
    })
    .sort((a, b) => {
      const aCreated = Date.parse(
        String(a.created_at || ""),
      );
      const bCreated = Date.parse(
        String(b.created_at || ""),
      );

      if (
        Number.isFinite(aCreated) &&
        Number.isFinite(bCreated) &&
        aCreated !== bCreated
      ) {
        return aCreated - bCreated;
      }

      if (
        Number.isFinite(aCreated) &&
        !Number.isFinite(bCreated)
      ) {
        return -1;
      }

      if (
        !Number.isFinite(aCreated) &&
        Number.isFinite(bCreated)
      ) {
        return 1;
      }

      return String(a.id).localeCompare(
        String(b.id),
      );
    });

  return candidates;
}

async function ensureCustomer({
  existingCustomerId,
  customerFirstName,
  customerLastName,
  customerName,
  customerPhone,
  customerEmail,
}: {
  existingCustomerId: string;
  customerFirstName: string;
  customerLastName: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string;
}) {
  // The caller has already verified bookings.create. Customer rows are kept
  // behind the server-only boundary so staff do not need direct table access
  // merely to finish an authorized booking workflow.
  const supabase = createServiceClient();

  const fullName =
    `${customerFirstName} ${customerLastName}`.trim() ||
    customerName;

  if (existingCustomerId) {
    const { data: customer, error } = await supabase
      .from("customers")
      .select(
        "id,full_name,phone,email,auth_user_id,created_at",
      )
      .eq("id", existingCustomerId)
      .maybeSingle();

    if (error) {
      throw new Error(error.message);
    }

    if (!customer?.id) {
      throw new Error(
        "Selected customer was not found.",
      );
    }

    const selectedCustomer =
      customer as DuplicateCustomerCandidate;

    const duplicateCandidatesForSelection =
      await findHighConfidenceDuplicateCustomers(
        {
          supabase,
          fullName:
            String(
              selectedCustomer.full_name ||
                fullName,
            ) || fullName,
          customerPhone:
            customerPhone ||
            String(
              selectedCustomer.phone ||
                "",
            ),
          customerEmail:
            customerEmail ||
            String(
              selectedCustomer.email ||
                "",
            ),
        },
      );

    if (
      duplicateCandidatesForSelection.length >
        1 &&
      duplicateCandidatesForSelection[0]
        ?.id !== existingCustomerId
    ) {
      throw new Error(
        `Selected customer is a duplicate record. Select canonical customer (${duplicateCandidatesForSelection[0].id}).`,
      );
    }

    const updateResult = await supabase
      .from("customers")
      .update({
        full_name: fullName,
        phone: customerPhone,
        email: customerEmail,
      })
      .eq("id", existingCustomerId);

    if (updateResult.error) {
      throw new Error(updateResult.error.message);
    }

    return customer.id as string;
  }

  if (!fullName) {
    throw new Error(
      "Choose existing customer or enter customer name.",
    );
  }

  const duplicateCandidatesBeforeInsert =
    await findHighConfidenceDuplicateCustomers(
      {
        supabase,
        fullName,
        customerPhone,
        customerEmail,
      },
    );

  if (
    duplicateCandidatesBeforeInsert.length >
    0
  ) {
    const preferredCandidate =
      duplicateCandidatesBeforeInsert[0];

    throw new Error(
      `Duplicate customer candidate found (${preferredCandidate.id}). Select an existing customer before creating a booking.`,
    );
  }

  const {
    data: createdCustomer,
    error,
  } = await supabase
    .from("customers")
    .insert({
      full_name: fullName,
      phone: customerPhone,
      email: customerEmail,
    })
    .select("id")
    .single();

  if (error) {
    throw new Error(error.message);
  }

  const duplicateCandidatesAfterInsert =
    await findHighConfidenceDuplicateCustomers(
      {
        supabase,
        fullName,
        customerPhone,
        customerEmail,
      },
    );

  const canonicalCandidateAfterInsert =
    duplicateCandidatesAfterInsert[0];
  const createdCustomerId = String(
    createdCustomer.id || "",
  ).trim();

  if (!createdCustomerId) {
    throw new Error(
      "Customer creation returned empty id.",
    );
  }

  if (
    canonicalCandidateAfterInsert?.id &&
    canonicalCandidateAfterInsert.id !==
      createdCustomerId
  ) {
    throw new Error(
      `Duplicate customer race detected (${canonicalCandidateAfterInsert.id}). Select existing customer before creating a booking.`,
    );
  }

  if (
    duplicateCandidatesAfterInsert.length >
    1
  ) {
    throw new Error(
      `Duplicate customer race detected (${createdCustomerId}). Select existing customer before creating a booking.`,
    );
  }

  return createdCustomer.id as string;
}

async function validateRequiredModifierGroups({
  items,
  modifiers,
}: {
  items: ParsedBookingItem[];
  modifiers: ParsedModifierItem[];
}) {
  const supabase = createServiceClient();

  const productIds = items.map(
    (item) => item.productId,
  );

  if (productIds.length === 0) {
    return;
  }

  const {
    data: requiredGroups,
    error,
  } = await supabase
    .from("product_modifier_groups")
    .select(
      `
      id,
      product_id,
      modifier_group_id,
      required,
      active,
      modifier_groups (
        id,
        name,
        active,
        required_by_default
      )
    `,
    )
    .in("product_id", productIds)
    .neq("active", false);

  if (error) {
    throw new Error(error.message);
  }

  for (const row of requiredGroups || []) {
    const group = Array.isArray(
      (row as any).modifier_groups,
    )
      ? (row as any).modifier_groups[0]
      : (row as any).modifier_groups;

    const isRequired =
      (row as any).required === true ||
      group?.required_by_default === true;

    const isActive =
      (row as any).active !== false &&
      group?.active !== false;

    if (!isRequired || !isActive) {
      continue;
    }

    const selected = modifiers.some(
      (modifier) =>
        modifier.productId ===
          (row as any).product_id &&
        modifier.modifierGroupId ===
          (row as any).modifier_group_id,
    );

    if (!selected) {
      throw new Error(
        `Choose required option: ${
          group?.name || "required option group"
        }.`,
      );
    }
  }
}

async function validateModifierInventory({
  modifiers,
  items,
  availabilityResults,
}: {
  modifiers: ResolvedModifierInventorySelection[];
  items: ParsedBookingItem[];
  availabilityResults: Array<{
    reservedFrom: string;
    reservedUntil: string;
    components: any[];
  }>;
}) {
  const supabase = createServiceClient();

  const reservationWindowByProduct = new Map<
    string,
    {
      reservedFrom: string;
      reservedUntil: string;
    }
  >();

  for (
    let index = 0;
    index < items.length;
    index += 1
  ) {
    const item = items[index];
    const availability =
      availabilityResults[index];

    if (
      !availability?.reservedFrom ||
      !availability?.reservedUntil
    ) {
      continue;
    }

    reservationWindowByProduct.set(
      item.productId,
      {
        reservedFrom: availability.reservedFrom,
        reservedUntil:
          availability.reservedUntil,
      },
    );
  }

  for (const modifier of modifiers) {
    if (
      !modifier.trackInventory ||
      !modifier.inventoryItemId
    ) {
      continue;
    }

    const productQty =
      items.find(
        (item) =>
          item.productId === modifier.productId,
      )?.quantity || 1;

    const selectedModifierQty = Math.max(
      1,
      Number(modifier.quantity || 1),
    );

    const quantityNeeded =
      modifier.inventoryQuantity *
      productQty *
      selectedModifierQty;

    if (quantityNeeded <= 0) {
      continue;
    }

    const window =
      reservationWindowByProduct.get(
        modifier.productId,
      );

    if (!window) {
      throw new Error(
        `Missing reservation window for option "${modifier.modifierOptionName}".`,
      );
    }

    const {
      data: inventoryItem,
      error: itemError,
    } = await supabase
      .from("inventory_items")
      .select(
        `
        id,
        name,
        tracking_type,
        quantity_on_hand,
        quantity_available,
        active
      `,
      )
      .eq("id", modifier.inventoryItemId)
      .maybeSingle();

    if (itemError) {
      throw new Error(itemError.message);
    }

    if (!inventoryItem) {
      throw new Error(
        `Inventory item for option "${modifier.modifierOptionName}" was not found.`,
      );
    }

    if ((inventoryItem as any).active === false) {
      throw new Error(
        `Inventory item "${(inventoryItem as any).name}" is inactive.`,
      );
    }

    const {
      data: overlappingReservations,
      error: reservationsError,
    } = await supabase
      .from("inventory_reservations")
      .select("inventory_unit_id, quantity")
      .eq(
        "inventory_item_id",
        modifier.inventoryItemId,
      )
      .in("status", [
        "reserved",
        "picked",
        "loaded",
        "installed",
      ])
      .lt(
        "reserved_from",
        window.reservedUntil,
      )
      .gt(
        "reserved_until",
        window.reservedFrom,
      );

    if (reservationsError) {
      throw new Error(
        reservationsError.message,
      );
    }

    const trackingType = String(
      (inventoryItem as any).tracking_type ||
        "quantity",
    );

    if (
      trackingType === "quantity" ||
      trackingType === "consumable"
    ) {
      const reservedQuantity = (
        overlappingReservations || []
      ).reduce(
        (sum: number, row: any) =>
          sum + Number(row.quantity || 0),
        0,
      );

      const totalQuantity = Number(
        (inventoryItem as any)
          .quantity_on_hand ??
          (inventoryItem as any)
            .quantity_available ??
          0,
      );

      const availableQuantity = Math.max(
        0,
        totalQuantity - reservedQuantity,
      );

      if (
        availableQuantity < quantityNeeded
      ) {
        throw new Error(
          `Not enough stock for option "${modifier.modifierOptionName}". Need ${quantityNeeded}, available ${availableQuantity} for the selected dates.`,
        );
      }

      continue;
    }

    const reservedUnitIds = new Set(
      (overlappingReservations || [])
        .map(
          (row: any) =>
            row.inventory_unit_id,
        )
        .filter(Boolean)
        .map(String),
    );

    const { data: units, error: unitsError } =
      await supabase
        .from("inventory_units")
        .select("id, status, retired_at")
        .eq(
          "inventory_item_id",
          modifier.inventoryItemId,
        )
        .is("retired_at", null)
        .not(
          "status",
          "in",
          "(retired,lost,damaged,maintenance)",
        );

    if (unitsError) {
      throw new Error(unitsError.message);
    }

    const availableUnits = (units || []).filter(
      (unit: any) =>
        !reservedUnitIds.has(
          String(unit.id),
        ),
    );

    if (
      availableUnits.length < quantityNeeded
    ) {
      throw new Error(
        `Not enough available units for option "${modifier.modifierOptionName}". Need ${quantityNeeded}, available ${availableUnits.length} for the selected dates.`,
      );
    }
  }
}

async function insertBookingItems({
  bookingId,
  items,
}: {
  bookingId: string;
  items: ParsedBookingItem[];
}) {
  const supabase = createServiceClient();

  const rows = items.map((item) => ({
    booking_id: bookingId,
    product_id: item.productId,
    quantity: item.quantity,
    unit_price: item.unitPrice,
    subtotal: Number(
      (
        item.quantity * item.unitPrice
      ).toFixed(2),
    ),
    notes: item.lineNotes,
  }));

  let { data, error } = await supabase
    .from("booking_items")
    .insert(rows)
    .select("id, product_id");

  if (
    error &&
    isMissingColumnError(
      error,
      "booking_items",
      "subtotal",
    )
  ) {
    const fallbackRows = rows.map((row) => {
      const copy = {
        ...row,
      } as Record<string, any>;

      copy.line_total = copy.subtotal;
      delete copy.subtotal;

      return copy;
    });

    const fallbackResult = await supabase
      .from("booking_items")
      .insert(fallbackRows)
      .select("id, product_id");

    data = fallbackResult.data as typeof data;
    error = fallbackResult.error;
  }

  if (
    error &&
    isMissingColumnError(
      error,
      "booking_items",
      "notes",
    )
  ) {
    const fallbackRows = rows.map((row) => {
      const copy = {
        ...row,
      } as Record<string, any>;

      if ("subtotal" in copy) {
        copy.line_total = copy.subtotal;
        delete copy.subtotal;
      }

      delete copy.notes;

      return copy;
    });

    const fallbackResult = await supabase
      .from("booking_items")
      .insert(fallbackRows)
      .select("id, product_id");

    data = fallbackResult.data as typeof data;
    error = fallbackResult.error;
  }

  if (error) {
    throw new Error(error.message);
  }

  return (data || []) as Array<{
    id: string;
    product_id: string;
  }>;
}

function mapBookingItemsBySelectionOrder(params: {
  items: ParsedBookingItem[];
  insertedBookingItems: Array<{ id: string; product_id: string }>;
}) {
  const queueByProductId = new Map<string, Array<{ id: string; product_id: string }>>();

  for (const row of params.insertedBookingItems) {
    const queue = queueByProductId.get(row.product_id) || [];
    queue.push(row);
    queueByProductId.set(row.product_id, queue);
  }

  return params.items.map((item) => {
    const queue = queueByProductId.get(item.productId) || [];
    const bookingItem = queue.shift() || null;
    queueByProductId.set(item.productId, queue);

    return {
      productId: item.productId,
      bookingItemId: bookingItem?.id || null,
    };
  });
}

function buildTemporaryBookingInventoryRequirements(params: {
  bookingId: string;
  items: ParsedBookingItem[];
  modifiers: ResolvedModifierInventorySelection[];
  availabilityResults: Array<{ reservedFrom: string; reservedUntil: string; components: any[] }>;
  insertedBookingItems: Array<{ id: string; product_id: string }>;
}) {
  const bySelectionOrder = mapBookingItemsBySelectionOrder({
    items: params.items,
    insertedBookingItems: params.insertedBookingItems,
  });

  const bookingItemByProductAndIndex = new Map<string, string | null>();

  for (let index = 0; index < bySelectionOrder.length; index += 1) {
    const row = bySelectionOrder[index];
    bookingItemByProductAndIndex.set(
      `${row.productId}:${index}`,
      row.bookingItemId,
    );
  }

  const rows: TemporaryInventoryRequirementRow[] = [];

  for (let index = 0; index < params.items.length; index += 1) {
    const availability = params.availabilityResults[index];
    const bookingItem = bySelectionOrder[index];
    const productItem = params.items[index];

    if (!availability || !bookingItem || !productItem) {
      continue;
    }

    for (let componentIndex = 0; componentIndex < (availability.components || []).length; componentIndex += 1) {
      const component = availability.components[componentIndex];

      if (component?.isRequired === false) {
        continue;
      }

      const inventoryItemId = String(component?.inventoryItemId || "").trim();
      const quantityNeeded = Math.max(0, Number(component?.quantityNeeded || 0));

      if (!inventoryItemId || quantityNeeded <= 0) {
        continue;
      }

      if (!bookingItem.bookingItemId) {
        throw new Error("Booking item mapping failed for product requirement.");
      }

      rows.push({
        booking_id: params.bookingId,
        booking_item_id: bookingItem.bookingItemId,
        inventory_item_id: inventoryItemId,
        quantity: quantityNeeded,
        reserved_from: availability.reservedFrom,
        reserved_until: availability.reservedUntil,
        requirement_key: `p:${index}:c:${componentIndex}:i:${inventoryItemId}`,
        requirement_type: "product",
        product_id: productItem.productId,
        modifier_group_id: null,
        modifier_option_id: null,
        inventory_behavior:
          component?.inventoryBehavior === "consumable"
            ? "consumable"
            : "reusable",
      });
    }
  }

  for (let modifierIndex = 0; modifierIndex < params.modifiers.length; modifierIndex += 1) {
    const modifier = params.modifiers[modifierIndex];

    if (!modifier.trackInventory || !modifier.inventoryItemId) {
      continue;
    }

    const selectedItemIndex =
      Number.isFinite(modifier.productSelectionIndex) && modifier.productSelectionIndex >= 0
        ? modifier.productSelectionIndex
        : params.items.findIndex((item) => item.productId === modifier.productId);

    const selectedItem =
      selectedItemIndex >= 0 ? params.items[selectedItemIndex] : null;

    const productQty = Math.max(1, Number(selectedItem?.quantity || 1));

    const selectedModifierQty = Math.max(1, Number(modifier.quantity || 1));
    const quantityNeeded = Math.max(
      0,
      Number(modifier.inventoryQuantity || 0) * productQty * selectedModifierQty,
    );

    if (quantityNeeded <= 0) {
      continue;
    }

    const availability =
      selectedItemIndex >= 0 ? params.availabilityResults[selectedItemIndex] : null;

    if (!availability?.reservedFrom || !availability?.reservedUntil) {
      throw new Error("Missing reservation window for modifier product.");
    }

    const bookingItemId = bookingItemByProductAndIndex.get(
      `${modifier.productId}:${selectedItemIndex}`,
    ) || null;

    if (!bookingItemId) {
      throw new Error("Booking item mapping failed for modifier requirement.");
    }

    rows.push({
      booking_id: params.bookingId,
      booking_item_id: bookingItemId,
      inventory_item_id: modifier.inventoryItemId,
      quantity: quantityNeeded,
      reserved_from: availability.reservedFrom,
      reserved_until: availability.reservedUntil,
      requirement_key: `m:${selectedItemIndex}:g:${modifier.modifierGroupId}:o:${modifier.modifierOptionId}:n:${modifierIndex}`,
      requirement_type: "modifier",
      product_id: modifier.productId,
      modifier_group_id: modifier.modifierGroupId,
      modifier_option_id: modifier.modifierOptionId,
      inventory_behavior:
        modifier.inventoryBehavior === "consumable"
          ? "consumable"
          : "reusable",
    });
  }

  return rows;
}

async function persistTemporaryBookingInventoryRequirements(params: {
  bookingId: string;
  rows: TemporaryInventoryRequirementRow[];
}) {
  const supabase = createServiceClient();

  const deleteResult = await supabase
    .from("booking_inventory_requirements")
    .delete()
    .eq("booking_id", params.bookingId);

  if (deleteResult.error && !isMissingTableError(deleteResult.error)) {
    throw new Error(deleteResult.error.message);
  }

  const insertResult = await supabase
    .from("booking_inventory_requirements")
    .insert(params.rows);

  if (insertResult.error) {
    if (isMissingTableError(insertResult.error)) {
      throw new Error(
        "Database migration is required for temporary inventory holds (111_admin_temporary_inventory_holds.sql).",
      );
    }

    throw new Error(insertResult.error.message);
  }
}

async function acquireTemporaryInventoryHold(params: {
  bookingId: string;
  trustedAdminStripe?: boolean;
}) {
  const supabase = params.trustedAdminStripe ? createServiceClient() : await createClient();

  const { data, error } = await supabase.rpc(
    "acquire_booking_temporary_inventory_hold",
    {
      p_booking_id: params.bookingId,
      p_attempt_kind: "admin_initial_hold",
      p_hold_minutes: getAdminTemporaryHoldMinutes(),
      p_require_active_completion_session: false,
    },
  );

  if (error) {
    if (
      isMissingFunctionError(
        error,
        "acquire_booking_temporary_inventory_hold",
      )
    ) {
      throw new Error(
        "Database migration is required for temporary inventory holds (111_admin_temporary_inventory_holds.sql).",
      );
    }

    throw new Error(error.message);
  }

  const payload =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as {
          status?: string;
          message?: string;
          missing_requirements?: unknown;
          attempt_id?: string;
          hold_expires_at?: string;
          reused?: boolean;
          stripe_checkout_session_id?: string | null;
        })
      : null;

  if (payload?.status !== "ok") {
    throw new Error(
      `Inventory hold could not be acquired: ${payload?.status || payload?.message || "unknown_error"}`,
    );
  }

  return payload;
}

async function cleanupFailedSendToCustomerBooking(params: {
  bookingId: string;
}) {
  const supabase = createServiceClient();

  const result = await supabase
    .from("bookings")
    .delete()
    .eq("id", params.bookingId);

  if (result.error) {
    throw new Error(
      `Failed to clean up incomplete send-to-customer booking: ${result.error.message}`,
    );
  }
}

async function reserveProductComponentsInventory({
  bookingId,
  items,
  insertedBookingItems,
  availabilityResults,
}: {
  bookingId: string;
  items: ParsedBookingItem[];
  insertedBookingItems: Array<{
    id: string;
    product_id: string;
  }>;
  availabilityResults: Array<{
    reservedFrom: string;
    reservedUntil: string;
    components: any[];
  }>;
}) {
  const supabase = createServiceClient();

  const bookingItemsByProduct = new Map<
    string,
    Array<{
      id: string;
      product_id: string;
    }>
  >();

  for (const row of insertedBookingItems) {
    const queue =
      bookingItemsByProduct.get(
        row.product_id,
      ) || [];

    queue.push(row);

    bookingItemsByProduct.set(
      row.product_id,
      queue,
    );
  }

  for (
    let index = 0;
    index < items.length;
    index += 1
  ) {
    const item = items[index];

    const queue =
      bookingItemsByProduct.get(
        item.productId,
      ) || [];

    const bookingItem = queue.shift();

    bookingItemsByProduct.set(
      item.productId,
      queue,
    );

    const availability =
      availabilityResults[index];

    let insertedReservationsForItem = 0;

    if (!bookingItem || !availability) {
      continue;
    }

    if (
      !availability.reservedFrom ||
      !availability.reservedUntil
    ) {
      throw new Error(
        "Missing reservation window for product components.",
      );
    }

    const requiredReservableComponents = (
      availability.components || []
    ).filter(
      (component: any) =>
        component?.isRequired !== false &&
        String(
          component?.inventoryItemId || "",
        ).trim().length > 0 &&
        Math.max(
          0,
          Number(
            component?.quantityNeeded || 0,
          ),
        ) > 0,
    );

    for (
      const component of
      availability.components || []
    ) {
      if (
        component?.isRequired === false
      ) {
        continue;
      }

      const inventoryItemId = String(
        component?.inventoryItemId || "",
      );

      if (!inventoryItemId) {
        continue;
      }

      const quantityNeeded = Math.max(
        0,
        Number(
          component?.quantityNeeded || 0,
        ),
      );

      if (quantityNeeded <= 0) {
        continue;
      }

      const trackingType = String(
        component?.trackingType ||
          "serialized",
      );

      if (
        trackingType === "quantity" ||
        trackingType === "consumable"
      ) {
        const reservationResult =
          await insertInventoryReservationsCompat({
            supabase,
            payload: {
            booking_id: bookingId,
            booking_item_id:
              bookingItem.id,
            inventory_item_id:
              inventoryItemId,
            inventory_unit_id: null,
            quantity: quantityNeeded,
            status: "reserved",
            inventory_behavior: component?.inventoryBehavior === "consumable" ? "consumable" : "reusable",
            reserved_from:
              availability.reservedFrom,
            reserved_until:
              availability.reservedUntil,
            notes: `Product component: ${
              component?.componentName ||
              "item"
            }`,
            },
          });

        if (reservationResult.error) {
          throw new Error(
            reservationResult.error.message,
          );
        }

        insertedReservationsForItem += 1;

        continue;
      }

      const availableUnitIds =
        Array.isArray(
          component?.availableUnitIds,
        )
          ? component.availableUnitIds.slice(
              0,
              quantityNeeded,
            )
          : [];

      if (
        availableUnitIds.length <
        quantityNeeded
      ) {
        throw new Error(
          `Not enough serialized units for component "${
            component?.componentName ||
            "item"
          }".`,
        );
      }

      const reservationRows =
        availableUnitIds.map(
          (unitId: string) => ({
            booking_id: bookingId,
            booking_item_id:
              bookingItem.id,
            inventory_item_id:
              inventoryItemId,
            inventory_unit_id: unitId,
            quantity: 1,
            status: "reserved",
            inventory_behavior: "reusable",
            reserved_from:
              availability.reservedFrom,
            reserved_until:
              availability.reservedUntil,
            notes: `Product component: ${
              component?.componentName ||
              "item"
            }`,
          }),
        );

      const reservationResult =
        await insertInventoryReservationsCompat({
          supabase,
          payload:
            reservationRows,
        });

      if (reservationResult.error) {
        throw new Error(
          reservationResult.error.message,
        );
      }

      insertedReservationsForItem +=
        reservationRows.length;
    }

    if (
      requiredReservableComponents.length >
        0 &&
      insertedReservationsForItem === 0
    ) {
      throw new Error(
        "Booking could not lock inventory reservations for required components.",
      );
    }
  }
}

async function insertBookingModifiers({
  bookingId,
  modifiers,
  items,
  insertedBookingItems,
  customTexts,
}: {
  bookingId: string;
  modifiers: ResolvedModifierInventorySelection[];
  items: ParsedBookingItem[];
  customTexts: Map<string, Map<string, string>>;
  insertedBookingItems: Array<{
    id: string;
    product_id: string;
  }>;
}) {
  const supabase = createServiceClient();

  if (modifiers.length === 0) {
    return;
  }

  const optionIds = Array.from(
    new Set(
      modifiers.map(
        (item) =>
          item.modifierOptionId,
      ),
    ),
  ).filter(Boolean);

  const optionToLegacyModifierId =
    new Map<string, string>();

  if (optionIds.length > 0) {
    let optionRowsResult: any =
      await supabase
        .from("modifier_group_options")
        .select(
          "id, modifier_id, name, option_name, label",
        )
        .in("id", optionIds);

    if (
      optionRowsResult.error &&
      isMissingColumnError(
        optionRowsResult.error,
        "modifier_group_options",
        "modifier_id",
      )
    ) {
      optionRowsResult = await supabase
        .from("modifier_group_options")
        .select(
          "id, name, option_name, label",
        )
        .in("id", optionIds);
    }

    for (
      const row of
      optionRowsResult.data || []
    ) {
      if (
        (row as any).id &&
        (row as any).modifier_id
      ) {
        optionToLegacyModifierId.set(
          (row as any).id,
          (row as any).modifier_id,
        );
      }
    }
  }

  const bookingItemsByProduct = new Map<
    string,
    Array<{
      id: string;
      product_id: string;
    }>
  >();

  for (const row of insertedBookingItems) {
    const queue =
      bookingItemsByProduct.get(
        row.product_id,
      ) || [];

    queue.push(row);

    bookingItemsByProduct.set(
      row.product_id,
      queue,
    );
  }

  const preparedModifiers =
    modifiers.map((modifier) => {
      const productQty =
        items.find(
          (item) =>
            item.productId ===
            modifier.productId,
        )?.quantity || 1;

      const itemIndex = Math.max(
        0,
        items.findIndex(
          (item) =>
            item.productId ===
            modifier.productId,
        ),
      );

      const queue =
        bookingItemsByProduct.get(
          modifier.productId,
        ) || [];

      const bookingItem =
        queue[0] || null;

      const selectedModifierQty =
        Math.max(
          1,
          Number(
            modifier.quantity || 1,
          ),
        );

      const totalModifierUnits =
        productQty *
        selectedModifierQty;

      return {
        itemIndex,
        bookingItemId:
          bookingItem?.id || "",
        productId:
          modifier.productId,
        quantity:
          totalModifierUnits,
        groupId:
          modifier.modifierGroupId,
        groupName:
          modifier.modifierGroupName,
        optionId:
          modifier.modifierOptionId,
        optionName:
          modifier.modifierOptionName,
        priceDelta:
          modifier.priceDelta,
        inventoryItemId:
          modifier.inventoryItemId,
        inventoryQuantity:
          modifier.inventoryQuantity,
        trackInventory:
          modifier.trackInventory,
      };
    });

  const modifierNote = (item: {
    itemIndex: number;
    groupId: string;
    optionId: string;
    groupName: string;
    optionName: string;
  }) =>
    `[idx:${item.itemIndex}][gid:${item.groupId}][oid:${item.optionId}] ${item.groupName}: ${item.optionName}`;

  async function ensureLegacyModifierId(
    optionId: string,
    optionName: string,
  ) {
    const existing =
      optionToLegacyModifierId.get(
        optionId,
      );

    if (existing) {
      return existing;
    }

    const slugBase =
      `auto-opt-${optionId
        .replace(
          /[^a-zA-Z0-9]+/g,
          "",
        )
        .slice(0, 16)}`;

    const existingBySlugResult =
      await supabase
        .from("modifiers")
        .select("id")
        .eq("slug", slugBase)
        .maybeSingle();

    if (
      !existingBySlugResult.error &&
      (existingBySlugResult.data as any)
        ?.id
    ) {
      const id = String(
        (
          existingBySlugResult.data as any
        ).id,
      );

      optionToLegacyModifierId.set(
        optionId,
        id,
      );

      return id;
    }

    let createResult: any =
      await supabase
        .from("modifiers")
        .insert({
          name:
            optionName || "Option",
          slug: slugBase,
          base_price: 0,
          taxable: true,
          active: true,
          sort_order: 0,
        })
        .select("id")
        .single();

    if (
      createResult.error &&
      isMissingColumnError(
        createResult.error,
        "modifiers",
        "slug",
      )
    ) {
      createResult = await supabase
        .from("modifiers")
        .insert({
          name:
            optionName ||
            "Option",
          base_price: 0,
          taxable: true,
          active: true,
          sort_order: 0,
        })
        .select("id")
        .single();
    }

    if (createResult.error) {
      return "";
    }

    const createdId = String(
      (createResult.data as any)
        ?.id || "",
    );

    if (!createdId) {
      return "";
    }

    optionToLegacyModifierId.set(
      optionId,
      createdId,
    );

    const linkResult = await supabase
      .from("modifier_group_options")
      .update({
        modifier_id: createdId,
      })
      .eq("id", optionId);

    if (
      linkResult.error &&
      !isMissingColumnError(
        linkResult.error,
        "modifier_group_options",
        "modifier_id",
      )
    ) {
      console.warn(
        "Failed to link option to generated legacy modifier",
        {
          optionId,
          createdId,
          error:
            linkResult.error.message,
        },
      );
    }

    return createdId;
  }

  const resolvedLegacyModifierIdByOptionId =
    new Map<string, string>();

  for (
    const item of preparedModifiers
  ) {
    const optionId = String(
      item.optionId || "",
    );

    if (!optionId) {
      continue;
    }

    const ensuredId =
      await ensureLegacyModifierId(
        optionId,
        item.optionName,
      );

    if (ensuredId) {
      resolvedLegacyModifierIdByOptionId.set(
        optionId,
        ensuredId,
      );
    }
  }

  function buildStrictRows() {
    const unresolvedOptionIds =
      preparedModifiers
        .filter(
          (item) =>
            !resolvedLegacyModifierIdByOptionId.get(
              item.optionId,
            ),
        )
        .map((item) => item.optionId);

    if (unresolvedOptionIds.length > 0) {
      throw new Error(
        `Failed to resolve modifier_id for options: ${Array.from(
          new Set(unresolvedOptionIds),
        ).join(", ")}`,
      );
    }

    return preparedModifiers.map(
      (item) => ({
        booking_id: bookingId,
        booking_item_id:
          item.bookingItemId,
        modifier_id:
          resolvedLegacyModifierIdByOptionId.get(
            item.optionId,
          )!,
        modifier_group_id:
          item.groupId,
        modifier_group_option_id:
          item.optionId,
        ...(customTexts.get(item.productId)?.has(item.optionId) ? {
          custom_text: customTexts.get(item.productId)?.get(item.optionId),
        } : {}),
        inventory_item_id:
          item.inventoryItemId,
        inventory_quantity:
          item.inventoryQuantity *
          item.quantity,
        track_inventory:
          item.trackInventory,
        quantity: item.quantity,
        unit_price:
          item.priceDelta,
        price_delta:
          item.priceDelta,
        subtotal: Number(
          (
            item.priceDelta * item.quantity
          ).toFixed(2),
        ),
        taxable: true,
        notes: modifierNote(item),
      }),
    );
  }

  const fkModifierIdConstraint =
    "booking_modifiers_modifier_id_fkey";

  let strictRows = buildStrictRows();

  let { error } = await supabase
    .from("booking_modifiers")
    .insert(strictRows);

  if (
    error &&
    String(
      error?.message || "",
    )
      .toLowerCase()
      .includes(
        fkModifierIdConstraint,
      )
  ) {
    for (
      const item of preparedModifiers
    ) {
      const optionId = String(
        item.optionId || "",
      );

      if (!optionId) {
        continue;
      }

      const ensuredId =
        await ensureLegacyModifierId(
          optionId,
          item.optionName,
        );

      if (ensuredId) {
        resolvedLegacyModifierIdByOptionId.set(
          optionId,
          ensuredId,
        );
      }
    }

    strictRows = buildStrictRows();

    const retryResult =
      await supabase
        .from("booking_modifiers")
        .insert(strictRows);

    error =
      retryResult.error;
  }

  if (error) {
    throw new Error(
      `Failed to save booking options: ${error.message}`,
    );
  }
}

async function reserveModifierInventory({
  bookingId,
  modifiers,
  items,
  reservationWindowsByProduct,
}: {
  bookingId: string;
  modifiers: ResolvedModifierInventorySelection[];
  items: ParsedBookingItem[];
  reservationWindowsByProduct: Map<
    string,
    {
      reservedFrom: string;
      reservedUntil: string;
    }
  >;
}) {
  const supabase = createServiceClient();
  const optionIds = Array.from(
    new Set(modifiers.map((modifier) => modifier.modifierOptionId).filter(Boolean)),
  );
  const inventoryBehaviorByOptionId = new Map<string, "reusable" | "consumable">();

  if (optionIds.length > 0) {
    const { data: optionRows, error: optionRowsError } = await supabase
      .from("modifier_group_options")
      .select("id, inventory_behavior")
      .in("id", optionIds);

    if (optionRowsError && !isMissingColumnError(optionRowsError, "modifier_group_options", "inventory_behavior")) {
      throw new Error(optionRowsError.message);
    }

    for (const row of optionRows || []) {
      inventoryBehaviorByOptionId.set(
        String((row as any).id),
        (row as any).inventory_behavior === "consumable" ? "consumable" : "reusable",
      );
    }
  }

  for (const modifier of modifiers) {
    if (
      !modifier.trackInventory ||
      !modifier.inventoryItemId
    ) {
      continue;
    }

    const productQty =
      items.find(
        (item) =>
          item.productId ===
          modifier.productId,
      )?.quantity || 1;

    const selectedModifierQty =
      Math.max(
        1,
        Number(modifier.quantity || 1),
      );

    const quantityNeeded =
      modifier.inventoryQuantity *
      productQty *
      selectedModifierQty;

    if (quantityNeeded <= 0) {
      continue;
    }

    const window =
      reservationWindowsByProduct.get(
        modifier.productId,
      );

    if (!window) {
      throw new Error(
        "Missing reservation window for modifier product.",
      );
    }

    const {
      data: inventoryItem,
      error: itemError,
    } = await supabase
      .from("inventory_items")
      .select(
        `
        id,
        name,
        tracking_type,
        quantity_on_hand,
        quantity_available,
        active
      `,
      )
      .eq(
        "id",
        modifier.inventoryItemId,
      )
      .maybeSingle();

    if (itemError) {
      throw new Error(
        itemError.message,
      );
    }

    if (!inventoryItem) {
      throw new Error(
        `Inventory item for option "${modifier.modifierOptionName}" was not found.`,
      );
    }

    if (
      (inventoryItem as any)
        .active === false
    ) {
      throw new Error(
        `Inventory item "${(inventoryItem as any).name}" is inactive.`,
      );
    }

    const {
      data: overlappingReservations,
      error: reservationsError,
    } = await supabase
      .from("inventory_reservations")
      .select(
        "inventory_unit_id, quantity",
      )
      .eq(
        "inventory_item_id",
        modifier.inventoryItemId,
      )
      .in("status", [
        "reserved",
        "picked",
        "loaded",
        "installed",
      ])
      .lt(
        "reserved_from",
        window.reservedUntil,
      )
      .gt(
        "reserved_until",
        window.reservedFrom,
      );

    if (reservationsError) {
      throw new Error(
        reservationsError.message,
      );
    }

    const trackingType = String(
      (inventoryItem as any)
        .tracking_type ||
        "quantity",
    );
    const inventoryBehavior =
      inventoryBehaviorByOptionId.get(modifier.modifierOptionId) ||
      (modifier.inventoryBehavior === "consumable" ? "consumable" : "reusable");

    if (
      trackingType ===
        "quantity" ||
      trackingType ===
        "consumable"
    ) {
      const reservedQuantity = (
        overlappingReservations ||
        []
      ).reduce(
        (
          sum: number,
          row: any,
        ) =>
          sum +
          Number(
            row.quantity ||
              0,
          ),
        0,
      );

      const totalQuantity =
        Number(
          (inventoryItem as any)
            .quantity_on_hand ??
            (inventoryItem as any)
              .quantity_available ??
            0,
        );

      const availableQuantity =
        Math.max(
          0,
          totalQuantity -
            reservedQuantity,
        );

      if (
        availableQuantity <
        quantityNeeded
      ) {
        throw new Error(
          `Not enough stock for option "${modifier.modifierOptionName}". Need ${quantityNeeded}, available ${availableQuantity} for the selected dates.`,
        );
      }

      const reservationResult =
        await insertInventoryReservationsCompat({
          supabase,
          payload: {
          booking_id:
            bookingId,
          inventory_item_id:
            modifier.inventoryItemId,
          inventory_unit_id:
            null,
          quantity:
            quantityNeeded,
          status: "reserved",
          inventory_behavior: inventoryBehavior,
          reserved_from:
            window.reservedFrom,
          reserved_until:
            window.reservedUntil,
          notes:
            `Modifier option: ${modifier.modifierOptionName}`,
          },
        });

      if (reservationResult.error) {
        throw new Error(
          reservationResult.error.message,
        );
      }

      const movementResult =
        await supabase
          .from(
            "inventory_movements",
          )
          .insert({
            inventory_item_id:
              modifier.inventoryItemId,
            quantity:
              quantityNeeded,
            movement_type:
              "reservation_hold",
            status:
              "completed",
            reference_type:
              "booking",
            reference_id:
              bookingId,
            notes:
              `Reserved for modifier option: ${modifier.modifierOptionName}`,
          });

      if (
        movementResult.error &&
        !isMissingTableError(
          movementResult.error,
        )
      ) {
        throw new Error(
          movementResult.error
            .message,
        );
      }

      continue;
    }

    const reservedUnitIds =
      new Set(
        (
          overlappingReservations ||
          []
        )
          .map(
            (row: any) =>
              row.inventory_unit_id,
          )
          .filter(Boolean)
          .map(String),
      );

    const {
      data: units,
      error: unitsError,
    } = await supabase
      .from("inventory_units")
      .select(
        "id, status, retired_at",
      )
      .eq(
        "inventory_item_id",
        modifier.inventoryItemId,
      )
      .is("retired_at", null)
      .not(
        "status",
        "in",
        "(retired,lost,damaged,maintenance)",
      );

    if (unitsError) {
      throw new Error(
        unitsError.message,
      );
    }

    const availableUnitIds = (
      units || []
    )
      .filter(
        (unit: any) =>
          !reservedUnitIds.has(
            String(unit.id),
          ),
      )
      .slice(0, quantityNeeded)
      .map((unit: any) =>
        String(unit.id),
      );

    if (
      availableUnitIds.length <
      quantityNeeded
    ) {
      throw new Error(
        `Not enough available units for option "${modifier.modifierOptionName}". Need ${quantityNeeded}, available ${availableUnitIds.length} for the selected dates.`,
      );
    }

    const reservationRows =
      availableUnitIds.map(
        (unitId) => ({
          booking_id: bookingId,
          inventory_item_id:
            modifier.inventoryItemId,
          inventory_unit_id:
            unitId,
          quantity: 1,
          status: "reserved",
          inventory_behavior: "reusable",
          reserved_from:
            window.reservedFrom,
          reserved_until:
            window.reservedUntil,
          notes:
            `Modifier option: ${modifier.modifierOptionName}`,
        }),
      );

    const reservationResult =
      await insertInventoryReservationsCompat({
        supabase,
        payload:
          reservationRows,
      });

    if (reservationResult.error) {
      throw new Error(
        reservationResult.error.message,
      );
    }

    const movementRows =
      availableUnitIds.map(
        (unitId) => ({
          inventory_item_id:
            modifier.inventoryItemId,
          inventory_unit_id:
            unitId,
          quantity: 1,
          movement_type:
            "reservation_hold",
          status:
            "completed",
          reference_type:
            "booking",
          reference_id:
            bookingId,
          notes:
            `Reserved for modifier option: ${modifier.modifierOptionName}`,
        }),
      );

    const movementResult =
      await supabase
        .from(
          "inventory_movements",
        )
        .insert(movementRows);

    if (
      movementResult.error &&
      !isMissingTableError(
        movementResult.error,
      )
    ) {
      throw new Error(
        movementResult.error.message,
      );
    }
  }
}

async function autoCreateRouteStopsForBooking({
  bookingId,
  eventDate,
  eventStartTime,
  eventEndTime,
  setupAddress,
  setupCity,
  setupState,
  setupZip,
  customerName,
  customerPhone,
  balanceDue,
  items,
  supabaseClient,
}: {
  bookingId: string;
  eventDate: string;
  eventStartTime: string;
  eventEndTime: string;
  setupAddress: string;
  setupCity: string;
  setupState: string;
  setupZip: string;
  customerName: string;
  customerPhone: string;
  balanceDue: number;
  items: ParsedBookingItem[];
  supabaseClient?: Awaited<ReturnType<typeof createClient>>;
}) {
  const supabase =
    supabaseClient ?? createServiceClient();

  const existingResult =
    await supabase
      .from("route_stops")
      .select(
        "id, stop_type, status",
      )
      .eq(
        "booking_id",
        bookingId,
      )
      .in("stop_type", [
        "delivery",
        "pickup",
      ]);

  if (existingResult.error) {
    if (
      isMissingTableError(
        existingResult.error,
      )
    ) {
      return;
    }

    throw new Error(
      existingResult.error.message,
    );
  }

  const activeStops = (
    existingResult.data || []
  ).filter((stop: any) => {
    return ![
      "cancelled",
      "failed",
    ].includes(
      String(stop.status || ""),
    );
  });

  const hasDelivery =
    activeStops.some(
      (stop: any) =>
        stop.stop_type ===
        "delivery",
    );

  const hasPickup =
    activeStops.some(
      (stop: any) =>
        stop.stop_type ===
        "pickup",
    );

  const rows: any[] = [];
  const now =
    new Date().toISOString();

  const itemsSummary =
    await buildBookingItemsSummaryFromCurrentBooking({
      supabase,
      bookingId,
      fallbackItems: items.map(
        (item) => ({
          productId:
            item.productId,
          quantity:
            item.quantity,
        }),
      ),
    });

  if (!hasDelivery) {
    rows.push({
      booking_id: bookingId,
      stop_date: eventDate,
      stop_type: "delivery",
      status: "scheduled",

      customer_name:
        customerName || null,
      customer_phone:
        customerPhone || null,

      address:
        setupAddress || null,
      city: setupCity || null,
      state:
        setupState || "CA",
      zip: setupZip || null,

      scheduled_start_time:
        null,
      scheduled_end_time:
        eventStartTime || null,

      driver_name: null,
      truck_name: null,

      items_summary:
        itemsSummary || null,
      surface: null,
      gate_code: null,
      parking_notes: null,
      setup_notes:
        eventStartTime
          ? `Event starts at ${eventStartTime}. Setup should be completed before start time.`
          : null,
      pickup_notes: null,

      balance_due:
        balanceDue,
      sort_order: 100,

      updated_at: now,
    });
  }

  if (!hasPickup) {
    rows.push({
      booking_id: bookingId,
      stop_date: eventDate,
      stop_type: "pickup",
      status: "scheduled",

      customer_name:
        customerName || null,
      customer_phone:
        customerPhone || null,

      address:
        setupAddress || null,
      city: setupCity || null,
      state:
        setupState || "CA",
      zip: setupZip || null,

      scheduled_start_time:
        eventEndTime || null,
      scheduled_end_time:
        null,

      driver_name: null,
      truck_name: null,

      items_summary:
        itemsSummary || null,
      surface: null,
      gate_code: null,
      parking_notes: null,
      setup_notes: null,
      pickup_notes:
        eventEndTime
          ? `Event ends at ${eventEndTime}. Pickup can be scheduled after event end.`
          : null,

      balance_due: 0,
      sort_order: 200,

      updated_at: now,
    });
  }

  if (rows.length === 0) {
    return;
  }

  const insertResult =
    await supabase
      .from("route_stops")
      .insert(rows);

  if (insertResult.error) {
    if (
      isMissingTableError(
        insertResult.error,
      ) ||
      isUniqueConflictError(
        insertResult.error,
      )
    ) {
      return;
    }

    throw new Error(
      insertResult.error.message,
    );
  }
}

async function createBookingActionInternal(
  formData: FormData,
) {
  const sessionSupabase =
    await createClient();

  const executionContext =
    bookingExecutionContext.getStore();

  const access =
    await getUnifiedAccess(
      sessionSupabase,
    );

  if (
    !hasStaffPermission(
      access,
      "bookings.create",
    )
  ) {
    throw new Error(
      "You do not have permission to create bookings.",
    );
  }

  // Authorization must use the caller's session. After that check, the
  // booking graph is persisted as one trusted server-side operation so it is
  // not broken by the caller's table or column grants.
  const supabase = createServiceClient();

  const bookingAttemptId =
    getString(
      formData,
      "bookingAttemptId",
    );

  const existingCustomerId =
    getString(
      formData,
      "existingCustomerId",
    );

  const customerFirstName =
    getString(
      formData,
      "customerFirstName",
    );

  const customerLastName =
    getString(
      formData,
      "customerLastName",
    );

  const customerName =
    `${customerFirstName} ${customerLastName}`.trim() ||
    getString(
      formData,
      "customerName",
    );

  const customerPhone =
    getString(
      formData,
      "customerPhone",
    );

  const customerEmail =
    getString(
      formData,
      "customerEmail",
    );

  const eventDate =
    getString(
      formData,
      "eventDate",
    );

  const eventStartTime =
    getString(
      formData,
      "eventStartTime",
    );

  const eventEndTime =
    getString(
      formData,
      "eventEndTime",
    );

  const bookingActor =
    parseBookingActor(
      getString(
        formData,
        "bookingActor",
      ),
    );

  const setupAddress =
    getString(
      formData,
      "setupAddress",
    );

  const setupCity =
    getString(
      formData,
      "setupCity",
    );

  const setupState =
    getString(
      formData,
      "setupState",
    ) || "CA";

  const setupZip =
    getString(
      formData,
      "setupZip",
    );

  const requestedStatus =
    normalizeBookingStatus(
      getString(
        formData,
        "status",
      ),
    );

  const completionStrategy =
    getString(
      formData,
      "completionStrategy",
    ) ===
    "staff_complete_now"
      ? "staff_complete_now"
      : "staff_send_to_customer";

  const isStaffSendToCustomer =
    completionStrategy ===
    "staff_send_to_customer";

  const deliveryFee =
    executionContext?.trustedPricing?.deliveryFee ??
    getNumber(
      formData,
      "deliveryFee",
      0,
    );

  const taxRate =
    executionContext?.trustedPricing?.taxRate ??
    getNumber(
      formData,
      "taxRate",
      0,
    );

  const depositAmount =
    executionContext?.trustedPricing?.depositAmount ??
    getNumber(
      formData,
      "depositAmount",
      0,
    );

  const notes =
    getNullableString(
      formData,
      "notes",
    );

  const paymentMethod =
    getString(
      formData,
      "paymentMethod",
    );

  const paymentAmount =
    getNumber(
      formData,
      "paymentAmount",
      0,
    );

  const isAdminStripeCheckout =
    !isStaffSendToCustomer &&
    paymentMethod === "stripe" &&
    paymentAmount > 0;

  const status: BookingStatus =
    isStaffSendToCustomer || isAdminStripeCheckout
      ? "pending_deposit"
      : requestedStatus;

  const tipMode =
    getString(
      formData,
      "tipMode",
    ) === "amount"
      ? "amount"
      : "percent";

  const tipPercent =
    getNumber(
      formData,
      "tipPercent",
      0,
    );

  const tipAmount =
    getNumber(
      formData,
      "tipAmount",
      0,
    );

  const paymentReference =
    getNullableString(
      formData,
      "paymentReference",
    );

  const discountAmountInput =
    getNumber(
      formData,
      "discountAmount",
      0,
    );

  const discountPassword =
    getString(
      formData,
      "discountPassword",
    );

  const contractAccepted =
    getBooleanString(
      formData,
      "contractAccepted",
    );

  const contractNoFacePaintAck =
    getString(
      formData,
      "contractNoFacePaintAck",
    ).toLowerCase() === "true";

  const contractAdultSupervisionAck =
    getString(
      formData,
      "contractAdultSupervisionAck",
    ).toLowerCase() === "true";

  const contractSignerName =
    getString(
      formData,
      "contractSignerName",
    );

  const contractManualSignature =
    getString(
      formData,
      "contractManualSignature",
    );

  const contractSignatureDataUrl =
    getString(
      formData,
      "contractSignatureDataUrl",
    );

  const contractRenderedHtmlFromForm =
    getString(
      formData,
      "contractRenderedHtml",
    );

  const items =
    parseBookingProductItems(
      formData,
    );

  const modifiers =
    parseBookingModifierItems(
      formData,
    );

  const authoritativeModifiers =
    await resolveAuthoritativeModifierInventorySelections({
      supabase,
      items,
      modifiers,
    });

  // Validate against authoritative selected options before customer/booking writes.
  const customTexts = await validateStaffOptionTexts({
    supabase, formData, items, modifiers: authoritativeModifiers,
  });

  const locationMarkerColor =
    await resolveLocationMarkerColor({
      supabase,
      modifiers: authoritativeModifiers,
    });

  const discountSettings =
    await getDiscountSecuritySettings();

  const contractSettings =
    await getContractSettings();

  const receiptDesign =
    await getReceiptDesignSettings();

  if (!eventDate) {
    throw new Error(
      "Choose event date.",
    );
  }

  await validateBookingTimePolicy({
    bookingActor,
    eventDate,
    eventStartTime,
    eventEndTime,
  });

  if (items.length === 0) {
    redirect(
      "/admin/bookings/new?error=add_product",
    );
  }

  if (!customerFirstName) {
    throw new Error(
      "Customer first name is required.",
    );
  }

  if (!customerLastName) {
    throw new Error(
      "Customer last name is required.",
    );
  }

  if (!customerPhone) {
    throw new Error(
      "Customer phone is required.",
    );
  }

  if (!customerEmail) {
    throw new Error(
      "Customer email is required.",
    );
  }

  if (
    !isValidEmail(
      customerEmail,
    )
  ) {
    throw new Error(
      "Customer email must be a valid email address.",
    );
  }

  const customerId =
    await ensureCustomer({
      existingCustomerId,
      customerFirstName,
      customerLastName,
      customerName,
      customerPhone,
      customerEmail,
    });

  const customerSupabase = createServiceClient();

  const {
    data: customerRecord,
    error:
      customerRecordError,
  } = await customerSupabase
    .from("customers")
    .select(
      "full_name, email, phone",
    )
    .eq("id", customerId)
    .maybeSingle();

  if (customerRecordError) {
    throw new Error(
      customerRecordError.message,
    );
  }

  const modifierSelectionsByProductId =
    groupModifierSelectionsByProductId(
      authoritativeModifiers.map(
        (modifier) => ({
          productId:
            modifier.productId,
          modifierOptionId:
            modifier.modifierOptionId,
          quantity:
            modifier.quantity,
        }),
      ),
    );

  const normalizedAvailabilityItems =
    normalizeBookingItemRequests(
      items.map((item) => {
        const selection =
          modifierSelectionsByProductId.get(
            item.productId,
          );

        return {
          productId:
            item.productId,
          quantity:
            item.quantity,
          selectedModifierGroupOptionIds:
            selection?.optionIds ||
            [],
          selectedModifierOptionQuantities:
            selection?.quantities ||
            {},
        };
      }),
    );

  const availabilityResults =
    await validateBookingItemsAvailability({
      items:
        normalizedAvailabilityItems,
      eventDate,
      eventStartTime,
      eventEndTime,
      bookingActor,
      supabase,
    });

  await validateRequiredModifierGroups({
    items,
    modifiers: authoritativeModifiers,
  });

  await validateModifierInventory({
    modifiers: authoritativeModifiers,
    items,
    availabilityResults,
  });

  const safeDiscountAmount =
    Number(
      Math.max(
        0,
        Math.min(
          discountAmountInput,
          1_000_000,
        ),
      ).toFixed(2),
    );

  if (
    discountSettings
      .discount_password_enabled ===
      true &&
    safeDiscountAmount > 0
  ) {
    const validPassword =
      isValidPasswordHash(
        discountSettings
          .discount_password_hash,
        discountPassword,
      );

    if (!validPassword) {
      throw new Error(
        "Invalid discount password.",
      );
    }
  }

  if (
    !isStaffSendToCustomer &&
    !executionContext?.isMobileApiRequest &&
    (
      contractSettings
        .require_contract_before_payment !==
        false ||
      contractAccepted
    ) &&
    (!contractNoFacePaintAck ||
      !contractAdultSupervisionAck)
  ) {
    throw new Error(
      "Acknowledge all safety rules and contract terms before payment.",
    );
  }

  if (
    !isStaffSendToCustomer &&
    contractSettings
      .require_contract_before_payment !==
      false &&
    !contractAccepted
  ) {
    throw new Error(
      "Contract must be accepted before payment.",
    );
  }

  if (
    !isStaffSendToCustomer &&
    contractSettings
      .require_contract_before_payment !==
      false &&
    !isPngDataUrl(
      contractSignatureDataUrl,
    )
  ) {
    throw new Error(
      "Draw manual signature before payment.",
    );
  }

  const productSubtotal =
    items.reduce(
      (sum, item) =>
        sum +
        item.quantity *
          item.unitPrice,
      0,
    );

  const modifiersSubtotal =
    authoritativeModifiers.reduce(
      (sum, modifier) => {
        const productQty =
          items.find(
            (item) =>
              item.productId ===
              modifier.productId,
          )?.quantity || 1;

        return (
          sum +
          modifier.priceDelta *
            productQty
        );
      },
      0,
    );

  const subtotal =
    executionContext?.trustedPricing?.subtotal ??
    Number(
      (
        productSubtotal +
        modifiersSubtotal
      ).toFixed(2),
    );

  const discountAmount =
    Number(
      Math.max(
        0,
        Math.min(
          safeDiscountAmount,
          subtotal,
        ),
      ).toFixed(2),
    );

  const taxableSubtotal =
    Number(
      (
        subtotal -
        discountAmount
      ).toFixed(2),
    );

  const taxAmount =
    executionContext?.trustedPricing?.taxAmount ??
    Number(
      (
        (taxableSubtotal +
          deliveryFee) *
        (taxRate / 100)
      ).toFixed(2),
    );

  const totalAmount =
    executionContext?.trustedPricing?.totalAmount ??
    Number(
      (
        taxableSubtotal +
        deliveryFee +
        taxAmount
      ).toFixed(2),
    );

  const balanceDue =
    executionContext?.trustedPricing?.balanceDue ??
    Number(
      (
        totalAmount -
        depositAmount
      ).toFixed(2),
    );

  if (
    !isStaffSendToCustomer &&
    paymentAmount < 0
  ) {
    throw new Error(
      "Payment amount cannot be negative.",
    );
  }

  if (
    !isStaffSendToCustomer &&
    tipAmount < 0
  ) {
    throw new Error(
      "Tip amount cannot be negative.",
    );
  }

  if (
    !isStaffSendToCustomer &&
    paymentAmount >
      totalAmount
  ) {
    throw new Error(
      "Payment amount cannot exceed booking total.",
    );
  }

  if (
    !isStaffSendToCustomer &&
    paymentAmount > 0 &&
    !paymentMethod
  ) {
    throw new Error(
      "Payment method is required when payment amount is set.",
    );
  }

  if (
    !isStaffSendToCustomer &&
    paymentMethod
  ) {
    const allowedMethods = [
      "zelle",
      "venmo",
      "stripe",
      "cash",
      "card",
      "check",
      "bank_transfer",
      "other",
    ];

    if (
      !allowedMethods.includes(
        paymentMethod,
      )
    ) {
      throw new Error(
        "Unsupported payment method.",
      );
    }
  }

  const bookingPayload: Record<
    string,
    any
  > = {
    customer_id: customerId,

    booking_source: "admin",
    ...(isAdminStripeCheckout ? { admin_stripe_checkout_pending: true, admin_stripe_requested_status: requestedStatus, admin_stripe_expected_amount: paymentAmount, admin_stripe_expected_tip: tipAmount } : {}),
    amount_paid: 0,
    payment_status: "unpaid",

    event_date: eventDate,
    event_start_time:
      eventStartTime || null,
    event_end_time:
      eventEndTime || null,

    setup_address:
      setupAddress || null,
    setup_city:
      setupCity || null,
    setup_state:
      setupState || null,
    setup_zip:
      setupZip || null,

    status,

    subtotal,
    discount_amount:
      discountAmount,
    delivery_fee:
      deliveryFee,
    tax_rate: taxRate,
    tax_amount:
      taxAmount,
    total_amount:
      totalAmount,
    deposit_amount:
      depositAmount,

    balance_due:
      isStaffSendToCustomer || isAdminStripeCheckout
        ? totalAmount
        : balanceDue,

    contract_status:
      isStaffSendToCustomer
        ? "not_sent"
        : contractSettings
              .require_contract_before_payment !==
            false
          ? "signed"
          : "not_sent",

    notes,
  };

  if (locationMarkerColor) {
    bookingPayload.marker_color =
      locationMarkerColor;
  }

  const persistedBooking =
    await insertBookingIdempotently({
      supabase,
      payload: bookingPayload,
      bookingAttemptId:
        bookingAttemptId ||
        undefined,
      optionalFallbackColumns: [
        "notes",
        "marker_color",
      ],
      select: "id",
    });

  const bookingId = String(
    persistedBooking.booking.id,
  );

  if (
    persistedBooking.reusedExistingBooking
  ) {
    if (
      executionContext?.returnResult
    ) {
      return {
        bookingId,
        reusedExistingBooking: true,
        completionUrl: null,
        completionEmailStatus:
          "not_configured" as const,
        status,
        totalAmount,
        balanceDue:
          isStaffSendToCustomer
            ? totalAmount
            : balanceDue,
      };
    }

    redirect(
      `/admin/bookings/${bookingId}`,
    );
  }

  if (!isAdminStripeCheckout) try {
    const applicationOrigin = await getApplicationOrigin();
    const adminBookingUrl = `${applicationOrigin}/admin/bookings/${bookingId}`;

    await Promise.all([
      enqueueStaffBookingNotification({
        eventCode: "booking_created",
        bookingId,
        recipientRole: "admin",
        dedupeSuffix: "created",
        payload: {
          action_url: adminBookingUrl,
          booking_source: "admin",
        },
      }),
      enqueueStaffBookingNotification({
        eventCode: "booking_created",
        bookingId,
        recipientRole: "manager",
        dedupeSuffix: "created",
        payload: {
          action_url: adminBookingUrl,
          booking_source: "admin",
        },
      }),
    ]);
  } catch (notificationError) {
    console.error(
      "Booking created staff notification enqueue failed",
      notificationError,
    );
  }

  await processNotificationQueueBestEffort({
    bookingId,
    limit: 20,
  });

  if (
    !isStaffSendToCustomer &&
    contractSettings
      .require_contract_before_payment !==
      false
  ) {
    const requestHeaders =
      await headers();

    const signerIp =
      requestHeaders.get(
        "x-forwarded-for",
      ) ||
      requestHeaders.get(
        "x-real-ip",
      ) ||
      null;

    const signerUserAgent =
      requestHeaders.get(
        "user-agent",
      ) || null;

    const contractTemplate =
      contractSettings
        .template_html ||
      "<h2>Rental Agreement</h2><p>Customer: {{customer_name}}</p><p>Event date: {{event_date}}</p><p>Total: {{total_amount}}</p><p>{{signature_label}}: {{signature_name}}</p><p>Date: {{signature_date}}</p>";

    const signerDate =
      new Date()
        .toISOString()
        .slice(0, 10);

    const serverRenderedContract =
      renderContractTemplate({
        template:
          contractTemplate,
        values: {
          customer_name:
            customerRecord?.full_name ||
            customerName ||
            "Customer",
          customer_email:
            customerEmail ||
            customerRecord?.email ||
            "",
          event_date:
            eventDate || "",
          event_start_time:
            eventStartTime || "",
          event_end_time:
            eventEndTime || "",
          setup_address:
            setupAddress || "",
          setup_city:
            setupCity || "",
          setup_state:
            setupState || "",
          setup_zip:
            setupZip || "",
          subtotal:
            subtotal.toFixed(2),
          discount_amount:
            discountAmount.toFixed(
              2,
            ),
          delivery_fee:
            deliveryFee.toFixed(2),
          tax_amount:
            taxAmount.toFixed(2),
          total_amount:
            totalAmount.toFixed(
              2,
            ),
          deposit_amount:
            depositAmount.toFixed(
              2,
            ),
          balance_due:
            balanceDue.toFixed(2),
          signature_label:
            contractSettings
              .signature_label ||
            "Client signature",
          signature_name:
            contractSignerName ||
            customerName ||
            customerRecord?.full_name ||
            "",
          signature_manual:
            isPngDataUrl(
              contractSignatureDataUrl,
            )
              ? `<img src="${contractSignatureDataUrl}" alt="Manual signature" style="display:block;max-width:280px;height:auto;border-bottom:1px solid #d8cec0;padding-bottom:2px;" />`
              : contractManualSignature ||
                "",
          signature_date:
            signerDate,
        },
      });

    const renderedContract =
      serverRenderedContract;

    const signedAtIso =
      new Date().toISOString();

    const signatureImageDataUrl =
      isPngDataUrl(
        contractSignatureDataUrl,
      )
        ? contractSignatureDataUrl
        : null;

    const documentHashSha256 =
      toSha256(renderedContract);

    const {
      error:
        contractInsertError,
    } = await supabase
      .from("contracts")
      .insert({
        booking_id: bookingId,
        status: "signed",
        signer_name:
          contractSignerName ||
          null,
        signer_email:
          customerEmail || null,
        provider:
          "internal_esign",
        sent_at: signedAtIso,
        viewed_at: signedAtIso,
        signed_at: signedAtIso,
        template_version:
          "v1",
        rendered_html:
          renderedContract,
        signature_text:
          contractSignerName ||
          contractManualSignature ||
          null,
        signature_date:
          signerDate,
        signer_ip: signerIp,
        signer_user_agent:
          signerUserAgent,
        signature_metadata: {
          accepted:
            contractAccepted,
          ...(!executionContext?.isMobileApiRequest
            ? {
                safetyAcknowledgments: {
                  noFacePaintGlitterOrSillyString:
                    contractNoFacePaintAck,
                  adultSupervisionRequired:
                    contractAdultSupervisionAck,
                },
              }
            : {}),
          requireTypedSignature:
            true,
          manualSignature:
            contractManualSignature ||
            null,
          signatureImageDataUrl,
          signatureMethod:
            "drawn_manual",
          consentText:
            "I read and agree with the contract terms",
          consentAcceptedAt:
            signedAtIso,
          intentAction:
            "continue_to_pos",
          documentHashSha256,
          signedDocumentFormat:
            "rendered_html",
          signingProvider:
            "internal_esign",
          signerIp,
          signerUserAgent,
          evidenceVersion: 2,
        },
      });

    if (contractInsertError) {
      if (
        isContractsAuditColumnError(
          contractInsertError,
        )
      ) {
        const {
          error:
            basicContractError,
        } = await supabase
          .from("contracts")
          .insert({
            booking_id:
              bookingId,
            status: "signed",
            signer_name:
              contractSignerName ||
              null,
            signer_email:
              customerEmail ||
              null,
            provider:
              "internal_esign",
            sent_at:
              new Date().toISOString(),
            viewed_at:
              new Date().toISOString(),
            signed_at:
              new Date().toISOString(),
          });

        if (
          basicContractError
        ) {
          throw new Error(
            basicContractError.message,
          );
        }
      } else {
        throw new Error(
          contractInsertError.message,
        );
      }
    }
  }

  const insertedBookingItems =
    await insertBookingItems({
      bookingId,
      items,
    });

  await insertBookingModifiers({
    bookingId,
    modifiers: authoritativeModifiers,
    items,
    insertedBookingItems,
    customTexts,
  });

  const normalizedItemsWithAvailability =
    attachAvailabilityToBookingItems({
      items:
        normalizedAvailabilityItems,
      availabilityResults,
    });

  const reservationWindowsByProduct =
    new Map<
      string,
      {
        reservedFrom: string;
        reservedUntil: string;
      }
    >(
      normalizedItemsWithAvailability.map(
        (item) => [
          item.productId,
          {
            reservedFrom:
              item.reservedFrom!,
            reservedUntil:
              item.reservedUntil!,
          },
        ],
      ),
    );

  let adminStripeHold: Awaited<ReturnType<typeof acquireTemporaryInventoryHold>> | null = null;

  if (isStaffSendToCustomer || isAdminStripeCheckout) {
    try {
      const requirementRows =
        buildTemporaryBookingInventoryRequirements({
          bookingId,
          items,
          modifiers: authoritativeModifiers,
          availabilityResults,
          insertedBookingItems,
        });

      if (requirementRows.length === 0) {
        throw new Error(
          "Booking could not build inventory requirements for send-to-customer.",
        );
      }

      await persistTemporaryBookingInventoryRequirements({
        bookingId,
        rows: requirementRows,
      });

      const temporaryHold = await acquireTemporaryInventoryHold({
        bookingId,
        trustedAdminStripe: isAdminStripeCheckout,
      });
      if (isAdminStripeCheckout) adminStripeHold = temporaryHold;
    } catch (error) {
      const originalMessage =
        error instanceof Error
          ? error.message
          : String(error);

      try {
        await cleanupFailedSendToCustomerBooking({
          bookingId,
        });
      } catch (cleanupError) {
        const cleanupMessage =
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError);

        throw new Error(
          `${originalMessage} Cleanup also failed: ${cleanupMessage}`,
        );
      }

      throw error;
    }
  } else {
    await reserveProductComponentsInventory({
      bookingId,
      items,
      insertedBookingItems,
      availabilityResults,
    });

    await reserveModifierInventory({
      bookingId,
      modifiers: authoritativeModifiers,
      items,
      reservationWindowsByProduct,
    });

    const checklistInitResult =
      await runChecklistInitializationBestEffort({
        supabase,
        bookingId,
        context: {
          completionStrategy: "staff_complete_now",
          status,
          source: executionContext?.isMobileApiRequest
            ? "mobile_admin_new_booking"
            : "admin_new_booking",
        },
      });

    if (!checklistInitResult.ok) {
      console.error(
        "Checklist initialization failed but booking flow will continue",
        {
          bookingId,
          checklistStatus:
            checklistInitResult.reason,
          checklistDetails:
            checklistInitResult.details,
          recoveryProcedure:
            getChecklistInitializationRecoveryProcedure({
              bookingId,
            }),
        },
      );
    }
  }

  let staffCompletionUrl = "";

  let staffCompletionEmailStatus:
    | "sent"
    | "not_configured"
    | "failed" =
    "not_configured";

  if (isStaffSendToCustomer) {
    const { data: authData } =
      await sessionSupabase.auth.getUser();

    try {
      const completionSession =
        await createBookingCompletionSession(
          {
            supabase,
            bookingId,
            customerEmail,
            createdByAuthUserId:
              authData.user?.id ||
              null,
          },
        );

      const requestHeaders =
        await headers();

      const origin =
        requestHeaders.get(
          "origin",
        ) ||
        executionContext
          ?.requestOrigin ||
        process.env
          .NEXT_PUBLIC_SITE_URL ||
        "http://localhost:3001";

      const completionUrl =
        new URL(
          `/booking/complete/${encodeURIComponent(
            completionSession.token,
          )}`,
          origin,
        ).toString();

      staffCompletionUrl =
        completionUrl;

      const bookingNumberLabel =
        `#${String(
          bookingId,
        ).slice(0, 8)}`;

      const expirationLabel =
        new Date(
          completionSession.expiresAt,
        ).toLocaleString(
          "en-US",
          {
            dateStyle:
              "medium",
            timeStyle:
              "short",
            timeZone:
              "America/Los_Angeles",
          },
        );

      void bookingNumberLabel;

      if (customerEmail) {
        try {
          await enqueueBookingNotification({
            eventCode:
              "contract_ready",
            bookingId,
            dedupeSuffix:
              `completion:${completionSession.token}`,
            payload: {
              action_url:
                completionUrl,
              expires_at:
                `${expirationLabel} Pacific Time`,
            },
          });

          const delivery =
            await processNotificationQueueBestEffort(
              {
                bookingId,
                limit: 20,
              },
            );

          staffCompletionEmailStatus =
            delivery.sent > 0
              ? "sent"
              : delivery.failed >
                  0
                ? "failed"
                : "not_configured";
        } catch (
          notificationError
        ) {
          staffCompletionEmailStatus =
            "failed";

          console.error(
            "Booking completion notification failed",
            notificationError,
          );
        }
      }
    } catch (completionSessionError) {
      staffCompletionEmailStatus =
        "failed";

      console.error(
        "Booking completion session creation failed",
        {
          bookingId,
          error:
            completionSessionError instanceof
            Error
              ? completionSessionError.message
              : String(
                  completionSessionError,
                ),
        },
      );
    }
  }

  if (
    !isStaffSendToCustomer && !isAdminStripeCheckout
  ) {
    await autoCreateRouteStopsForBooking({
      bookingId,
      eventDate,
      eventStartTime,
      eventEndTime,
      setupAddress,
      setupCity,
      setupState,
      setupZip,
      customerName:
        customerRecord?.full_name ||
        customerName ||
        "",
      customerPhone:
        customerRecord?.phone ||
        customerPhone ||
        "",
      balanceDue,
      items,
      supabaseClient: supabase,
    });
  }

  if (
    !isStaffSendToCustomer &&
    status === "booked"
  ) {
    try {
      await enqueueBookingNotification({
        eventCode:
          "booking_confirmed",
        bookingId,
        dedupeSuffix:
          "admin-created",
      });
    } catch (
      notificationError
    ) {
      console.error(
        "Booking confirmed notification enqueue failed",
        notificationError,
      );
    }

    await processNotificationQueueBestEffort({
      bookingId,
      limit: 20,
    });
  }

  if (
    !isStaffSendToCustomer &&
    paymentAmount > 0 &&
    paymentMethod
  ) {
    const paymentTotal =
      Number(
        (
          paymentAmount +
          tipAmount
        ).toFixed(2),
      );

    if (
      paymentMethod ===
      "stripe"
    ) {
      const targetEmail =
        customerRecord?.email ||
        customerEmail ||
        "";

      if (!adminStripeHold?.attempt_id || !adminStripeHold.hold_expires_at || adminStripeHold.reused === true || adminStripeHold.stripe_checkout_session_id) {
        throw new Error("Admin Stripe checkout requires a valid unbound inventory hold.");
      }

      const holdExpiresAtMs = Date.parse(adminStripeHold.hold_expires_at);
      const stripeExpiresAt = Math.floor(holdExpiresAtMs / 1000) - 25 * 60;
      if (!Number.isFinite(holdExpiresAtMs) || stripeExpiresAt < Math.floor(Date.now() / 1000) + 31 * 60 || stripeExpiresAt > Math.floor(Date.now() / 1000) + 23 * 60 * 60) {
        throw new Error("Insufficient inventory hold duration for Admin Stripe checkout.");
      }

      const session =
        await createStripeCheckoutSession(
          {
            bookingId,
            amount:
              paymentTotal,
            baseAmount:
              paymentAmount,
            tipAmount,
            customerEmail:
              targetEmail ||
              null,
            source:
              "admin_new_booking",
            expiresAt: stripeExpiresAt,
            idempotencyKey: `admin-initial-checkout-v1:${adminStripeHold.attempt_id}`,
            metadata: {
              flow: "admin_initial_checkout_v1",
              booking_checkout_attempt_id: adminStripeHold.attempt_id,
            },
            successPath:
              `/admin/bookings/${bookingId}`,
            cancelPath:
              `/admin/bookings/${bookingId}`,
            description:
              `Bounce Party LA booking #${String(
                bookingId,
              ).slice(
                0,
                8,
              )}`,
          },
        );

      const bindResult = await createServiceClient().rpc("bind_booking_checkout_attempt_to_stripe_session", {
        p_booking_id: bookingId,
        p_attempt_id: adminStripeHold.attempt_id,
        p_stripe_checkout_session_id: session.id,
        p_stripe_expires_at: new Date(stripeExpiresAt * 1000).toISOString(),
      });

      if (bindResult.error || bindResult.data?.status !== "ok") {
        throw new Error(`Admin Stripe checkout binding failed: ${bindResult.error?.message || bindResult.data?.status || "unknown_error"}`);
      }

      revalidatePath(
        "/admin/bookings",
      );

      revalidatePath(
        `/admin/bookings/${bookingId}`,
      );

      if (
        executionContext?.returnResult
      ) {
        return {
          bookingId,
          reusedExistingBooking: false,
          completionUrl: null,
          completionEmailStatus:
            "not_configured" as const,
          status,
          totalAmount,
          balanceDue: totalAmount,
          stripeCheckoutUrl:
            session.url,
        };
      }

      redirect(
        session.url,
      );
    }

    const paymentInsertPayload = {
      booking_id: bookingId,
      amount:
        paymentTotal,
      method:
        paymentMethod,
      status: "paid",
      external_reference:
        paymentReference,
      note:
        `Initial payment captured at booking creation. Base: ${paymentAmount.toFixed(
          2,
        )}, Tip: ${tipAmount.toFixed(
          2,
        )}, Tip%: ${tipPercent.toFixed(
          2,
        )}, TipMode: ${tipMode}`,
      paid_at:
        new Date().toISOString(),
    };

    let paymentInsertResult = await supabase
      .from("payments")
      .insert(paymentInsertPayload);

    if (
      paymentInsertResult.error &&
      isRefreshPaymentTotalsPermissionError(paymentInsertResult.error)
    ) {
      try {
        const serviceSupabase = createServiceClient();

        paymentInsertResult = await serviceSupabase
          .from("payments")
          .insert(paymentInsertPayload);
      } catch {
        // Keep the original database error from the staff-scoped insert.
      }
    }

    if (paymentInsertResult.error) {
      throw new Error(
        paymentInsertResult.error.message,
      );
    }

    await processNotificationQueueBestEffort({
      bookingId,
      limit: 20,
    });
  }

  revalidatePath(
    "/admin/bookings",
  );

  revalidatePath(
    "/admin/calendar",
  );

  revalidatePath(
    "/admin/inventory",
  );

  revalidatePath(
    "/admin/bookings/new",
  );

  revalidatePath(
    "/admin/routes",
  );

  revalidatePath(
    "/admin/routes/driver",
  );

  revalidatePath(
    "/admin/routes/driver/checklists",
  );

  revalidatePath(
    `/admin/bookings/${bookingId}`,
  );

  revalidatePath(
    `/admin/bookings/${bookingId}/routes`,
  );

  if (
    executionContext?.returnResult
  ) {
    return {
      bookingId,
      reusedExistingBooking: false,
      completionUrl:
        staffCompletionUrl || null,
      completionEmailStatus:
        staffCompletionEmailStatus,
      status,
      totalAmount,
      balanceDue:
        isStaffSendToCustomer
          ? totalAmount
          : balanceDue,
    };
  }

  if (
    isStaffSendToCustomer &&
    staffCompletionUrl
  ) {
    const query =
      new URLSearchParams({
        completionUrl:
          staffCompletionUrl,
        completionEmail:
          staffCompletionEmailStatus,
      });

    redirect(
      `/admin/bookings/${bookingId}?${query.toString()}`,
    );
  }

  redirect(
    `/admin/bookings/${bookingId}`,
  );
}

export async function createBookingAction(
  formData: FormData,
): Promise<void> {
  await createBookingActionInternal(
    formData,
  );
}

export async function createMobileBookingAction(
  tokenInput: string,
  bodyInput: Record<string, unknown>,
  requestOriginInput?: string | null,
) {
  const token = String(tokenInput || "").trim();

  if (!token) {
    throw new Error("Unauthorized");
  }

  const url = String(
    process.env.NEXT_PUBLIC_SUPABASE_URL || "",
  ).trim();

  const anonKey = String(
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "",
  ).trim();

  if (!url || !anonKey) {
    throw new Error(
      "Server Supabase configuration is missing.",
    );
  }

  const supabase = createSupabaseJsClient(
    url,
    anonKey,
    {
      global: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    },
  );

  const userResult =
    await supabase.auth.getUser(token);

  if (
    userResult.error ||
    !userResult.data.user
  ) {
    throw new Error(
      "Invalid or expired session.",
    );
  }

  const access =
    await getUnifiedAccess(supabase);

  if (
    !hasStaffPermission(
      access,
      "bookings.create",
    )
  ) {
    throw new Error(
      "You do not have permission to create bookings.",
    );
  }

  const body =
    bodyInput &&
    typeof bodyInput === "object"
      ? bodyInput
      : {};

  const eventDate =
    String(body.eventDate || "").trim();

  const eventStartTime =
    String(body.eventStartTime || "").trim();

  const eventEndTime =
    String(body.eventEndTime || "").trim();

  const setupAddress =
    String(body.setupAddress || "").trim();

  const setupCity =
    String(body.setupCity || "").trim();

  const setupState =
    String(body.setupState || "CA").trim() || "CA";

  const setupZip =
    String(body.setupZip || "").trim();

  const bookingAttemptId =
    String(body.bookingAttemptId || "").trim();

  const completionStrategy =
    body.completionStrategy ===
    "staff_complete_now"
      ? "staff_complete_now"
      : "staff_send_to_customer";

  const contractInput =
    body.contract &&
    typeof body.contract === "object"
      ? (body.contract as Record<string, unknown>)
      : {};

  const paymentInput =
    body.payment &&
    typeof body.payment === "object"
      ? (body.payment as Record<string, unknown>)
      : {};

  const paymentMethod =
    String(paymentInput.method || "").trim();
  const paymentAmount =
    Number(paymentInput.amount || 0);
  const paymentReference =
    String(paymentInput.reference || "").trim();
  const tipMode =
    paymentInput.tipMode === "amount"
      ? "amount"
      : "percent";
  const tipPercent =
    Number(paymentInput.tipPercent || 0);
  const tipAmount =
    Number(paymentInput.tipAmount || 0);
  const discountAmountInput =
    Number(paymentInput.discountAmount || 0);
  const discountPassword =
    String(paymentInput.discountPassword || "");

  const contractAccepted =
    contractInput.accepted === true;
  const contractSignerName =
    String(contractInput.signerName || "").trim();
  const contractManualSignature =
    String(contractInput.manualSignature || "").trim();
  const contractSignatureDataUrl =
    String(contractInput.signatureDataUrl || "").trim();

  if (!bookingAttemptId) {
    throw new Error(
      "Booking attempt ID is required.",
    );
  }

  if (!eventDate) {
    throw new Error(
      "Choose event date.",
    );
  }

  if (
    !isValidTimeString(eventStartTime) ||
    !isValidTimeString(eventEndTime)
  ) {
    throw new Error(
      "Choose valid start and end time.",
    );
  }

  const mobileProducts = Array.isArray(body.products)
    ? (body.products as Array<Record<string, unknown>>)
    : [];
  const mobileModifiers = Array.isArray(body.modifiers)
    ? (body.modifiers as Array<Record<string, unknown>>)
    : [];

  const productSelectionCountById = new Map<string, number>();
  for (const row of mobileProducts) {
    const productId = String(row?.productId || "").trim();
    if (!productId) continue;

    productSelectionCountById.set(
      productId,
      Number(productSelectionCountById.get(productId) || 0) + 1,
    );
  }

  const hasDuplicateProductSelections = Array.from(productSelectionCountById.values()).some(
    (count) => count > 1,
  );

  if (hasDuplicateProductSelections && mobileModifiers.length > 0) {
    throw new Error(
      "Mobile duplicate product selections with modifiers are blocked until explicit productSelectionIndex is supported.",
    );
  }

  const prepared =
    await prepareAdminNewBookingSelection({
      supabase,
      setupAddress,
      setupCity,
      setupState,
      setupZip,
      discountAmount: discountAmountInput,
      products: mobileProducts as any,
      modifiers: mobileModifiers.map(row => ({
        productId: row?.productId,
        groupId: row?.groupId,
        optionId: row?.optionId,
        quantity: row?.quantity,
      })) as any,
    });

  if (prepared.pricing.ok !== true) {
    throw new Error(
      prepared.pricing.deliveryError ||
        prepared.pricing.taxError ||
        "Booking pricing is not ready.",
    );
  }

  const mobileOptionTexts = bindMobileOptionTexts(mobileModifiers, prepared.trustedModifiers);

  const safeMobileDiscountAmount =
    prepared.pricing.discountAmount;

  const trustedTaxableSubtotal =
    prepared.pricing.taxableAmount;

  const trustedTaxAmount =
    prepared.pricing.taxAmount;

  const trustedTotalAmount =
    prepared.pricing.totalAmount;

  const trustedBalanceDue =
    prepared.pricing.balanceDue;

  const existingCustomerId =
    String(body.existingCustomerId || "").trim();

  let customerFirstName = "";
  let customerLastName = "";
  let customerPhone = "";
  let customerEmail = "";
  let customerName = "";

  if (existingCustomerId) {
    const {
      data: customer,
      error: customerError,
    } = await supabase
      .from("customers")
      .select("id, full_name, phone, email")
      .eq("id", existingCustomerId)
      .maybeSingle();

    if (customerError) {
      throw new Error(customerError.message);
    }

    if (!customer?.id) {
      throw new Error(
        "Selected customer was not found.",
      );
    }

    customerName =
      String(customer.full_name || "").trim();

    const nameParts =
      customerName
        .split(/\s+/)
        .filter(Boolean);

    customerFirstName =
      nameParts.shift() || "";

    customerLastName =
      nameParts.join(" ");

    customerPhone =
      String(customer.phone || "").trim();

    customerEmail =
      String(customer.email || "").trim();

    if (
      !customerFirstName ||
      !customerLastName
    ) {
      throw new Error(
        "Selected customer must have both first and last name before creating a booking.",
      );
    }
  } else {
    const newCustomer =
      body.newCustomer &&
      typeof body.newCustomer === "object"
        ? (body.newCustomer as Record<string, unknown>)
        : {};

    customerFirstName =
      String(newCustomer.firstName || "").trim();

    customerLastName =
      String(newCustomer.lastName || "").trim();

    customerPhone =
      String(newCustomer.phone || "").trim();

    customerEmail =
      String(newCustomer.email || "").trim();

    customerName =
      `${customerFirstName} ${customerLastName}`.trim();
  }

  const formData = new FormData();

  formData.set("bookingAttemptId", bookingAttemptId);
  formData.set("existingCustomerId", existingCustomerId);
  formData.set("customerFirstName", customerFirstName);
  formData.set("customerLastName", customerLastName);
  formData.set("customerName", customerName);
  formData.set("customerPhone", customerPhone);
  formData.set("customerEmail", customerEmail);
  formData.set("eventDate", eventDate);
  formData.set("eventStartTime", eventStartTime);
  formData.set("eventEndTime", eventEndTime);
  formData.set("bookingActor", "cashier");
  formData.set("setupAddress", setupAddress);
  formData.set("setupCity", setupCity);
  formData.set("setupState", setupState);
  formData.set("setupZip", setupZip);
  formData.set(
    "status",
    completionStrategy === "staff_complete_now"
      ? normalizeBookingStatus(
          String(body.status || "inventory_reserved"),
        )
      : "pending_deposit",
  );
  formData.set(
    "completionStrategy",
    completionStrategy,
  );
  formData.set(
    "deliveryFee",
    String(prepared.pricing.deliveryFee),
  );
  formData.set(
    "taxRate",
    String(prepared.pricing.taxRate),
  );
  formData.set(
    "depositAmount",
    String(prepared.pricing.minimumDeposit),
  );
  formData.set("paymentMethod", paymentMethod);
  formData.set("paymentAmount", String(paymentAmount));
  formData.set("paymentReference", paymentReference);
  formData.set("tipMode", tipMode);
  formData.set("tipAmount", String(tipAmount));
  formData.set("tipPercent", String(tipPercent));
  formData.set(
    "discountAmount",
    String(safeMobileDiscountAmount),
  );
  formData.set("discountPassword", discountPassword);
  formData.set(
    "contractAccepted",
    contractAccepted ? "true" : "false",
  );
  formData.set("contractSignerName", contractSignerName);
  formData.set(
    "contractManualSignature",
    contractManualSignature,
  );
  formData.set(
    "contractSignatureDataUrl",
    contractSignatureDataUrl,
  );

  prepared.trustedProducts.forEach(
    (item, index) => {
      formData.set(
        `productId_${index}`,
        item.productId,
      );
      formData.set(
        `quantity_${index}`,
        String(item.quantity),
      );
      formData.set(
        `unitPrice_${index}`,
        String(item.unitPrice),
      );
      formData.set(
        `lineNotes_${index}`,
        "",
      );
    },
  );

  prepared.trustedModifiers.forEach(
    (item, index) => {
      const customText = mobileOptionTexts.get(index);
      if (customText !== undefined) {
        formData.set(`modifierCustomText_${index}`, customText);
      }
      formData.set(
        `modifierProductId_${index}`,
        item.productId,
      );
      formData.set(
        `modifierProductIndex_${index}`,
        String(
          Math.max(
            0,
            prepared.trustedProducts.findIndex(
              (product) =>
                product.productId ===
                item.productId,
            ),
          ),
        ),
      );
      formData.set(
        `modifierGroupId_${index}`,
        item.groupId,
      );
      formData.set(
        `modifierGroupName_${index}`,
        item.groupName,
      );
      formData.set(
        `modifierOptionId_${index}`,
        item.optionId,
      );
      formData.set(
        `modifierOptionName_${index}`,
        item.optionName,
      );
      formData.set(
        `modifierQuantity_${index}`,
        String(item.quantity),
      );
      formData.set(
        `modifierPriceDelta_${index}`,
        String(item.unitPrice),
      );
      formData.set(
        `modifierInventoryItemId_${index}`,
        item.inventoryItemId || "",
      );
      formData.set(
        `modifierInventoryQuantity_${index}`,
        String(item.inventoryQuantity),
      );
      formData.set(
        `modifierTrackInventory_${index}`,
        item.trackInventory ? "true" : "false",
      );
      formData.set(
        `modifierInventoryBehavior_${index}`,
        item.inventoryBehavior,
      );
    },
  );

  return bookingExecutionContext.run(
    {
      supabase,
      returnResult: true,
      isMobileApiRequest: true,
      requestOrigin:
        String(requestOriginInput || "").trim() || null,
      trustedPricing: {
        subtotal: prepared.pricing.subtotal,
        deliveryFee:
          prepared.pricing.deliveryFee,
        taxRate: prepared.pricing.taxRate,
        taxAmount:
          trustedTaxAmount,
        totalAmount:
          trustedTotalAmount,
        depositAmount:
          prepared.pricing.minimumDeposit,
        balanceDue:
          trustedBalanceDue,
      },
    },
    () => createBookingActionInternal(formData),
  );
}
