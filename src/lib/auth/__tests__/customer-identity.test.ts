import test from "node:test";
import assert from "node:assert/strict";

import { resolveCustomerIdentityState } from "@/lib/auth/customer-identity";

test("identity state resolves consistent linkage", () => {
  const result = resolveCustomerIdentityState({
    profileCustomerIds: ["cust-1"],
    customerAuthLinkIds: ["cust-1"],
  });

  assert.deepEqual(result, {
    state: "consistent",
    customerId: "cust-1",
  });
});

test("identity state resolves profile-only linkage", () => {
  const result = resolveCustomerIdentityState({
    profileCustomerIds: ["cust-profile"],
    customerAuthLinkIds: [],
  });

  assert.deepEqual(result, {
    state: "profile_only",
    customerId: "cust-profile",
  });
});

test("identity state resolves customer-only linkage", () => {
  const result = resolveCustomerIdentityState({
    profileCustomerIds: [],
    customerAuthLinkIds: ["cust-auth"],
  });

  assert.deepEqual(result, {
    state: "customer_only",
    customerId: "cust-auth",
  });
});

test("identity state rejects conflicting linkage", () => {
  const result = resolveCustomerIdentityState({
    profileCustomerIds: ["cust-profile"],
    customerAuthLinkIds: ["cust-auth"],
  });

  assert.equal(result.state, "conflict");
  if (result.state === "conflict") {
    assert.equal(result.reason, "profile_customer_mismatch");
    assert.equal(result.profileCustomerId, "cust-profile");
    assert.equal(result.customerAuthLinkId, "cust-auth");
  }
});
