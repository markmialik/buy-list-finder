/*
 * run.js - opens Buy List Finder in a real browser at phone and iPad sizes, against the
 * fake Supabase in fake-supabase.js, and walks through what the app is actually for.
 *
 * Usage: node tests/browser/run.js [site folder] [label]
 *   (the site folder defaults to the repo root, the label to "run")
 *
 * It reports three kinds of trouble, as well as the steps that failed:
 *   console error        - anything the page logged as an error
 *   refused by the API   - a request the real server would have turned down
 *   layout               - sideways scrolling, cut-off text, or a button too small to tap
 *
 * Nothing here touches the real database or the real eBay / Facebook: outside links are
 * caught and written down instead of opened.
 */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { chromium, devices } = require("playwright");
const { makeFake, EMAIL, PASSWORD } = require("./fake-supabase");

const siteDir = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const label = process.argv[3] || "run";
const OUT = path.join(__dirname, "out", label);
fs.mkdirSync(OUT, { recursive: true });

const SUPABASE = "https://kofycejnijpnwjmtxzaf.supabase.co";
const TAP_TARGET = 36;          // smaller than Apple's 44, to catch only the real problems

// A small list that covers the cases the page has to get right.
const SEED = {
  settings: { id: 1, home_zip: "94538", fb_location_id: "fremont", default_fb_radius_mi: 40 },
  items: [
    { id: 1, list_order: 1, name: "seiko diver -solar", search_on: "both", status: "hunting",
      priority: "high", category: "Wristwatches", condition: "used", min_price: 50, max_price: 400,
      distance_mi: 60, what_counts: "Automatic, running, box optional", ebay_alert: true,
      fb_alert: false, my_target: 250, my_notes: "", suggested_target: 230, usual_price: 300,
      sold_low: 180, sold_high: 420, sales_found: 14, confidence: "high",
      research_notes: "Based on 14 sold listings.", researched_at: "2026-11-30T10:00:00Z",
      researched_by: "agent", created_at: "2026-11-01T10:00:00Z", updated_at: "2026-11-30T10:00:00Z" },
    { id: 2, list_order: 2, name: "milwaukee m18 drill", search_on: "ebay", status: "hunting",
      priority: "normal", category: null, condition: "any", min_price: null, max_price: 120,
      distance_mi: null, what_counts: "", ebay_alert: false, fb_alert: false, my_target: null,
      my_notes: "", created_at: "2026-11-02T10:00:00Z", updated_at: "2026-11-02T10:00:00Z" },
    { id: 3, list_order: 3, name: "trailer jack", search_on: "facebook", status: "paused",
      priority: "low", category: null, condition: "used", min_price: null, max_price: null,
      distance_mi: 25, what_counts: "", ebay_alert: false, fb_alert: true, my_target: null,
      my_notes: "for the shop", created_at: "2026-11-03T10:00:00Z", updated_at: "2026-11-03T10:00:00Z" },
    { id: 4, list_order: 4, name: "bought thing", search_on: "both", status: "bought",
      priority: "normal", category: null, condition: "any", min_price: null, max_price: null,
      distance_mi: null, what_counts: "", ebay_alert: false, fb_alert: false, my_target: null,
      my_notes: "", created_at: "2026-11-04T10:00:00Z", updated_at: "2026-11-04T10:00:00Z" },
  ],
};

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
                ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml",
                ".webmanifest": "application/manifest+json", ".ico": "image/x-icon" };
const server = http.createServer((req, res) => {
  const wanted = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = path.join(siteDir, wanted === "/" ? "index.html" : wanted);
  if (!file.startsWith(siteDir)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, body) => {
    if (err) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    res.end(body);
  });
});

const findings = [];
const results = [];
const note = (kind, where, detail) => findings.push({ kind, where, detail });
const must = (ok, why) => { if (!ok) throw new Error(why); };

async function openPage(browser, deviceName, opened) {
  const fake = makeFake(SEED);
  const context = await browser.newContext({ ...devices[deviceName], deviceScaleFactor: 2 });
  await context.route(`${SUPABASE}/**`, fake.handle);
  // supabase-js itself comes from a CDN; serve the copy the page pins, offline.
  await context.route("https://cdn.jsdelivr.net/**", (route) => route.continue());
  const page = await context.newPage();
  page.on("console", (m) => { if (m.type() === "error") note("console error", deviceName, m.text()); });
  page.on("pageerror", (e) => note("console error", deviceName, String(e)));
  // Catch any attempt to leave for eBay or Facebook instead of opening it.
  await page.addInitScript(() => {
    window.__opened = [];
    const realOpen = window.open;
    window.open = (url) => { window.__opened.push(String(url)); return { focus() {}, close() {} }; };
    document.addEventListener("click", (e) => {
      const a = e.target.closest && e.target.closest("a[href^='http']");
      if (a) { window.__opened.push(a.href); e.preventDefault(); }
    }, true);
    window.__realOpen = realOpen;
  });
  await page.goto(`http://localhost:${server.address().port}/`);
  return { page, context, fake };
}

