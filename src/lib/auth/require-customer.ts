import "server-only";

import { redirect } from "next/navigation";

import { getUnifiedAccess } from "@/lib/auth/access";
import { resolveCustomerIdentityContext } from "@/lib/auth/customer-identity";
import { createClient } from "@/lib/supabase/server";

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
  let hasCanonicalCustomerIdentity = false;

  if (access.role === null && access.isActive && access.user?.id) {
    const identity = await resolveCustomerIdentityContext({
      supabase,
      authUserId: access.user.id,
    });

    hasCanonicalCustomerIdentity =
      identity.state === "consistent" ||
      identity.state === "profile_only" ||
      identity.state === "customer_only";
  }

  if (
    !access.isActive ||
    (access.role !== "customer" &&
      !canPreviewCustomer &&
      !hasCanonicalCustomerIdentity)
  ) {
    redirect("/unauthorized");
  }

  return {
    supabase,
    access,
    canPreviewCustomer,
  };
}
