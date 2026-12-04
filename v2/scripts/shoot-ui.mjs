#!/usr/bin/env node
/**
 * Dual-Viewport Playwright Visual QA & UX Invariant Verifier for Nianlife V2 (Direction C)
 *
 * Usage:
 *   node v2/scripts/shoot-ui.mjs --base-url http://127.0.0.1:3000 --out-dir <abs-path>
 *
 * Captures 1440x900 (desktop) and 390x844 (mobile) viewport screenshots across:
 *   - / (Home)
 *   - /memory (Chronicle directory)
 *   - /memory/2026/08 (or first available month discovered from /memory) + mobile scrolled state
 *   - First day/event detail discovered from that month (or /memory)
 *   - /travel (verifies default `visited` atlas view)
 *   - /mom-reports + mobile charts scrolled state
 *
 * Asserts DOM & UX invariants on every route/viewport:
 *   1. Original bright daylight background (`rgb(243, 245, 249)` / `#F3F5F9`)
 *   2. Zero horizontal scroll overflow (`scrollWidth <= innerWidth`)
 *   3. Mobile month page has zero `.month-cal-floatbar` and at most 1 fixed bottom bar,
 *      with `#site-header-mobile-slot` populated when scrolled past inline calendar
 *   4. 原则三: zero `+N` photo count overlays in `.pg-more`
 *   5. `/travel` without `?view=plan` renders `visited` (`TravelAtlas`) by default
 *   6. Mobile `/mom-reports` `.mr-sleep-labels` font-size >= 13px (0.8125rem+)
 */

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

function printHelp() {
  console.log(
    [
      "Usage: node v2/scripts/shoot-ui.mjs --base-url http://127.0.0.1:PORT --out-dir <abs-path> [--no-fail]",
      "",
      "Options:",
      "  --base-url <url>     Base URL of running Nianlife V2 server (default: http://127.0.0.1:3000)",
      "  --out-dir <path>     Output directory for PNG screenshots and shoot-report.json (outside repo)",
      "  --allow-in-repo      Allow writing screenshots inside the repository (default: false)",
      "  --no-fail            Exit 0 even if a DOM UX invariant fails (still recorded in report)",
      "  --help               Show this help message",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  let baseUrl = "http://127.0.0.1:3000";
  let outDir = "";
  let allowInRepo = false;
  let noFail = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--allow-in-repo") {
      allowInRepo = true;
    } else if (arg === "--no-fail") {
      noFail = true;
    } else if (arg === "--base-url" && argv[i + 1]) {
      baseUrl = argv[++i];
    } else if (arg.startsWith("--base-url=")) {
      baseUrl = arg.slice("--base-url=".length);
    } else if (arg === "--out-dir" && argv[i + 1]) {
      outDir = argv[++i];
    } else if (arg.startsWith("--out-dir=")) {
      outDir = arg.slice("--out-dir=".length);
    }
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    outDir: outDir ? path.resolve(outDir) : "",
    allowInRepo,
    noFail,
    help,
  };
}

function isInsideRepo(targetPath) {
  const rel = path.relative(REPO_ROOT, path.resolve(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function settlePage(page) {
  await page
    .evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await Promise.race([
          document.fonts.ready,
          new Promise((resolve) => setTimeout(resolve, 2500)),
        ]);
      }
      const imgs = Array.from(document.querySelectorAll("img")).filter((img) => {
        const rect = img.getBoundingClientRect();
        return rect.bottom > 0 && rect.top < window.innerHeight;
      });
      await Promise.race([
        Promise.all(
          imgs.map((img) =>
            img.complete
              ? Promise.resolve()
              : new Promise((resolve) => {
                  img.addEventListener("load", resolve, { once: true });
                  img.addEventListener("error", resolve, { once: true });
                }),
          ),
        ),
        new Promise((resolve) => setTimeout(resolve, 3500)),
      ]);
    })
    .catch(() => {});
  await page.waitForTimeout(350);
}

