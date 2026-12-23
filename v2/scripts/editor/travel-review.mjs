#!/usr/bin/env node
// Deterministic travel-window detector & evidence-fingerprinted review ledger.
//
// Why this exists:
//   - Quark daily sync populates `media_geo` (EXIF GPS), while WeChat messages carry `[位置]` pins
//     and departure/arrival/destination clues even when no Quark original exists.
//   - Daily story titles follow STYLE.zhang v2 (scene-based, not "抵达温州"), so `lib/travel/sync.ts`
//     regex alone misses real trips (e.g. 2026-12-04 Wenzhou and 2026-12-19 Qiandaohu).
//   - This module inspects a rolling window (default 30 days) across ALL three signals, subtracts
//     days already covered by `lib/travel/trips.json` + production `travelRecords`, and tracks
//     reviewed non-trip decisions (`not_trip` / `adult_only` / `local_hangzhou` / `future_plan`)
//     in an evidence-fingerprinted ledger (`travel-review-ledger.json`). If new GPS pins or chat
//     evidence arrive later for a dismissed window, its fingerprint changes and it automatically
//     reopens as `pending_travel_reopen`.
//
//   node --import tsx scripts/editor/travel-review.mjs scan [--today YYYY-MM-DD] [--lookback-days 30] [--json]
//   node --import tsx scripts/editor/travel-review.mjs record --dismiss <from..to>:<status>:<reason> [--run-id <id>]
//   node --import tsx scripts/editor/travel-review.mjs record --windows <json-or-file> [--run-id <id>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { addDays, shanghaiToday } from "./plan.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const V2_DIR = path.resolve(__dirname, "../..");
const PLACES_PATH = path.join(V2_DIR, "lib/travel/places.json");
const TRIPS_PATH = path.join(V2_DIR, "lib/travel/trips.json");

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export const DEFAULT_TRAVEL_LOOKBACK_DAYS = 30;
export const DISMISS_STATUSES = new Set(["recorded", "not_trip", "adult_only", "local_hangzhou", "future_plan"]);

const DEFAULT_STRONG_TEXT_RE = /(九山公园|出发去|出发回|出发了|返程|回杭州路上|在回.{1,6}路上|在酒店|到酒店|住酒店|酒店乐园|带他出来玩|乐园里|岛湖|登机了|起飞了|落地了|我才出站|服务站|民宿|温泉)/;
const NOISE_MESSAGE_RE = /(\[链接\]|\[小程序\]|https?:\/\/|小红书|大众点评|团购|超值预售|酒店.*套餐|券|次卡|股票|港股|路线来了|吃炒饭|温州话|温州村|炒泡面|返园)/;
const LOCAL_COORD_MSG_RE = /\\?\[位置\\?\]/;
const COORD_PAIR_RE = /\((-?\d{1,3}(?:\\?\.\d+)?)\s*,\s*(-?\d{1,3}(?:\\?\.\d+)?)\)/;

export function loadGazetteer(placesPath = PLACES_PATH) {
  const raw = JSON.parse(fs.readFileSync(placesPath, "utf8"));
  const places = raw.places.filter((p) => p.level === "city" || p.level === "spot");
  const aliases = [];
  for (const p of places) {
    if (p.home) continue;
    for (const a of [p.name, ...(p.aliases ?? [])]) {
      if (a && a.length >= 2) aliases.push({ alias: a, id: p.id, name: p.name });
    }
  }
  aliases.sort((a, b) => b.alias.length - a.alias.length);
  return { homeZone: raw.homeZone, places, aliases };
}

export function loadCuratedTrips(tripsPath = TRIPS_PATH) {
  const raw = JSON.parse(fs.readFileSync(tripsPath, "utf8"));
  return Array.isArray(raw.trips) ? raw.trips : [];
}

export function isOutsideHomeZone(lat, lng, homeZone) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return lat < homeZone.latMin || lat > homeZone.latMax || lng < homeZone.lngMin || lng > homeZone.lngMax;
}

