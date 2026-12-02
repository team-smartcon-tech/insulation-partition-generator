/**
 * 동별 골조 정형 — 층 목록 생성, 결측 날짜 보간, 동절기 보양 횟수 산출.
 *
 * 전부 순수 함수다. 화면 상태를 읽지 않고 입력만으로 결과가 정해지므로
 * 나중에 단위 테스트를 붙일 때 그대로 쓸 수 있다.
 */

import type {
  Assignment,
  BuildingFrameProfile,
  FloorSegment,
  HeightBand,
  HoistUnitSetting,
  RentalParams,
  WinterCuring,
} from "../types";
import { standardFloorDays } from "./constants";
import { addDays, diffDays, isWinterDate, maxYmd, minYmd, parseYmd } from "./dates";

/** 층 번호 → 행 키. 기초 0, 지하 음수, 지상 양수, 옥탑은 aboveFloors 초과 */
export function floorKey(floor: number, aboveFloors: number): string {
  if (floor === 0) return "F";
  if (floor < 0) return `B${Math.abs(floor)}`;
  if (floor > aboveFloors) return `PH${floor - aboveFloors}`;
  return `${floor}F`;
}

export function floorLabel(floor: number, aboveFloors: number, phFloors: number): string {
  if (floor === 0) return "기초";
  if (floor < 0) return `B${Math.abs(floor)}`;
  if (floor > aboveFloors) return phFloors > 1 ? `옥탑${floor - aboveFloors}` : "옥탑";
  return `${floor}F`;
}

/**
 * 시공 순서대로의 층 목록 — 기초 → 지하 최하층 → ... → B1 → 1F → ... → 최상층 → 옥탑.
 * (첨부 공정표의 셀 배열 순서와 같다)
 */
export function orderedFloors(below: number, above: number, ph: number): number[] {
  const list: number[] = [];
  if (below > 0) list.push(0); // 기초
  for (let n = below; n >= 1; n -= 1) list.push(-n);
  if (below === 0) list.unshift(0); // 지하가 없어도 기초는 있다
  for (let n = 1; n <= above; n += 1) list.push(n);
  for (let n = 1; n <= Math.max(0, ph); n += 1) list.push(above + n);
  return list;
}

/** 층 구성만 주어졌을 때 빈 세그먼트 배열을 만든다 */
export function emptySegments(below: number, above: number, ph: number): FloorSegment[] {
  return orderedFloors(below, above, ph).map((floor) => ({
    key: floorKey(floor, above),
    floor,
    label: floorLabel(floor, above, ph),
    start: null,
    finish: null,
    source: "missing" as const,
  }));
}

/**
 * 결측 세그먼트를 공기산정 엔진 표준값으로 메운다.
 *
 * 규칙:
 *  - 앵커(날짜가 있는 층)가 **양쪽에** 있으면 그 사이를 표준 비율대로 배분한다.
 *    → 실제 공정표가 준 구간 밖으로 삐져나가지 않는다.
 *  - 한쪽만 있으면 그 방향으로 표준 일수를 누적한다.
 *  - 하나도 없으면 `fallbackStart` 부터 전개한다.
 *
 * 보간한 층은 source 가 "estimated" 가 되어 화면에서 빗금으로 구분된다.
 */
