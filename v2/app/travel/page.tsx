import type { Metadata } from "next";
import Link from "next/link";
import type { AtlasPlace, AtlasStamp, AtlasTrip, AtlasUnit } from "@/components/travel-atlas";
import { TravelAtlas } from "@/components/travel-atlas-dynamic";
import { WeekendPlanView } from "@/components/weekend-plan-view-dynamic";
import { HOME_COLOR, STICKER_COLORS } from "@/components/travel-map-svg";
import { renderOnDemand } from "@/lib/render-on-demand";
import { ageOn, formatMonth } from "@/lib/time-signature";
import { productToday } from "@/lib/time-truth";
import chinaGeo from "@/lib/travel/geo/china.json";
import { isHomeTrip, pickFeaturedTrip, placeNames, PLACES, tripRange, tripTag, leadLine, stampKeyOf, unitOf, whenAge, type Unit } from "@/lib/travel/model";
import { readTravelIndex } from "@/lib/travel/reading";
import { readCurrentWeekendBundle } from "@/lib/weekend/content";
import {
  DEFAULT_EXCLUDED_EXPERIENCE_TYPES,
  emptyWeekendState,
  WeekendStateStore,
} from "@/lib/weekend/state-store";
import type { ExcludedExperienceTypeItem, WeekendCurrentBundle, WeekendStateFile } from "@/lib/weekend/types";
import "./travel.css";

export const metadata: Metadata = { title: "旅行" };

function resolveTravelView(
  viewParam: string | undefined,
  _effectiveStatus?: string
): "plan" | "visited" {
  if (viewParam === "plan") return "plan";
  return "visited";
}

function buildWeekendVisitedBanner(
  bundle: WeekendCurrentBundle
): { badge: string; summary: string } | null {
  if (bundle.effectiveStatus === "published" && bundle.snapshot) {
    const range = bundle.snapshot.weekendRange.label;
    const titles = bundle.snapshot.proposals
      .map((p) => p.title.trim())
      .filter(Boolean)
      .slice(0, 2);
    const titlePart =
      titles.length > 0
        ? `${titles.join("、")}${bundle.snapshot.proposals.length > titles.length ? "等备选方案" : ""}`
        : bundle.statusHeadline;
    return {
      badge: "已就绪",
      summary: range ? `${range} · ${titlePart}` : titlePart,
    };
  }
  if (bundle.effectiveStatus === "collecting") {
    const range = bundle.snapshot?.weekendRange.label;
    return {
      badge: "整理中",
      summary: range ? `${range} · ${bundle.statusHeadline}` : bundle.statusHeadline,
    };
  }
  if (bundle.effectiveStatus === "rest_recommended") {
    const range = bundle.snapshot?.weekendRange.label;
    const reason = bundle.snapshot?.restRecommendation?.reason ?? bundle.statusHeadline;
    return {
      badge: "居家推荐",
      summary: range ? `${range} · ${reason}` : reason,
    };
  }
  return null;
}

