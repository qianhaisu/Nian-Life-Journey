// 妈妈月报 (docs/mom-reports-implementation-handoff.md): real 苏静月报 text (lib/mom-report-content.ts),
// including the moments and food-guide sections restored on 2026-09-17 for full V1.3 fidelity. These
// tests check the module's own invariants and the tiny seam with the archive (birth date → age at
// the report's month) — not the exact prose, which is transcribed, reviewed content.
import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { listMomReportMonths, MOM_REPORTS } from "../lib/mom-report-content.ts";
import { buildMomReportView, resolveMomReportMonth } from "../lib/mom-report-view.ts";
import {
  CHART_COORDS,
  MomReportGrowth,
  buildDisjointSubpaths,
  isV13LockedGrowth,
} from "../components/mom-report-growth.tsx";

globalThis.React ??= React;

const BIRTH = "2025-01-03";

test("每个月报条目里，测量点都没有虚构日期（dayKnown 恒为 false）", () => {
  for (const month of listMomReportMonths()) {
    const content = MOM_REPORTS[month];
    assert.ok(content.measurements.every((point) => point.dayKnown === false), `${month} 的测量点不该声称有具体日期`);
    assert.ok(content.measurements.length > 0, `${month} 应该至少有一个测量点`);
  }
});

test("六个方面顺序固定为：性格、健康、睡眠、饮食、运动、语言", () => {
  const content = MOM_REPORTS["2026-08"];
  assert.deepEqual(content.aspects.map((aspect) => aspect.key), ["personality", "health", "sleep", "food", "motor", "language"]);
});

test("resolveMomReportMonth: 合法月份原样返回，未知或缺省的月份回退到最新一期", () => {
  const months = listMomReportMonths();
  const latest = months[months.length - 1];
  assert.equal(resolveMomReportMonth("2026-08"), "2026-08");
  assert.equal(resolveMomReportMonth(undefined), latest);
  assert.equal(resolveMomReportMonth("2099-01"), latest, "不存在的月份不能渲染出一个假月报，只能回退");
});

test("buildMomReportView: 年龄按档案的出生日期在报告月份现算，不是写死的字符串", () => {
  const view = buildMomReportView({ birthDay: BIRTH }, "2026-08");
  assert.ok(view);
  assert.equal(view.ageLabel, "1 岁 7 个月");
  assert.equal(view.birthLabel, "2025 年 1 月 3 日");
  assert.equal(view.content.title, "张小年");
});

test("buildMomReportView: 没有出生日期时年龄留空，不猜测，正文照常渲染", () => {
  const view = buildMomReportView({ birthDay: undefined }, "2026-08");
  assert.ok(view);
  assert.equal(view.ageLabel, undefined);
  assert.equal(view.birthLabel, undefined);
});

test("身高体重曲线只用真实测量，height 里的空缺（2026-02）保持缺测而不是被抹平", () => {
  const content = MOM_REPORTS["2026-08"];
  const feb = content.measurements.find((point) => point.month === "2026-02");
  assert.equal(feb.height, null);
  assert.equal(feb.weight, 11.45);
});

test("闪光时刻：六条都是插画（V1.3 原文标注「正式插画版」），没有假称是照片的", () => {
  const content = MOM_REPORTS["2026-08"];
  assert.equal(content.moments.items.length, 6);
  for (const item of content.moments.items) {
    assert.ok(item.image.startsWith("/mom-reports/"), `${item.id} 的图片应指向本地静态资源`);
    assert.ok(!("credit" in item), `${item.id} 不该再有 photo/illustration 的字段——六条都是插画`);
  }
});

test("健康与关注：7 条平铺展示，状态用词只在 watch/later/good 三种里选", () => {
  const content = MOM_REPORTS["2026-08"];
  assert.equal(content.health.items.length, 7);
  for (const item of content.health.items) {
    assert.ok(["watch", "later", "good"].includes(item.statusTone), `${item.id} 的 statusTone 不在允许范围内`);
  }
});

test("外出小抄：四个场景各有真实图片和一句提示", () => {
  const content = MOM_REPORTS["2026-08"];
  assert.equal(content.foodGuide.scenes.length, 4);
  for (const scene of content.foodGuide.scenes) {
    assert.ok(scene.image.startsWith("/mom-reports/"));
    assert.ok(scene.tip.length > 0);
  }
});

