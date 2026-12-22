const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../..");
const source = fs.readFileSync(path.join(root, "src/lib/booking/text-only-option-edit.ts"), "utf8");
const ts = require("typescript");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  reportDiagnostics: true,
});
assert.equal((compiled.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
const mod = { exports: {} };
new Function("module", "exports", compiled.outputText)(mod, mod.exports);
const { buildTextOnlyChanges } = mod.exports;
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const a = { id: id(1), item_id: id(2), group_id: id(3), option_id: id(4), expected_text: "Alice\nPink" };
const b = { ...a, id: id(5), item_id: id(6), expected_text: null };
function form(x = "Alice\r\nPink", y = "") {
  const f = new FormData();
  f.append("text_" + a.id, x); f.append("text_" + b.id, y);
  return f;
}
assert.deepEqual(buildTextOnlyChanges([a,b], form()), []);
assert.deepEqual(buildTextOnlyChanges([a,b], form("  ", "  Blue  ")), [
  {...a,text:""}, {...b,text:"Blue"},
]);
assert.deepEqual(buildTextOnlyChanges([a,b], form("Alice\r\nPink", "🎈")), [{...b,text:"🎈"}]);
assert.throws(() => buildTextOnlyChanges([a,b], form("x", "a".repeat(1001))));
assert.throws(() => buildTextOnlyChanges([a,b], form("x", "a\u0001b")));
assert.throws(() => buildTextOnlyChanges([a,a], form()));
const extra = form(); extra.append("text_"+id(99),"x");
assert.throws(() => buildTextOnlyChanges([a,b], extra));
const duplicate = form(); duplicate.append("text_"+a.id,"x");
assert.throws(() => buildTextOnlyChanges([a,b], duplicate));
const missing = form(); missing.delete("text_"+b.id);
assert.throws(() => buildTextOnlyChanges([a,b], missing));
const file = form(); file.set("text_"+a.id,new Blob(["x"]));
assert.throws(() => buildTextOnlyChanges([a,b], file));
assert.throws(() => buildTextOnlyChanges(Array(201).fill(a), form()));
const route = fs.readFileSync(path.join(root,"src/app/admin/bookings/[id]/edit-option-text/actions.ts"),"utf8");
assert.match(route,/requireStaffPermission\(supabase, "bookings.view"\)/);
assert.match(route,/requireStaffPermission\(supabase, "bookings.edit"\)/);
assert.match(route,/supabase.rpc\("admin_update_booking_option_texts"/);
assert.doesNotMatch(route,/createServiceClient|updateBookingItemsAction|\.from\(/);
console.log("PASS: text-only scope, exact identities, unchanged historical text, line endings, clearing, validation, strict forms and RPC wiring");
console.log("NOTE: SQL transaction and RLS must pass disposable PostgreSQL and staging tests separately.");
