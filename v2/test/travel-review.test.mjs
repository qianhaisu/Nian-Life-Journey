import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  isOutsideHomeZone,
  extractLocationCoords,
  detectTravelWindows,
  recordTravelReviewOutcomes,
  readTravelReviewLedger,
} from "../scripts/editor/travel-review.mjs";
import { mergeTravelEssays, tripEssay } from "../lib/travel/essay.ts";
import { formatPipelineMarkdown } from "../scripts/editor/pipeline-status.mjs";

const HOME_ZONE = { latMin: 30.05, latMax: 30.50, lngMin: 119.85, lngMax: 120.45 };
const PLACES = [
  { id: "cn-zj-wenzhou", name: "温州", lat: 28.00, lng: 120.70 },
  { id: "cn-zj-qiandaohu", name: "千岛湖", lat: 29.60, lng: 119.03 },
];
const ALIASES = [
  { alias: "温州", id: "cn-zj-wenzhou", name: "温州" },
  { alias: "千岛湖", id: "cn-zj-qiandaohu", name: "千岛湖" },
];

test("extractLocationCoords parses escaped and unescaped WeChat location coordinates", () => {
  assert.deepEqual(
    extractLocationCoords("\\[位置\\] 蒲沙塆西南683米 (28\\.403183,120\\.728089)"),
    { lat: 28.403183, lng: 120.728089 },
  );
  assert.deepEqual(
    extractLocationCoords("[位置] 东钱湖 (29.749214,121.674260)"),
    { lat: 29.749214, lng: 121.67426 },
  );
  assert.equal(extractLocationCoords("没有位置坐标"), null);
  assert.equal(extractLocationCoords("[位置] Null (0,0)"), null);
  assert.equal(isOutsideHomeZone(28.403183, 120.728089, HOME_ZONE), true);
  assert.equal(isOutsideHomeZone(30.319, 120.035, HOME_ZONE), false);
});

test("detectTravelWindows catches GPS trips, location-pin trips, and text-only hotel trips, subtracts covered trips, and reopens on new evidence", (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "nianlife-travel-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, "travel-review-ledger.json");

  const base = detectTravelWindows({
    from: "2026-12-01",
    through: "2026-12-23",
    geoRows: [
      { mediaAssetId: "a1", day: "2026-12-10", latitude: 29.60, longitude: 119.03 },
      { mediaAssetId: "a2", day: "2026-12-10", latitude: 29.61, longitude: 119.04 },
    ],
    locationMessages: [
      { id: "loc1", day: "2026-12-04", time: "16:04", text: "[位置] 蒲沙塆 (28.403183,120.728089)" },
      { id: "loc2", day: "2026-12-08", time: "10:00", text: "[位置] 杭州某处 (30.27,120.15)" },
    ],
    travelMessages: [
      { id: "txt1", day: "2026-12-19", time: "14:19", speaker: "妈妈", text: "张小年一进乐园，最门口的这块地方就够他玩一下午了" },
      { id: "txt2", day: "2026-12-19", time: "21:46", speaker: "妈妈", text: "千岛湖没有" },
      { id: "txt-noise", day: "2026-12-15", time: "10:00", speaker: "妈妈", text: "[链接] 千岛湖亲子酒店超值预售套餐 https://example.com" },
    ],
    coveredTrips: [
      { id: "codex-2026-12-wenzhou", from: "2026-12-04", to: "2026-12-06" },
    ],
    ledgerWindows: {},
    homeZone: HOME_ZONE,
    places: PLACES,
    aliases: ALIASES,
  });

  // 12-04 covered by trip, 12-08 inside homeZone, 12-15 link noise ignored
  assert.deepEqual(base.pendingWindows.map((w) => w.key), ["2026-12-10..2026-12-10", "2026-12-19..2026-12-19"]);
  assert.deepEqual(base.pendingWindows[0].evidenceTypes, ["geo"]);
  assert.equal(base.pendingWindows[0].placeHints[0].name, "千岛湖");
  assert.deepEqual(base.pendingWindows[1].evidenceTypes, ["text"]);

  // Dismiss 12-10 with current fingerprint -> no longer pending
  const w10 = base.pendingWindows[0];
  recordTravelReviewOutcomes(ledgerPath, {
    windows: [{ from: w10.from, to: w10.to, status: "adult_only", reason: "大人出差" }],
    fingerprints: { [w10.key]: w10.evidenceFingerprint },
  });
  const ledger = readTravelReviewLedger(ledgerPath);
  const afterDismiss = detectTravelWindows({
    from: "2026-12-09",
    through: "2026-12-12",
    geoRows: [
      { mediaAssetId: "a1", day: "2026-12-10", latitude: 29.60, longitude: 119.03 },
      { mediaAssetId: "a2", day: "2026-12-10", latitude: 29.61, longitude: 119.04 },
    ],
    ledgerWindows: ledger.windows,
    homeZone: HOME_ZONE,
    places: PLACES,
    aliases: ALIASES,
  });
  assert.equal(afterDismiss.pendingCount, 0);

  // Add one new photo on 12-10 -> fingerprint changes -> automatically reopened!
  const reopened = detectTravelWindows({
    from: "2026-12-09",
    through: "2026-12-12",
    geoRows: [
      { mediaAssetId: "a1", day: "2026-12-10", latitude: 29.60, longitude: 119.03 },
      { mediaAssetId: "a2", day: "2026-12-10", latitude: 29.61, longitude: 119.04 },
      { mediaAssetId: "a3", day: "2026-12-10", latitude: 29.61, longitude: 119.04 },
    ],
    ledgerWindows: ledger.windows,
    homeZone: HOME_ZONE,
    places: PLACES,
    aliases: ALIASES,
  });
  assert.equal(reopened.pendingCount, 1);
  assert.equal(reopened.pendingWindows[0].status, "pending_reopen");
});

