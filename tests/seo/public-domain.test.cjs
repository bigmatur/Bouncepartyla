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
  assert.equal((result.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  return result.outputText;
}

async function loadRoutes(categories = [], products = []) {
  const context = vm.createContext({});
  const seo = new vm.SourceTextModule(compile("src/lib/seo/public-site.ts"), { context });
  await seo.link(id => { throw new Error("Unexpected SEO import " + id); });
  await seo.evaluate();
  const catalog = new vm.SyntheticModule(
    ["getPublicCatalogCategories", "getPublicCatalogProducts"],
    function () {
      this.setExport("getPublicCatalogCategories", async () => categories);
      this.setExport("getPublicCatalogProducts", async () => products);
    },
    { context }
  );
  async function load(file) {
    const mod = new vm.SourceTextModule(compile(file), { context });
    await mod.link(id => {
      if (id === "@/lib/seo/public-site") return seo;
      if (id === "@/lib/customer/public-catalog") return catalog;
      throw new Error("Unexpected route import " + id);
    });
    await mod.evaluate();
    return mod.namespace.default;
  }
  return {
    seo: seo.namespace,
    sitemap: await load("src/app/sitemap.ts"),
    robots: await load("src/app/robots.ts"),
  };
}

test("sitemap contains only canonical .com URLs with encoded catalog slugs", async () => {
  const { sitemap } = await loadRoutes(
    [{ slug: "bubble-house" }, { slug: "soft play" }],
    [{ public_slug: "casa-blanca" }, { public_slug: "party & play" }]
  );
  const urls = Array.from(await sitemap(), entry => entry.url);
  assert.deepEqual(urls, [
    origin + "/", origin + "/catalog", origin + "/Blog",
    origin + "/customdecor", origin + "/PrivacyPolicy", origin + "/TermsOfService",
    origin + "/catalog/bubble-house", origin + "/catalog/soft%20play",
    origin + "/product/casa-blanca", origin + "/product/party%20%26%20play",
  ]);
  assert.equal(new Set(urls).size, urls.length);
  assert.ok(urls.every(url => new URL(url).origin === origin));
});

test("robots advertises the .com sitemap and preserves private exclusions", async () => {
  const { robots } = await loadRoutes();
  const result = robots();
  assert.equal(result.sitemap, origin + "/sitemap.xml");
  assert.equal(result.rules.allow, "/");
  assert.deepEqual(Array.from(result.rules.disallow), [
    "/admin/", "/account/", "/driver/", "/api/", "/book/", "/booking/",
  ]);
});

test("public SEO helpers use the same origin and paths as the sitemap", async () => {
  const { seo, sitemap } = await loadRoutes(
    [{ slug: "bubble-house" }], [{ public_slug: "casa-blanca" }]
  );
  const urls = Array.from(await sitemap(), entry => entry.url);
  assert.equal(seo.PUBLIC_SEO_ORIGIN, origin);
  assert.ok(urls.includes(seo.publicSeoUrl(seo.publicCategorySeoPath("bubble-house"))));
  assert.ok(urls.includes(seo.publicSeoUrl(seo.publicProductSeoPath("casa-blanca"))));
});

test("page metadata and structured data reference shared SEO paths", () => {
  const layout = read("src/app/layout.tsx");
  assert.match(layout, /metadataBase: new URL\(PUBLIC_SEO_ORIGIN\)/);
  assert.doesNotMatch(layout, /canonical:/);
  assert.match(layout, /robots: \{ index: false, follow: true \}/);
  for (const [file, canonical] of [
    ["src/app/page.tsx", "/"],
    ["src/app/catalog/page.tsx", "/catalog"],
    ["src/app/Blog/page.tsx", "/Blog"],
    ["src/app/customdecor/page.tsx", "/customdecor"],
    ["src/app/PrivacyPolicy/page.tsx", "/PrivacyPolicy"],
    ["src/app/TermsOfService/page.tsx", "/TermsOfService"],
  ]) {
    assert.ok(read(file).includes('canonical: "' + canonical + '"'), file);
    assert.match(read(file), /robots:\s*\{\s*index: true,\s*follow: true,?\s*\}/, file);
  }
  const home = read("src/app/page.tsx");
  assert.equal(home.match(/url: publicSeoUrl\("\/"\)/g)?.length, 2);
  assert.ok(home.includes('publicSeoUrl("/")}#website'));
  assert.ok(home.includes('publicSeoUrl("/")}#localbusiness'));
  const product = read("src/app/product/[slug]/page.tsx");
  assert.ok(product.includes("canonical: publicProductSeoPath(product?.public_slug || slug)"));
  assert.ok(product.includes("const canonicalUrl = publicSeoUrl(publicProductSeoPath(product.public_slug || slug));"));
  assert.equal(product.match(/url: canonicalUrl,/g)?.length, 2);
  assert.ok(product.includes("robots: { index: Boolean(product), follow: true }"));
  const category = read("src/app/catalog/[categorySlug]/page.tsx");
  assert.ok(category.includes("robots: { index: Boolean(category), follow: true }"));
  assert.ok(category.includes("canonical: publicCategorySeoPath(category?.slug || categorySlug)"));
  for (const source of [layout, home, product, category]) {
    assert.doesNotMatch(source, /https:\/\/bounceparty\.us/);
  }
});

test("permanent legacy redirects keep both hosts and never target operational routes", async () => {
  const config = require(path.join(root, "next.config.js"));
  const redirects = await config.redirects();
  const expected = {
    "/BubbleHouse": "/catalog/bubble-house",
    "/slidecombo": "/catalog/bounce-slide-combo",
    "/minibouncehouse": "/catalog/mini-bounce-houses",
    "/sets": "/catalog/sets",
    "/bouncehouses": "/catalog/bounce-house",
    "/softplay": "/catalog/soft-play",
    "/bounceparty": "/product/bounce-party",
    "/allproducts": "/catalog",
    "/photozone": "/customdecor",
    "/minijumperwithslidesmallballpit": "/product/mini-jumper-slide-small-ball-pit",
    "/bubblebouncehouse": "/product/bubble-bounce-house",
    "/dreamslidecastlehalfsoftplay": "/product/dream-slide-castle-half-soft-play",
    "/princesscastlewithslide": "/product/princess-castle-with-slide",
    "/whitecastlethreeinone": "/product/white-castle-3-in-1",
    "/chateaublancbubblehouse": "/product/chateau-blanc",
  };
  assert.equal(redirects.length, Object.keys(expected).length);
  for (const redirect of redirects) {
    assert.equal(redirect.destination, expected[redirect.source], redirect.source);
    assert.equal(redirect.permanent, true);
    assert.match(redirect.source, /^\/[a-zA-Z0-9]+$/);
    assert.match(redirect.destination, /^\/(catalog|product|customdecor)(\/[a-z0-9-]+)?$/);
    assert.equal(redirect.has, undefined);
  }
});
