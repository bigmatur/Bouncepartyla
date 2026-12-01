import type { SupabaseClient } from "@supabase/supabase-js";

export type CustomerIdentityState =
  | {
      state: "consistent";
      customerId: string;
    }
  | {
      state: "profile_only";
      customerId: string;
    }
  | {
      state: "customer_only";
      customerId: string;
    }
  | {
      state: "none";
    }
  | {
      state: "conflict";
      reason: string;
      profileCustomerId: string | null;
      customerAuthLinkId: string | null;
    };

function normalizeId(value: unknown) {
  return String(value || "").trim();
}

function uniqueNonEmpty(values: unknown[]) {
  return Array.from(
    new Set(values.map((value) => normalizeId(value)).filter(Boolean)),
  );
}

export function resolveCustomerIdentityState(params: {
  profileCustomerIds: unknown[];
  customerAuthLinkIds: unknown[];
}): CustomerIdentityState {
  const profileIds = uniqueNonEmpty(params.profileCustomerIds);
  const customerIds = uniqueNonEmpty(params.customerAuthLinkIds);

  if (profileIds.length > 1) {
    return {
      state: "conflict",
      reason: "multiple_profile_customer_links",
      profileCustomerId: profileIds[0] || null,
      customerAuthLinkId: customerIds[0] || null,
    };
  }

  if (customerIds.length > 1) {
    return {
      state: "conflict",
      reason: "multiple_customer_auth_links",
      profileCustomerId: profileIds[0] || null,
      customerAuthLinkId: customerIds[0] || null,
    };
  }

  const profileCustomerId = profileIds[0] || null;
  const customerAuthLinkId = customerIds[0] || null;

  if (profileCustomerId && customerAuthLinkId) {
    if (profileCustomerId === customerAuthLinkId) {
      return {
        state: "consistent",
        customerId: profileCustomerId,
      };
    }

    return {
      state: "conflict",
      reason: "profile_customer_mismatch",
      profileCustomerId,
      customerAuthLinkId,
    };
  }

  if (profileCustomerId) {
    return {
      state: "profile_only",
      customerId: profileCustomerId,
    };
  }

  if (customerAuthLinkId) {
    return {
      state: "customer_only",
      customerId: customerAuthLinkId,
    };
  }

  return {
    state: "none",
  };
}

export async function resolveCustomerIdentityContext(params: {
  supabase: SupabaseClient;
  authUserId: string;
}): Promise<CustomerIdentityState> {
  const authUserId = normalizeId(params.authUserId);

  if (!authUserId) {
    return { state: "none" };
  }

  const [profileResult, customerResult] = await Promise.all([
    params.supabase
      .from("profiles")
      .select("customer_id")
      .eq("auth_user_id", authUserId)
      .eq("role", "customer")
      .eq("is_active", true)
      .limit(10),
    params.supabase
      .from("customers")
      .select("id")
      .eq("auth_user_id", authUserId)
      .limit(10),
  ]);

  if (profileResult.error) {
    throw new Error(profileResult.error.message);
  }

  if (customerResult.error) {
    throw new Error(customerResult.error.message);
  }

  return resolveCustomerIdentityState({
    profileCustomerIds: (profileResult.data || []).map((row: any) => row.customer_id),
    customerAuthLinkIds: (customerResult.data || []).map((row: any) => row.id),
  });
}