export function interpolateSegments(
  segments: FloorSegment[],
  aboveFloors: number,
  params: RentalParams,
  fallbackStart: string | null,
): FloorSegment[] {
  if (segments.length === 0) return segments;
  const out = segments.map((s) => ({ ...s }));
  const days = out.map((s) => standardFloorDays(s.floor, aboveFloors, params.saturdayOff));

  const hasDate = (s: FloorSegment) => !!parseYmd(s.start) && !!parseYmd(s.finish);
  const anchors = out.map(hasDate);

  if (!anchors.some(Boolean)) {
    // 앵커가 전혀 없다 — 착공일부터 표준 사이클로 통째로 전개
    let cursor = fallbackStart;
    if (!cursor) return out;
    for (let i = 0; i < out.length; i += 1) {
      out[i].start = cursor;
      out[i].finish = addDays(cursor, Math.max(1, days[i]) - 1);
      out[i].source = "estimated";
      cursor = addDays(out[i].finish!, 1);
    }
    return out;
  }

  // 구간별로 앞뒤 앵커를 찾아 채운다
  let i = 0;
  while (i < out.length) {
    if (anchors[i]) {
      i += 1;
      continue;
    }
    const gapStart = i;
    let gapEnd = i;
    while (gapEnd < out.length && !anchors[gapEnd]) gapEnd += 1;
    // [gapStart, gapEnd) 가 결측 구간
    const prev = gapStart > 0 ? out[gapStart - 1] : null;
    const next = gapEnd < out.length ? out[gapEnd] : null;
    const weights = days.slice(gapStart, gapEnd).map((d) => Math.max(1, d));
    const totalWeight = weights.reduce((a, b) => a + b, 0);

    if (prev?.finish && next?.start) {
      // 양쪽 앵커 사이를 비율대로 나눈다
      const room = Math.max(weights.length, diffDays(prev.finish, next.start) - 1);
      let cursor = addDays(prev.finish, 1);
      let used = 0;
      for (let k = 0; k < weights.length; k += 1) {
        const isLast = k === weights.length - 1;
        const share = isLast
          ? Math.max(1, room - used)
          : Math.max(1, Math.round((room * weights[k]) / totalWeight));
        out[gapStart + k].start = cursor;
        out[gapStart + k].finish = addDays(cursor, share - 1);
        out[gapStart + k].source = "estimated";
        cursor = addDays(out[gapStart + k].finish!, 1);
        used += share;
      }
    } else if (prev?.finish) {
      // 앞 앵커만 — 뒤로 누적
      let cursor = addDays(prev.finish, 1);
      for (let k = 0; k < weights.length; k += 1) {
        out[gapStart + k].start = cursor;
        out[gapStart + k].finish = addDays(cursor, weights[k] - 1);
        out[gapStart + k].source = "estimated";
        cursor = addDays(out[gapStart + k].finish!, 1);
      }
    } else if (next?.start) {
      // 뒤 앵커만 — 앞으로 역산
      let cursor = addDays(next.start, -1);
      for (let k = weights.length - 1; k >= 0; k -= 1) {
        out[gapStart + k].finish = cursor;
        out[gapStart + k].start = addDays(cursor, -(weights[k] - 1));
        out[gapStart + k].source = "estimated";
        cursor = addDays(out[gapStart + k].start!, -1);
      }
    }
    i = gapEnd;
  }
  return out;
}

/** 동의 골조 착수일 (가장 이른 세그먼트 시작) */
export function frameStart(b: BuildingFrameProfile): string | null {
  return minYmd(b.segments.map((s) => s.start));
}

/** 동의 골조 완료일 (가장 늦은 세그먼트 종료) */
export function frameFinish(b: BuildingFrameProfile): string | null {
  return maxYmd(b.segments.map((s) => s.finish));
}

/**
 * 골조 총 소요일수.
 *
 * 첨부 공정표의 "소요일수" 는 양 끝을 포함한 일수가 아니라 **경과일**이다
 * (3601동 2026-11-10 ~ 2027-10-20 = 344일). 임대일수(`inclusiveDays`)와 세는 방식이
 * 다르니 섞지 않는다 — 임대는 반입일과 반출일을 모두 청구하기 때문이다.
 */
export function frameTotalDays(b: BuildingFrameProfile): number {
  const s = frameStart(b);
  const f = frameFinish(b);
  if (!s || !f) return 0;
  return diffDays(s, f);
}

/** 특정 층의 완료일 — 호이스트 앵커(지상 N층) 를 찾을 때 쓴다 */
export function floorFinish(b: BuildingFrameProfile, floor: number): string | null {
  const seg = b.segments.find((s) => s.floor === floor);
  return seg?.finish ?? null;
}

/**
 * 동절기 보양 횟수 — 동절기 구간에 **타설이 걸리는 층의 수**를 지하/기준층/옥탑으로 나눠 센다.
 *
 * 회사 표준 정의가 확정되기 전까지의 기본 산식이다. 화면에서 사람이 덮어쓸 수 있고,
 * 덮어쓴 값이 있으면 이 함수 결과보다 우선한다.
 */
