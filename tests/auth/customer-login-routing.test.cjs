const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "../..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const origin = "https://bouncepartyla.com";

let ts;
try { ts = require("typescript"); } catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
}
function compile(file) {
  const source = read(file);
  if (!ts) return require("node:module").stripTypeScriptTypes(source);
  const result = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.equal((result.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error).length, 0, file);
  return result.outputText;
}

async function setup(options = {}) {
  const calls = [];
  const context = vm.createContext({ URL, URLSearchParams, console: { error() {}, warn() {} } });
  const modules = new Map();
  const supabase = {
    auth: {
      async exchangeCodeForSession(code) {
        calls.push(["exchange", code]);
        return { error: options.sessionError || null };
      },
      async verifyOtp(input) {
        calls.push(["verify", input.token_hash, input.type]);
        return { error: options.sessionError || null };
      },
      async getUser() { return { data: { user: { id: "qa-user", user_metadata: {} } } }; },
      async signOut() { calls.push(["signOut"]); return { error: null }; },
      async signInWithPassword(input) {
        calls.push(["password", input.email]);
        return { error: options.passwordError || null };
      },
      async signInWithOtp(input) {
        calls.push(["otp", input.email, input.options.emailRedirectTo, input.options.shouldCreateUser]);
        return { error: null };
      },
    },
    async rpc(name) {
      calls.push(["rpc", name]);
      return {
        data: options.activation || { success: true, status: "already_linked" },
        error: options.activationError || null,
      };
    },
    from(table) {
      // getUnifiedAccess queries these tables to resolve role and landing page.
      let value = null;
      if (table === "profiles") value = {
        id: "qa-profile",
        role: options.role || "customer",
        is_active: true,
        customer_id: "qa-customer",
        default_interface: options.role === "driver" ? "driver" : options.role ? "admin" : "customer",
      };
      const chain = {
        select() { return chain; }, eq() { return chain; }, or() { return chain; },
        limit() { return chain; },
        maybeSingle: async () => ({ data: value, error: null }),
        in: async () => ({ data: [], error: null }),
      };
      return chain;
    },
  };

  const sources = {
    "@/lib/auth/customer-login-path": "src/lib/auth/customer-login-path.ts",
    "@/lib/auth/access": "src/lib/auth/access.ts",
    "./access-shared": "src/lib/auth/access-shared.ts",
  };
  const redirect = (destination) => { throw new Error("REDIRECT:" + destination); };
  const mocks = {
    "server-only": {},
    "next/server": { NextResponse: { redirect: (url, init) => ({ url: String(url), status: init?.status || 307 }) } },
    "next/navigation": { redirect },
    "@/lib/supabase/server": { createClient: async () => supabase },
    "@/lib/supabase/service": { createServiceClient: () => { throw new Error("Unexpected service client"); } },
    "@/lib/legal/documents": { PRIVACY_POLICY_VERSION: "test", TERMS_OF_SERVICE_VERSION: "test" },
    "@/lib/auth/request-origin": { getAuthRequestOrigin: async () => options.origin || origin },
  };
  function sourceModule(file) {
    if (!modules.has(file)) modules.set(file, new vm.SourceTextModule(compile(file), { context, identifier: file }));
    return modules.get(file);
  }
  function link(id) {
    if (sources[id]) return sourceModule(sources[id]);
    const values = mocks[id];
    if (!values) throw new Error("Unexpected module " + id);
    if (!modules.has(id)) {
      modules.set(id, new vm.SyntheticModule(Object.keys(values), function () {
        for (const [name, value] of Object.entries(values)) this.setExport(name, value);
      }, { context }));
    }
    return modules.get(id);
  }
  async function load(file) {
    const mod = sourceModule(file);
    if (mod.status === "unlinked") await mod.link(link);
    if (mod.status === "linked") await mod.evaluate();
    return mod.namespace;
  }
  return { calls, load };
}

