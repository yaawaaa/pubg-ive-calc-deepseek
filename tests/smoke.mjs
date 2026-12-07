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
  // Freeze the campaign clock so expiry behaviour is deterministic.
  window.__SUPPLY_BAY_NOW__ = new Date("2026-12-07T12:00:00+08:00").getTime();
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
  await page.locator(`.index-nav [data-tab='${tab}']`).click();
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

  // Theme toggle light -> dark and persists on reload.
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  assert.equal(
    await page.locator(".top-strip").evaluate((el) => getComputedStyle(el).backgroundColor),
    "rgb(255, 255, 255)",
    "Light theme must cover the top strip"
  );
  assert.equal(
    await page.locator(".plan-page").evaluate((el) => getComputedStyle(el).backgroundColor),
    "rgb(251, 252, 253)",
    "Light theme must cover the fixed plan"
  );
  assert.equal(
    await page.locator(".top-strip").evaluate((el) => getComputedStyle(el, "::after").content),
    "none",
    "The strip must not draw a stray brand underline"
  );
  await page.locator("#themeToggle").click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  assert.equal(
    await page.locator(".top-strip").evaluate((el) => getComputedStyle(el).backgroundColor),
    "rgb(7, 7, 10)",
    "Dark theme must cover the top strip"
  );
  await page.reload({ waitUntil: "networkidle" });
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  await page.locator("#themeToggle").click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");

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
  assert.equal(await page.locator("#origSharedHint").count(), 0, "Duplicate Original IVE callout must be gone");
  assert.equal(await page.locator("#squadOnlyStatsWrap").isVisible(), false);
  assert.equal(
    await page.locator('[data-inc="invTickets"]').getAttribute("aria-label"),
    "Increase Original IVE tickets in inventory",
    "Stepper ARIA must follow the active banner"
  );
  await openTab("events");
  assert.equal(
    await page.locator("#panelEvents .event-toolbar").isVisible(),
    false,
    "Original IVE must hide the THE SQUAD event filters"
  );
  await openTab("stats");
  assert.equal(await page.locator('input[type="range"]').count(), 0, "Sliders must be replaced by numeric fields");
  assert.equal(await page.locator("#btnApplyPlan").isVisible(), true);

  // Inventory numeric edit updates total pulls and persists across reload.
  await page.locator("#num_invTickets").fill("4");
  await page.locator("#num_invTickets").dispatchEvent("input");
  assert.equal(await page.locator("#sumPulls").textContent(), "4");
  await page.reload({ waitUntil: "networkidle" });
  assert.equal(await page.locator("#sumPulls").textContent(), "4");

  // Reset opens the in-app confirmation, then returns both banners to 0 / 85.
  await page.locator("#btnReset").click();
  assert.equal(await page.locator("#confirmResetModal").isVisible(), true, "Reset must use the in-app confirmation");
  await page.locator("#cancelResetBtn").click();
  assert.equal(await page.locator("#sumPulls").textContent(), "4", "Cancel must leave progress untouched");
  await page.locator("#btnReset").click();
  await page.locator("#confirmResetBtn").click();
  assert.equal(await page.locator("#sumPulls").textContent(), "0");

  // Pre-Dec 16 vs Dec 22 Reward 2 G-Coin split.
  await switchBanner("squad");
  await openTab("events");
  await page.locator("#todo_egg_0 [data-val='plan']").click();
  await page.locator("#todo_egg_1 [data-val='plan']").click();
  await page.locator("#todo_one_drops [data-val='plan']").click();
  await openTab("stats");
  await page.locator("#num_currentGCoin").fill("2000");
  await page.locator("#num_currentGCoin").dispatchEvent("input");
  await page.locator("[data-opt='novIveCargoComp'][data-val='plan']").click();
  await page.locator("#num_novIveUniqueItems").fill("2");
  await page.locator("#num_novIveUniqueItems").dispatchEvent("input");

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

  // 4 focused tabs only; static plan ledger & Best Move Right Now never mutate on toggles.
  await openTab("overview");
  assert.equal(await page.locator("[data-tab='plan']").count(), 0);
  assert.equal(await page.locator("#staticPlanGrid .plan-stage").count(), 2);
  const planText = await page.locator("#staticPlanGrid").textContent();
  assert.match(planText, /100 \+ 300 \+ 1,000 \+ 500 \+ 400 \+ 400 = 2,700/);
  assert.match(planText, /3,750 − 2,700 = 1,050 G-Coin needed/);
  assert.match(planText, /2,000 \+ 1,000 \+ 400 \+ 400 \+ 500 = 4,300/);
  assert.match(planText, /Step 2 800 \+ Step 3 1,875 = 2,675 → 1,625 spare/);
  assert.match(await page.locator("#staticPlanGrid .actions-block").first().textContent(), /Best Move Right Now/);
  const planHtmlBefore = await page.locator("#staticPlanGrid").innerHTML();
  assert.ok((await page.locator("#countdownGrid .countdown-card").count()) >= 1);

  // Plan recommended leaves Optional events on To do, keeps the static plan unchanged, no strikethrough.
  await openTab("events");
  assert.equal(await page.locator("#lblFreeCount").textContent(), "20 recommended • 2 optional");
  assert.equal(await page.locator(".todo-tier-mark").count(), 20, "Recommended rows use a quiet check mark, not 20 shouty badges");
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
  assert.equal(await page.locator("#todo_chk_0").evaluate((el) => getComputedStyle(el).opacity), "1", "Done rows must stay full contrast");
  assert.equal(await page.locator("#todo_one_born .todo-tier-badge").textContent(), "Optional (2+ friends)");

  // Skipped calendar days use muted styling, never a line-through.
  await page.evaluate(() => {
    state.goldenEggSkipDays["2026-12-07"] = true;
    updateAll(false);
  });
  assert.equal(
    await page.locator("#eggday_2026-12-07").evaluate((el) => getComputedStyle(el).textDecorationLine.includes("line-through")),
    false,
    "Expected no strikethrough on skipped Golden Egg days"
  );

  await openTab("overview");
  assert.equal(await page.locator("#staticPlanGrid").innerHTML(), planHtmlBefore, "Static plan must never change");

  // One-click Apply The Plan changes choices only — never owned inventory.
  await page.locator("#btnReset").click();
  await page.locator("#confirmResetBtn").click();
  await openTab("stats");
  assert.equal(await page.locator("#num_invTickets").inputValue(), "0");
  await page.locator("#btnApplyPlan").click();
  const applied = await page.evaluate(() => ({
    step2: state.squad.step2,
    step3: state.squad.step3,
    step4: state.orig.step4,
    passPgc: state.passPgc,
    nov: state.novIveCargoComp,
    trade: state.squad.tradeMode,
    draw: state.squad.gcoinDrawMode,
    tickets: state.squad.invTickets,
    gcoin: state.currentGCoin
  }));
  assert.equal(applied.step2, "plan");
  assert.equal(applied.step3, "plan");
  assert.equal(applied.step4, "plan");
  assert.equal(applied.passPgc, "plan");
  assert.equal(applied.nov, "plan");
  assert.equal(applied.trade, "keep750");
  assert.equal(applied.draw, "none");
  assert.equal(applied.tickets, 0, "Apply The Plan must not touch owned tickets");
  assert.equal(applied.gcoin, 0, "Apply The Plan must not touch owned G-Coin");

  // Expired events are marked, disabled, and skipped by Plan recommended.
  await page.evaluate(() => {
    window.__SUPPLY_BAY_NOW__ = new Date("2026-12-20T12:00:00+08:00").getTime();
    state = structuredClone(DEFAULT_STATE);
    buildControls();
    renderTimeline();
    updateAll(false);
  });
  await openTab("events");
  assert.equal(await page.locator("#todo_sup_0").evaluate((el) => el.classList.contains("is-expired")), true);
  assert.equal((await page.locator("#todo_sup_0 .badge-err").textContent()).trim(), "Expired");
  assert.equal(await page.locator("#todo_sup_0 [data-val='plan']").isDisabled(), true);
  await page.locator("#btnPlanRecommended").click();
  assert.equal(await page.evaluate(() => getTaskStatus("sup_0")), "todo");
  assert.equal(await page.evaluate(() => getTaskStatus("egg_0")), "todo");
  assert.equal(await page.evaluate(() => getTaskStatus("egg_2")), "plan", "Future events should still plan");

  // Dialog accessibility: Sync opens with focus on token input and Escape restores opener focus.
  await page.locator("#btnSync").click();
  assert.equal(await page.locator("#syncModal").evaluate((el) => !el.classList.contains("hidden")), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#syncModal").evaluate((el) => el.classList.contains("hidden")), true);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "btnSync");

  // The fixed plan page stays visible while the desk swaps views.
  await openTab("stats");
  assert.equal(await page.locator("#planPage").isVisible(), true, "Plan page must stay visible beside the desk");
  assert.equal(await page.locator("#staticPlanGrid").isVisible(), true, "Static plan must stay visible on desktop");

  // News opens as a wire sheet over the desk, not as another panel.
  await openTab("news");
  assert.equal(await page.locator("#newsSheet").isVisible(), true, "Expected the news sheet to open");
  assert.equal(await page.locator("#newsScrim").isVisible(), true, "Expected the news scrim");
  assert.ok((await page.locator("#newsList .news-item").count()) >= 1, "Expected rendered news items");
  assert.equal(await page.locator("#newsBrief").isHidden(), false, "Expected seeded AI news briefing");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#newsSheet").isHidden(), true, "Escape must close the news sheet");

  // Clean reset at end + responsive overflow check across 320px..1280px.
  await page.locator("#btnReset").click();
  await page.locator("#confirmResetBtn").click();
  await openTab("overview");
  for (const [width, height] of [[320, 640], [390, 844], [768, 1024], [1120, 800], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(overflow, false, `Horizontal overflow detected at ${width}px`);
    if (width <= 1120) {
      const scoreCols = await page.locator(".scoreboard").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      assert.equal(scoreCols, 2, `Scoreboard should use a 2x2 grid at ${width}px`);
    }
    if (width > 980) {
      const shell = await page.evaluate(() => {
        const desk = document.getElementById("desk");
        const plan = document.querySelector(".plan-scroll");
        return {
          bodyOverflow: getComputedStyle(document.body).overflowY,
          docScrolls: document.documentElement.scrollHeight > window.innerHeight + 1,
          deskScrolls: desk.scrollHeight > desk.clientHeight + 1,
          planScrolls: plan.scrollHeight > plan.clientHeight + 1
        };
      });
      assert.equal(shell.bodyOverflow, "hidden", `Document must not scroll at ${width}px`);
      assert.equal(shell.docScrolls, false, `Only the desk may scroll at ${width}px`);
      assert.equal(shell.deskScrolls, true, `The desk must own vertical scrolling at ${width}px`);
      assert.equal(shell.planScrolls, true, `The plan must scroll independently at ${width}px`);
    }
    if (width <= 980) {
      assert.equal(await page.locator("#staticPlanGrid").isHidden(), true, `Plan should be collapsed at ${width}px`);
      assert.equal(
        await page.locator("#planPage").evaluate((el) => getComputedStyle(el).position),
        "sticky",
        `Plan summary should stay pinned at ${width}px`
      );
      await page.locator("#planToggle").click();
      assert.equal(await page.locator("#staticPlanGrid").isVisible(), true, `Plan should expand at ${width}px`);
      assert.equal(
        await page.locator("#planPage").evaluate((el) => getComputedStyle(el).position),
        "static",
        `Expanded plan should scroll with the page at ${width}px`
      );
      await page.locator("#planToggle").click();
      assert.equal(await page.locator("#staticPlanGrid").isHidden(), true, `Plan should collapse again at ${width}px`);
    }
  }

  assert.deepEqual(pageErrors, [], `Uncaught page errors: ${pageErrors.join("; ")}`);
  assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join("; ")}`);
  assert.deepEqual(failedRequests, [], `Same-origin request failures: ${failedRequests.join("; ")}`);
  console.log("All SUPPLY BAY smoke tests passed.");
} finally {
  await browser.close();
}
