import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  SYSTEM_ROLES,
  getAvailableInterfacesForAccess,
  getAdminLandingPath,
  getBasePermissionsForRoleKey,
  hasStaffPermission,
  resolveGrantedPermissionsForAccess,
  type AppPermission,
  type RoleKey,
} from "../access-shared";
import { requireRoutePermission } from "../../../app/admin/routes/permission-guard";

const CRITICAL_OPERATIONS: Record<string, AppPermission> = {
  bookingCreate: "bookings.create",
  bookingEdit: "bookings.edit",
  bookingCancel: "bookings.cancel",
  routeManage: "routes.edit",
  paymentConfirm: "payments.create",
  inventoryManage: "inventory.edit",
  staffManage: "staff.edit",
  roleManage: "roles.edit",
  crmAccess: "customers.view",
};

const STAFF_ROLES = SYSTEM_ROLES.filter((role) => role !== "customer");

test("staff roles without dashboard access land on their own module", () => {
  const forRole = (role: RoleKey) => {
    const permissions = new Set(getBasePermissionsForRoleKey(role));
    return getAdminLandingPath(role, (permission) => permissions.has(permission));
  };

  assert.equal(forRole("manager"), "/admin");
  assert.equal(forRole("cashier"), "/admin");
  assert.equal(forRole("dispatcher"), "/admin");
  assert.equal(forRole("warehouse"), "/admin/inventory");
  assert.equal(forRole("content_manager"), "/admin/catalog");
});

const GAP_PERMISSIONS: AppPermission[] = [
  "payments.view",
  "payments.create",
  "payments.edit",
  "payments.refund",
  "contracts.view",
  "contracts.edit",
  "contracts.send",
  "bookings.view_financials",
  "bookings.view_internal_notes",
  "customers.view_contact_data",
  "catalog.create",
  "catalog.edit",
  "catalog.publish",
  "catalog.delete",
  "inventory.mark_dirty",
  "inventory.mark_damaged",
  "inventory.mark_missing",
  "reports.financial",
];

function buildAccess(params: {
  user: unknown;
  role: RoleKey | null;
  isActive: boolean;
  grantedPermissions: AppPermission[];
}) {
  const granted = new Set(params.grantedPermissions);

  return {
    user: params.user,
    role: params.role,
    isActive: params.isActive,
    can: (permission: AppPermission) => granted.has(permission),
  };
}

test("system role permissions can be overridden by DB-loaded role map", () => {
  const overridePermissions: AppPermission[] = ["roles.edit", "roles.assign"];

  const resolved = getBasePermissionsForRoleKey("manager", {
    manager: overridePermissions,
  });

  assert.deepEqual(resolved, overridePermissions);
  assert.ok(!resolved.includes("bookings.cancel"));
});

test("custom and additional roles are merged with explicit grants and denies", () => {
  const permissions = resolveGrantedPermissionsForAccess({
    role: "ops_custom",
    additionalRoles: ["dispatcher"],
    customRolePermissions: {
      ops_custom: ["inventory.edit", "payments.create"],
    },
    grantedPermissions: ["customers.view"],
    deniedPermissions: ["routes.edit"],
  });

  assert.ok(permissions.includes("inventory.edit"));
  assert.ok(permissions.includes("payments.create"));
  assert.ok(permissions.includes("customers.view"));
  assert.ok(!permissions.includes("routes.edit"));
});

test("driver role does not implicitly receive the admin interface", () => {
  const interfaces = getAvailableInterfacesForAccess({
    role: "driver",
    grantedPermissions: ["routes.view", "preview.driver"],
    defaultInterface: "driver",
  });

  assert.deepEqual(interfaces, ["driver"]);
});

test("business intelligence has an independent permission", () => {
  const managerPermissions = getBasePermissionsForRoleKey("manager");
  const driverPermissions = getBasePermissionsForRoleKey("driver");

  assert.equal(managerPermissions.includes("business_intelligence.view"), true);
  assert.equal(driverPermissions.includes("business_intelligence.view"), false);
});