test("2026-08 锁定 V1.3 精确 CHART_COORDS 几何坐标，并附带 >=44px 月份章节热区链接", () => {
  const content = MOM_REPORTS["2026-08"];
  assert.equal(isV13LockedGrowth(content.measurements), true);
  assert.deepEqual(Object.keys(CHART_COORDS), ["2025-11", "2026-02", "2026-03", "2026-05", "2026-08"]);

  const html = renderToStaticMarkup(
    React.createElement(MomReportGrowth, {
      points: content.measurements,
      chartNote: content.chartNote,
      measurementDetailId: "mr-measurement-detail",
    }),
  );
  assert.match(html, /viewBox="0 0 390 235"/);
  assert.match(html, /d="M55 168 L205 96 L275 72 L350 62"/, "2026-08 身高路径必须与 V1.3 完全一致");
  assert.match(html, /d="M55 215 L130 132 L205 129 L275 150 L350 96"/, "2026-08 体重路径必须与 V1.3 完全一致");
  assert.match(html, /href="\/memory\/2026\/08"/);
  assert.match(html, /r="28"\s+fill="transparent"/);
});

test(">=2026-09 未来月报启用双分栏比例尺 SVG：cm 与 kg 独立坐标轴，且任何 null 缺测处断开为独立 M... L... 子路径（零虚线桥接）", () => {
  assert.equal(
    buildDisjointSubpaths([
      { x: 60, y: 100 },
      { x: 110, y: 88 },
      { x: 160, y: null },
      { x: 210, y: 74 },
      { x: 260, y: 66 },
      { x: 310, y: null },
      { x: 360, y: 58 },
    ]),
    "M60 100 L110 88 M210 74 L260 66",
  );

  const futurePoints = [
    { month: "2026-02", height: 79.1, weight: 11.2, dayKnown: false },
    { month: "2026-03", height: 80.0, weight: 11.5, dayKnown: false },
    { month: "2026-04", height: 81.0, weight: null, dayKnown: false },
    { month: "2026-06", height: null, weight: 11.9, dayKnown: false },
    { month: "2026-08", height: 83.2, weight: 12.4, dayKnown: false },
    { month: "2026-09", height: 84.1, weight: 12.7, dayKnown: false },
  ];
  assert.equal(isV13LockedGrowth(futurePoints), false);

  const html = renderToStaticMarkup(
    React.createElement(MomReportGrowth, {
      points: futurePoints,
      reportMonth: "2026-09",
      chartNote: "未来月报真实测量示意",
      measurementDetailId: "mr-future-detail",
    }),
  );

  assert.match(html, /mr-chart-svg--twin/);
  assert.match(html, /身高 cm/);
  assert.match(html, /体重 kg/);
  assert.doesNotMatch(html, /stroke-dasharray/, "缺测区间不得用虚线桥接抹平");

  const heightGroup = html.match(/<g class="mr-chart-height"><path d="([^"]+)"/)?.[1] ?? "";
  const weightGroup = html.match(/<g class="mr-chart-weight"><path d="([^"]+)"/)?.[1] ?? "";
  assert.equal((heightGroup.match(/M/g) ?? []).length, 2, `height path must split across 2026-06 null: ${heightGroup}`);
  assert.equal((weightGroup.match(/M/g) ?? []).length, 2, `weight path must split across 2026-04 null: ${weightGroup}`);

  const monthTickXs = [...html.matchAll(/<g class="mr-chart-months">([\s\S]*?)<\/g>/g)][0][1];
  const xs = [...monthTickXs.matchAll(/x="([\d.]+)"/g)].map((m) => Number(m[1]));
  assert.equal(xs.length, 6);
  const gap1m = xs[2] - xs[1];
  const gap2m = xs[3] - xs[2];
  assert.ok(Math.abs(gap2m - gap1m * 2) < 0.5, `expected proportional X spacing (1m=${gap1m}, 2m=${gap2m})`);

  assert.match(html, /href="\/memory\/2026\/09"/);
  assert.equal((html.match(/<td>未记录<\/td>/g) ?? []).length, 2);
});