function callbackRequest(next, params = { code: "qa-code" }, host = origin) {
  const url = new URL("/auth/customer/callback", host);
  if (next !== undefined) url.searchParams.set("next", next);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return { url: url.href };
}

async function runCallback(next, options = {}, params, host) {
  const { load, calls } = await setup(options);
  const route = await load("src/app/auth/customer/callback/route.ts");
  const result = await route.GET(callbackRequest(next, params, host));
  return { ...result, target: new URL(result.url), calls };
}

for (const host of ["https://bouncepartyla.com", "https://bounceparty.us", "https://www.bouncepartyla.com", "https://www.bounceparty.us"]) {
  test("customer logout returns to customer login on " + host, async () => {
    const { load, calls } = await setup();
    const route = await load("src/app/auth/signout/route.ts");
    const response = await route.POST({ url: host + "/auth/signout?mode=customer&next=https://evil.example" });
    const target = new URL(response.url);
    assert.equal(response.status, 303);
    assert.equal(target.origin, host);
    assert.equal(target.pathname, "/login");
    assert.equal(target.searchParams.get("mode"), "customer");
    assert.equal(target.searchParams.get("next"), "/account");
    assert.deepEqual(calls, [["signOut"]]);
  });
  test("existing customer magic link never lands in admin on " + host, async () => {
    const result = await runCallback("/admin", {}, { code: "qa-code" }, host);
    assert.equal(result.url, host + "/account");
    assert.deepEqual(result.calls, [["exchange", "qa-code"], ["rpc", "activate_customer_account"]]);
  });
}

test("staff and driver logout without customer mode remain unchanged", async () => {
  const { load, calls } = await setup();
  const route = await load("src/app/auth/signout/route.ts");
  assert.equal((await route.POST({ url: origin + "/auth/signout" })).url, origin + "/login");
  assert.equal((await route.GET({ url: origin + "/auth/signout" })).url, origin + "/admin");
  assert.deepEqual(calls, [["signOut"]]);
});

test("both desktop and mobile customer logout forms use customer mode, not staff preview", () => {
  const shell = read("src/components/account/CustomerShell.tsx");
  const formAction = 'action={role === "customer" ? "/auth/signout?mode=customer" : "/auth/signout"}';
  assert.equal(shell.split(formAction).length - 1, 2);
});

