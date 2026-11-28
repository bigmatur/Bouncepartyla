import "server-only";

import { getUnifiedAccess, hasStaffPermission, type AppPermission, type UnifiedAccess } from "@/lib/auth/access";

export async function requireStaffPermission(
  supabase: any,
  permission: AppPermission,
): Promise<UnifiedAccess> {
  const access = await getUnifiedAccess(supabase);

  if (!hasStaffPermission(access, permission)) {
    throw new Error(`Access denied. Missing permission: ${permission}`);
  }

  return access;
}

export async function requireAnyStaffPermission(
  supabase: any,
  permissions: AppPermission[],
): Promise<UnifiedAccess> {
  const access = await getUnifiedAccess(supabase);

  if (!permissions.some((permission) => hasStaffPermission(access, permission))) {
    throw new Error(`Access denied. Missing any required permission: ${permissions.join(", ")}`);
  }

  return access;
}

export function hasPermission(access: Pick<UnifiedAccess, "can">, permission: AppPermission) {
  return access.can(permission);
}