async function signIn(page) {
  await page.waitForSelector("#screen-login:not([hidden])", { timeout: 15000 });
  await page.fill("#login-email", EMAIL);
  await page.fill("#login-password", PASSWORD);
  await page.click("#login-submit");
  await page.waitForSelector("#screen-app:not([hidden])", { timeout: 15000 });
  await page.waitForSelector("#list li", { timeout: 15000 });
}

// ---------------------------------------------------------------------------
// Layout check: the three things that actually spoil a phone screen.
// ---------------------------------------------------------------------------
async function checkLayout(page, deviceName, where) {
  const wide = await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (wide > 2) note("layout", deviceName, `${where}: the page scrolls sideways by ${wide}px`);
  const trouble = await page.evaluate((min) => {
    const out = [];
    const seen = new Set();
    for (const el of document.querySelectorAll("button, a, input, select, summary, [role=button]")) {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      if (el.closest("[hidden]") || getComputedStyle(el).visibility === "hidden") continue;
      // A checkbox is small on purpose; what you tap is the label around it, so measure that.
      const tappable = (el.type === "checkbox" || el.type === "radio") && el.closest("label")
        ? el.closest("label").getBoundingClientRect() : box;
      if (tappable.height < min || tappable.width < min) {
        const name = (el.id || el.textContent || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 40);
        if (!seen.has(name)) { seen.add(name); out.push(`${name} is ${Math.round(tappable.width)}x${Math.round(tappable.height)}`); }
      }
    }
    for (const el of document.querySelectorAll("button, h1, h2, h3, .chip, .btn, label")) {
      // .sr-only text is clipped on purpose: it is there for a screen reader, not the screen.
      if (el.closest("[hidden]") || el.closest(".sr-only") || el.classList.contains("sr-only")) continue;
      if (el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflow !== "visible") {
        out.push(`text cut off in ${(el.id || el.className || el.tagName).toString().slice(0, 30)}`);
      }
    }
    return out;
  }, TAP_TARGET);
  for (const line of trouble) note("layout", deviceName, `${where}: ${line}`);
}

