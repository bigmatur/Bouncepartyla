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

export async function requireCustomerMutationAccess() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/account/login");
  }

  // Mutations must authorize ownership from the verified auth user directly.
  // Do not make a POST depend on the UI/RBAC profile resolver: that resolver is
  // useful for interface switching, but a customer mutation only needs the
  // canonical auth-user -> customer relationship.
  const identity = await resolveCustomerIdentityContext({
    supabase: createServiceClient(),
    authUserId: user.id,
  });
  const hasVerifiedCustomerIdentity =
    identity.state === "consistent" ||
    identity.state === "profile_only" ||
    identity.state === "customer_only";

  if (!hasVerifiedCustomerIdentity) {
    redirect("/unauthorized");
  }

  const displayName = String(
    user.user_metadata?.full_name ||
      user.user_metadata?.name ||
      user.email ||
      "Customer",
  ).trim();

  return {
    supabase,
    customerId: identity.customerId,
    access: {
      user,
      displayName,
    },
  };
}