test("customer mode defaults to account and preserves safe deep links; staff and driver defaults remain", async () => {
  const { load } = await setup();
  const { resolveLoginContext } = await load("src/lib/auth/customer-login-path.ts");
  for (const [next, mode, expected, customerMode] of [
    [null, "customer", "/account", true],
    ["/admin", "customer", "/account", true],
    ["/account/login", undefined, "/account", true],
    ["/account/messages?thread=qa", undefined, "/account/messages?thread=qa", true],
    [null, undefined, "/admin", false],
    ["/admin/staff", undefined, "/admin/staff", false],
    ["/driver", undefined, "/driver", false],
  ]) {
    const result = resolveLoginContext(next, mode);
    assert.equal(result.nextPath, expected);
    assert.equal(result.customerMode, customerMode);
  }
  const page = read("src/app/login/page.tsx");
  assert.match(page, /resolveLoginContext\(\s*safeNextPath\(params.next\),\s*params.mode,/);
  assert.match(page, /customerMode \? nextPath : params.next/);
  assert.equal((page.match(/name="next"\s+value=\{\s*nextPath\s*\}/g) || []).length, 3);
});

test("normal customer magic-link request keeps shouldCreateUser=false and account callback", async () => {
  const { load, calls } = await setup();
  const action = await load("src/app/account/login/actions.ts");
  const data = new Map([["email", "qa@example.test"], ["next", "/account"]]);
  await assert.rejects(action.requestCustomerLoginCode(data), /REDIRECT:\/login\?sent=1/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["otp", "qa@example.test", origin + "/auth/customer/callback?next=%2Faccount", false]);
});

test("existing customer token-hash flow preserves a customer deep link", async () => {
  const target = "/account/messages?thread=qa";
  const result = await runCallback(target, {}, { type: "magiclink", token_hash: "qa-hash" });
  assert.equal(result.url, origin + target);
  assert.deepEqual(result.calls, [["verify", "qa-hash", "magiclink"], ["rpc", "activate_customer_account"]]);
});

for (const status of ["created_and_linked", "linked"]) {
  test("newly activated customer still creates a password: " + status, async () => {
    const result = await runCallback("/admin", { activation: { success: true, status } }, { type: "signup", token_hash: "qa-hash" });
    assert.equal(result.target.pathname, "/create-password");
    assert.equal(result.target.searchParams.get("next"), "/account");
    assert.deepEqual(result.calls, [["verify", "qa-hash", "signup"], ["rpc", "activate_customer_account"]]);
  });
}

test("customer deep links cannot reach staff routes or external origins", async () => {
  const { load } = await setup();
  const { safeCustomerNextPath } = await load("src/lib/auth/customer-login-path.ts");
  for (const value of [
    undefined, "/admin", "/driver", "//evil.example", "https://evil.example",
    "/accounting", "/account/login", "/account/%6cogin", "/account/%00admin", "/account/../admin", "/account/%2e%2e/driver",
    "/account/%252e%252e/admin", "/account\\..\\admin", "/account/%2f..%2fadmin",
    "/account/%5c..%5cadmin",
  ]) assert.equal(safeCustomerNextPath(value), "/account", String(value));
  for (const value of ["/account", "/account/bookings/qa?tab=payment", "/account/messages?next=%2Faccount"]) {
    assert.equal(safeCustomerNextPath(value), value);
  }
  assert.equal((await runCallback("/account/../admin")).url, origin + "/account");
});

test("missing and expired customer links return to the correct sign-in form", async () => {
  for (const [params, options] of [[{}, {}], [{ code: "expired" }, { sessionError: { message: "expired" } }]]) {
    const result = await runCallback("/account/messages", options, params);
    assert.equal(result.target.pathname, "/login");
    assert.equal(result.target.searchParams.get("mode"), "customer");
    assert.equal(result.target.searchParams.get("next"), "/account/messages");
    assert.match(result.target.searchParams.get("error"), /invalid or has expired/);
    assert.ok(!result.calls.some(call => call[0] === "rpc"));
  }
});

test("activation failures sign out and preserve customer form; staff path remains as before", async () => {
  for (const status of ["customer_not_found", "account_inactive", "multiple_customers"]) {
    const result = await runCallback("/account", { activation: { success: false, status } });
    assert.equal(result.target.pathname, "/login");
    assert.equal(result.target.searchParams.get("mode"), "customer");
    assert.ok(result.target.searchParams.get("error"));
    assert.deepEqual(result.calls.at(-1), ["signOut"]);
  }
  const staff = await runCallback("/admin", {}, {});
  assert.equal(staff.target.pathname, "/login");
  assert.equal(staff.target.searchParams.get("mode"), null);
  const staffAccount = await runCallback("/admin", { activation: { success: false, status: "staff_account" } });
  assert.equal(staffAccount.url, origin + "/admin");
});

for (const [role, next, expected] of [
  ["customer", "/account", "/account"],
  ["customer", "/admin", "/account"],
  ["customer", "/account/messages", "/account/messages"],
  ["super_admin", "/admin", "/admin"],
  ["driver", "/driver", "/driver"],
]) {
  test("password login retains role-aware destination: " + role + " " + next, async () => {
    const { load, calls } = await setup({ role });
    const { loginAction } = await load("src/app/login/actions.ts");
    const data = new Map([["email", "qa@example.test"], ["password", "mock-password"], ["next", next]]);
    await assert.rejects(loginAction(data), error => error.message === "REDIRECT:" + expected);
    assert.deepEqual(calls, [["password", "qa@example.test"]]);
  });
}