export function countWinterCuring(b: BuildingFrameProfile, params: RentalParams): WinterCuring {
  const out: WinterCuring = { basement: 0, typical: 0, rooftop: 0 };
  for (const seg of b.segments) {
    if (!seg.start || !seg.finish) continue;
    if (!overlapsWinter(seg.start, seg.finish, params)) continue;
    if (seg.floor > b.aboveFloors) out.rooftop += 1;
    else if (seg.floor <= 0) out.basement += 1;
    else out.typical += 1;
  }
  return out;
}

/** 구간이 동절기와 하루라도 겹치는가 (최대 400일까지만 훑어 무한 루프를 막는다) */
function overlapsWinter(start: string, finish: string, params: RentalParams): boolean {
  const span = diffDays(start, finish);
  if (span < 0) return false;
  for (let d = 0; d <= Math.min(span, 400); d += 1) {
    if (isWinterDate(addDays(start, d), params.winter.from, params.winter.to)) return true;
  }
  return false;
}

/** 화면에 쓸 보양 횟수 — 사용자가 덮어쓴 값이 있으면 그것을 쓴다 */
export function resolveWinterCuring(
  b: BuildingFrameProfile,
  params: RentalParams,
): WinterCuring {
  return b.winterCuring ?? countWinterCuring(b, params);
}

/**
 * 호이스트 설치높이 — **호기별** 운행 구간과 층고 구간에서 나온다.
 *
 *   설치높이 = 지층 + Σ(구간 층수 × 층고) + 연장   (올림)
 *
 * 층고가 나뉘는 자리는 현장마다 다르다 — `1층만 높은` 동도 있고 `1~3F 가 같이 높은`
 * 동도 있다. 그래서 세 칸(1층·기준층·최상층)으로 고정하지 않고 **구간 목록**으로 받는다.
 *
 * 운행 구간도 호기마다 다르다 — 같은 동의 두 대 중 한 대는 1층부터, 한 대는 지하 1층부터
 * 가고, 한 대는 최상층까지 가는데 다른 한 대는 중간층에서 끝난다. 그래서 `시작층 ~ 최상
 * 운행층` 을 호기별로 받고, 구간은 그 시작층부터 차례로 쌓는다.
 *
 * 화면과 엑셀이 **같은 값을 쓰도록** 계산을 여기 한 곳에 둔다.
 */
export interface ResolvedBand {
  /** 시작층 (지하는 음수) */
  from: number;
  /** 끝층 (지하는 음수) */
  to: number;
  /** 층수 — 0층은 없으므로 B1~1F 는 2개 층이다 */
  count: number;
  height: number;
  /** "1~3F" · "25F" · "B1" · "B2~B1" */
  label: string;
}

export interface HoistHeight {
  base: number;
  extend: number;
  /** 운행 시작층 (1 = 1층, -1 = B1) */
  startFloor: number;
  /** 운행 최상층 (지상) */
  topFloor: number;
  bands: ResolvedBand[];
  /** 합계 (m) */
  total: number;
  /** 올림한 설치높이 (m) */
  installHeight: number;
  /** 지층이 비어 있다 — 실측값을 넣어야 완성된다 */
  baseMissing: boolean;
  /**
   * 회사 양식의 `1층 | 기준층 | 최상층` 세 칸에 그대로 들어가는 모양인가.
   * 1층부터 운행하고, 3구간이고, 첫 구간이 1층 하나·마지막 구간이 최상 운행층 하나일 때만 그렇다.
   * 아니면 양식의 보조 칸은 비우고 합계 수식만 넣는다(값이 어긋나는 것보다 낫다).
   */
  simple: { first: number; typical: number; typicalCount: number; top: number } | null;
  /** 엑셀 F열에 넣을 수식 — "8.75+3.05*3+2.88*21+3.08+3" */
  expression: string;
  /** 사람이 읽는 산식 — "8.75(지층)+3.05*3(1~3F)+..." */
  describe: string;
}

/** 층 이름 — 지하는 "B1", 지상은 "3F" */
export function hoistFloorName(floor: number): string {
  return floor < 0 ? `B${Math.abs(floor)}` : `${floor}F`;
}