test("mergeTravelEssays overlays month-scoped essays without rebuilding and rejects cross-month or duplicate tripIds", () => {
  const bundled = [
    { tripId: "base-trip", from: "2026-08-01", to: "2026-08-02", basis: "旧", title: "旧篇", paragraphs: ["一", "二"] },
  ];
  const monthOk = {
    month: "2026-12",
    days: [],
    travelEssays: [
      {
        tripId: "live-trip",
        from: "2026-12-24",
        to: "2026-12-26",
        basis: "年末回老家。",
        basisTitle: "年末回老家",
        title: "炉火边的小手",
        paragraphs: ["第一段", "第二段"],
        paragraphMedia: [["m1"], ["m2"]],
        photoCaptions: { m1: "伸手烤暖", m2: "院里抬头笑" },
      },
    ],
  };
  const merged = mergeTravelEssays([monthOk], bundled);
  assert.equal(merged.length, 2);
  const found = tripEssay({ id: "live-trip", from: "2026-12-24", to: "2026-12-26", title: "年末回老家", summary: "年末回老家。", kind: "hometown", placeIds: ["cn-zj-wenzhou"], evidence: ["e"] }, merged);
  assert.equal(found.authored, true);
  assert.equal(found.title, "炉火边的小手");
  assert.deepEqual(found.paragraphMedia, [["m1"], ["m2"]]);

  assert.throws(() => mergeTravelEssays([{ month: "2026-11", days: [], travelEssays: monthOk.travelEssays }], bundled), /wrong month/);
  assert.throws(() => mergeTravelEssays([{ month: "2026-08", days: [], travelEssays: bundled }], bundled), /duplicate tripId/);
});

test("formatPipelineMarkdown includes travelReview summary when present", () => {
  const md = formatPipelineMarkdown({
    today: "2026-12-24",
    overallHealthy: false,
    lastCompletedStage: "5_editorial_review",
    rdsWatermarkDay: "2026-12-23",
    processedThroughDay: "2026-12-23",
    latestPublishedDay: "2026-12-23",
    currentFailure: { stage: "5b_travel_review", reason: "待复核旅行线索窗口：2026-12-24..2026-12-24" },
    recoveryAction: "运行 travel-review.mjs scan",
    stages: {
      rdsOssSync: { rdsMaxCapturedAt: "2026-12-23 21:00:00" },
      travelReview: { ok: false, pendingCount: 1, latestTrip: { title: "周末去千岛湖", from: "2026-12-19", to: "2026-12-20" }, mediaGeoLatestExif: "2026:12:06 15:46:00", mediaGeoTotal: 1500 },
    },
    days: [],
  });
  assert.match(md, /旅行线索复核/);
  assert.match(md, /待复核 1 个窗口/);
  assert.match(md, /2026:12:06 15:46:00/);
});
