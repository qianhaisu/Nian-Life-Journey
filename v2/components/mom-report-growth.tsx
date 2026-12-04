import type { MomReportMeasurementPoint } from "@/lib/mom-report-content";
import { formatMonth } from "@/lib/time-signature";

// V1.3's growth chart (root index.html, `.chart-card svg`) is not a generically-scaled chart — it's
// a hand-placed SVG for this exact five-point dataset (2025-11 → 2026-08). 苏静 asked for pixel-level
// fidelity to V1.3, and a generic scale/pad formula can only ever approximate that, never match it —
// which is why an earlier version of this component (computed scale, evenly-spaced x) kept looking
// "close but not the same". For `2026-08`, we reproduce V1.3's exact coordinates (`CHART_COORDS`),
// adding only >=44x44px transparent chapter-link hit targets.
//
// For future reports (`>=2026-09`, or any dataset outside the `2026-08` V1.3 lock), we render a
// computed Twin-Strip Proportional SVG (`身高 cm` top strip + `体重 kg` bottom strip over a shared
// proportional calendar-month X-axis) that breaks `<path>` into disjoint `M... L...` subpaths across
// any `null` reading — never interpolating or bridging missing measurements.
const VIEW_WIDTH = 390;
const VIEW_HEIGHT = 235;
const GRID_LEFT = 45;
const GRID_RIGHT = 370;
const GRID_ROW_YS = [28, 76, 124, 172];
const AXIS_LABEL_Y = 205;
const V13_HIT_RADIUS = 28;

const TWIN_HEIGHT = 282;
const TWIN_LEFT = 52;
const TWIN_RIGHT = 368;
const HEIGHT_STRIP = { top: 28, mid: 68, bottom: 108 } as const;
const WEIGHT_STRIP = { top: 156, mid: 196, bottom: 236 } as const;
const TWIN_AXIS_Y = 264;

type PlotPoint = { x: number; y: number; labelY: number };
type MonthCoords = { axisLabelX: number; height?: PlotPoint; weight?: PlotPoint };

export const CHART_COORDS: Record<string, MonthCoords> = {
  "2025-11": { axisLabelX: 34, height: { x: 55, y: 168, labelY: 157 }, weight: { x: 55, y: 215, labelY: 203 } },
  "2026-02": { axisLabelX: 108, weight: { x: 130, y: 132, labelY: 121 } },
  "2026-03": { axisLabelX: 182, height: { x: 205, y: 96, labelY: 85 }, weight: { x: 205, y: 129, labelY: 118 } },
  "2026-05": { axisLabelX: 252, height: { x: 275, y: 72, labelY: 61 }, weight: { x: 275, y: 150, labelY: 139 } },
  "2026-08": { axisLabelX: 326, height: { x: 350, y: 62, labelY: 51 }, weight: { x: 350, y: 96, labelY: 85 } },
};

function buildPath(points: PlotPoint[]) {
  return points.map((p, i) => `${i ? "L" : "M"}${p.x} ${p.y}`).join(" ");
}

export function monthChapterHref(month: string): string {
  const [year, mm] = month.split("-");
  return `/memory/${year}/${mm}`;
}

function compactMonthTick(month: string): string {
  return formatMonth(month).replace(" 年 ", ".").replace(" 月", "").replace(/\.(\d)$/, ".0$1");
}

function monthToOrdinal(month: string): number {
  const [y, m] = month.split("-").map(Number);
  return y * 12 + (m - 1);
}

function roundCoord(n: number): number {
  return Math.round(n * 10) / 10;
}

export function isV13LockedGrowth(points: readonly MomReportMeasurementPoint[], reportMonth?: string): boolean {
  if (points.length === 0) return false;
  const targetMonth = reportMonth ?? points[points.length - 1]?.month;
  if (targetMonth !== "2026-08") return false;
  return points.every((p) => Boolean(CHART_COORDS[p.month]));
}

export function buildDisjointSubpaths(
  samples: readonly { x: number; y: number | null }[]
): string {
  const segments: string[] = [];
  let currentRun: { x: number; y: number }[] = [];

  const flushRun = () => {
    if (currentRun.length >= 2) {
      segments.push(
        currentRun
          .map((pt, idx) => `${idx === 0 ? "M" : "L"}${roundCoord(pt.x)} ${roundCoord(pt.y)}`)
          .join(" "),
      );
    }
    currentRun = [];
  };

  for (const sample of samples) {
    if (sample.y === null) {
      flushRun();
    } else {
      currentRun.push({ x: sample.x, y: sample.y });
    }
  }
  flushRun();
  return segments.join(" ");
}

