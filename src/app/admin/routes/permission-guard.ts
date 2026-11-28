import type { AppPermission } from "@/lib/auth/access";

type PermissionAuthorizer = (
  permission: AppPermission,
) => Promise<{ supabase: any }>;

async function defaultAuthorizer(permission: AppPermission) {
  const { requireAdminPermission } = await import("@/lib/auth/require-admin");
  return requireAdminPermission(permission);
}

export async function requireRoutePermission(
  permission: AppPermission,
  authorizer: PermissionAuthorizer = defaultAuthorizer,
) {
  const { supabase } = await authorizer(permission);
  return supabase;
}
