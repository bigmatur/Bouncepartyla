import "server-only";

import { redirect } from "next/navigation";

import { getUnifiedAccess, isStaffRole, type AppPermission } from "@/lib/auth/access";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";

export async function requireAdminUser() {
  const supabase = await createClient();

  const access = await getUnifiedAccess(supabase);

  if (!access.user) {
    redirect("/login");
  }

  if (!access.isActive || !isStaffRole(access.role)) {
    redirect("/unauthorized");
  }

  return {
    supabase,
    user: access.user,
    profile: {
      id: access.profileId,
      role: access.role,
      is_active: access.isActive,
    },
    access,
  };
}

export async function requireAdminPermission(permission: AppPermission) {
  const context = await requireAdminUser();

  if (!context.access.can(permission)) {
    redirect("/unauthorized");
  }

  return context;
}

/**
 * Authorize with the caller's session first, then return a server-only data
 * client for admin pages that need columns intentionally hidden from the
 * shared `authenticated` database role.
 */
export async function requireAdminDataPermission(permission: AppPermission) {
  const context = await requireAdminPermission(permission);

  if (context.access.role !== "super_admin" && context.access.role !== "admin") {
    return {
      ...context,
      sessionSupabase: context.supabase,
    };
  }

  return {
    ...context,
    sessionSupabase: context.supabase,
    supabase: createServiceClient(),
  };
}

export async function requireAdminPreviewUser() {
  const context = await requireAdminUser();

  if (!context.access.can("preview.driver")) {
    redirect("/unauthorized");
  }

  return context;
}
