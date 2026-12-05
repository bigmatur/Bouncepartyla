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
  // customer request. A direct customers.auth_user_id link is also canonical:
  // customer onboarding and the account data loaders intentionally support
  // accounts that do not yet have a matching customer profile row. All three
  // accepted states are bound to the verified auth user and conflicts remain
  // rejected.
  const identity = await resolveCustomerIdentityContext({
    supabase: createServiceClient(),
    authUserId: access.user.id,
  });
  const hasVerifiedCustomerIdentity =
    identity.state === "consistent" ||
    identity.state === "profile_only" ||
    identity.state === "customer_only";
  const hasActiveLinkedCustomerProfile =
    access.role === "customer" &&
    access.isActive &&
    Boolean(access.customerId);
  const canonicalCustomerId = hasVerifiedCustomerIdentity
    ? identity.customerId
    : hasActiveLinkedCustomerProfile
      ? access.customerId
      : null;

  if (
    (
      !hasVerifiedCustomerIdentity &&
      !hasActiveLinkedCustomerProfile &&
      !canPreviewCustomer
    ) ||
    (canPreviewCustomer && !access.isActive)
  ) {
    redirect("/unauthorized");
  }

  const effectiveAccess =
    hasVerifiedCustomerIdentity || hasActiveLinkedCustomerProfile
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
