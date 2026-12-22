import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";
import { addBookingPaymentCore } from "@/lib/booking/admin-booking-payment";
import { createMobileAdminPosApi } from "@/lib/booking/mobile-admin-pos-api";

export const dynamic = "force-dynamic";

const mobilePosApi = createMobileAdminPosApi({
  createClient,
  getUnifiedAccess,
  isStaffRole,
  addBookingPaymentCore,
});

const authenticate = mobilePosApi.authenticate;

export async function GET(request: Request) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  const [methodsResult, tipResult] = await Promise.all([
    auth.supabase
      .from("payment_method_settings")
      .select("method, display_name, is_enabled, sort_order")
      .eq("is_enabled", true)
      .order("sort_order", { ascending: true }),
    auth.supabase
      .from("payment_pos_settings")
      .select("tips_enabled, allow_custom_tip, tip_mode, default_tip_percent, default_tip_amount, tip_percent_options, tip_amount_options")
      .limit(1)
      .maybeSingle(),
  ]);

  if (methodsResult.error) {
    return NextResponse.json(
      { success: false, error: methodsResult.error.message },
      { status: 400 },
    );
  }

  if (tipResult.error) {
    return NextResponse.json(
      { success: false, error: tipResult.error.message },
      { status: 400 },
    );
  }

  return NextResponse.json({
    success: true,
    data: {
      paymentMethods: (methodsResult.data || []).map((row: any) => ({
        method: String(row.method || ""),
        displayName: String(row.display_name || row.method || ""),
      })),
      tipSettings: {
        tipsEnabled: tipResult.data?.tips_enabled === true,
        allowCustomTip: tipResult.data?.allow_custom_tip === true,
        tipMode:
          String(tipResult.data?.tip_mode || "percent") === "amount"
            ? "amount"
            : "percent",
        defaultTipPercent: Number(tipResult.data?.default_tip_percent || 0),
        defaultTipAmount: Number(tipResult.data?.default_tip_amount || 0),
        tipPercentOptions: Array.isArray(tipResult.data?.tip_percent_options)
          ? tipResult.data.tip_percent_options.map(Number)
          : [],
        tipAmountOptions: Array.isArray(tipResult.data?.tip_amount_options)
          ? tipResult.data.tip_amount_options.map(Number)
          : [],
      },
    },
  });
}

export async function POST(request: Request) {
  return mobilePosApi.legacyPOST(request);
}