/** 구간 이름 — "25F" · "1~3F" · "B2~B1" · "B1~3F" */
export function hoistRangeLabel(from: number, to: number): string {
  if (from === to) return hoistFloorName(to);
  if (from > 0) return `${from}~${to}F`;
  return `${hoistFloorName(from)}~${hoistFloorName(to)}`;
}

/**
 * 층 번호 → 이어진 순번. 건물에 0층이 없어 B1(-1) 다음이 1F 라서,
 * 층수를 셀 때는 지상을 한 칸 당긴 순번으로 바꿔 뺀다.
 */
const floorIdx = (floor: number) => (floor < 0 ? floor : floor - 1);
const idxFloor = (idx: number) => (idx < 0 ? idx : idx + 1);

/** 두 층 사이의 층수 (양 끝 포함) */
export function hoistFloorCount(from: number, to: number): number {
  return floorIdx(to) - floorIdx(from) + 1;
}

/** 호기 × 동 한 쌍의 호이스트 설정을 찾는다 (없으면 undefined → 동의 값·기본값) */
export function hoistSettingOf(
  assignments: Assignment[],
  unitId: string,
  buildingId: string,
): HoistUnitSetting | undefined {
  return (
    assignments.find((a) => a.unitId === unitId && a.buildingId === buildingId)?.hoist ?? undefined
  );
}

/**
 * 운행 구간 — 시작층과 최상 운행층을 이 동의 층수 안으로 맞춘다.
 * 층수를 줄인 뒤에도 옛 값이 남아 있을 수 있어, 쓰는 쪽이 아니라 여기서 한 번에 자른다.
 */
export function resolveHoistRange(
  b: BuildingFrameProfile,
  setting?: HoistUnitSetting | null,
): { startFloor: number; topFloor: number } {
  const above = Math.max(1, b.aboveFloors);
  const below = Math.max(0, b.belowFloors);
  let start = Math.round(setting?.startFloor ?? 1);
  if (!Number.isFinite(start) || start === 0) start = 1;
  start = Math.max(-below, Math.min(above, start));
  if (start === 0) start = 1; // 지하가 없는 동에 지하 시작이 남아 있던 경우
  let top = Math.round(setting?.topFloor ?? above);
  if (!Number.isFinite(top)) top = above;
  top = Math.max(Math.max(1, start), Math.min(above, top));
  return { startFloor: start, topFloor: top };
}

/** 구간을 정하지 않았을 때의 기본형 — 지하 / 1층 / 기준층 / 최상층 */
function defaultBands(
  b: BuildingFrameProfile,
  params: RentalParams,
  start: number,
  top: number,
): HeightBand[] {
  const d = params.hc.floorHeight;
  type Kind = "basement" | "first" | "typical" | "top";
  const kindOf = (floor: number): Kind =>
    floor < 0
      ? "basement"
      : floor === 1
        ? "first"
        : // 최상층 층고는 **그 동의 진짜 최상층**에만 쓴다. 중간층에서 끝나는 호기의
          // 마지막 층은 기준층이다.
          floor === b.aboveFloors
          ? "top"
          : "typical";
  const heightOf: Record<Kind, number> = {
    basement: d.basement ?? d.first,
    first: d.first,
    typical: d.typical,
    top: d.top,
  };

  const out: Array<{ kind: Kind; to: number }> = [];
  for (let i = floorIdx(start); i <= floorIdx(top); i += 1) {
    const floor = idxFloor(i);
    const kind = kindOf(floor);
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.to = floor;
    else out.push({ kind, to: floor });
  }
  return out.map((x, i) => ({
    upTo: i === out.length - 1 ? null : x.to,
    height: heightOf[x.kind],
  }));
}

