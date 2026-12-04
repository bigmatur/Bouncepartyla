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

  // A small number of migrated customer accounts have a valid, owned customer
  // record even when the legacy profile lookup does not resolve a role on a
  // Server Action request. Page loads already recover these accounts through
  // the canonical customer identity resolver; use the same ownership-backed
  // fallback here so form submissions do not redirect an authenticated
  // customer to /unauthorized.
  let canonicalCustomerId = access.role === "customer" ? access.customerId : null;

  if (
    access.role !== "customer" &&
    !canPreviewCustomer &&
    access.user?.id
  ) {
    // `getUser()` above verifies the caller's session. Resolve only that
    // verified user id through the server client so a Server Action cannot be
    // denied when its subsequent RLS reads temporarily lose the customer
    // profile and fall back to an inactive legacy staff/driver role. The
    // resolver still requires an owned customer identity and rejects
    // conflicting links, so legacy staff activity must not short-circuit this
    // ownership check.
    const identity = await resolveCustomerIdentityContext({
      supabase: createServiceClient(),
      authUserId: access.user.id,
    });

    if (
      identity.state === "consistent" ||
      identity.state === "profile_only" ||
      identity.state === "customer_only"
    ) {
      canonicalCustomerId = identity.customerId;
    }
  }

  const inactiveCustomerRole =
    access.role === "customer" && !access.isActive;
  const inactiveCustomerPreview = canPreviewCustomer && !access.isActive;

  if (
    inactiveCustomerRole ||
    inactiveCustomerPreview ||
    (access.role !== "customer" &&
      !canPreviewCustomer &&
      !canonicalCustomerId)
  ) {
    redirect("/unauthorized");
  }

  return {
    supabase,
    access,
    canPreviewCustomer,
    customerId: canonicalCustomerId,
  };
}
