import "server-only";

import { redirect } from "next/navigation";

import { getUnifiedAccess } from "@/lib/auth/access";
import { resolveCustomerIdentityContext } from "@/lib/auth/customer-identity";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";

export async function requireCustomerAccess() {
  const supabase = await createClient();
  const access = await getUnifiedAccess(supabase);

  if (!access.user) {
    redirect("/account/login");
  }

  const canPreviewCustomer = access.role !== "customer" && access.can("preview.customer");

  // Resolve the verified auth user through the service client for every
  // customer request. Server Actions can occasionally receive a valid auth
  // session while the parallel RLS profile read in getUnifiedAccess() returns
  // an incomplete legacy result. The canonical resolver requires an active
  // customer profile for these two accepted states and rejects conflicting or
  // unrelated links.
  const identity = await resolveCustomerIdentityContext({
    supabase: createServiceClient(),
    authUserId: access.user.id,
  });
  const hasVerifiedActiveCustomer =
    identity.state === "consistent" || identity.state === "profile_only";
  const canonicalCustomerId = hasVerifiedActiveCustomer
    ? identity.customerId
    : access.role === "customer" && access.isActive
      ? access.customerId
      : null;

  if (
    (!hasVerifiedActiveCustomer && !canPreviewCustomer) ||
    (canPreviewCustomer && !access.isActive)
  ) {
    redirect("/unauthorized");
  }

  const effectiveAccess = hasVerifiedActiveCustomer
    ? {
        ...access,
        role: "customer" as const,
        isActive: true,
        customerId: canonicalCustomerId,
      }
    : access;

  return {
    supabase,
    access: effectiveAccess,
    canPreviewCustomer,
    customerId: canonicalCustomerId,
  };
}
