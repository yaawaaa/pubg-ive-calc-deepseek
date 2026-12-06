import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { chromium } from "playwright";

const appJs = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const workerJs = readFileSync(new URL("../sw.js", import.meta.url), "utf8");

// Validate JS syntax before launching Chromium.
new Script(appJs, { filename: "app.js" });
new Script(workerJs, { filename: "sw.js" });

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ serviceWorkers: "block" });
await context.addInitScript(() => {
  if (!sessionStorage.getItem("__smoke_initialized")) {
    localStorage.clear();
    sessionStorage.setItem("__smoke_initialized", "1");
  }
});

const page = await context.newPage();
const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];
page.on("pageerror", (err) => pageErrors.push(err.message));
page.on("console", (msg) => {
  if (msg.type() !== "error") return;
  const text = msg.text();
  const url = msg.location()?.url || "";
  // Third-party news thumbnails or fonts may 403/fail in isolated CI runners; keep same-origin & script errors strict.
  if (url && !url.startsWith("http://127.0.0.1:4173/")) return;
  consoleErrors.push(text);
});
page.on("requestfailed", (req) => {
  if (req.url().startsWith("http://127.0.0.1:4173/")) {
    failedRequests.push(`${req.url()}: ${req.failure()?.errorText}`);
  }
});

async function openTab(tab) {
  await page.locator(`.sidebar [data-tab='${tab}']`).click();
}

async function switchBanner(banner) {
  await openTab("overview");
  await page.locator(banner === "orig" ? "#btnBannerOrig" : "#btnBannerSquad").click();
}