// 旅行（docs/travel-module-plan.md §4–5）。2026-09-25 按 Teddy 的意见重做：第一版按年排卡片，
// 「和记忆页的形式太像了」；现在以地方为主——迷雾地图、点地方看那里的旅程、足迹印章。
// 旅程页（/travel/<id>）不变，仍是逐日指回日页的索引。
export default async function TravelPage({
  searchParams,
}: {
  searchParams?: Promise<{ view?: string }>;
}) {
  // 与 /memory 同理：不在构建时用 mock 数据预渲染（lib/render-on-demand.ts）。
  await renderOnDemand();
  const resolvedParams = searchParams ? await searchParams : {};
  const [travelIndex, weekendBundle] = await Promise.all([
    readTravelIndex(),
    readCurrentWeekendBundle(),
  ]);

  const activeView = resolveTravelView(resolvedParams.view, weekendBundle.effectiveStatus);
  const { cards, birthDay, trips: publishedTrips } = travelIndex;
  const today = productToday();

  const visitedBanner = buildWeekendVisitedBanner(weekendBundle);
  const planBadgeText = visitedBanner?.badge ?? null;

  if (activeView === "plan") {
    const activeWeekId =
      weekendBundle.snapshot?.weekId ?? weekendBundle.historicalSnapshot?.weekId ?? null;
    let initialState: WeekendStateFile | null = activeWeekId
      ? emptyWeekendState(activeWeekId)
      : null;
    let initialExcludedTypes: ExcludedExperienceTypeItem[] = [
      ...DEFAULT_EXCLUDED_EXPERIENCE_TYPES,
    ];
    try {
      const store = new WeekendStateStore();
      const [weekState, excludedTypes] = await Promise.all([
        activeWeekId ? store.readWeekState(activeWeekId) : Promise.resolve(null),
        store.readExcludedTypes(),
      ]);
      if (weekState) initialState = weekState;
      initialExcludedTypes = excludedTypes;
    } catch {
      // 状态读取失败时保留安全默认，不阻断页面展示
    }

    const rangeLabel = weekendBundle.snapshot?.weekendRange.label;
    const planLead =
      rangeLabel && !weekendBundle.statusHeadline.includes(rangeLabel)
        ? `${rangeLabel} · ${weekendBundle.statusHeadline}`
        : weekendBundle.statusHeadline;

    return (
      <div className="travel-page travel-page--plan">
        <header className="travel-plan-wrap travel-head">
          <div className="travel-head-row">
            <h1 className="serif">旅行</h1>
            <nav className="travel-view-switch" aria-label="旅行视图切换">
              <Link href="/travel" className="travel-view-pill">
                已经去过
              </Link>
              <Link href="/travel?view=plan" className="travel-view-pill is-on" aria-current="page">
                准备去哪
                {planBadgeText ? <span className="travel-view-badge">{planBadgeText}</span> : null}
              </Link>
            </nav>
          </div>
          <p className="travel-lead">{planLead}</p>
        </header>
        <div className="travel-plan-wrap">
          <WeekendPlanView
            bundle={weekendBundle}
            initialState={initialState}
            initialExcludedTypes={initialExcludedTypes}
          />
        </div>
      </div>
    );
  }

  // 地图上的格子：中国按地级市、美国按城市。颜色按第一次去的先后轮换；家那一格用固定的绿。
  // 家那一格（杭州市域）也放进来：千岛湖、桐庐的旅程要能在地图上点到，只是它不算进「去过几个城市」。
  const firstTrip = new Map<string, (typeof publishedTrips)[number]>();
  const visits = new Map<string, number>();
  const unitMeta = new Map<string, Unit>();
  for (const trip of [...publishedTrips].sort((a, b) => a.from.localeCompare(b.from))) {
    const keys = new Set<string>();
    for (const id of trip.placeIds) { const u = unitOf(id); if (u) { keys.add(u.key); unitMeta.set(u.key, u); } }
    for (const key of keys) { if (!firstTrip.has(key)) firstTrip.set(key, trip); visits.set(key, (visits.get(key) ?? 0) + 1); }
  }
  let colorIndex = 0;
  const units: AtlasUnit[] = [...firstTrip.entries()].map(([key, trip]) => {
    const meta = unitMeta.get(key)!;
    const age = ageOn(birthDay, trip.from);
    return {
      key, name: meta.name, kind: meta.kind, province: meta.province,
      color: meta.home ? HOME_COLOR : STICKER_COLORS[colorIndex++ % STICKER_COLORS.length],
      firstMonth: formatMonth(trip.from.slice(0, 7)), firstAge: age === "出生的那天" ? "出生那天" : age,
      visits: visits.get(key) ?? 1,
    };
  });
  // 足迹印章：按去处合并格子（美国 → 洛杉矶，成都 + 阿坝 → 成都），名字和颜色取合并到的那一格，
  // 「第一次」取这几格里最早的一次，小圆点数的是去过几次（同一次旅程只算一次），印章按第一次的先后排。
  const unitByKey = new Map(units.map((u) => [u.key, u]));
  const stampUnits = new Map<string, string[]>();
  for (const u of units) { const k = stampKeyOf(u.key); stampUnits.set(k, [...(stampUnits.get(k) ?? []), u.key]); }
  const stamps: (AtlasStamp & { firstDay: string })[] = [...stampUnits.entries()].map(([key, keys]) => {
    const head = unitByKey.get(key) ?? unitByKey.get(keys[0])!;
    const visited = publishedTrips.filter((t) => t.placeIds.some((id) => keys.includes(unitOf(id)?.key ?? "")));
    const first = [...visited].sort((x, y) => x.from.localeCompare(y.from))[0];
    const age = first ? ageOn(birthDay, first.from) : undefined;
    return {
      key, name: head.name, unitKeys: keys, color: head.color, firstDay: first?.from ?? "",
      firstMonth: first ? formatMonth(first.from.slice(0, 7)) : head.firstMonth,
      firstAge: age === "出生的那天" ? "出生那天" : age, visits: visited.length,
    };
  }).sort((x, y) => x.firstDay.localeCompare(y.firstDay));

  const provinceColors: Record<string, string> = {};
  for (const u of units) if (u.province && !provinceColors[u.province] && !unitMeta.get(u.key)?.home) provinceColors[u.province] = u.color;
  // 家所在的省即使别处没去过也要亮（旅程都从那里出发）
  const homePlace = PLACES.find((p) => p.home);
  const homeUnit = homePlace ? unitOf(homePlace.id) : undefined;
  if (homeUnit?.province && !provinceColors[homeUnit.province]) provinceColors[homeUnit.province] = HOME_COLOR;

  const provinceNames: Record<string, string> = {};
  for (const p of (chinaGeo as { provinces: { adcode: string; name: string }[] }).provinces) {
    provinceNames[p.adcode] = p.name.replace(/(维吾尔自治区|壮族自治区|回族自治区|自治区|特别行政区|省|市)$/, "");
  }

  const places: AtlasPlace[] = PLACES.filter((p) => p.level === "city" || p.level === "spot")
    .map((p) => ({ id: p.id, name: p.name, unitKey: unitOf(p.id)?.key, home: p.home }));
  const cardById = new Map(cards.map((c) => [c.trip.id, c]));
  const trips: AtlasTrip[] = publishedTrips.map((t) => {
    const card = cardById.get(t.id);
    const tripUnits = t.placeIds.map(unitOf).filter((u): u is Unit => !!u);
    return {
      id: t.id, title: t.title, kind: t.kind, tag: tripTag(t), from: t.from,
      group: isHomeTrip(t, publishedTrips) ? "home" : "travel",
      summary: t.recordOnly ? undefined : t.summary, places: placeNames(t),
      rangeLabel: tripRange(t), ageText: whenAge(card?.ageLabel), cover: card?.cover, scenery: card?.scenery,
      unitKeys: [...new Set(tripUnits.map((u) => u.key))],
      provinces: [...new Set(tripUnits.map((u) => u.province).filter((x): x is string => !!x))],
    };
  });
  // 首屏精选（P6.2）：trips.json 里 featured 的优先，否则最近一次有照片的非回老家行程。
  const hasCover = (t: { id: string }) => Boolean(cardById.get(t.id)?.cover);
  const featuredId = pickFeaturedTrip(publishedTrips, hasCover)?.id;

  return (
    <div className="travel-page">
      <header className="reading-wrap travel-head">
        <div className="travel-head-row">
          <h1 className="serif">旅行</h1>
          <nav className="travel-view-switch" aria-label="旅行视图切换">
            <Link href="/travel" className="travel-view-pill is-on" aria-current="page">
              已经去过
            </Link>
            <Link href="/travel?view=plan" className="travel-view-pill">
              准备去哪
              {planBadgeText ? <span className="travel-view-badge">{planBadgeText}</span> : null}
            </Link>
          </nav>
        </div>
        <p className="travel-lead">{leadLine(publishedTrips, birthDay, today)}</p>
      </header>
      <div className="reading-wrap">
        {visitedBanner ? (
          <Link href="/travel?view=plan" className="travel-weekend-banner">
            <span className="travel-weekend-banner-main">
              <span className="travel-weekend-kicker">本周出行提案</span>
              <span className="travel-weekend-status">{visitedBanner.badge}</span>
              <span className="travel-weekend-sep" aria-hidden="true">·</span>
              <span className="travel-weekend-summary">{visitedBanner.summary}</span>
            </span>
            <span className="travel-weekend-cta" aria-hidden="true">查看提案 →</span>
          </Link>
        ) : null}
        <TravelAtlas
          trips={trips}
          units={units}
          stamps={stamps}
          places={places}
          provinceColors={provinceColors}
          provinceNames={provinceNames}
          homeUnitKey={homeUnit?.key}
          featuredId={featuredId}
          topNote="这里只收已经去过并留有照片或日子记录的旅程；周末备选提案不会提前放进这里。"
        />
      </div>
    </div>
  );
}