test("driver role ignores stale admin defaults and stale DB interface metadata", () => {
  const interfaces = getAvailableInterfacesForAccess({
    role: "driver",
    grantedPermissions: ["routes.view", "preview.driver"],
    defaultInterface: "admin",
    customRoleInterfaces: {
      driver: ["admin", "driver"],
    },
  });

  assert.deepEqual(interfaces, ["driver"]);
});

test("an additional staff role can explicitly add admin access for a driver", () => {
  const interfaces = getAvailableInterfacesForAccess({
    role: "driver",
    additionalRoles: ["dispatcher"],
    grantedPermissions: ["routes.view", "preview.driver"],
    defaultInterface: "driver",
  });

  assert.deepEqual(interfaces, ["driver", "admin"]);
});

test("hasStaffPermission denies unauthorized, inactive, and non-staff roles", () => {
  const permission: AppPermission = "bookings.edit";

  const unauthorized = buildAccess({
    user: null,
    role: "admin",
    isActive: true,
    grantedPermissions: [permission],
  });
  assert.equal(hasStaffPermission(unauthorized, permission), false);

  const inactive = buildAccess({
    user: { id: "u1" },
    role: "admin",
    isActive: false,
    grantedPermissions: [permission],
  });
  assert.equal(hasStaffPermission(inactive, permission), false);

  const nonStaff = buildAccess({
    user: { id: "u2" },
    role: "customer",
    isActive: true,
    grantedPermissions: [permission],
  });
  assert.equal(hasStaffPermission(nonStaff, permission), false);

  const staff = buildAccess({
    user: { id: "u3" },
    role: "manager",
    isActive: true,
    grantedPermissions: [permission],
  });
  assert.equal(hasStaffPermission(staff, permission), true);
});

test("critical operations matrix is derived from actual role permission config", () => {
  const matrix = Object.fromEntries(
    SYSTEM_ROLES.map((role) => {
      const permissions = resolveGrantedPermissionsForAccess({ role });
      const operationFlags = Object.fromEntries(
        Object.entries(CRITICAL_OPERATIONS).map(([operation, requiredPermission]) => [
          operation,
          permissions.includes(requiredPermission),
        ])
      );

      return [role, operationFlags];
    })
  ) as Record<string, Record<string, boolean>>;

  for (const operation of Object.keys(CRITICAL_OPERATIONS)) {
    const anyStaffCan = STAFF_ROLES.some((role) => matrix[role]?.[operation] === true);
    assert.equal(
      anyStaffCan,
      true,
      `Expected at least one staff role to have ${operation}`
    );
  }

  for (const operation of Object.keys(CRITICAL_OPERATIONS)) {
    assert.equal(
      matrix.customer?.[operation],
      false,
      `Customer should not have staff critical operation ${operation}`
    );
  }
});

test("revoked permissions are removed from effective access on next evaluation", () => {
  const before = resolveGrantedPermissionsForAccess({
    role: "dispatcher",
    grantedPermissions: ["bookings.cancel"],
  });

  const after = resolveGrantedPermissionsForAccess({
    role: "dispatcher",
    grantedPermissions: ["bookings.cancel"],
    deniedPermissions: ["bookings.cancel"],
  });

  assert.equal(before.includes("bookings.cancel"), true);
  assert.equal(after.includes("bookings.cancel"), false);
});

test("all 18 gap permissions honor ALLOW and DENY without affecting unrelated grants", () => {
  for (const permission of GAP_PERMISSIONS) {
    const allowed = resolveGrantedPermissionsForAccess({
      role: "dispatcher",
      grantedPermissions: [permission],
    });

    assert.equal(
      allowed.includes(permission),
      true,
      `Expected explicit grant to allow ${permission}`,
    );

    const denied = resolveGrantedPermissionsForAccess({
      role: "dispatcher",
      grantedPermissions: [permission, "dashboard.view"],
      deniedPermissions: [permission],
    });

    assert.equal(
      denied.includes(permission),
      false,
      `Expected explicit deny to revoke ${permission}`,
    );

    assert.equal(
      denied.includes("dashboard.view"),
      true,
      `Expected unrelated permission to remain granted when denying ${permission}`,
    );
  }
});