async function evaluateUxInvariants(page, { slug, viewportKind }) {
  return page.evaluate(
    ({ routeSlug, vpKind }) => {
      const docEl = document.documentElement;
      const bodyStyle = getComputedStyle(document.body);

      const scrollWidth = docEl.scrollWidth;
      const innerWidth = window.innerWidth;
      const noHorizontalOverflow = scrollWidth <= innerWidth + 1;

      const backgroundColor = bodyStyle.backgroundColor;
      const daylightBackgroundOk = backgroundColor === "rgb(243, 245, 249)";

      const floatBarCount = document.querySelectorAll(".month-cal-floatbar").length;

      // Count visible fixed bottom bars across the viewport bottom
      const fixedBottomBars = Array.from(document.querySelectorAll("nav, div, aside, footer")).filter(
        (el) => {
          const s = getComputedStyle(el);
          if (
            s.position !== "fixed" ||
            s.display === "none" ||
            s.visibility === "hidden" ||
            Number(s.opacity) === 0
          ) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return (
            r.height >= 28 &&
            r.width >= 120 &&
            r.bottom >= window.innerHeight - 120 &&
            r.top >= window.innerHeight * 0.6
          );
        },
      );

      // 原则三: check `.pg-more` never renders `+N` or `共 N 张`
      const badCountOverlays = Array.from(document.querySelectorAll(".pg-more")).filter((el) =>
        /\+\s*\d+|共\s*\d+/.test(el.textContent || ""),
      ).length;

      let travelDefaultsToVisited = true;
      if (routeSlug === "travel") {
        travelDefaultsToVisited =
          Boolean(document.querySelector(".travel-atlas")) &&
          !document.querySelector(".wp-shell");
      }

      let mobileSleepLabelsReadable = true;
      let mobileSleepFontSizePx = null;
      if (routeSlug === "mom-reports" && vpKind === "mobile") {
        const sleepList = document.querySelector(".mr-sleep-labels");
        if (sleepList) {
          mobileSleepFontSizePx = parseFloat(getComputedStyle(sleepList).fontSize);
          mobileSleepLabelsReadable = mobileSleepFontSizePx >= 13;
        }
      }

      const mobileHeaderSlotText =
        document.getElementById("site-header-mobile-slot")?.textContent?.trim() || "";
      const hasMonthCalendarRail = Boolean(document.querySelector(".month-calendar-rail"));

      return {
        scrollWidth,
        innerWidth,
        noHorizontalOverflow,
        backgroundColor,
        daylightBackgroundOk,
        floatBarCount,
        fixedBottomBarCount: fixedBottomBars.length,
        mobileBottomBarOk: floatBarCount === 0 && (vpKind !== "mobile" || fixedBottomBars.length <= 1),
        zeroPhotoCountOverlays: badCountOverlays === 0,
        travelDefaultsToVisited,
        mobileSleepFontSizePx,
        mobileSleepLabelsReadable,
        mobileHeaderSlotText,
        hasMonthCalendarRail,
      };
    },
    { routeSlug: slug, vpKind: viewportKind },
  );
}

