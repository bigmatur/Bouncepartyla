import type { User } from "@supabase/supabase-js";

import { loadStaffAccessFromMobile } from "./mobileApi";

export type MobileInterface = "admin" | "driver";

export type MobileAccess = {
  interface: MobileInterface;
  role: string;
  displayName: string;
  grantedPermissions: string[];
  availableInterfaces: MobileInterface[];
  driverId: string | null;
};

export async function loadMobileAccess(user: User): Promise<MobileAccess> {
  const result = await loadStaffAccessFromMobile();

  if (!result.success) {
    throw new Error(result.error);
  }

  const context = result.data;
  const availableInterfaces = context.availableInterfaces.filter(
    (value): value is MobileInterface => value === "admin" || value === "driver",
  );
  const preferredInterface =
    (context.defaultInterface === "admin" || context.defaultInterface === "driver") &&
    availableInterfaces.includes(context.defaultInterface)
      ? context.defaultInterface
      : availableInterfaces.includes("admin")
        ? "admin"
        : availableInterfaces.includes("driver")
          ? "driver"
          : null;

  if (!context.isActive || !preferredInterface) {
    throw new Error("Active staff access is required.");
  }

  return {
    interface: preferredInterface,
    role: String(context.role || "staff"),
    displayName: String(
      context.displayName ||
        user.user_metadata?.full_name ||
        user.email ||
        "Staff account",
    ),
    grantedPermissions: context.permissions,
    availableInterfaces,
    driverId: context.driverId,
  };
}