function getExportedActionSegment(source: string, actionName: string) {
  const startMarker = `export async function ${actionName}(`;
  const start = source.indexOf(startMarker);

  assert.notEqual(start, -1, `Expected to find exported action ${actionName}`);

  const nextExport = source.indexOf("\nexport async function ", start + startMarker.length);
  const end = nextExport === -1 ? source.length : nextExport;

  return source.slice(start, end);
}

test("route mutation server actions enforce RBAC permissions", () => {
  const source = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/admin/routes/actions.ts"),
    "utf8",
  );

  const expectedGuards: Record<string, string> = {
    createRouteStopAction: 'requireRoutePermission("routes.create")',
    updateRouteStopAction: 'requireRoutePermission("routes.edit")',
    quickUpdateRouteStopStatusAction: 'requireRoutePermission("routes.edit")',
    deleteRouteStopAction: 'requireRoutePermission("routes.delete")',
    updateRouteStopDriverAction: 'requireRoutePermission("routes.assign_driver")',
    updateRouteStopCompactAction: 'requireRoutePermission("routes.edit")',
    saveRouteOrderAction: 'requireRoutePermission("routes.reorder")',
  };

  for (const [actionName, guard] of Object.entries(expectedGuards)) {
    const segment = getExportedActionSegment(source, actionName);
    assert.ok(
      segment.includes(guard),
      `${actionName} must include ${guard}`,
    );
  }
});

test("requireRoutePermission blocks mutations when authorization fails", async () => {
  let mutateCalled = false;
  const authorize = async () => {
    throw new Error("Access denied");
  };

  await assert.rejects(async () => {
    await requireRoutePermission("routes.edit", authorize as any);
    mutateCalled = true;
  }, /Access denied/);

  assert.equal(mutateCalled, false);
});

test("requireRoutePermission passes authorized supabase context", async () => {
  const fakeSupabase = { marker: "ok" };

  const supabase = await requireRoutePermission(
    "routes.reorder",
    async (permission) => {
      assert.equal(permission, "routes.reorder");
      return { supabase: fakeSupabase };
    },
  );

  assert.equal(supabase, fakeSupabase);
});

test("final blocker actions keep explicit permission guards", () => {
  const source = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/admin/bookings/[id]/actions.ts"),
    "utf8",
  );

  const expectedGuards: Record<string, string[]> = {
    resendUpdatedContractManualAction: ["requireStaffPermission(supabase, \"contracts.send\")"],
    updateBookingItemsAction: ["requireStaffPermission(supabase, \"bookings.edit\")", "requireStaffPermission(supabase, \"contracts.edit\")"],
    updateBookingCustomerAction: [
      "requireStaffPermission(supabase, \"customers.edit\")",
      "requireStaffPermission(supabase, \"customers.view_contact_data\")",
    ],
    updateBookingPrivateNotesAction: ["requireStaffPermission(supabase, \"bookings.view_internal_notes\")"],
  };

  for (const [actionName, guards] of Object.entries(expectedGuards)) {
    const segment = getExportedActionSegment(source, actionName);
    for (const guard of guards) {
      assert.ok(
        segment.includes(guard),
        `${actionName} must include ${guard}`,
      );
    }
  }
});

test("workflow/admin and customer fallback use migration-safe sensitive boundaries", () => {
  const detailWorkflow = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/admin/bookings/[id]/workflow/page.tsx"),
    "utf8",
  );
  const listWorkflow = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/admin/bookings/workflow/page.tsx"),
    "utf8",
  );
  const customerFallback = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/account/bookings/[bookingId]/booking-data.ts"),
    "utf8",
  );

  for (const source of [detailWorkflow, listWorkflow]) {
    assert.ok(source.includes("get_booking_sensitive_snapshot"));
    assert.ok(source.includes("get_customer_contact_snapshot"));
  }

  assert.equal(
    customerFallback.includes('.from("bookings")\n      .select("*")'),
    false,
    "customer fallback must not rely on wildcard bookings read",
  );
});

