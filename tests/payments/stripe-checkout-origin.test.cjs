const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.resolve(__dirname, "../../src/lib/payments/stripe.ts"), "utf8");
let ts;
try { ts = require("typescript"); } catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
}
let compiled;
if (ts) {
  const result = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.equal((result.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  compiled = result.outputText;
} else {
  compiled = require("node:module").stripTypeScriptTypes(source);
}

async function setup(host, options = {}) {
  const headerValues = {
    host,
    "x-forwarded-proto": options.proto || "https",
    ...(options.forwardedHost ? { "x-forwarded-host": options.forwardedHost } : {}),
  };
  const captured = [];
  const env = { STRIPE_SECRET_KEY: "sk_test_mock", NEXT_PUBLIC_APP_URL: options.appUrl || "https://bounceparty.us/" };
  const fetch = async (url, init) => {
    captured.push({ url, init });
    return { ok: true, json: async () => ({ id: "cs_test_mock", url: "https://checkout.stripe.com/mock" }) };
  };
  const context = vm.createContext({ URLSearchParams, process: { env }, fetch });
  const mod = new vm.SourceTextModule(compiled, { context });
  await mod.link((id) => {
    const exports = id === "next/headers"
      ? { headers: async () => ({ get: (name) => headerValues[name] || null }) }
      : id === "@/lib/supabase/service"
        ? { createServiceClient: () => { throw new Error("Unexpected database access"); } }
        : id === "@/lib/notifications/engine"
          ? { processNotificationQueueBestEffort: () => { throw new Error("Unexpected notification access"); } }
          : null;
    if (!exports) throw new Error("Unexpected dependency " + id);
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await mod.evaluate();
  return { ...mod.namespace, captured };
}

async function assertCheckoutOrigin(host, expected, options = {}) {
  const { createStripeCheckoutSession, captured } = await setup(host, options);
  await createStripeCheckoutSession({
    bookingId: "test-booking",
    amount: 1.25,
    baseAmount: 1,
    tipAmount: 0.25,
    source: "admin_new_booking",
    successPath: "/admin/bookings/test-booking",
    cancelPath: "/admin/bookings/test-booking?existing=1",
    idempotencyKey: "test-key",
    metadata: { flow: "admin_initial_checkout_v1" },
  });
  assert.equal(captured.length, 1);
  const { url, init } = captured[0];
  assert.equal(url, "https://api.stripe.com/v1/checkout/sessions");
  const params = new URLSearchParams(init.body);
  assert.equal(params.get("success_url"), expected + "/admin/bookings/test-booking?stripe=success&session_id={CHECKOUT_SESSION_ID}");
  assert.equal(params.get("cancel_url"), expected + "/admin/bookings/test-booking?existing=1&stripe=cancelled");
  assert.equal(params.get("line_items[0][price_data][unit_amount]"), "125");
  assert.equal(params.get("metadata[base_amount]"), "1.00");
  assert.equal(params.get("metadata[tip_amount]"), "0.25");
  assert.equal(params.get("metadata[flow]"), "admin_initial_checkout_v1");
  assert.equal(init.headers["Idempotency-Key"], "test-key");
}

for (const host of ["bounceparty.us", "www.bounceparty.us", "bouncepartyla.com", "www.bouncepartyla.com"]) {
  test("Checkout returns to " + host, () => assertCheckoutOrigin(host, "https://" + host));
}
test("Forwarded production host works behind proxy", () => assertCheckoutOrigin("internal.netlify.app", "https://bouncepartyla.com", { forwardedHost: "bouncepartyla.com", proto: "http" }));
test("Uppercase trusted host is normalized", () => assertCheckoutOrigin("BOUNCEPARTYLA.COM", "https://bouncepartyla.com"));
for (const host of ["evil.example", "bouncepartyla.com.evil.example", "bouncepartyla.com@evil.example", "bouncepartyla.com,evil.example", "bouncepartyla.com:8080", "deploy-preview--bouncepartybooking.netlify.app"]) {
  test("Unknown host preserves configured fallback: " + host, () => assertCheckoutOrigin(host, "https://bounceparty.us"));
}
test("Local development keeps its local origin", () => assertCheckoutOrigin("localhost:3001", "http://localhost:3001", { proto: "http" }));
test("Other application origin callers retain configured origin", async () => {
  assert.equal(await (await setup("bouncepartyla.com")).getApplicationOrigin(), "https://bounceparty.us");
});