function computeStripDomain(values: number[], fallbackMin: number, fallbackMax: number): { min: number; max: number } {
  if (values.length === 0) return { min: fallbackMin, max: fallbackMax };
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = Math.max(rawMax - rawMin, 1.6);
  const pad = span * 0.18;
  return { min: rawMin - pad, max: rawMax + pad };
}

function mapToStripY(value: number, domain: { min: number; max: number }, top: number, bottom: number): number {
  const ratio = (value - domain.min) / (domain.max - domain.min || 1);
  return roundCoord(bottom - ratio * (bottom - top));
}

export function MomReportGrowth({
  points,
  reportMonth,
  chartNote,
  measurementDetailId,
}: {
  points: MomReportMeasurementPoint[];
  reportMonth?: string;
  chartNote: string;
  measurementDetailId: string;
}) {
  const lockedV13 = isV13LockedGrowth(points, reportMonth);
  const desc = points
    .map((p) => `${formatMonth(p.month)}：身高 ${p.height ?? "未记录"}${typeof p.height === "number" ? " cm" : ""}，体重 ${p.weight ?? "未记录"}${typeof p.weight === "number" ? " kg" : ""}`)
    .join("；");

  if (lockedV13) {
    const rows = points.map((point) => ({ point, coords: CHART_COORDS[point.month] })).filter((row) => row.coords);
    const heightPoints = rows.filter((row) => row.coords.height).map((row) => row.coords.height as PlotPoint);
    const weightPoints = rows.filter((row) => row.coords.weight).map((row) => row.coords.weight as PlotPoint);

    return <div className="mr-growth-chart">
      <svg className="mr-chart-svg" viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`} role="img" aria-label={`张小年的身高与体重真实测量记录：${desc}`} preserveAspectRatio="xMidYMid meet">
        <g className="mr-chart-grid">{GRID_ROW_YS.map((y) => <line key={y} x1={GRID_LEFT} y1={y} x2={GRID_RIGHT} y2={y} />)}</g>
        <g className="mr-chart-months">{rows.map(({ point, coords }) => <text key={point.month} x={coords.axisLabelX} y={AXIS_LABEL_Y}>{compactMonthTick(point.month)}</text>)}</g>
        {heightPoints.length ? <g className="mr-chart-height">
          <path d={buildPath(heightPoints)} />
          {rows.map(({ point, coords }) => coords.height && <g key={point.month}><circle cx={coords.height.x} cy={coords.height.y} r={6} /><text x={coords.height.x} y={coords.height.labelY} textAnchor="middle">{(point.height as number).toFixed(1)}</text></g>)}
        </g> : null}
        {weightPoints.length ? <g className="mr-chart-weight">
          <path d={buildPath(weightPoints)} />
          {rows.map(({ point, coords }) => coords.weight && <g key={point.month}><circle cx={coords.weight.x} cy={coords.weight.y} r={6} /><text x={coords.weight.x} y={coords.weight.labelY} textAnchor="middle">{point.weight}</text></g>)}
        </g> : null}
        <g className="mr-chart-links">
          {rows.map(({ point, coords }) => {
            const anchorX = coords.height?.x ?? coords.weight?.x ?? coords.axisLabelX;
            return (
              <a
                key={point.month}
                href={monthChapterHref(point.month)}
                className="mr-chart-hit"
                aria-label={`查看 ${formatMonth(point.month)} 的记忆章节`}
              >
                {coords.height ? <circle cx={coords.height.x} cy={coords.height.y} r={V13_HIT_RADIUS} fill="transparent" /> : null}
                {coords.weight ? <circle cx={coords.weight.x} cy={coords.weight.y} r={V13_HIT_RADIUS} fill="transparent" /> : null}
                <circle cx={anchorX} cy={AXIS_LABEL_Y - 3} r={24} fill="transparent" />
              </a>
            );
          })}
        </g>
      </svg>
      <div className="mr-chart-legend"><span className="mr-legend-height">蓝：身高 cm</span><span className="mr-legend-weight">绿：体重 kg</span></div>
      <p className="mr-chart-note">{chartNote}</p>
      <details className="mr-measurement-detail" id={measurementDetailId}>
        <summary>查看原月报测量记录 <span aria-hidden="true">＋</span></summary>
        <div className="mr-table-scroll">
          <table>
            <caption className="mr-sr-only">{formatMonth(points[0]?.month ?? "")} 至 {formatMonth(points[points.length - 1]?.month ?? "")}原月报测量记录</caption>
            <thead><tr><th scope="col">月份</th><th scope="col">身高 cm</th><th scope="col">体重 kg</th></tr></thead>
            <tbody>{points.map((point) => <tr key={point.month}>
              <th scope="row">{formatMonth(point.month)}</th>
              <td>{point.height ?? "未记录"}</td>
              <td>{point.weight ?? "未记录"}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </details>
    </div>;
  }

  const sorted = [...points].sort((a, b) => a.month.localeCompare(b.month));
  const ordinals = sorted.map((p) => monthToOrdinal(p.month));
  const minOrd = ordinals[0] ?? 0;
  const maxOrd = ordinals[ordinals.length - 1] ?? minOrd;
  const ordSpan = maxOrd - minOrd;
  const innerLeft = TWIN_LEFT + 14;
  const innerRight = TWIN_RIGHT - 14;

  const xs = ordinals.map((ord) =>
    ordSpan === 0
      ? roundCoord((innerLeft + innerRight) / 2)
      : roundCoord(innerLeft + ((ord - minOrd) / ordSpan) * (innerRight - innerLeft)),
  );

  let minGap = 56;
  for (let i = 1; i < xs.length; i++) {
    minGap = Math.min(minGap, Math.abs(xs[i] - xs[i - 1]));
  }
  const hitRadius = roundCoord(Math.max(12, Math.min(28, (minGap - 4) / 2)));

  const heightVals = sorted.map((p) => p.height).filter((v): v is number => typeof v === "number");
  const weightVals = sorted.map((p) => p.weight).filter((v): v is number => typeof v === "number");
  const hDomain = computeStripDomain(heightVals, 70, 90);
  const wDomain = computeStripDomain(weightVals, 9, 14);

  const heightSamples = sorted.map((p, idx) => ({
    month: p.month,
    value: p.height,
    x: xs[idx],
    y: typeof p.height === "number" ? mapToStripY(p.height, hDomain, HEIGHT_STRIP.top, HEIGHT_STRIP.bottom) : null,
  }));
  const weightSamples = sorted.map((p, idx) => ({
    month: p.month,
    value: p.weight,
    x: xs[idx],
    y: typeof p.weight === "number" ? mapToStripY(p.weight, wDomain, WEIGHT_STRIP.top, WEIGHT_STRIP.bottom) : null,
  }));

  const heightPath = buildDisjointSubpaths(heightSamples);
  const weightPath = buildDisjointSubpaths(weightSamples);

  return <div className="mr-growth-chart mr-growth-chart--twin">
    <svg
      className="mr-chart-svg mr-chart-svg--twin"
      viewBox={`0 0 ${VIEW_WIDTH} ${TWIN_HEIGHT}`}
      role="img"
      aria-label={`张小年的身高与体重分栏真实测量记录：${desc}`}
      preserveAspectRatio="xMidYMid meet"
    >
      <g className="mr-twin-strip mr-twin-strip--height">
        <text className="mr-twin-strip-title mr-twin-strip-title--height" x={TWIN_LEFT} y={16}>身高 cm</text>
        <g className="mr-chart-grid">
          <line x1={TWIN_LEFT} y1={HEIGHT_STRIP.top} x2={TWIN_RIGHT} y2={HEIGHT_STRIP.top} />
          <line x1={TWIN_LEFT} y1={HEIGHT_STRIP.mid} x2={TWIN_RIGHT} y2={HEIGHT_STRIP.mid} />
          <line x1={TWIN_LEFT} y1={HEIGHT_STRIP.bottom} x2={TWIN_RIGHT} y2={HEIGHT_STRIP.bottom} />
        </g>
        <text className="mr-twin-axis-tick" x={TWIN_LEFT - 6} y={HEIGHT_STRIP.top + 3} textAnchor="end">{hDomain.max.toFixed(0)}</text>
        <text className="mr-twin-axis-tick" x={TWIN_LEFT - 6} y={HEIGHT_STRIP.bottom + 3} textAnchor="end">{hDomain.min.toFixed(0)}</text>
        <g className="mr-chart-height">
          {heightPath ? <path d={heightPath} /> : null}
          {heightSamples.map((s) =>
            s.y !== null && typeof s.value === "number" ? (
              <g key={s.month}>
                <circle cx={s.x} cy={s.y} r={5.5} />
                <text x={s.x} y={s.y - 10} textAnchor="middle">{s.value.toFixed(1)}</text>
              </g>
            ) : null,
          )}
        </g>
      </g>

      <g className="mr-twin-strip mr-twin-strip--weight">
        <text className="mr-twin-strip-title mr-twin-strip-title--weight" x={TWIN_LEFT} y={144}>体重 kg</text>
        <g className="mr-chart-grid">
          <line x1={TWIN_LEFT} y1={WEIGHT_STRIP.top} x2={TWIN_RIGHT} y2={WEIGHT_STRIP.top} />
          <line x1={TWIN_LEFT} y1={WEIGHT_STRIP.mid} x2={TWIN_RIGHT} y2={WEIGHT_STRIP.mid} />
          <line x1={TWIN_LEFT} y1={WEIGHT_STRIP.bottom} x2={TWIN_RIGHT} y2={WEIGHT_STRIP.bottom} />
        </g>
        <text className="mr-twin-axis-tick" x={TWIN_LEFT - 6} y={WEIGHT_STRIP.top + 3} textAnchor="end">{wDomain.max.toFixed(1)}</text>
        <text className="mr-twin-axis-tick" x={TWIN_LEFT - 6} y={WEIGHT_STRIP.bottom + 3} textAnchor="end">{wDomain.min.toFixed(1)}</text>
        <g className="mr-chart-weight">
          {weightPath ? <path d={weightPath} /> : null}
          {weightSamples.map((s) =>
            s.y !== null && typeof s.value === "number" ? (
              <g key={s.month}>
                <circle cx={s.x} cy={s.y} r={5.5} />
                <text x={s.x} y={s.y - 10} textAnchor="middle">{s.value}</text>
              </g>
            ) : null,
          )}
        </g>
      </g>

      <g className="mr-chart-months">
        {sorted.map((point, idx) => (
          <text key={point.month} x={xs[idx]} y={TWIN_AXIS_Y} textAnchor="middle">
            {compactMonthTick(point.month)}
          </text>
        ))}
      </g>

      <g className="mr-chart-links">
        {sorted.map((point, idx) => {
          const hs = heightSamples[idx];
          const ws = weightSamples[idx];
          return (
            <a
              key={point.month}
              href={monthChapterHref(point.month)}
              className="mr-chart-hit"
              aria-label={`查看 ${formatMonth(point.month)} 的记忆章节`}
            >
              {hs.y !== null ? <circle cx={hs.x} cy={hs.y} r={hitRadius} fill="transparent" /> : null}
              {ws.y !== null ? <circle cx={ws.x} cy={ws.y} r={hitRadius} fill="transparent" /> : null}
              <circle cx={xs[idx]} cy={TWIN_AXIS_Y - 3} r={hitRadius} fill="transparent" />
            </a>
          );
        })}
      </g>
    </svg>
    <div className="mr-chart-legend"><span className="mr-legend-height">蓝：身高 cm</span><span className="mr-legend-weight">绿：体重 kg</span></div>
    <p className="mr-chart-note">{chartNote}</p>
    <details className="mr-measurement-detail" id={measurementDetailId}>
      <summary>查看原月报测量记录 <span aria-hidden="true">＋</span></summary>
      <div className="mr-table-scroll">
        <table>
          <caption className="mr-sr-only">{formatMonth(points[0]?.month ?? "")} 至 {formatMonth(points[points.length - 1]?.month ?? "")}原月报测量记录</caption>
          <thead><tr><th scope="col">月份</th><th scope="col">身高 cm</th><th scope="col">体重 kg</th></tr></thead>
          <tbody>{points.map((point) => <tr key={point.month}>
            <th scope="row">{formatMonth(point.month)}</th>
            <td>{point.height ?? "未记录"}</td>
            <td>{point.weight ?? "未记录"}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </details>
  </div>;
}