test("mobile access is loaded from the canonical server boundary", () => {
  const mobileAccess = fs.readFileSync(
    path.resolve(process.cwd(), "apps/staff-mobile/src/lib/mobileAccess.ts"),
    "utf8",
  );

  assert.ok(mobileAccess.includes("loadStaffAccessFromMobile"));
  assert.equal(mobileAccess.includes('.from("profiles")'), false);
  assert.equal(mobileAccess.includes('role || "driver"'), false);
});

test("legacy driver permissions require an actual linked route driver", () => {
  const source = fs.readFileSync(
    path.resolve(process.cwd(), "src/lib/auth/access.ts"),
    "utf8",
  );

  assert.ok(source.includes("const legacyMeta = routeDriver"));
  assert.ok(source.includes("permissions: []"));
  assert.ok(source.includes("appPermissions: [] as AppPermission[]"));
});

test("driver APIs require an active canonical profile", () => {
  const routes = [
    "src/app/api/mobile/driver/payments/collect/route.ts",
    "src/app/api/mobile/driver/payments/not-collected/route.ts",
    "src/app/api/mobile/driver/weather/route.ts",
  ];

  for (const route of routes) {
    const source = fs.readFileSync(path.resolve(process.cwd(), route), "utf8");
    assert.ok(source.includes("getUnifiedAccess"), `${route} must resolve canonical access`);
    assert.ok(source.includes("!access.profileId"), `${route} must require a profile`);
    assert.ok(source.includes("!access.isActive"), `${route} must reject inactive profiles`);
    assert.ok(source.includes('!access.can("preview.driver")'), `${route} must require driver permission`);
  }
});

test("RBAC stabilization migration closes direct helper RPC access", () => {
  const source = fs.readFileSync(
    path.resolve(process.cwd(), "supabase/migrations/172_rbac_stabilization_boundary.sql"),
    "utf8",
  );

  assert.ok(
    source.includes("revoke all on function public.admin_access_insert_audit_entries(jsonb)") &&
      source.includes("from public, anon, authenticated"),
  );
  assert.ok(source.includes("public.current_user_has_app_permission('customers.view')"));
  assert.ok(source.includes("public.current_user_has_app_permission('customers.edit')"));
  assert.ok(source.includes("and p.is_active = true"));
});

test("profile role constraint supports every system and custom role key", () => {
  const source = fs.readFileSync(
    path.resolve(
      process.cwd(),
      "supabase/migrations/173_align_profile_role_constraint_with_rbac_catalog.sql",
    ),
    "utf8",
  );

  assert.ok(source.includes("drop constraint if exists profiles_role_check"));
  assert.ok(source.includes("role ~ '^[a-z0-9_-]+$'"));
  assert.ok(!source.includes("role in ("));
});

test("manager operational pages keep explicit database read boundaries", () => {
  const serviceReads = fs.readFileSync(
    path.resolve(process.cwd(), "supabase/migrations/175_restore_service_role_read_dependencies.sql"),
    "utf8",
  );
  const userReads = fs.readFileSync(
    path.resolve(process.cwd(), "supabase/migrations/176_manager_operational_read_boundaries.sql"),
    "utf8",
  );

  for (const table of [
    "booking_items",
    "booking_price_calculations",
    "integration_connections",
    "system_settings",
  ]) {
    assert.match(serviceReads, new RegExp(`public\\.${table}`));
  }

  for (const table of [
    "booking_photos",
    "booking_checklist_items",
    "inventory_cleaning_tasks",
    "handover_documents",
    "staff_time_entries",
  ]) {
    assert.match(userReads, new RegExp(`public\\.${table}`));
  }

  assert.match(userReads, /current_user_has_app_permission\('bookings\.view'\)/);
  assert.match(userReads, /current_user_has_app_permission\('inventory\.view'\)/);
  assert.match(userReads, /current_user_has_app_permission\('routes\.view'\)/);
});