export function extractLocationCoords(text) {
  if (typeof text !== "string" || !LOCAL_COORD_MSG_RE.test(text)) return null;
  const m = text.match(COORD_PAIR_RE);
  if (!m) return null;
  const lat = Number(m[1].replace("\\.", "."));
  const lng = Number(m[2].replace("\\.", "."));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}

function haversineKm(a, b, c, d) {
  const r = Math.PI / 180;
  const x = (c - a) * r;
  const y = (d - b) * r;
  const s = Math.sin(x / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(y / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(s));
}

export function nearestPlace(lat, lng, places) {
  let best = null;
  for (const p of places) {
    const d = haversineKm(lat, lng, p.lat, p.lng);
    if (!best || d < best.d) best = { p, d };
  }
  if (best && best.d <= 80) return { id: best.p.id, name: best.p.name, km: Math.round(best.d) };
  return { id: "unknown-place", name: `未知(${lat.toFixed(3)},${lng.toFixed(3)})`, km: 0 };
}

export function computeTravelWindowFingerprint({
  geoRows = [],
  locationMessages = [],
  travelMessages = [],
  publishedTitles = [],
}) {
  const normGeo = [...geoRows]
    .map((g) => ({ id: g.mediaAssetId ?? g.id, day: g.day, lat: Number(g.latitude).toFixed(4), lng: Number(g.longitude).toFixed(4) }))
    .sort((a, b) => a.day.localeCompare(b.day) || String(a.id).localeCompare(String(b.id)));
  const normLoc = [...locationMessages]
    .map((m) => ({ id: m.id, day: m.day, lat: Number(m.lat).toFixed(4), lng: Number(m.lng).toFixed(4) }))
    .sort((a, b) => a.day.localeCompare(b.day) || String(a.id).localeCompare(String(b.id)));
  const normTxt = [...travelMessages]
    .map((m) => ({ id: m.id, day: m.day, text: String(m.text ?? "").slice(0, 140) }))
    .sort((a, b) => a.day.localeCompare(b.day) || String(a.id).localeCompare(String(b.id)));
  const normTitles = [...publishedTitles].sort();
  return sha256(JSON.stringify({ geo: normGeo, loc: normLoc, txt: normTxt, titles: normTitles }));
}

export function readTravelReviewLedger(ledgerPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    return parsed && typeof parsed === "object" && parsed.windows
      ? parsed
      : { schema: "nianlife.travel-review-ledger/1", updatedAt: null, windows: {} };
  } catch {
    return { schema: "nianlife.travel-review-ledger/1", updatedAt: null, windows: {} };
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

export function windowKey(from, to) {
  return `${from}..${to}`;
}

export function recordTravelReviewOutcomes(ledgerPath, {
  reviewedAt = new Date().toISOString(),
  runId = null,
  windows = [],
  fingerprints = {},
}) {
  const ledger = readTravelReviewLedger(ledgerPath);
  for (const item of windows) {
    if (!item?.from || !item?.to || !/^\d{4}-\d{2}-\d{2}$/.test(item.from) || !/^\d{4}-\d{2}-\d{2}$/.test(item.to) || item.from > item.to) {
      throw new Error(`Invalid travel review window: ${JSON.stringify(item)}`);
    }
    if (!DISMISS_STATUSES.has(item.status)) {
      throw new Error(`Invalid travel review status "${item.status}" (expected ${[...DISMISS_STATUSES].join("|")})`);
    }
    const key = windowKey(item.from, item.to);
    ledger.windows[key] = {
      from: item.from,
      to: item.to,
      status: item.status,
      reason: String(item.reason ?? "").trim() || item.status,
      tripId: item.tripId ?? null,
      evidenceFingerprint: fingerprints[key] ?? item.evidenceFingerprint ?? null,
      reviewedAt,
      runId,
    };
  }
  ledger.updatedAt = reviewedAt;
  writeJsonAtomic(ledgerPath, ledger);
  return ledger;
}

function isNoiseTravelText(text) {
  return !text || NOISE_MESSAGE_RE.test(text);
}

function findMentionedPlaces(text, aliases) {
  if (isNoiseTravelText(text)) return [];
  const hits = [];
  for (const a of aliases) {
    if (text.includes(a.alias) && !hits.includes(a.name)) hits.push(a.name);
  }
  return hits;
}

function buildCoveredDaySet(coveredTrips) {
  const set = new Set();
  for (const trip of coveredTrips) {
    if (!trip?.from || !trip?.to) continue;
    for (let d = trip.from; d <= trip.to; d = addDays(d, 1)) set.add(d);
  }
  return set;
}

function findCoveringLedgerEntry(win, ledgerWindows) {
  const exact = ledgerWindows[windowKey(win.from, win.to)];
  if (exact) return { key: windowKey(win.from, win.to), entry: exact };
  for (const [key, entry] of Object.entries(ledgerWindows)) {
    if (entry && entry.from <= win.from && entry.to >= win.to) {
      return { key, entry };
    }
  }
  return null;
}

/**
 * Pure detector across [from .. through]. Returns all detected windows, pending windows
 * (unreviewed or reopened due to new evidence), and covered windows.
 */
export function detectTravelWindows({
  from,
  through,
  geoRows = [],
  locationMessages = [],
  travelMessages = [],
  publishedTitlesByDay = {},
  coveredTrips = [],
  ledgerWindows = {},
  homeZone,
  places = [],
  aliases = [],
}) {
  const coveredDays = buildCoveredDaySet(coveredTrips);

  const geoByDay = new Map();
  for (const g of geoRows) {
    if (!g?.day || g.day < from || g.day > through) continue;
    if (!isOutsideHomeZone(Number(g.latitude), Number(g.longitude), homeZone)) continue;
    const list = geoByDay.get(g.day) ?? [];
    list.push(g);
    geoByDay.set(g.day, list);
  }

  const locByDay = new Map();
  for (const m of locationMessages) {
    if (!m?.day || m.day < from || m.day > through) continue;
    const coords = Number.isFinite(m.lat) && Number.isFinite(m.lng) ? { lat: m.lat, lng: m.lng } : extractLocationCoords(m.text);
    if (!coords || !isOutsideHomeZone(coords.lat, coords.lng, homeZone)) continue;
    const list = locByDay.get(m.day) ?? [];
    list.push({ ...m, lat: coords.lat, lng: coords.lng });
    locByDay.set(m.day, list);
  }

  const txtByDay = new Map();
  for (const m of travelMessages) {
    if (!m?.day || m.day < from || m.day > through) continue;
    const rawText = String(m.text ?? "").replace(/\s+/g, " ").trim();
    if (isNoiseTravelText(rawText)) continue;
    const mentioned = findMentionedPlaces(rawText, aliases);
    const strongHit = DEFAULT_STRONG_TEXT_RE.test(rawText);
    if (!mentioned.length && !strongHit) continue;
    const list = txtByDay.get(m.day) ?? [];
    list.push({ ...m, text: rawText, mentionedPlaces: mentioned, strongHit });
    txtByDay.set(m.day, list);
  }

  const flaggedDays = [];
  for (let d = from; d <= through; d = addDays(d, 1)) {
    if (coveredDays.has(d)) continue;
    const g = geoByDay.get(d) ?? [];
    const l = locByDay.get(d) ?? [];
    const t = txtByDay.get(d) ?? [];
    const dayTitle = publishedTitlesByDay[d] ?? "";
    const titlePlaces = findMentionedPlaces(dayTitle, aliases);

    // Threshold:
    // - hard evidence: >=2 outside-homeZone EXIF photos, OR any outside-homeZone WeChat [位置] pin
    // - soft evidence: 1 outside-homeZone photo paired with any text cue, OR >=2 strong/place text clues,
    //   OR a published day title naming a non-home place, OR a strong hotel/playground/departure clue
    const hardGeo = g.length >= 2 || (g.length >= 1 && (l.length > 0 || t.length > 0));
    const hardLoc = l.length >= 1;
    const strongTxt = t.some((x) => x.strongHit) || t.length >= 2 || titlePlaces.length > 0;
    if (hardGeo || hardLoc || strongTxt) flaggedDays.push(d);
  }

  const grouped = [];
  for (const day of flaggedDays) {
    const prev = grouped.at(-1);
    if (prev && addDays(prev.to, 1) >= day) {
      prev.to = day;
      prev.days.push(day);
    } else {
      grouped.push({ from: day, to: day, days: [day] });
    }
  }

  const windows = grouped.map((w) => {
    const winGeo = w.days.flatMap((d) => geoByDay.get(d) ?? []);
    const winLoc = w.days.flatMap((d) => locByDay.get(d) ?? []);
    const winTxt = w.days.flatMap((d) => txtByDay.get(d) ?? []);
    const winTitles = w.days.map((d) => (publishedTitlesByDay[d] ? `${d}:${publishedTitlesByDay[d]}` : null)).filter(Boolean);
    const evidenceTypes = [
      winGeo.length ? "geo" : null,
      winLoc.length ? "location_msg" : null,
      winTxt.length || winTitles.some((x) => findMentionedPlaces(x, aliases).length > 0) ? "text" : null,
    ].filter(Boolean);

    const placeCounts = new Map();
    for (const g of winGeo) {
      const n = nearestPlace(Number(g.latitude), Number(g.longitude), places);
      placeCounts.set(n.name, (placeCounts.get(n.name) ?? 0) + 1);
    }
    for (const l of winLoc) {
      const n = nearestPlace(Number(l.lat), Number(l.lng), places);
      placeCounts.set(n.name, (placeCounts.get(n.name) ?? 0) + 1);
    }
    for (const t of winTxt) {
      for (const name of t.mentionedPlaces) placeCounts.set(name, (placeCounts.get(name) ?? 0) + 1);
    }

    const fingerprint = computeTravelWindowFingerprint({
      geoRows: winGeo,
      locationMessages: winLoc,
      travelMessages: winTxt,
      publishedTitles: winTitles,
    });

    const led = findCoveringLedgerEntry(w, ledgerWindows);
    let status = "pending";
    let dismissedReason = null;
    if (led) {
      if (led.entry.evidenceFingerprint === fingerprint && DISMISS_STATUSES.has(led.entry.status)) {
        status = led.entry.status;
        dismissedReason = led.entry.reason ?? null;
      } else if (DISMISS_STATUSES.has(led.entry.status)) {
        status = "pending_reopen";
        dismissedReason = led.entry.reason ?? null;
      }
    }

    return {
      key: windowKey(w.from, w.to),
      from: w.from,
      to: w.to,
      days: w.days,
      status,
      evidenceTypes,
      geoCount: winGeo.length,
      locationPinCount: winLoc.length,
      textHitCount: winTxt.length,
      placeHints: [...placeCounts.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
      sampleLocationPins: winLoc.slice(0, 4).map((m) => ({ id: m.id, day: m.day, time: m.time, text: String(m.text ?? "").slice(0, 100), lat: m.lat, lng: m.lng })),
      sampleMessages: winTxt.slice(0, 8).map((m) => ({ id: m.id, day: m.day, time: m.time, speaker: m.speaker ?? null, text: m.text.slice(0, 120) })),
      publishedTitles: winTitles,
      evidenceFingerprint: fingerprint,
      ...(dismissedReason ? { previousReason: dismissedReason } : {}),
    };
  });

  const pendingWindows = windows.filter((w) => w.status === "pending" || w.status === "pending_reopen");
  return {
    window: { from, through },
    windows,
    pendingWindows,
    pendingCount: pendingWindows.length,
  };
}

export async function queryTravelSignalsFromRds(client, from, through, labelForSender) {
  const untilExclusive = addDays(through, 1);
  const geoStats = (await client.query(`
    SELECT count(*)::int AS total,
           max(taken_at_exif)::text AS max_exif,
           max(created_at)::text AS max_created
      FROM media_geo
  `)).rows[0];

  const geoRows = (await client.query(`
    SELECT g.media_asset_id,
           to_char(ma.taken_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS day,
           g.latitude,
           g.longitude
      FROM media_geo g
      JOIN media_assets ma ON ma.id = g.media_asset_id
     WHERE ma.taken_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai')
       AND ma.taken_at < ($2::date::timestamp AT TIME ZONE 'Asia/Shanghai')
     ORDER BY ma.taken_at, g.media_asset_id
  `, [from, untilExclusive])).rows;

  const locationRows = (await client.query(`
    SELECT id,
           to_char(captured_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS day,
           to_char(captured_at AT TIME ZONE 'Asia/Shanghai', 'HH24:MI') AS time,
           text,
           source_label,
           metadata->>'senderDigest' AS sender_digest
      FROM raw_sources
     WHERE deleted_at IS NULL
       AND source_type = 'wechat'
       AND captured_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai')
       AND captured_at < ($2::date::timestamp AT TIME ZONE 'Asia/Shanghai')
       AND text LIKE '%位置%'
     ORDER BY captured_at, id
  `, [from, untilExclusive])).rows.map((r) => ({
    ...r,
    speaker: labelForSender(r.sender_digest, r.source_label),
  }));

  const travelRe = "(温州|西安|上海|苏州|南京|宁波|绍兴|安吉|德清|莫干山|湖州|嘉兴|桐庐|千岛湖|义乌|金华|舟山|台州|丽水|黄山|成都|川西|广州|深圳|北京|厦门|三亚|青岛|武汉|长沙|珠海|香港|澳门|日本|东京|大阪|新加坡|泰国|洛杉矶|蒙特雷|旧金山|九山公园|出发去|出发回|出发了|返程|回杭州路上|在酒店|到酒店|住酒店|酒店乐园|带他出来玩|乐园里|岛湖|登机了|起飞了|落地了|我才出站|服务站|民宿|温泉)";
  const travelRows = (await client.query(`
    SELECT id,
           to_char(captured_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS day,
           to_char(captured_at AT TIME ZONE 'Asia/Shanghai', 'HH24:MI') AS time,
           text,
           source_label,
           metadata->>'senderDigest' AS sender_digest
      FROM raw_sources
     WHERE deleted_at IS NULL
       AND source_type = 'wechat'
       AND coalesce(metadata->>'duplicateOf', '') = ''
       AND captured_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai')
       AND captured_at < ($2::date::timestamp AT TIME ZONE 'Asia/Shanghai')
       AND text IS NOT NULL
       AND text ~ $3
     ORDER BY captured_at, id
  `, [from, untilExclusive, travelRe])).rows.map((r) => ({
    ...r,
    speaker: labelForSender(r.sender_digest, r.source_label),
  }));

  return {
    geoStats: {
      mediaGeoTotal: geoStats?.total ?? 0,
      mediaGeoLatestExif: geoStats?.max_exif ?? null,
      mediaGeoLatestCreatedAt: geoStats?.max_created ?? null,
    },
    geoRows,
    locationMessages: locationRows,
    travelMessages: travelRows,
  };
}

export async function scanTravelReview({
  today = shanghaiToday(),
  lookbackDays = DEFAULT_TRAVEL_LOOKBACK_DAYS,
  opsDir = process.env.NIANLIFE_OPS_DIR ?? path.join(os.homedir(), "NianlifeOps", "ops-daily"),
  ledgerPath = path.join(opsDir, "state", "travel-review-ledger.json"),
  client = null,
  productionContents = null,
} = {}) {
  const from = addDays(today, -lookbackDays);
  const through = addDays(today, -1);
  const { homeZone, places, aliases } = loadGazetteer();
  const curatedTrips = loadCuratedTrips();
  const ledger = readTravelReviewLedger(ledgerPath);
  const { labelForSender } = await import("./identity-rules.mjs");

  let contents = productionContents;
  if (!contents) {
    const { readProductionSnapshot } = await import("./codex-editor.mjs");
    const { resolveEcsConnection } = await import("../lib/ecs-connection.mjs");
    const ecs = resolveEcsConnection();
    const months = [];
    for (let d = from; d <= through; d = addDays(d, 1)) {
      const m = d.slice(0, 7);
      if (!months.includes(m)) months.push(m);
    }
    const probeDir = path.join(opsDir, "state", "probe-travel");
    fs.mkdirSync(probeDir, { recursive: true });
    contents = months.map((m) => readProductionSnapshot(m, path.join(probeDir, `${m}.json`), ecs).content).filter(Boolean);
  }

  const publishedTitlesByDay = {};
  const dynamicTrips = [];
  for (const c of contents) {
    for (const d of c.days ?? []) {
      if (d.title) publishedTitlesByDay[d.day] = d.title;
    }
    for (const tr of c.travelRecords ?? []) dynamicTrips.push(tr);
  }
  const coveredTrips = [...curatedTrips, ...dynamicTrips].sort((a, b) => b.from.localeCompare(a.from));
  const latestTrip = coveredTrips[0] ? { id: coveredTrips[0].id, title: coveredTrips[0].title, from: coveredTrips[0].from, to: coveredTrips[0].to } : null;

  let signals;
  if (client) {
    signals = await queryTravelSignalsFromRds(client, from, through, labelForSender);
  } else {
    const { openRds } = await import(new URL("../../.data/night-rds.mjs", import.meta.url));
    const rds = await openRds({ readOnly: true, localPort: 15910 + Math.floor(Math.random() * 60) });
    try {
      signals = await queryTravelSignalsFromRds(rds.client, from, through, labelForSender);
    } finally {
      await rds.close();
    }
  }

  const detected = detectTravelWindows({
    from,
    through,
    geoRows: signals.geoRows,
    locationMessages: signals.locationMessages,
    travelMessages: signals.travelMessages,
    publishedTitlesByDay,
    coveredTrips,
    ledgerWindows: ledger.windows,
    homeZone,
    places,
    aliases,
  });

  return {
    schema: "nianlife.travel-review/1",
    inspectedAt: new Date().toISOString(),
    lookbackDays,
    ok: detected.pendingCount === 0,
    ...signals.geoStats,
    latestTrip,
    ...detected,
  };
}

function formatTravelMarkdown(report) {
  const lines = [
    `# Nianlife 旅行线索复核 (${report.window.from} → ${report.window.through})`,
    "",
    `- **状态**: ${report.ok ? "无待复核窗口 (OK)" : `有 ${report.pendingCount} 个待复核窗口 (ATTENTION)`}`,
    `- **最新已收录旅程**: \`${report.latestTrip?.id ?? "无"}\` ${report.latestTrip?.title ?? ""} (${report.latestTrip?.from ?? "-"} → ${report.latestTrip?.to ?? "-"})`,
    `- **media_geo 水位**: 共 ${report.mediaGeoTotal} 条，最新 EXIF \`${report.mediaGeoLatestExif ?? "无"}\`（写入 ${report.mediaGeoLatestCreatedAt ?? "-"}）`,
  ];
  if (report.pendingWindows.length) {
    lines.push("", "## 待复核窗口", "");
    for (const w of report.pendingWindows) {
      const places = w.placeHints.map((p) => `${p.name}×${p.count}`).join("、") || "—";
      lines.push(`### ${w.key} (\`${w.status}\`, 证据: ${w.evidenceTypes.join("+")})`);
      lines.push(`- 地点线索: ${places} · 坐标照片: ${w.geoCount} · 位置 pin: ${w.locationPinCount} · 消息线索: ${w.textHitCount}`);
      for (const p of w.sampleLocationPins) lines.push(`  - [位置] ${p.day} ${p.time}: ${p.text}`);
      for (const m of w.sampleMessages) lines.push(`  - [${m.speaker ?? "未知"}] ${m.day} ${m.time}: ${m.text}`);
      lines.push(`  - 指纹: \`${w.evidenceFingerprint}\``);
    }
  }
  return `${lines.join("\n")}\n`;
}

function parseJsonOrFile(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) return JSON.parse(trimmed);
  if (fs.existsSync(path.resolve(trimmed))) return JSON.parse(fs.readFileSync(path.resolve(trimmed), "utf8"));
  return null;
}

async function cli() {
  const args = process.argv.slice(2);
  const cmd = args[0] && !args[0].startsWith("--") ? args[0] : "scan";
  const flag = (name) => args.includes(`--${name}`);
  const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  const opsDir = opt("ops-dir") ?? process.env.NIANLIFE_OPS_DIR ?? path.join(os.homedir(), "NianlifeOps", "ops-daily");
  const ledgerPath = opt("ledger") ? path.resolve(opt("ledger")) : path.join(opsDir, "state", "travel-review-ledger.json");

  if (cmd === "scan") {
    const report = await scanTravelReview({
      today: opt("today") ?? shanghaiToday(),
      lookbackDays: Number(opt("lookback-days") ?? DEFAULT_TRAVEL_LOOKBACK_DAYS),
      opsDir,
      ledgerPath,
    });
    if (flag("json")) console.log(JSON.stringify(report, null, 2));
    else console.log(formatTravelMarkdown(report));
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === "record") {
    const windows = [];
    const rawWindows = parseJsonOrFile(opt("windows"));
    if (Array.isArray(rawWindows)) windows.push(...rawWindows);
    else if (rawWindows?.windows && Array.isArray(rawWindows.windows)) windows.push(...rawWindows.windows);

    const dismissTokens = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "--dismiss" && args[i + 1]) dismissTokens.push(args[i + 1]);
    }
    for (const token of dismissTokens) {
      const [rangePart, status, ...reasonParts] = token.split(":");
      const [from, to = from] = (rangePart ?? "").split("..");
      const reason = reasonParts.join(":").trim() || status;
      if (!from || !status) throw new Error(`Invalid --dismiss syntax: ${token} (expected from..to:status:reason)`);
      windows.push({ from, to, status, reason });
    }
    if (!windows.length) throw new Error("No windows supplied (use --windows <json|file> or --dismiss from..to:status:reason)");

    const fingerprints = {};
    if (!flag("no-rds")) {
      const minFrom = windows.map((w) => w.from).sort()[0];
      const maxTo = windows.map((w) => w.to).sort().at(-1);
      const lookbackDays = Math.max(1, Math.round((Date.parse(`${addDays(maxTo, 1)}T00:00:00Z`) - Date.parse(`${minFrom}T00:00:00Z`)) / 86_400_000));
      const report = await scanTravelReview({
        today: addDays(maxTo, 1),
        lookbackDays,
        opsDir,
        ledgerPath,
      });
      for (const w of report.windows) {
        fingerprints[w.key] = w.evidenceFingerprint;
      }
      for (const item of windows) {
        const key = windowKey(item.from, item.to);
        if (fingerprints[key]) continue;
        const overlapping = report.windows.find((w) => w.from <= item.to && w.to >= item.from);
        if (overlapping) fingerprints[key] = overlapping.evidenceFingerprint;
      }
    }

    const updated = recordTravelReviewOutcomes(ledgerPath, {
      runId: opt("run-id") ?? null,
      windows,
      fingerprints,
    });
    console.log(JSON.stringify({ ok: true, ledgerPath, updatedAt: updated.updatedAt, recordedCount: windows.length, totalWindows: Object.keys(updated.windows).length }));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  cli().catch((err) => {
    console.error(err?.stack ?? err);
    process.exitCode = 1;
  });
}
