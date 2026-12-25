const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function loadRoute(relativePath, options = {}) {
  const filename = path.resolve(process.cwd(), relativePath);
  const source = fs.readFileSync(filename, "utf8");
  assert.match(source, /from "@supabase\/supabase-js"/);
  assert.doesNotMatch(source, /staging-direct-client/);
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021 },
  }).outputText;
  const queries = [];
  const service = {
    from(table) {
      const query = {
        select() { return this; }, eq() { return this; }, order() { return this; }, limit() { return this; },
        maybeSingle() { return Promise.resolve(result()); },
        then(resolve, reject) { return Promise.resolve(result()).then(resolve, reject); },
      };
      const result = () => options.error
        ? { data: null, error: { message: "database error" } }
        : { data: table === "bookings" && relativePath.includes("[id]")
          ? { id: "booking", total_amount: 100 } : [], error: null };
      queries.push(table);
      return query;
    },
  };
  const modules = {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "@supabase/supabase-js": { createClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: "staff-test-user" } }, error: null }) } }) },
    "@/lib/auth/access": {
      getUnifiedAccess: async () => ({ user: { id: "staff-test-user" }, isActive: true, role: "admin", can: () => true }),
      isStaffRole: () => true,
    },
    "@/lib/supabase/service": { createServiceClient: () => service },
    "@/lib/booking/operational-option-details": { loadOperationalOptionDetails: () => { throw new Error("Unexpected option lookup in financial API"); } },
    "@/lib/booking/booking-marker-colors": { loadBookingMarkerColors: async () => new Map() },
    "@/lib/booking/booking-marker-icons": { loadBookingMarkerIcons: () => { throw new Error("Unexpected marker lookup in financial API"); } },
  };
  const exports = {};
  vm.runInNewContext(js, {
    exports, require: (name) => {
      if (!(name in modules)) throw new Error(`Unexpected dependency: ${name}`);
      return modules[name];
    },
    process: { env: { NEXT_PUBLIC_SUPABASE_URL: "https://example.test", NEXT_PUBLIC_SUPABASE_ANON_KEY: "test" } },
    URL, Response,
  }, { filename });
  return { route: exports, queries };
}

for (const relativePath of [
  "src/app/api/admin/mobile/bookings/list/route.ts",
  "src/app/api/admin/mobile/bookings/[id]/payments/route.ts",
]) {
  test(`${relativePath} prevents caching for success, unauthorized, and database errors`, async () => {
    for (const [options, authorized, expectedStatus] of [
      [{}, true, 200], [{}, false, 401], [{ error: true }, true, 400],
    ]) {
      const { route, queries } = loadRoute(relativePath, options);
      assert.equal(route.dynamic, "force-dynamic");
      assert.equal(route.fetchCache, "force-no-store");
      const request = new Request("https://example.test/api", {
        headers: authorized ? { authorization: "Bearer token" } : {},
      });
      const response = await route.GET(request, { params: Promise.resolve({ id: "booking" }) });
      assert.equal(response.status, expectedStatus);
      assert.equal(response.headers.get("cache-control"), "private, no-store, max-age=0");
      const body = await response.json();
      assert.equal(body.success, expectedStatus === 200);
      if (!authorized) assert.equal(queries.length, 0);
      if (expectedStatus === 200 && relativePath.includes("[id]")) {
        assert.deepEqual(body.data, { booking: { id: "booking", total_amount: 100 }, payments: [] });
      }
      if (expectedStatus === 200 && relativePath.includes("/list/")) {
        assert.deepEqual(body.data.bookings, []);
        assert.equal(body.data.permissions.canViewFinancials, true);
      }
    }
  });
}

test("legacy payment GET preserves settings response and propagates authentication failures", async () => {
  const filename = path.resolve(process.cwd(), "src/app/api/admin/mobile/bookings/payment/route.ts");
  const source = fs.readFileSync(filename, "utf8");
  assert.match(source, /from "@supabase\/supabase-js"/);
  assert.doesNotMatch(source, /staging-direct-client/);
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021 },
  }).outputText;
  let deny = false;
  const supabase = { from(table) {
    const data = table === "payment_method_settings"
      ? [{ method: "cash", display_name: "Cash" }]
      : { tips_enabled: true, allow_custom_tip: true, tip_mode: "amount", default_tip_amount: 5, tip_amount_options: [5, 10] };
    return {
      select() { return this; }, eq() { return this; }, order() { return Promise.resolve({ data, error: null }); },
      limit() { return this; }, maybeSingle() { return Promise.resolve({ data, error: null }); },
    };
  } };
  const modules = {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "@supabase/supabase-js": { createClient: () => {} },
    "@/lib/auth/access": { getUnifiedAccess() {}, isStaffRole() {} },
    "@/lib/booking/admin-booking-payment": { addBookingPaymentCore() {} },
    "@/lib/booking/mobile-admin-pos-api": { createMobileAdminPosApi: () => ({
      authenticate: async () => deny
        ? { response: Response.json({ success: false, error: "Unauthorized" }, { status: 401 }) }
        : { supabase },
      legacyPOST() {},
    }) },
  };
  const exports = {};
  vm.runInNewContext(js, { exports, require: (name) => {
    if (!(name in modules)) throw new Error(`Unexpected dependency: ${name}`);
    return modules[name];
  }, Response }, { filename });
  const response = await exports.GET(new Request("https://example.test/api"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, data: {
    paymentMethods: [{ method: "cash", displayName: "Cash" }],
    tipSettings: { tipsEnabled: true, allowCustomTip: true, tipMode: "amount",
      defaultTipPercent: 0, defaultTipAmount: 5, tipPercentOptions: [], tipAmountOptions: [5, 10] },
  } });
  deny = true;
  const denied = await exports.GET(new Request("https://example.test/api"));
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { success: false, error: "Unauthorized" });
});