test("new booking bootstrap stays behind bookings.create and uses explicit service reads", () => {
  const page = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/admin/bookings/new/page.tsx"),
    "utf8",
  );
  const migration = fs.readFileSync(
    path.resolve(
      process.cwd(),
      "supabase/migrations/177_admin_booking_bootstrap_read_dependencies.sql",
    ),
    "utf8",
  );
  const customerReadMigration = fs.readFileSync(
    path.resolve(
      process.cwd(),
      "supabase/migrations/181_booking_customer_service_read_boundary.sql",
    ),
    "utf8",
  );

  assert.ok(page.includes('requireAdminPermission("bookings.create")'));
  assert.ok(page.includes("const privilegedSupabase = createServiceClient()"));

  for (const table of [
    "categories",
    "product_modifier_groups",
    "modifier_groups",
    "modifier_group_options",
    "warehouse_working_hours",
    "warehouse_working_hour_exceptions",
    "payment_method_settings",
    "payment_pos_settings",
    "booking_contract_settings",
  ]) {
    assert.match(migration, new RegExp(`public\\.${table}`));
  }

  assert.match(customerReadMigration, /grant select on table public\.customers to service_role/i);
  assert.doesNotMatch(customerReadMigration, /to authenticated/i);
});

test("canonical booking pricing uses a narrow server-only database boundary", () => {
  const action = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/admin/bookings/new/pricing-actions.ts"),
    "utf8",
  );
  const migration = fs.readFileSync(
    path.resolve(
      process.cwd(),
      "supabase/migrations/178_booking_pricing_service_boundary.sql",
    ),
    "utf8",
  );

  assert.ok(action.includes("const supabase = createServiceClient()"));
  assert.equal(action.includes("createClient()"), false);

  for (const table of [
    "business_settings",
    "delivery_zip_zones",
    "delivery_radius_zones",
    "delivery_zones",
    "tax_rates_cache",
    "tax_rate_cache",
  ]) {
    assert.match(migration, new RegExp(`public\\.${table}`));
  }
});

test("admin booking availability checks permission before privileged reads", () => {
  const action = fs.readFileSync(
    path.resolve(
      process.cwd(),
      "src/app/admin/bookings/new/availability-actions.ts",
    ),
    "utf8",
  );
  const migration = fs.readFileSync(
    path.resolve(
      process.cwd(),
      "supabase/migrations/179_booking_availability_service_boundary.sql",
    ),
    "utf8",
  );

  assert.ok(action.includes('requireAdminPermission("bookings.create")'));
  assert.ok(action.includes("const supabase = createServiceClient()"));
  assert.equal(action.includes("createClient()"), false);
  assert.match(migration, /public\.inventory_reservations/);
});

test("booking creation reads private contract and receipt settings server-side", () => {
  const action = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/admin/bookings/new/actions.ts"),
    "utf8",
  );
  const migration = fs.readFileSync(
    path.resolve(
      process.cwd(),
      "supabase/migrations/180_booking_creation_settings_service_boundary.sql",
    ),
    "utf8",
  );

  assert.match(
    action,
    /async function getContractSettings\(\) \{[\s\S]*?const supabase = createServiceClient\(\)/,
  );
  assert.match(
    action,
    /async function getReceiptDesignSettings\(\) \{[\s\S]*?const supabase = createServiceClient\(\)/,
  );
  assert.ok(action.includes('hasStaffPermission(\n      access,\n      "bookings.create",'));
  assert.match(migration, /public\.booking_contract_settings/);
  assert.match(migration, /public\.booking_receipt_design_settings/);
});

test("authorized booking creation keeps customer writes server-side", () => {
  const action = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/admin/bookings/new/actions.ts"),
    "utf8",
  );
  const migration = fs.readFileSync(
    path.resolve(
      process.cwd(),
      "supabase/migrations/182_booking_customer_service_write_boundary.sql",
    ),
    "utf8",
  );

  assert.match(
    action,
    /async function ensureCustomer[\s\S]*?const supabase = createServiceClient\(\)/,
  );
  assert.match(
    action,
    /const customerSupabase = createServiceClient\(\)[\s\S]*?customerSupabase[\s\S]*?\.from\("customers"\)/,
  );
  assert.match(
    migration,
    /grant select, insert, update on table public\.customers to service_role/i,
  );
  assert.doesNotMatch(migration, /to authenticated/i);
});