try {
  const res = await page.goto("http://127.0.0.1:4173/", { waitUntil: "networkidle" });
  assert.equal(res?.status(), 200, "Index page must return HTTP 200");
  assert.match(await page.title(), /SUPPLY BAY/i);
  assert.equal(await page.locator("#sumPulls").textContent(), "0");
  assert.equal(await page.locator(".track-rail").getAttribute("aria-valuenow"), "0");

  // Theme toggle dark <-> light and persists on reload.
  await page.locator("#themeToggle").click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  await page.reload({ waitUntil: "networkidle" });
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  await page.locator("#themeToggle").click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");

  // Keyboard arrow on Dashboard switches banner tabs cleanly; Original IVE shows banner-specific labels.
  await openTab("overview");
  await page.locator("#btnBannerSquad").focus();
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.locator("#btnBannerOrig").getAttribute("aria-selected"), "true");

  await openTab("stats");
  for (const [id, expected] of [
    ["lbl_invTickets", "Original IVE tickets in inventory"],
    ["lbl_openedPulls", "Original IVE pulls already opened"],
    ["lbl_ownedTokens", "Original IVE tokens owned"],
    ["lbl_bpBought", "Original IVE Store BP bought"]
  ]) {
    assert.equal((await page.locator(`#${id}`).textContent()).trim(), expected, `Mismatch for ${id}`);
  }
  assert.equal(await page.locator("#row_bpToPlan").isVisible(), true);
  assert.equal(await page.locator("#origSharedHint").isVisible(), true);
  assert.equal(await page.locator("#squadOnlyStatsWrap").isVisible(), false);

  // Inventory numeric edit updates total pulls and persists across reload.
  await page.locator("#num_invTickets").fill("4");
  await page.locator("#num_invTickets").dispatchEvent("input");
  assert.equal(await page.locator("#sumPulls").textContent(), "4");
  await page.reload({ waitUntil: "networkidle" });
  assert.equal(await page.locator("#sumPulls").textContent(), "4");

  // Reset confirmation returns both banners to 0 / 85.
  page.once("dialog", (d) => d.accept());
  await page.locator("#btnReset").click();
  assert.equal(await page.locator("#sumPulls").textContent(), "0");

  // Test Pre-Dec 16 vs Dec 22 Reward 2 G-Coin split:
  // Wallet permanent 2,000 + Golden Egg W1+W2 (800) + Add Drops (500) + Nov Reward 1 (1,000) = 4,300 Pre-Dec 16;
  // Nov Reward 2 (2 unique items = 2,000 Dec 22 Bonus G-Coin) stays for THE SQUAD only.
  await switchBanner("squad");
  await openTab("events");
  await page.locator("#todo_egg_0 [data-val='plan']").click();
  await page.locator("#todo_egg_1 [data-val='plan']").click();
  await page.locator("#todo_one_drops [data-val='plan']").click();
  await openTab("stats");
  await page.locator("#num_currentGCoin").fill("2000");
  await page.locator("#num_currentGCoin").dispatchEvent("input");
  await page.locator("[data-opt='novIveCargoComp'][data-val='plan']").click();
  await page.locator("#rng_novIveUniqueItems").fill("2");
  await page.locator("#rng_novIveUniqueItems").dispatchEvent("input");

  // Original IVE Step 4 = Plan spends 3,750 -> leaves 550 for THE SQUAD (+ 2,000 Reward 2 = 2,550 in SQUAD).
  await switchBanner("orig");
  await openTab("stats");
  assert.match(await page.locator("#origPoolBannerNote").textContent(), /4,300 G-Coin/);
  await page.locator("[data-step='step4'][data-val='plan']").click();
  assert.equal(await page.locator("#sumGCoin").textContent(), "550");

  await switchBanner("squad");
  assert.match(await page.locator("#gcoinWindowNote").textContent(), /3,750/);
  assert.match(await page.locator("#sumGCoinStatus").textContent(), /2,550 in/);

  await switchBanner("orig");
  await openTab("stats");
  await page.locator("[data-step='step4'][data-val='bought']").click();

  await switchBanner("squad");
  assert.doesNotMatch(await page.locator("#gcoinWindowNote").textContent(), /reserved for Original IVE/);

  // Detailed AI-ready copy summary builds cleanly with all key sections (4-tab UI without Action Plan).
  const copySummary = await page.evaluate(() => buildProgressSummary());
  assert.match(copySummary, /\[SHARED ACCOUNT WALLET\]/);
  assert.match(copySummary, /\[BANNER 1: ORIGINAL IVE/);
  assert.match(copySummary, /\[BANNER 2: THE SQUAD/);
  assert.match(copySummary, /\[FREE EVENTS CHECKLIST/);
  assert.match(copySummary, /\[GOLDEN EGG WEB EVENT\]/);
  assert.doesNotMatch(copySummary, /\[ACTION PLAN CHECKLIST/);

  // 4 focused tabs only (no Action plan tab); static plan ledger & Best Move Right Now never mutate on toggles.
  await openTab("overview");
  assert.equal(await page.locator("[data-tab='plan']").count(), 0);
  assert.equal(await page.locator("#staticPlanGrid .advisor-box").count(), 2);
  assert.match(await page.locator("#staticPlanGrid .advisor-ledger").first().textContent(), /1,050 G-Coin needed/);
  assert.match(await page.locator("#staticPlanGrid .advisor-move").first().textContent(), /Best Move Right Now/);
  const planHtmlBefore = await page.locator("#staticPlanGrid").innerHTML();
  assert.ok((await page.locator("#countdownGrid .countdown-card").count()) >= 1);

  // Plan recommended on Free events leaves Optional events on To do, keeps static plan unchanged, and has no strikethrough even on Done.
  await openTab("events");
  assert.equal(await page.locator("#btnPlanRecommended").isVisible(), true);
  await page.locator("#btnPlanRecommended").click();
  assert.equal(await page.evaluate(() => getTaskStatus("one_vault")), "plan");
  assert.equal(await page.evaluate(() => getTaskStatus("egg_2")), "plan");
  assert.equal(await page.evaluate(() => getTaskStatus("one_born")), "todo");
  assert.equal(await page.evaluate(() => getTaskStatus("one_heat")), "todo");
  await page.locator("#todo_chk_0 [data-val='done']").click();
  const titleDecoTodo = await page.locator("#todo_one_born .todo-title").evaluate((el) => getComputedStyle(el).textDecorationLine);
  const titleDecoDone = await page.locator("#todo_chk_0 .todo-title").evaluate((el) => getComputedStyle(el).textDecorationLine);
  assert.equal(titleDecoTodo.includes("line-through"), false, "Expected no strikethrough on Free events titles");
  assert.equal(titleDecoDone.includes("line-through"), false, "Expected no strikethrough on Done Free events titles");
  assert.equal(await page.locator("#todo_one_born .todo-tier-badge").textContent(), "Optional (2+ friends)");
  await openTab("overview");
  assert.equal(await page.locator("#staticPlanGrid").innerHTML(), planHtmlBefore, "Static plan must never change");

  // Dialog accessibility: Sync opens with focus on token input and Escape restores opener focus.
  await page.locator("#btnSync").click();
  assert.equal(await page.locator("#syncModal").evaluate((el) => !el.classList.contains("hidden")), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#syncModal").evaluate((el) => el.classList.contains("hidden")), true);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "btnSync");

  // News panel renders items and AI briefing.
  await openTab("news");
  assert.ok((await page.locator("#newsList .news-item").count()) >= 1, "Expected rendered news items");
  assert.equal(await page.locator("#newsBrief").isHidden(), false, "Expected seeded AI news briefing");

  // Clean reset at end + responsive overflow check across 320px..1280px.
  page.once("dialog", (d) => d.accept());
  await page.locator("#btnReset").click();
  await openTab("overview");
  for (const [width, height] of [[320, 640], [390, 844], [768, 1024], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(overflow, false, `Horizontal overflow detected at ${width}px`);
  }

  assert.deepEqual(pageErrors, [], `Uncaught page errors: ${pageErrors.join("; ")}`);
  assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join("; ")}`);
  assert.deepEqual(failedRequests, [], `Same-origin request failures: ${failedRequests.join("; ")}`);
  console.log("All SUPPLY BAY smoke tests passed.");
} finally {
  await browser.close();
}