/** 저장된 구간을 운행 구간에 맞게 정리한다 — 겹침·구멍 없이 시작층부터 최상 운행층까지 */
export function resolveBands(
  b: BuildingFrameProfile,
  params: RentalParams,
  setting?: HoistUnitSetting | null,
): ResolvedBand[] {
  if (b.aboveFloors <= 0) return [];
  const { startFloor: start, topFloor: top } = resolveHoistRange(b, setting);

  // 호기에 적은 값이 우선, 손대지 않았으면(undefined) 동에 적어 둔 옛 값을 물려받는다
  const saved = setting?.heightBands !== undefined ? setting.heightBands : b.hoistHeightBands;
  const raw: HeightBand[] =
    saved && saved.length > 0 ? saved : defaultBands(b, params, start, top);

  const out: ResolvedBand[] = [];
  const topIdx = floorIdx(top);
  let fromIdx = floorIdx(start);
  raw.forEach((band, i) => {
    if (fromIdx > topIdx) return;
    const isLast = i === raw.length - 1;
    // 마지막 구간은 항상 최상 운행층까지다. 중간 구간이 그 층을 넘으면 거기서 자른다.
    const wantIdx = band.upTo === null || band.upTo === 0 ? topIdx : floorIdx(band.upTo);
    const toIdx = isLast ? topIdx : Math.min(topIdx, Math.max(fromIdx, wantIdx));
    const from = idxFloor(fromIdx);
    const to = idxFloor(toIdx);
    out.push({
      from,
      to,
      count: toIdx - fromIdx + 1,
      height: band.height,
      label: hoistRangeLabel(from, to),
    });
    fromIdx = toIdx + 1;
  });
  return out;
}

export function resolveHoistHeight(
  b: BuildingFrameProfile,
  params: RentalParams,
  setting?: HoistUnitSetting | null,
): HoistHeight {
  const { startFloor, topFloor } = resolveHoistRange(b, setting);
  const bands = resolveBands(b, params, setting);
  const savedBase = setting?.baseHeight !== undefined ? setting.baseHeight : b.hoistBaseHeight;
  const base = savedBase ?? 0;
  const extend = params.hc.extendHeight;
  const total = base + bands.reduce((a, x) => a + x.height * x.count, 0) + extend;

  const simple =
    startFloor === 1 && bands.length === 3 && bands[0].count === 1 && bands[2].count === 1
      ? {
          first: bands[0].height,
          typical: bands[1].height,
          typicalCount: bands[1].count,
          top: bands[2].height,
        }
      : null;

  const parts = bands.map((x) => (x.count === 1 ? `${x.height}` : `${x.height}*${x.count}`));
  const described = bands.map(
    (x) => `${x.height}${x.count === 1 ? "" : `*${x.count}`}(${x.label})`,
  );

  return {
    base,
    extend,
    startFloor,
    topFloor,
    bands,
    total: Math.round(total * 100) / 100,
    installHeight: Math.ceil(total - 1e-9),
    baseMissing: !(savedBase && savedBase > 0),
    simple,
    expression: [base > 0 ? String(base) : null, ...parts, String(extend)]
      .filter(Boolean)
      .join("+"),
    describe: [base > 0 ? `${base}(지층)` : "(지층)", ...described, `${extend}(연장)`].join("+"),
  };
}

/**
 * 호이스트 운용 형태 — **그 호기가 올라가는 층**으로 갈린다.
 *
 * 회사 입찰기준 개선(안, 23.8.7): **20층 이하 저속싱글 / 21층 이상 중속싱글.**
 * 같은 동이라도 29층까지 가는 호기는 중속싱글, 15층에서 끝나는 호기는 저속싱글이라
 * 동의 층수가 아니라 호기의 최상 운행층으로 판정한다.
 *
 * 발주의뢰서 양식의 적용계수 표(V11:W14)에 있는 이름이라야 VLOOKUP 이 걸리므로
 * 문자열을 임의로 바꾸면 안 된다.
 *
 * 고속트윈은 층수로 갈리는 항목이 아니라(트윈은 2대) 필요한 호기만 사람이 직접 고른다.
 */
export const HOIST_OPERATIONS = ["저속싱글", "중속싱글", "고속트윈"] as const;

export function resolveOperation(
  b: BuildingFrameProfile,
  params: RentalParams,
  setting?: HoistUnitSetting | null,
): string {
  const saved = setting?.operation !== undefined ? setting.operation : b.hoistOperation;
  if (saved) return saved;
  const { topFloor } = resolveHoistRange(b, setting);
  return topFloor <= params.hc.lowSpeedMaxFloors ? "저속싱글" : "중속싱글";
}
