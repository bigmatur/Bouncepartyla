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

export async function POST(request: Request) {
  return mobilePosApi.atomicPOST(request);
}