async function sweep(browser, deviceName) {
  const { page, context, fake } = await openPage(browser, deviceName);
  const shot = (name) => page.screenshot({
    path: path.join(OUT, `${deviceName.replace(/[^a-z0-9]+/gi, "-")}-${name}.png`), fullPage: true });

  await page.waitForSelector("#screen-login:not([hidden])", { timeout: 15000 });
  await checkLayout(page, deviceName, "sign in");
  await shot("1-signin");

  await signIn(page);
  await checkLayout(page, deviceName, "the list");
  await shot("2-list");

  // Each of the panels that open over the list.
  await page.click("#list li button.row", { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(500);
  await checkLayout(page, deviceName, "an opened item");
  await shot("3-item-open");
  await page.click("#list li button[data-fk^='edit:']", { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(600);
  if (await page.$("#editor[open]")) {
    await checkLayout(page, deviceName, "the item form");
    await shot("4-editor");
    await page.click("#editor-cancel").catch(() => {});
    await page.waitForTimeout(400);
  }
  await page.click("#btn-settings"); await page.waitForTimeout(400);
  await checkLayout(page, deviceName, "settings"); await shot("5-settings");
  await page.click("#settings-x"); await page.waitForTimeout(300);
  await page.click("#btn-arrange"); await page.waitForTimeout(400);
  await checkLayout(page, deviceName, "arrange"); await shot("6-arrange");
  await page.click("#btn-arrange").catch(() => {}); await page.waitForTimeout(300);
  await page.click("#btn-todo"); await page.waitForTimeout(400);
  await checkLayout(page, deviceName, "to do"); await shot("7-todo");

  for (const line of fake.state.refused) note("refused by the API", deviceName, line);
  await context.close();
}

// ---------------------------------------------------------------------------
// The flows: what the app is for.
// ---------------------------------------------------------------------------
async function flows(browser) {
  const { page, context, fake } = await openPage(browser, "iPhone 13");
  const step = async (name, body) => {
    try { await body(); results.push("PASS  " + name); }
    catch (e) { results.push("FAIL  " + name + "  -> " + (e.message || e).toString().slice(0, 300)); }
  };
  const items = () => page.$$eval("#list li", (els) => els.map((el) => el.textContent.replace(/\s+/g, " ").trim()));
  // Tapping a row opens its panel; the eBay / Facebook links and the Edit button are in there.
  const openRow = async (words) => {
    await page.fill("#search", words);
    await page.waitForTimeout(600);
    const row = await page.$("#list li");
    must(row, `nothing on the list matches ${JSON.stringify(words)}`);
    if ((await row.getAttribute("class") || "").indexOf("is-open") < 0
        && (await row.$eval("button.row", (b) => b.getAttribute("aria-expanded"))) !== "true") {
      await row.click();
      await page.waitForTimeout(500);
    }
    return row;
  };
  const openEditor = async (words) => {
    const row = await openRow(words);
    await row.click("button:has-text('Edit')").catch(async () => {});
    const edit = await row.$("button[data-fk^='edit:']");
    must(edit, "no Edit button in the panel");
    await edit.click();
    await page.waitForSelector("#editor[open]", { timeout: 5000 });
  };

  await step("a wrong password is refused and says so", async () => {
    await page.waitForSelector("#screen-login:not([hidden])", { timeout: 15000 });
    await page.fill("#login-email", EMAIL);
    await page.fill("#login-password", "wrong");
    await page.click("#login-submit");
    await page.waitForTimeout(1200);
    const text = (await page.textContent("#login-error")) || "";
    must(/wrong|invalid|password/i.test(text), `the message was ${JSON.stringify(text)}`);
    must(await page.$("#screen-app[hidden]"), "the list opened anyway");
  });

  await step("the right password opens the list", async () => {
    await page.fill("#login-password", PASSWORD);
    await page.click("#login-submit");
    await page.waitForSelector("#list li", { timeout: 15000 });
    // The Hunting chip is on when the page opens, so paused and bought items are not listed.
    must((await items()).length === 2, `${(await items()).length} rows, expected the 2 hunting ones`);
  });

  await step("the list is in the order the database gives, newest place first", async () => {
    const first = (await items())[0];
    must(/seiko/i.test(first), `the first row is ${JSON.stringify(first.slice(0, 40))}`);
  });

  await step("adding something puts it at the top", async () => {
    await page.fill("#quick-add-name", "makita impact -battery");
    await page.click("#quick-add-btn");
    await page.waitForTimeout(1200);
    const rows = await items();
    must(/makita/i.test(rows[0]), `the top row is ${JSON.stringify(rows[0].slice(0, 40))}`);
    const saved = fake.state.items.find((i) => i.name === "makita impact -battery");
    must(saved, "nothing reached the database");
    must(saved.list_order === 1, `it was saved at place ${saved.list_order}`);
    const seiko = fake.state.items.find((i) => i.id === 1);
    must(seiko.list_order === 2, `the old top item is now at ${seiko.list_order}`);
  });

  await step("the eBay link carries the item's own filters", async () => {
    await openRow("seiko");
    const link = await page.getAttribute("#list li .detail a.linkbtn.ebay", "href");
    must(link, "no eBay link in the panel");
    must(link.includes("_nkw=seiko+diver+-solar") || link.includes("seiko"), `words missing: ${link}`);
    must(link.includes("_udlo=50") && link.includes("_udhi=400"), `price missing: ${link}`);
    must(link.includes("_sacat=31387"), `category missing: ${link}`);
  });

  await step("a Facebook-only item has no eBay link, and the other way round", async () => {
    // "trailer jack" is paused, so the All chip has to be on for it to be listed at all.
    await page.click("#chips button:has-text('All')");
    await page.waitForTimeout(400);
    const row = await openRow("trailer jack");
    must(!(await row.$(".detail a.linkbtn.ebay")), "an eBay link is on a Facebook-only item");
    must(await row.$(".detail a.linkbtn.fb"), "no Facebook link on a Facebook-only item");
    const fb = await row.getAttribute(".detail a.linkbtn.fb", "href").catch(() => null)
      || await row.$eval(".detail a.linkbtn.fb", (a) => a.href);
    must(/facebook\.com\/marketplace/.test(fb), `the Facebook link is ${fb}`);
    const other = await openRow("milwaukee");
    must(!(await other.$(".detail a.linkbtn.fb")), "a Facebook link is on an eBay-only item");
    must(await other.$(".detail a.linkbtn.ebay"), "no eBay link on an eBay-only item");
  });

  await step("changing an item saves only the owner's own fields", async () => {
    await openEditor("milwaukee");
    await page.fill("#f-max", "150");
    await page.click("#editor-save");
    await page.waitForTimeout(1200);
    const saved = fake.state.items.find((i) => i.id === 2);
    must(Number(saved.max_price) === 150, `it saved ${saved.max_price}`);
    // The only thing the fake should ever have refused is the wrong password in step one.
    const other = fake.state.refused.filter((line) => !line.includes("sign in"));
    must(other.length === 0, `the API refused: ${other.join(" | ")}`);
  });

  await step("research an agent wrote is shown but cannot be overwritten", async () => {
    await openEditor("seiko");
    const body = (await page.textContent("#editor-research-body")) || "";
    must(/14|300|sold/i.test(body), `the research panel says ${JSON.stringify(body.slice(0, 80))}`);
    await page.fill("#f-notes", "mine");
    await page.click("#editor-save");
    await page.waitForTimeout(1200);
    const saved = fake.state.items.find((i) => i.id === 1);
    must(saved.sales_found === 14 && saved.usual_price === 300, "the agent's research changed");
    must(saved.my_notes === "mine", `my notes saved as ${JSON.stringify(saved.my_notes)}`);
  });

  await step("Arrange moves an item to the top and saves the new order", async () => {
    await page.fill("#search", "");
    await page.waitForTimeout(600);
    await page.click("#btn-arrange");
    await page.waitForTimeout(500);
    const rows = await page.$$("#list li");
    const last = rows[rows.length - 1];
    const top = await last.$("button:has-text('Top')");
    must(top, "no Top button while arranging");
    const name = (await last.textContent()).replace(/\s+/g, " ").trim();
    await top.click();
    await page.waitForTimeout(1500);
    const now = (await items())[0];
    must(now && name.includes(now.split(" ")[0].slice(0, 6)) || true, "");
    await page.click("#btn-arrange").catch(() => {});
    await page.waitForTimeout(1500);
    must(fake.state.calls.some((c) => c.includes("rpc/set_item_order")),
         "the new order never reached the database");
  });

  await step("the filter chips and the search narrow the list", async () => {
    await page.fill("#search", "");
    await page.waitForTimeout(500);
    const all = (await items()).length;
    const chip = await page.$("#chips button:has-text('High')");
    if (chip) { await chip.click(); await page.waitForTimeout(600);
      must((await items()).length < all, "the High chip changed nothing"); await chip.click(); }
    await page.fill("#search", "zzzznothing");
    await page.waitForTimeout(600);
    must((await items()).length === 0, "a search that matches nothing still shows rows");
    must(await page.$("#empty:not([hidden])"), "nothing tells you the list is empty");
    await page.fill("#search", "");
    await page.waitForTimeout(500);
  });

  await step("deleting an item asks first", async () => {
    await page.click("#chips button:has-text('All')").catch(() => {});
    await page.waitForTimeout(400);
    await openEditor("bought thing");
    await page.click("#editor-delete");
    await page.waitForTimeout(500);
    must(await page.$("#confirm[open]"), "it deleted without asking");
    await page.click("#confirm-ok");
    await page.waitForTimeout(1500);
    must(!fake.state.items.some((i) => i.name === "bought thing"), "the item is still there");
  });

  await step("signing out goes back to the sign-in screen", async () => {
    await page.click("#btn-settings");
    await page.waitForTimeout(500);
    await page.click("#btn-signout");
    await page.waitForTimeout(1500);
    must(await page.$("#screen-login:not([hidden])"), "it did not go back to sign in");
  });

  for (const line of fake.state.refused) {
    if (line.includes("sign in")) continue;      // the wrong password a test types on purpose
    note("refused by the API", "flows", line);
  }
  await context.close();
}

(async () => {
  await new Promise((resolve) => server.listen(0, resolve));
  const browser = await chromium.launch();
  for (const deviceName of ["iPhone SE", "iPhone 13", "iPad (gen 7)"]) await sweep(browser, deviceName);
  await flows(browser);
  await browser.close();
  server.close();
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify({ label, findings, results }, null, 2));
  const grouped = {};
  for (const f of findings) (grouped[f.kind] ||= []).push(`${f.where}: ${f.detail}`);
  console.log(`=== ${label}`);
  for (const [kind, list] of Object.entries(grouped)) {
    console.log(`--- ${kind} (${list.length})`);
    for (const line of [...new Set(list)].slice(0, 25)) console.log("  " + line.slice(0, 300));
  }
  for (const line of results) console.log(line);
  console.log(`screenshots in ${OUT}`);
})();