async function discoverRoutes(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  let monthPath = "/memory/2026/08";
  let dayPath = null;

  try {
    await page.goto(`${baseUrl}/memory`, { waitUntil: "domcontentloaded", timeout: 25000 });
    await settlePage(page);
    const monthLinks = await page.evaluate(() =>
      Array.from(document.querySelectorAll('a[href^="/memory/"]'))
        .map((a) => a.getAttribute("href") || "")
        .filter((href) => /^\/memory\/\d{4}\/\d{2}$/.test(href)),
    );

    const probeResp = await page.goto(`${baseUrl}/memory/2026/08`, {
      waitUntil: "domcontentloaded",
      timeout: 25000,
    });
    if (!probeResp || probeResp.status() >= 400) {
      if (monthLinks.length > 0) {
        monthPath = monthLinks[0];
        await page.goto(`${baseUrl}${monthPath}`, { waitUntil: "domcontentloaded", timeout: 25000 });
      }
    }
    await settlePage(page);

    const dayCandidates = await page.evaluate(() =>
      Array.from(document.querySelectorAll("a[href]"))
        .map((a) => a.getAttribute("href") || "")
        .filter(
          (href) =>
            /^\/memory\/\d{4}\/\d{2}\/\d{2}$/.test(href) || /^\/events\/[^/?#]+$/.test(href),
        ),
    );
    if (dayCandidates.length > 0) {
      dayPath = dayCandidates[0];
    } else {
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 25000 });
      await settlePage(page);
      const homeCandidates = await page.evaluate(() =>
        Array.from(document.querySelectorAll("a[href]"))
          .map((a) => a.getAttribute("href") || "")
          .filter(
            (href) =>
              /^\/memory\/\d{4}\/\d{2}\/\d{2}$/.test(href) || /^\/events\/[^/?#]+$/.test(href),
          ),
      );
      dayPath = homeCandidates[0] || null;
    }
  } finally {
    await context.close();
  }

  return [
    { slug: "home", path: "/" },
    { slug: "memory", path: "/memory" },
    { slug: "month", path: monthPath },
    ...(dayPath ? [{ slug: "day", path: dayPath }] : []),
    { slug: "travel", path: "/travel" },
    { slug: "mom-reports", path: "/mom-reports" },
  ];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (!opts.outDir) {
    console.error("Error: --out-dir <abs-path> is required. Run with --help for usage.");
    process.exit(2);
  }
  if (!opts.allowInRepo && isInsideRepo(opts.outDir)) {
    console.error(
      `Error: --out-dir (${opts.outDir}) is inside the repository (${REPO_ROOT}). Pass an outside path (e.g. brain/<id>/screenshots_dir_c) or --allow-in-repo.`,
    );
    process.exit(2);
  }

  await fs.mkdir(opts.outDir, { recursive: true });

  const viewports = [
    { kind: "desktop", width: 1440, height: 900, deviceScaleFactor: 1 },
    { kind: "mobile", width: 390, height: 844, deviceScaleFactor: 2 },
  ];

  const browser = await chromium.launch({ headless: true });
  const results = [];
  const failures = [];

  try {
    const routes = await discoverRoutes(browser, opts.baseUrl);

    for (const vp of viewports) {
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: vp.deviceScaleFactor,
      });

      try {
        for (const route of routes) {
          const page = await context.newPage();
          const pageErrors = [];
          page.on("pageerror", (err) => pageErrors.push(err.message));

          const targetUrl = `${opts.baseUrl}${route.path}`;
          const resp = await page.goto(targetUrl, {
            waitUntil: "domcontentloaded",
            timeout: 30000,
          });
          const status = resp ? resp.status() : 0;
          await settlePage(page);

          const fileName = `${vp.kind}-${route.slug}.png`;
          const filePath = path.join(opts.outDir, fileName);
          await page.screenshot({ path: filePath, fullPage: false });

          const checks = await evaluateUxInvariants(page, {
            slug: route.slug,
            viewportKind: vp.kind,
          });

          const entryErrors = [];
          if (status >= 400 || status === 0) entryErrors.push(`HTTP_${status}`);
          if (pageErrors.length > 0) entryErrors.push(`PAGEERROR: ${pageErrors.join("; ")}`);
          if (!checks.daylightBackgroundOk) {
            entryErrors.push(`UNEXPECTED_BG_COLOR (${checks.backgroundColor} !== rgb(243, 245, 249))`);
          }
          if (!checks.noHorizontalOverflow) {
            entryErrors.push(`HORIZONTAL_OVERFLOW (${checks.scrollWidth} > ${checks.innerWidth})`);
          }
          if (!checks.mobileBottomBarOk) {
            entryErrors.push(
              `BOTTOM_BAR_COLLISION (floatBars=${checks.floatBarCount}, fixedBottom=${checks.fixedBottomBarCount})`,
            );
          }
          if (!checks.zeroPhotoCountOverlays) {
            entryErrors.push("PRINCIPLE_3_VIOLATION_PHOTO_COUNT_OVERLAY");
          }
          if (!checks.travelDefaultsToVisited) {
            entryErrors.push("TRAVEL_DID_NOT_DEFAULT_TO_VISITED");
          }
          if (!checks.mobileSleepLabelsReadable) {
            entryErrors.push(`MOBILE_SLEEP_FONT_TOO_SMALL (${checks.mobileSleepFontSizePx}px < 13px)`);
          }

          const record = {
            viewport: `${vp.width}x${vp.height}`,
            kind: vp.kind,
            slug: route.slug,
            path: route.path,
            status,
            screenshot: filePath.replace(/\\/g, "/"),
            ok: entryErrors.length === 0,
            errors: entryErrors,
            checks,
          };
          results.push(record);
          if (entryErrors.length > 0) {
            failures.push(`${vp.kind}:${route.slug} -> ${entryErrors.join(", ")}`);
          }

          // Scrolled mobile Month capture verifying `#site-header-mobile-slot` portal trigger & single bottom dock
          if (vp.kind === "mobile" && route.slug === "month") {
            await page.evaluate(() => window.scrollTo({ top: 860, behavior: "instant" }));
            await page.waitForTimeout(350);
            const scrolledFile = path.join(opts.outDir, "mobile-month-scrolled.png");
            await page.screenshot({ path: scrolledFile, fullPage: false });
            const scrolledChecks = await evaluateUxInvariants(page, {
              slug: route.slug,
              viewportKind: vp.kind,
            });
            const scrolledErrors = [];
            if (!scrolledChecks.noHorizontalOverflow) {
              scrolledErrors.push(
                `HORIZONTAL_OVERFLOW (${scrolledChecks.scrollWidth} > ${scrolledChecks.innerWidth})`,
              );
            }
            if (!scrolledChecks.mobileBottomBarOk) {
              scrolledErrors.push(
                `BOTTOM_BAR_COLLISION (floatBars=${scrolledChecks.floatBarCount}, fixedBottom=${scrolledChecks.fixedBottomBarCount})`,
              );
            }
            if (
              scrolledChecks.hasMonthCalendarRail &&
              scrolledChecks.mobileHeaderSlotText.length === 0
            ) {
              scrolledErrors.push("MOBILE_HEADER_CALENDAR_SLOT_EMPTY_ON_SCROLL");
            }
            results.push({
              viewport: `${vp.width}x${vp.height}`,
              kind: "mobile-scrolled",
              slug: "month-scrolled",
              path: route.path,
              status,
              screenshot: scrolledFile.replace(/\\/g, "/"),
              ok: scrolledErrors.length === 0,
              errors: scrolledErrors,
              checks: scrolledChecks,
            });
            if (scrolledErrors.length > 0) {
              failures.push(`mobile:month-scrolled -> ${scrolledErrors.join(", ")}`);
            }
          }

          // Scrolled mobile MomReports capture verifying growth hit links & stepped >=13px sleep list
          if (vp.kind === "mobile" && route.slug === "mom-reports") {
            const scrolledToGrowth = await page.evaluate(() => {
              const el = document.getElementById("growth");
              if (!el) return false;
              el.scrollIntoView({ behavior: "instant", block: "start" });
              return true;
            });
            if (scrolledToGrowth) {
              await page.waitForTimeout(300);
              const growthFile = path.join(opts.outDir, "mobile-mom-reports-charts.png");
              await page.screenshot({ path: growthFile, fullPage: false });
              const growthChecks = await evaluateUxInvariants(page, {
                slug: route.slug,
                viewportKind: vp.kind,
              });
              const growthErrors = [];
              if (!growthChecks.noHorizontalOverflow) {
                growthErrors.push(
                  `HORIZONTAL_OVERFLOW (${growthChecks.scrollWidth} > ${growthChecks.innerWidth})`,
                );
              }
              if (!growthChecks.mobileSleepLabelsReadable) {
                growthErrors.push(
                  `MOBILE_SLEEP_FONT_TOO_SMALL (${growthChecks.mobileSleepFontSizePx}px < 13px)`,
                );
              }
              results.push({
                viewport: `${vp.width}x${vp.height}`,
                kind: "mobile-scrolled",
                slug: "mom-reports-charts",
                path: `${route.path}#growth`,
                status,
                screenshot: growthFile.replace(/\\/g, "/"),
                ok: growthErrors.length === 0,
                errors: growthErrors,
                checks: growthChecks,
              });
              if (growthErrors.length > 0) {
                failures.push(`mobile:mom-reports-charts -> ${growthErrors.join(", ")}`);
              }
            }
          }

          await page.close();
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl: opts.baseUrl,
    outDir: opts.outDir.replace(/\\/g, "/"),
    allPassed: failures.length === 0,
    totalCaptures: results.length,
    failureCount: failures.length,
    failures,
    captures: results,
  };

  const reportPath = path.join(opts.outDir, "shoot-report.json");
  await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.log("=== Nianlife Direction C Dual-Viewport Visual QA Summary ===");
  for (const r of results) {
    console.log(
      `[${r.ok ? "PASS" : "FAIL"}] ${r.kind.padEnd(15)} ${r.slug.padEnd(19)} ${r.path} -> ${r.screenshot}`,
    );
    if (r.errors.length > 0) {
      console.log(`       Errors: ${r.errors.join(" | ")}`);
    }
  }
  console.log(`Report saved: ${reportPath.replace(/\\/g, "/")}`);

  if (failures.length > 0 && !opts.noFail) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("shoot-ui fatal error:", err);
  process.exit(1);
});