test("authorized booking finalization persists the full graph server-side", () => {
  const action = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/admin/bookings/new/actions.ts"),
    "utf8",
  );

  assert.match(
    action,
    /const sessionSupabase =\s*await createClient\(\)[\s\S]*?getUnifiedAccess\(\s*sessionSupabase[\s\S]*?hasStaffPermission\([\s\S]*?"bookings\.create"[\s\S]*?const supabase = createServiceClient\(\)/,
  );
  assert.match(
    action,
    /insertBookingIdempotently\(\{\s*supabase,/,
  );

  for (const helper of [
    "validateRequiredModifierGroups",
    "validateModifierInventory",
    "insertBookingItems",
    "persistTemporaryBookingInventoryRequirements",
    "cleanupFailedSendToCustomerBooking",
    "reserveProductComponentsInventory",
    "insertBookingModifiers",
    "reserveModifierInventory",
  ]) {
    assert.match(
      action,
      new RegExp(`async function ${helper}[\\s\\S]*?const supabase = createServiceClient\\(\\)`),
    );
  }

  assert.match(
    action,
    /async function acquireTemporaryInventoryHold[\s\S]*?const supabase = await createClient\(\)/,
  );
  assert.match(action, /await sessionSupabase\.auth\.getUser\(\)/);
});

test("booking creation time validation uses the authorized server boundary", () => {
  const action = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/admin/bookings/new/actions.ts"),
    "utf8",
  );

  assert.match(
    action,
    /async function validateBookingTimePolicy[\s\S]*?const supabase = createServiceClient\(\)[\s\S]*?warehouse_working_hour_exceptions[\s\S]*?warehouse_working_hours/,
  );
});

test("customer booking submission keeps identity fallback server-verified", () => {
  const guard = fs.readFileSync(
    path.resolve(process.cwd(), "src/lib/auth/require-customer.ts"),
    "utf8",
  );
  const action = fs.readFileSync(
    path.resolve(process.cwd(), "src/app/account/book-now/actions.ts"),
    "utf8",
  );

  assert.match(guard, /if \(!access\.user\) \{\s*redirect\("\/account\/login"\)/);
  assert.match(
    guard,
    /resolveCustomerIdentityContext\(\{\s*supabase: createServiceClient\(\),\s*authUserId: access\.user\.id/,
  );
  assert.match(
    guard,
    /access\.role !== "customer" &&\s*!canPreviewCustomer &&\s*access\.user\?\.id/,
  );
  assert.doesNotMatch(
    guard,
    /!canPreviewCustomer &&\s*access\.isActive &&\s*access\.user\?\.id/,
  );
  assert.match(
    guard,
    /inactiveCustomerRole[\s\S]*inactiveCustomerPreview[\s\S]*!canonicalCustomerId/,
  );
  assert.match(guard, /identity\.state === "conflict"|canonicalCustomerId = identity\.customerId/);
  assert.match(
    action,
    /const \{ supabase, access, customerId \} = await requireCustomerAccess\(\)/,
  );
  assert.match(
    action,
    /let safeExistingCustomerId = String\(customerId \|\| ""\)\.trim\(\)/,
  );
});
