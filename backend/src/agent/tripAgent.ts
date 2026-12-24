import type {
  DayPlan,
  HotelInfo,
  Location,
  MealType,
  ModelSourceMeta,
  POIItem,
  StopItem,
  StopKind,
  TransportMode,
  TripChatData,
  TripChatRequest,
  TripPace,
  TripPlan,
  TripPlanRequest,
  WeatherInfo,
} from '../../../shared/protocol.ts';
import {
  calculateMultiPointRoute,
  getAmapWeather,
  resolveDestinationContext,
  searchAmapPois,
} from '../services/amapClient.ts';
import {
  callChatCompletionWithFallback,
  createLlmRequestContext,
  extractJsonObject,
  getLlmModelSourceMeta,
  stripThinkTags,
  type LlmChatMessage,
  type LlmCompletionResult,
  type LlmFallbackReason,
  type LlmRequestContext,
  type LlmToolSpec,
} from '../services/llmClient.ts';
import { searchIntercityTrains } from '../services/trainSearch.ts';
import { isValidCoord } from '../utils/amapNormalize.ts';
import { BackendError } from '../utils/httpServer.ts';
import {
  isIndoorPoi,
  recomputeDayTimelineAndWarnings,
  trySwapStopsForTimeWindows,
} from '../utils/timeWindow.ts';
import {
  computeAuthoritativeBudget,
  haversineMeters,
  optimizeDayStopsIfDetour,
} from '../utils/tspOptimizer.ts';
import {
  checkInputGuardrail,
  enforceAllowedDayMutations,
  isToolAllowedForSkill,
  sanitizeAssistantOutput,
  sanitizeUntrustedPoiText,
} from './guardrails.ts';
import { routeChatSkill } from './skillRouter.ts';
import { buildAnswerQaMessages } from './skills/answerQaSkill.ts';
import {
  buildEditItineraryMessages,
  EDIT_ITINERARY_SKILL_SPEC,
  type RegisteredDayOutline,
} from './skills/editItinerarySkill.ts';
import { buildExplainChangeMessages } from './skills/explainChangeSkill.ts';
import { buildIntercityTransportMessages } from './skills/intercityTransportSkill.ts';
import { buildPlanTripPrompts } from './skills/planTripSkill.ts';

export interface DraftStopInput {
  ref_id?: string;
  name?: string;
  kind?: StopKind;
  meal_type?: MealType;
  start_time?: string;
  visit_duration?: number;
  cost?: number;
  description?: string;
}

export interface DraftDayInput {
  day_index?: number;
  description?: string;
  transportation?: TransportMode;
  hotel_ref_id?: string;
  hotel_name?: string;
  hotel_price_per_night?: number;
  stops?: DraftStopInput[];
}

export interface DraftPlanSubmission {
  reply?: string;
  overall_suggestions?: string;
  days?: DraftDayInput[];
}

export interface AgentStreamHooks {
  onStage?: (stage: string) => void;
  onTextDelta?: (delta: string) => void;
  onModelSource?: (meta: Required<ModelSourceMeta>) => void;
}

function toHttpsImageUrl(url?: string): string | undefined {
  if (!url) return undefined;
  return url.replace(/^http:\/\//i, 'https://');
}

/**
 * 边界 #8：短 ID 候选地点注册表，物理阻断大模型直接生成或篡改经纬度
 */
export class CandidateRegistry {
  private seq = 0;
  private readonly byRef = new Map<string, POIItem>();
  private readonly poiIdToRef = new Map<string, string>();

  register(poi: POIItem, fixedRef?: string): string {
    if (poi.poi_id && this.poiIdToRef.has(poi.poi_id)) {
      return this.poiIdToRef.get(poi.poi_id)!;
    }
    const ref = fixedRef ?? `ref_${++this.seq}`;
    this.byRef.set(ref, poi);
    if (poi.poi_id) {
      this.poiIdToRef.set(poi.poi_id, ref);
    }
    return ref;
  }

  getByRef(refId?: string): POIItem | undefined {
    if (!refId) return undefined;
    return this.byRef.get(refId.trim());
  }

  findByName(name?: string): POIItem | undefined {
    if (!name) return undefined;
    const clean = name.trim().toLowerCase();
    if (!clean) return undefined;

    const stripSuffix = (s: string) =>
      s
        .replace(/(\(.*?\)|（.*?）)$/g, '')
        .replace(/(历史文化街区|风景名胜区|国家森林公园|遗址公园|风景区|旅游区|景区|步行街|博物院|博物馆)$/g, '')
        .trim();

    const entries = Array.from(this.byRef.values());

    // 第 1 优先级：完整名称精确全等
    for (const item of entries) {
      if (item.name.trim().toLowerCase() === clean) return item;
    }

    // 第 2 优先级：剥离常见景区/场馆通用后缀后精确全等（防止 "南京" 误命中 "南京路步行街"）
    const cleanCore = stripSuffix(clean);
    if (cleanCore.length >= 2) {
      for (const item of entries) {
        if (stripSuffix(item.name.trim().toLowerCase()) === cleanCore) {
          return item;
        }
      }
    }

    // 第 3 优先级：仅当较短词 >= 4 个字时才允许包含匹配，封死 2~3 字城市/区名误命中同名道路或餐馆
    for (const item of entries) {
      const n = item.name.trim().toLowerCase();
      const minLen = Math.min(n.length, clean.length);
      if (minLen >= 4 && (n.includes(clean) || clean.includes(n))) {
        return item;
      }
    }
    return undefined;
  }

  allEntries(): Array<{ ref: string; poi: POIItem }> {
    return Array.from(this.byRef.entries()).map(([ref, poi]) => ({ ref, poi }));
  }

  buildRefNameMap(): Map<string, string> {
    const map = new Map<string, string>();
    for (const [ref, poi] of this.byRef.entries()) {
      const safeName = sanitizeUntrustedPoiText(poi.name, 40);
      map.set(ref, safeName);
      map.set(ref.toLowerCase(), safeName);
    }
    return map;
  }

  formatCatalogLines(refs?: string[], maxItems?: number, compact = false): string {
    let list = refs
      ? refs
          .map((r) => ({ ref: r, poi: this.byRef.get(r) }))
          .filter((x): x is { ref: string; poi: POIItem } => Boolean(x.poi))
      : this.allEntries();

    if (list.length === 0) return '（暂无匹配地点）';
    if (maxItems && list.length > maxItems) {
      const hotels = list.filter(({ poi }) => /(酒店|宾馆|民宿|客栈|旅馆)/.test(poi.category)).slice(0, 4);
      const meals = list.filter(({ poi }) => /(餐|美食|小吃|火锅|烧烤|面|菜|酒楼|茶餐厅|汤)/.test(poi.category));
      const spots = list.filter(
        ({ poi }) =>
          !/(酒店|宾馆|民宿|客栈|旅馆)/.test(poi.category) &&
          !/(餐|美食|小吃|火锅|烧烤|面|菜|酒楼|茶餐厅|汤)/.test(poi.category)
      );
      const mealQuota = Math.min(meals.length, Math.max(10, Math.floor((maxItems - hotels.length) * 0.34)));
      const spotQuota = Math.max(10, maxItems - hotels.length - mealQuota);
      list = [...spots.slice(0, spotQuota), ...meals.slice(0, mealQuota), ...hotels];
    }

    return list
      .map(({ ref, poi }) => {
        const safeName = sanitizeUntrustedPoiText(poi.name, 32);
        const safeCategory = sanitizeUntrustedPoiText(poi.category, 20);
        const safeAddr = sanitizeUntrustedPoiText(
          poi.address || '',
          compact ? 14 : 36
        );
        const ratingStr = poi.rating ? `★${poi.rating}` : '';
        const costStr = poi.cost !== undefined ? `¥${poi.cost}` : '';
        const openStr = poi.open_time
          ? sanitizeUntrustedPoiText(poi.open_time, 16)
          : '';
        const envStr = isIndoorPoi(poi.name, poi.category) ? '室' : '';
        const areaHint = compact
          ? `(${poi.location.lng.toFixed(1)},${poi.location.lat.toFixed(1)})`
          : `(${poi.location.lng.toFixed(2)},${poi.location.lat.toFixed(2)})`;
        return `${ref}|${safeName}|${safeCategory}|${safeAddr}|${[
          ratingStr,
          costStr,
          openStr,
          envStr,
          areaHint,
        ]
          .filter(Boolean)
          .join('|')}`;
      })
      .join('\n');
  }
}

function formatLocalYmd(dt: Date): string {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 纯无时区偏移的 YYYY-MM-DD 规范化与日期加减（彻底避免 UTC+8 下 toISOString() 把日期往回减 1 天）
 */
function normalizeDateStr(input?: string): string {
  if (input && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    const [y, m, d] = input.trim().split('-').map(Number);
    const utc = new Date(Date.UTC(y, m - 1, d));
    if (!Number.isNaN(utc.getTime())) {
      return utc.toISOString().slice(0, 10);
    }
  }
  return formatLocalYmd(new Date());
}

function addDays(baseDateStr: string, offsetDays: number): string {
  const parts = baseDateStr.split('-').map(Number);
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
    const utc = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + offsetDays));
    if (!Number.isNaN(utc.getTime())) {
      return utc.toISOString().slice(0, 10);
    }
  }
  const fallback = new Date();
  fallback.setDate(fallback.getDate() + offsetDays);
  return formatLocalYmd(fallback);
}

function sanitizeMode(raw?: string, fallback: TransportMode = 'driving'): TransportMode {
  if (
    raw === 'walking' ||
    raw === 'subway' ||
    raw === 'bus' ||
    raw === 'transit' ||
    raw === 'driving'
  ) {
    return raw;
  }
  return fallback;
}

function sanitizePace(raw?: string, fallback: TripPace = 'balanced'): TripPace {
  if (raw === 'relaxed' || raw === 'balanced' || raw === 'intensive') {
    return raw;
  }
  return fallback;
}

function detectDayWeatherAlert(w?: WeatherInfo): string | undefined {
  if (!w) return undefined;
  if (/(雨|雪|雷|雹|暴|台风|沙尘)/.test(w.day_weather)) {
    return `预报白天${w.day_weather}（${w.night_temp}~${w.day_temp}°C），已为你配好同片区室内 Plan B 备选`;
  }
  if (w.day_temp >= 35) {
    return `高温 ${w.day_temp}°C 预警，午后可一键切换同片区室内避暑 Plan B`;
  }
  if (w.day_temp <= -5) {
    return `低温 ${w.night_temp}~${w.day_temp}°C，可一键切换同片区室内保暖场馆 Plan B`;
  }
  return undefined;
}

function sanitizeMealType(raw?: string): MealType | undefined {
  if (raw === 'breakfast' || raw === 'lunch' || raw === 'dinner' || raw === 'snack') {
    return raw;
  }
  return undefined;
}

const SEARCH_PLACES_TOOL: LlmToolSpec = {
  type: 'function',
  function: {
    name: 'search_more_places',
    description:
      '在高德地图补充检索关键词或已有候选点周边的真实地点，返回短 ID (ref_*)。最多允许调用 1~2 轮。',
    parameters: {
      type: 'object',
      properties: {
        keywords: {
          type: 'string',
          description: '检索关键词，如 "姜母鸭"、"室内博物馆"、"西湖边茶馆"',
        },
        around_ref_id: {
          type: 'string',
          description: '可选：传入已有候选短 ID（如 keep_d1_s1 或 ref_2），优先搜该地点 5km 周边顺路点位',
        },
      },
      required: ['keywords'],
    },
  },
};

const SUBMIT_TRIP_PLAN_TOOL: LlmToolSpec = {
  type: 'function',
  function: {
    name: 'submit_trip_plan',
    description:
      '提交修改后的旅行计划。对话微调时只需在 days 中传入【本次发生改动的那几天】（未改动的天数无需重复填写，系统会自动无损保留）。所有站点与酒店必须引用已注册的短 ID (ref_* 或 keep_*)。',
    parameters: {
      type: 'object',
      properties: {
        reply: {
          type: 'string',
          description: '给用户的简明中文说明（必填）',
        },
        overall_suggestions: {
          type: 'string',
          description: '可选：更新后的出行贴士',
        },
        total_days: {
          type: 'integer',
          description: '可选：仅当用户明确要求增减总天数时填写新的总天数',
        },
        days: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              day_index: { type: 'integer', description: '第几天，从 1 开始 (1..N)' },
              description: { type: 'string', description: '当日行程主题一句话概述' },
              transportation: {
                type: 'string',
                enum: ['driving', 'subway', 'bus', 'walking', 'transit'],
              },
              hotel_ref_id: { type: 'string', description: '当晚酒店的候选短 ID' },
              hotel_price_per_night: { type: 'number', description: '预估每晚房价(元)' },
              stops: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    ref_id: { type: 'string', description: '候选地点短 ID (必填)' },
                    name: { type: 'string', description: '地点名称（辅助核对）' },
                    kind: { type: 'string', enum: ['attraction', 'meal'] },
                    meal_type: {
                      type: 'string',
                      enum: ['breakfast', 'lunch', 'dinner', 'snack'],
                    },
                    start_time: { type: 'string', description: '建议到达时间 "HH:mm"' },
                    visit_duration: { type: 'integer', description: '停留时长(分钟)' },
                    cost: { type: 'number', description: '单人门票或餐饮花费(元)' },
                    description: { type: 'string', description: '推荐理由、看点或必吃特色' },
                  },
                  required: ['ref_id', 'kind', 'visit_duration', 'cost', 'description'],
                },
              },
            },
            required: ['day_index', 'description', 'stops'],
          },
        },
      },
      required: ['days'],
    },
  },
};

const AGENT_TOOLS: LlmToolSpec[] = [SEARCH_PLACES_TOOL, SUBMIT_TRIP_PLAN_TOOL];
const MAX_SEARCH_ROUNDS = 2;
const MAX_SEARCHES_PER_ROUND = 3;

async function resolveCandidateWithRescue(
  draft: { ref_id?: string; name?: string },
  searchCityScope: string,
  registry: CandidateRegistry,
  signal?: AbortSignal
): Promise<POIItem | null> {
  const direct = registry.getByRef(draft.ref_id);
  if (direct) return direct;

  const byName = registry.findByName(draft.name) ?? registry.findByName(draft.ref_id);
  if (byName) return byName;

  const rescueKw = (draft.name || draft.ref_id || '').trim();
  if (rescueKw && !/^(?:ref|keep)_[0-9a-z_]+$/i.test(rescueKw)) {
    const hits = await searchAmapPois(
      { keywords: rescueKw, city: searchCityScope, limit: 1 },
      signal
    );
    if (hits[0]) {
      registry.register(hits[0]);
      return hits[0];
    }
  }
  return null;
}

function buildBackupOrIndoorStop(
  poi: POIItem,
  idPrefix: string,
  note: string
): StopItem {
  const freeBlock =
    /(步行街|商业街|特色商业街|城市广场|商场|购物中心|综合市场)/.test(poi.category) ||
    (/(步行街|商业街)/.test(poi.name) &&
      !/(景区|乐园|海底|游船|剧场|博物)/.test(poi.name));
  return {
    id: `${idPrefix}_${poi.poi_id.slice(-4)}`,
    poi_id: poi.poi_id,
    kind: 'attraction',
    name: poi.name,
    address: poi.address,
    location: poi.location,
    visit_duration: 90,
    cost: freeBlock ? 0 : Math.max(0, Math.round(poi.cost ?? 0)),
    rating: poi.rating,
    image_url: toHttpsImageUrl(poi.image_url),
    description: `${poi.category} · ${note}`,
    open_time: poi.open_time,
    is_indoor: isIndoorPoi(poi.name, poi.category),
  };
}

function attachIndoorPlanBAndBackups(
  days: DayPlan[],
  registry: CandidateRegistry,
  weatherList?: WeatherInfo[]
): void {
  const usedPoiIds = new Set<string>();
  for (const day of days) {
    if (day.hotel?.poi_id) usedPoiIds.add(day.hotel.poi_id);
    for (const st of day.stops) {
      if (st.poi_id) usedPoiIds.add(st.poi_id);
    }
  }

  const isHotelOrFoodPoi = (p: POIItem) =>
    /(酒店|宾馆|民宿|客栈|旅馆|餐饮|美食|小吃|快餐|火锅|烧烤|面馆)/.test(p.category);

  const unusedAttractions = registry
    .allEntries()
    .map((e) => e.poi)
    .filter(
      (p) =>
        p.poi_id &&
        !usedPoiIds.has(p.poi_id) &&
        isValidCoord(p.location) &&
        !isHotelOrFoodPoi(p)
    );

  const claimedIndoorIds = new Set<string>();
  const claimedBackupIds = new Set<string>();

  for (const day of days) {
    const matchedWeather =
      weatherList?.find((w) => w.date === day.date) ??
      weatherList?.[day.day_index - 1];
    const alert = detectDayWeatherAlert(matchedWeather);
    if (alert) {
      day.weather_alert = alert;
    }

    for (const stop of day.stops) {
      if (stop.kind !== 'attraction' || stop.is_indoor || stop.alt_indoor_stop) {
        continue;
      }
      let bestIndoor: POIItem | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const cand of unusedAttractions) {
        if (claimedIndoorIds.has(cand.poi_id)) continue;
        if (!isIndoorPoi(cand.name, cand.category)) continue;
        const dist = haversineMeters(stop.location, cand.location);
        if (dist <= 8000 && dist < bestDist) {
          bestDist = dist;
          bestIndoor = cand;
        }
      }
      if (bestIndoor) {
        claimedIndoorIds.add(bestIndoor.poi_id);
        const distKm = (bestDist / 1000).toFixed(1);
        stop.alt_indoor_stop = buildBackupOrIndoorStop(
          bestIndoor,
          `d${day.day_index}_planb`,
          `距「${stop.name}」${distKm}km 的同片区室内雨天/避暑替代方案`
        );
      }
    }

    if (!day.backup_stops || day.backup_stops.length === 0) {
      const anchorLoc: Location | undefined =
        day.stops.length > 0
          ? {
              lng:
                day.stops.reduce((s, x) => s + x.location.lng, 0) /
                day.stops.length,
              lat:
                day.stops.reduce((s, x) => s + x.location.lat, 0) /
                day.stops.length,
            }
          : day.hotel?.location;

      if (anchorLoc && isValidCoord(anchorLoc)) {
        const rankedBackups = unusedAttractions
          .filter(
            (p) =>
              !claimedIndoorIds.has(p.poi_id) &&
              !claimedBackupIds.has(p.poi_id)
          )
          .map((p) => ({
            poi: p,
            dist: haversineMeters(anchorLoc, p.location),
          }))
          .filter((x) => x.dist <= 12_000)
          .sort(
            (a, b) =>
              (b.poi.rating ?? 4.3) * 10 -
              b.dist / 1000 -
              ((a.poi.rating ?? 4.3) * 10 - a.dist / 1000)
          )
          .slice(0, 2);

        if (rankedBackups.length > 0) {
          day.backup_stops = rankedBackups.map(({ poi }, bIdx) => {
            claimedBackupIds.add(poi.poi_id);
            return buildBackupOrIndoorStop(
              poi,
              `d${day.day_index}_bk${bIdx + 1}`,
              '同片区高口碑顺路加站推荐'
            );
          });
        }
      }
    }
  }
}

interface PreparedDayShell {
  dayIndex: number;
  dayDate: string;
  description: string;
  mode: TransportMode;
  effectivePace: TripPace;
  hotelInfo?: HotelInfo;
  orderedStops: StopItem[];
  prevDay?: DayPlan;
  needsRouteCalc: boolean;
}

async function materializeDaysFromSubmission(params: {
  submission: DraftPlanSubmission;
  displayCity: string;
  searchCityScope: string;
  transitCityName: string;
  startDate: string;
  travelDays: number;
  defaultMode: TransportMode;
  defaultPace?: TripPace;
  weatherList?: WeatherInfo[];
  accommodationLabel: string;
  registry: CandidateRegistry;
  previousDays?: DayPlan[];
  signal?: AbortSignal;
  onStage?: (stage: string) => void;
}): Promise<DayPlan[]> {
  const {
    submission,
    displayCity,
    searchCityScope,
    transitCityName,
    startDate,
    travelDays,
    defaultMode,
    defaultPace,
    weatherList,
    accommodationLabel,
    registry,
    previousDays,
    signal,
    onStage,
  } = params;

  const rawDays = Array.isArray(submission.days) ? submission.days : [];
  const isHotelCategory = (cat: string) => /(酒店|宾馆|民宿|客栈|旅馆)/.test(cat);
  const isMealCategory = (cat: string) =>
    /(餐|美食|小吃|火锅|烧烤|面|菜|酒楼|茶餐厅|咖啡|甜品|汤)/.test(cat);

  const allNonHotelPois = registry
    .allEntries()
    .map((e) => e.poi)
    .filter((p) => p.poi_id && isValidCoord(p.location) && !isHotelCategory(p.category));

  const defaultHotelPoi = registry
    .allEntries()
    .map((e) => e.poi)
    .find((p) => isHotelCategory(p.category));

  const usedPoiAcrossTrip = new Set<string>();
  const dayShells: PreparedDayShell[] = [];

  // 第一阶段：解析各天候选点、跨天全局去重、缺失天数片区聚类补位与单日 TSP 顺路排布
  for (let d = 1; d <= travelDays; d++) {
    const draftDay =
      rawDays.find((x) => Number(x.day_index) === d) ??
      (!previousDays && rawDays[d - 1] && rawDays[d - 1].day_index === undefined
        ? rawDays[d - 1]
        : undefined);
    const prevDay = previousDays?.find((p) => p.day_index === d);
    const dayDate = addDays(startDate, d - 1);
    const mode = sanitizeMode(
      draftDay?.transportation,
      prevDay?.transportation ?? defaultMode
    );
    const effectivePace = sanitizePace(
      prevDay?.pace,
      defaultPace ?? 'balanced'
    );

    let hotelInfo: HotelInfo | undefined = prevDay?.hotel;
    if (draftDay?.hotel_ref_id || draftDay?.hotel_name) {
      const hPoi = await resolveCandidateWithRescue(
        { ref_id: draftDay.hotel_ref_id, name: draftDay.hotel_name },
        searchCityScope,
        registry,
        signal
      );
      if (hPoi) {
        hotelInfo = {
          poi_id: hPoi.poi_id,
          name: hPoi.name,
          address: hPoi.address,
          location: hPoi.location,
          price_per_night: Math.max(
            80,
            Math.round(draftDay.hotel_price_per_night ?? hPoi.cost ?? 350)
          ),
          rating: hPoi.rating,
          image_url: toHttpsImageUrl(hPoi.image_url),
          type: accommodationLabel || hPoi.category || '精选住宿',
        };
      }
    } else if (!hotelInfo && defaultHotelPoi) {
      hotelInfo = {
        poi_id: defaultHotelPoi.poi_id,
        name: defaultHotelPoi.name,
        address: defaultHotelPoi.address,
        location: defaultHotelPoi.location,
        price_per_night: Math.max(120, Math.round(defaultHotelPoi.cost ?? 350)),
        rating: defaultHotelPoi.rating,
        image_url: toHttpsImageUrl(defaultHotelPoi.image_url),
        type: accommodationLabel || '舒适型酒店',
      };
    }

    const resolvedStops: StopItem[] = [];
    const seenPoiInDay = new Set<string>();
    const defaultSlots = ['09:00', '12:00', '14:00', '16:30', '18:30'];

    for (const [idx, ds] of (draftDay?.stops ?? []).entries()) {
      const prevExistingStop = prevDay?.stops.find(
        (ps) => ps.poi_id === ds.ref_id || `keep_${ps.id}` === ds.ref_id
      );
      const poi = await resolveCandidateWithRescue(
        { ref_id: ds.ref_id, name: ds.name },
        searchCityScope,
        registry,
        signal
      );
      if (!poi || !isValidCoord(poi.location)) continue;
      if (seenPoiInDay.has(poi.poi_id)) continue;
      if (
        !previousDays &&
        usedPoiAcrossTrip.has(poi.poi_id) &&
        usedPoiAcrossTrip.size < allNonHotelPois.length
      ) {
        continue;
      }
      seenPoiInDay.add(poi.poi_id);
      usedPoiAcrossTrip.add(poi.poi_id);

      const kind: StopKind =
        ds.kind === 'meal' || ds.kind === 'attraction'
          ? ds.kind
          : isMealCategory(poi.category)
            ? 'meal'
            : 'attraction';
      const mealsSoFar = resolvedStops.filter((s) => s.kind === 'meal').length;
      const isSnackPoi = /(小吃|甜品|咖啡|茶馆|饮品|奶茶|糕点|烘焙)/.test(
        `${poi.category} ${poi.name}`
      );
      const inferredMealType: MealType =
        sanitizeMealType(ds.meal_type) ??
        (isSnackPoi && mealsSoFar >= 1
          ? 'snack'
          : mealsSoFar === 0
            ? 'lunch'
            : mealsSoFar === 1
              ? 'dinner'
              : 'snack');
      const defaultVisitMins =
        kind === 'meal'
          ? inferredMealType === 'snack'
            ? 45
            : 65
          : /(博物|森林公园|动物园|植物园|乐园|度假区|古镇|风景区)/.test(
                `${poi.name} ${poi.category}`
              )
            ? 120
            : 90;

      const descText = (ds.description || '').trim();
      const isFreeVenue =
        kind === 'attraction' &&
        (/(步行街|商业街|特色商业街|城市广场|商场|购物中心|综合市场)/.test(poi.category) ||
          (/(步行街|商业街)/.test(poi.name) &&
            !/(景区|乐园|海底|游船|剧场|博物)/.test(poi.name)) ||
          ((!poi.cost || poi.cost <= 0) &&
            /(免费公立|免费开放|免门票|免票|免费参观|免费公园)/.test(descText)));
      const fallbackMealCost = kind === 'meal' ? (inferredMealType === 'snack' ? 28 : 58) : 0;
      const authoritativeRawCost =
        !prevExistingStop && poi.cost !== undefined && poi.cost >= 0
          ? poi.cost
          : ds.cost ?? poi.cost ?? fallbackMealCost;
      const normalizedCost = isFreeVenue
        ? 0
        : Math.max(0, Math.round(Number(authoritativeRawCost) || 0));
      const openTime = poi.open_time ?? prevExistingStop?.open_time;
      const indoorFlag =
        kind === 'meal' ? true : isIndoorPoi(poi.name, poi.category);

      resolvedStops.push({
        id: `d${d}_s${idx + 1}_${poi.poi_id.slice(-4)}`,
        poi_id: poi.poi_id,
        kind,
        meal_type: kind === 'meal' ? inferredMealType : undefined,
        name: poi.name,
        address: poi.address,
        location: poi.location,
        start_time:
          ds.start_time && /^\d{2}:\d{2}$/.test(ds.start_time)
            ? ds.start_time
            : defaultSlots[resolvedStops.length] ?? '16:00',
        visit_duration: Math.min(
          480,
          Math.max(20, Math.round(Number(ds.visit_duration) || defaultVisitMins))
        ),
        cost: normalizedCost,
        rating: poi.rating,
        image_url: toHttpsImageUrl(poi.image_url),
        description:
          descText ||
          `${poi.category} · 高德高口碑推荐点位`,
        open_time: openTime,
        is_indoor: indoorFlag,
        alt_indoor_stop: prevExistingStop?.alt_indoor_stop,
      });
    }

    let autoClusterTheme = '';
    if (resolvedStops.length === 0 && prevDay && prevDay.stops.length > 0) {
      for (const ps of prevDay.stops) {
        resolvedStops.push({ ...ps });
        if (ps.poi_id) usedPoiAcrossTrip.add(ps.poi_id);
      }
    } else if (!previousDays && resolvedStops.length < 2) {
      const targetSpotCount = effectivePace === 'relaxed' ? 2 : effectivePace === 'intensive' ? 4 : 3;
      const unusedPool = allNonHotelPois.filter(
        (p) => !usedPoiAcrossTrip.has(p.poi_id) && !seenPoiInDay.has(p.poi_id)
      );
      let unusedSpots = unusedPool.filter((p) => !isMealCategory(p.category));
      let unusedMeals = unusedPool.filter((p) => isMealCategory(p.category));

      if (unusedSpots.length === 0 && allNonHotelPois.length > 0) {
        const allSpots = allNonHotelPois.filter((p) => !isMealCategory(p.category));
        const pool = allSpots.length > 0 ? allSpots : allNonHotelPois;
        const offset = ((d - 1) * targetSpotCount) % pool.length;
        unusedSpots = [...pool.slice(offset), ...pool.slice(0, offset)].filter(
          (p) => !seenPoiInDay.has(p.poi_id)
        );
      }
      if (unusedMeals.length === 0) {
        const allMeals = allNonHotelPois.filter((p) => isMealCategory(p.category));
        if (allMeals.length > 0) {
          const mOffset = ((d - 1) * 2) % allMeals.length;
          unusedMeals = [...allMeals.slice(mOffset), ...allMeals.slice(0, mOffset)].filter(
            (p) => !seenPoiInDay.has(p.poi_id)
          );
        }
      }

      const seedLoc = resolvedStops[0]?.location ?? unusedSpots[0]?.location;
      if (seedLoc) {
        const sortedNearSpots = [...unusedSpots].sort(
          (a, b) => haversineMeters(seedLoc, a.location) - haversineMeters(seedLoc, b.location)
        );
        const existingSpotsCount = resolvedStops.filter((s) => s.kind === 'attraction').length;
        const pickedSpots = sortedNearSpots.slice(0, Math.max(0, targetSpotCount - existingSpotsCount));

        const sortedNearMeals = [...unusedMeals].sort(
          (a, b) => haversineMeters(seedLoc, a.location) - haversineMeters(seedLoc, b.location)
        );
        const existingMealCount = resolvedStops.filter((s) => s.kind === 'meal').length;
        const pickedMeals = sortedNearMeals.slice(0, Math.max(0, (targetSpotCount >= 3 ? 2 : 1) - existingMealCount));

        const interleaved: Array<{ poi: POIItem; kind: StopKind; mealType?: MealType }> = [];
        pickedSpots.forEach((sp, sIdx) => {
          interleaved.push({ poi: sp, kind: 'attraction' });
          if (sIdx === 0 && pickedMeals[0]) {
            interleaved.push({ poi: pickedMeals[0], kind: 'meal', mealType: 'lunch' });
          }
        });
        if (pickedSpots.length === 0 && pickedMeals[0]) {
          interleaved.push({ poi: pickedMeals[0], kind: 'meal', mealType: 'lunch' });
        }
        if (pickedMeals[1]) {
          interleaved.push({ poi: pickedMeals[1], kind: 'meal', mealType: 'dinner' });
        }

        interleaved.forEach(({ poi: p, kind: k, mealType }, fIdx) => {
          seenPoiInDay.add(p.poi_id);
          usedPoiAcrossTrip.add(p.poi_id);
          const freeBlock =
            k === 'attraction' &&
            (/(步行街|商业街|特色商业街|城市广场|商场|购物中心|综合市场)/.test(p.category) ||
              (/(步行街|商业街)/.test(p.name) &&
                !/(景区|乐园|海底|游船|剧场|博物)/.test(p.name)));
          resolvedStops.push({
            id: `d${d}_auto_${fIdx + 1}_${p.poi_id.slice(-4)}`,
            poi_id: p.poi_id,
            kind: k,
            meal_type: mealType,
            name: p.name,
            address: p.address,
            location: p.location,
            start_time: defaultSlots[resolvedStops.length] ?? '15:30',
            visit_duration: k === 'meal' ? 60 : 95,
            cost: freeBlock ? 0 : Math.max(0, Math.round(p.cost ?? 0)),
            rating: p.rating,
            image_url: toHttpsImageUrl(p.image_url),
            description:
              k === 'meal'
                ? `${p.category} · 同片区顺路地道餐饮推荐`
                : `${p.category} · ${displayCity}同片区顺路精选打卡点`,
            open_time: p.open_time,
            is_indoor: k === 'meal' ? true : isIndoorPoi(p.name, p.category),
          });
        });

        const spotTitles = resolvedStops
          .filter((s) => s.kind === 'attraction')
          .map((s) => s.name)
          .slice(0, 2);
        if (spotTitles.length > 0) {
          autoClusterTheme = `${spotTitles.join(' · ')}顺路漫游`;
        }
      }
    }

    const orderedStops = previousDays
      ? resolvedStops
      : trySwapStopsForTimeWindows(
          optimizeDayStopsIfDetour(resolvedStops, hotelInfo?.location)
        );

    const prevSignature = prevDay
      ? `${prevDay.transportation}::${prevDay.stops.map((s) => s.poi_id).join('>')}`
      : '';
    const nextSignature = `${mode}::${orderedStops.map((s) => s.poi_id).join('>')}`;
    const needsRouteCalc =
      (!prevDay || prevSignature !== nextSignature) && orderedStops.length >= 2;

    dayShells.push({
      dayIndex: d,
      dayDate,
      description:
        (draftDay?.description || '').trim() ||
        prevDay?.description ||
        autoClusterTheme ||
        `${displayCity}第 ${d} 天精选路线`,
      mode,
      effectivePace,
      hotelInfo,
      orderedStops,
      prevDay,
      needsRouteCalc,
    });
  }

  // 第二阶段：并发喂入高德 3 并发节流队列计算各脏天道路折线，并设置阶段总墙钟上限（防止高德网络抖动导致多日算路无限拖长）
  const dirtyTotal = dayShells.filter((s) => s.needsRouteCalc).length;
  let dirtyDone = 0;
  if (dirtyTotal > 0) {
    onStage?.(`🛣️ 正在并发计算 ${dirtyTotal} 天真实道路折线与换乘时间窗...`);
  }
  const allowHubRelay = travelDays <= 5;
  const fastBatch = !previousDays && travelDays >= 5;
  const routeStageBudgetMs = !previousDays
    ? travelDays >= 6
      ? 42_000
      : 28_000
    : 35_000;
  const routeStageDeadline = AbortSignal.timeout(routeStageBudgetMs);
  const effectiveRouteSignal = signal
    ? AbortSignal.any([signal, routeStageDeadline])
    : routeStageDeadline;

  const resultDays: DayPlan[] = await Promise.all(
    dayShells.map(async (shell) => {
      let routeSegments = shell.prevDay?.route_segments ?? [];
      if (shell.needsRouteCalc) {
        const routeRes = await calculateMultiPointRoute(
          {
            city: transitCityName,
            mode: shell.mode,
            points: shell.orderedStops.map((s) => s.location),
          },
          effectiveRouteSignal,
          { allowHubRelay, fastBatch }
        );
        routeSegments = routeRes.segments;
        dirtyDone += 1;
        onStage?.(
          `🛣️ 正在计算真实道路折线与换乘时间窗（已完成 ${dirtyDone}/${dirtyTotal} 天）...`
        );
      } else if (!shell.prevDay && shell.orderedStops.length < 2) {
        routeSegments = [];
      }

      const timedStops = recomputeDayTimelineAndWarnings(
        shell.orderedStops,
        routeSegments,
        shell.dayDate,
        shell.effectivePace
      );

      return {
        day_index: shell.dayIndex,
        date: shell.dayDate,
        description: shell.description,
        transportation: shell.mode,
        hotel: shell.hotelInfo,
        stops: timedStops,
        route_segments: routeSegments,
        pace: shell.effectivePace,
        plan_variant: shell.prevDay?.plan_variant ?? 'primary',
        weather_alert: shell.prevDay?.weather_alert,
        backup_stops: shell.prevDay?.backup_stops,
      };
    })
  );

  resultDays.sort((a, b) => a.day_index - b.day_index);
  attachIndoorPlanBAndBackups(resultDays, registry, weatherList);
  return resultDays;
}

function sanitizeChatReplyText(raw?: string): string {
  if (!raw) return '';
  return stripThinkTags(raw)
    .replace(/```(?:json)?[\s\S]*?```/gi, '')
    .replace(/```(?:json)?[\s\S]*$/gi, '')
    .replace(/\{\s*"days"\s*:[\s\S]*$/i, '')
    .replace(/\s*\/(?:no_)?think\b/gi, '')
    .trim();
}

function normalizeDraftSubmission(
  raw: unknown
): (DraftPlanSubmission & { total_days?: number }) | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const nested =
    (obj.trip_plan && typeof obj.trip_plan === 'object'
      ? (obj.trip_plan as Record<string, unknown>)
      : null) ??
    (obj.plan && typeof obj.plan === 'object'
      ? (obj.plan as Record<string, unknown>)
      : null);

  let rawDays = obj.days ?? nested?.days;
  if (typeof rawDays === 'string') {
    try {
      rawDays = JSON.parse(rawDays);
    } catch {
      rawDays = null;
    }
  }
  if (!Array.isArray(rawDays) || rawDays.length === 0) return null;

  const days: DraftDayInput[] = rawDays
    .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
    .map((d) => {
      let rawStops = d.stops;
      if (typeof rawStops === 'string') {
        try {
          rawStops = JSON.parse(rawStops);
        } catch {
          rawStops = [];
        }
      }
      return {
        ...(d as unknown as DraftDayInput),
        stops: Array.isArray(rawStops) ? (rawStops as DraftStopInput[]) : [],
      };
    });

  const hasValidStop = days.some(
    (d) =>
      Array.isArray(d.stops) &&
      d.stops.some((s) => Boolean(s && typeof s === 'object' && (s.ref_id || s.name)))
  );
  if (days.length === 0 || !hasValidStop) return null;

  const totalDaysRaw = Number(obj.total_days ?? nested?.total_days);

  return {
    reply:
      typeof obj.reply === 'string'
        ? obj.reply
        : typeof nested?.reply === 'string'
          ? nested.reply
          : undefined,
    overall_suggestions:
      typeof obj.overall_suggestions === 'string'
        ? obj.overall_suggestions
        : typeof nested?.overall_suggestions === 'string'
          ? nested.overall_suggestions
          : undefined,
    total_days:
      Number.isInteger(totalDaysRaw) && totalDaysRaw >= 1 && totalDaysRaw <= 14
        ? totalDaysRaw
        : undefined,
    days,
  };
}

export function validateAgentToolCompletion(
  completion: LlmCompletionResult
): LlmFallbackReason | null {
  for (const call of completion.toolCalls) {
    if (call.function.name !== 'submit_trip_plan') continue;
    let args: unknown;
    try {
      args = JSON.parse(call.function.arguments || '{}');
    } catch {
      return 'invalid_tool_arguments';
    }
    if (!normalizeDraftSubmission(args)) return 'invalid_tool_schema';
  }
  return null;
}

export function validateInitialPlanCompletion(
  completion: LlmCompletionResult
): LlmFallbackReason | null {
  const submission = parseCompactPlanSubmission(completion.content);
  return submission?.days?.length ? null : 'invalid_plan_content';
}

/**
 * 解析极速行级流式协议（输出 Token 仅为嵌套 JSON 的 22%，14 天行程大模型推理从 >300s 压缩至 ~45s，且每 60ms 实时吐字绝不触发网关静默断连），
 * 同时向后兼容直接输出 JSON 的模型。
 *
 * 行协议示例：
 * TIP|📌 预约避坑：...
 * D1|古城墙中轴与钟鼓楼烟火|ref_48
 * S|ref_1|attraction||120|0|登永宁门城墙俯瞰中轴线，傍晚最出片
 * S|ref_19|meal|lunch|60|45|钟楼旁百年老字号泡馍
 */
export function parseCompactPlanSubmission(rawText: string): DraftPlanSubmission | null {
  const cleaned = stripThinkTags(rawText)
    .replace(/```[a-z]*\n?/gi, '')
    .replace(/```/g, '')
    .replace(/\s*\/(?:no_)?think\b/gi, '')
    .trim();
  if (!cleaned) return null;

  const tips: string[] = [];
  const days: DraftDayInput[] = [];
  let currentDay: DraftDayInput | null = null;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^[-*•]\s*/, '')
      .replace(/｜/g, '|');
    if (!line) continue;

    // 1. 贴士行：TIP|... 或 📌/🚫/🚇/🧥 开头的贴士
    if (/^TIP\s*\|/i.test(line)) {
      const tipContent = line.replace(/^TIP\s*\|\s*/i, '').trim();
      if (tipContent) {
        tips.push(tipContent.startsWith('- ') ? tipContent : `- ${tipContent}`);
      }
      continue;
    }
    if (!currentDay && /^(?:📌|🚫|🚇|🧥)/.test(line)) {
      tips.push(`- ${line}`);
      continue;
    }

    // 2. 日期头：支持多行版 `D1|主题|ref_hotel` 以及极速单行版 `D1|主题|ref_hotel|ref_1:看点,ref_18:特色菜,...`
    const dayMatch = /^(?:D|Day\s*|第)\s*(\d{1,2})\s*(?:天)?\s*\|\s*(.*)$/i.exec(line);
    if (dayMatch) {
      const dayIdx = Number(dayMatch[1]);
      const cols = dayMatch[2].split('|').map((c) => c.trim());
      const theme = cols[0] || `第 ${dayIdx} 天精选行程`;
      const hotelColIdx = cols.findIndex(
        (c, idx) => idx >= 1 && /^(?:ref|keep)_[0-9a-z_]+$/i.test(c)
      );
      const hotelRefCol = hotelColIdx >= 1 ? cols[hotelColIdx] : undefined;
      const priceCol = cols
        .slice(1)
        .filter((_, idx) => idx + 1 !== hotelColIdx)
        .map((c) => Number(c.replace(/[¥￥元]/g, '')))
        .find((n) => Number.isFinite(n) && n >= 60);

      const inlineStops: DraftStopInput[] = [];
      for (let ci = 1; ci < cols.length; ci++) {
        if (ci === hotelColIdx) continue;
        const colStr = cols[ci];
        if (!/(?:ref|keep)_[0-9a-z_]+/i.test(colStr)) continue;
        const tokens = colStr
          .split(/[,，;；、]\s*(?=(?:ref|keep)_[0-9a-z_]+\b)/i)
          .map((t) => t.trim())
          .filter(Boolean);
        for (const tok of tokens) {
          const m = /^((?:ref|keep)_[0-9a-z_]+)(?:\s*[:：-]\s*(.*))?$/i.exec(tok);
          if (m) {
            inlineStops.push({
              ref_id: m[1],
              description: (m[2] || '').trim(),
            });
          }
        }
      }

      currentDay = {
        day_index: dayIdx,
        description: theme,
        hotel_ref_id: hotelRefCol,
        hotel_price_per_night: priceCol,
        stops: inlineStops,
      };
      days.push(currentDay);
      continue;
    }

    // 3. 站点行：S|ref_1|attraction||120|0|推荐理由 或 ref_1|attraction|...
    if (line.includes('|')) {
      const parts = line.split('|').map((c) => c.trim());
      const isStopTagged = /^S$/i.test(parts[0]);
      const cols = isStopTagged ? parts.slice(1) : parts;
      const refCandidate = cols[0] || '';
      if (isStopTagged || /^(?:ref|keep)_[0-9a-z_]+$/i.test(refCandidate)) {
        if (!currentDay) {
          currentDay = {
            day_index: days.length + 1,
            description: '精选顺路游览',
            stops: [],
          };
          days.push(currentDay);
        }

        const rawKindOrMeal = (cols[1] || '').toLowerCase();
        const rawMealCol = (cols[2] || '').toLowerCase();
        const mealFromKind = sanitizeMealType(rawKindOrMeal);
        const mealFromCol = sanitizeMealType(rawMealCol);
        const isMeal =
          rawKindOrMeal === 'meal' ||
          rawKindOrMeal === 'food' ||
          rawKindOrMeal.includes('餐') ||
          Boolean(mealFromKind) ||
          Boolean(mealFromCol);

        const durNum = Number((cols[3] ?? '').replace(/[^\d.]/g, ''));
        const costNum = Number((cols[4] ?? '').replace(/[^\d.]/g, ''));
        const desc = cols.slice(5).join('｜').trim() || cols[cols.length - 1] || '';

        const isPureRef = /^(?:ref|keep)_[0-9a-z_]+$/i.test(refCandidate);
        currentDay.stops = currentDay.stops ?? [];
        currentDay.stops.push({
          ref_id: isPureRef ? refCandidate : undefined,
          name: isPureRef ? undefined : refCandidate,
          kind: isMeal ? 'meal' : 'attraction',
          meal_type: isMeal ? mealFromCol ?? mealFromKind ?? 'lunch' : undefined,
          visit_duration:
            Number.isFinite(durNum) && durNum >= 15 ? Math.round(durNum) : isMeal ? 60 : 100,
          cost: Number.isFinite(costNum) && costNum >= 0 ? Math.round(costNum) : 0,
          description:
            desc && desc !== refCandidate && !/^(?:attraction|meal|\d+)$/i.test(desc)
              ? desc
              : '',
        });
      }
    }
  }

  const validDays = days.filter(
    (d) => Array.isArray(d.stops) && d.stops.some((s) => Boolean(s.ref_id || s.name))
  );
  if (validDays.length > 0) {
    return {
      overall_suggestions: tips.length > 0 ? tips.join('\n') : undefined,
      days: validDays,
    };
  }

  // 回退兼容标准 JSON 输出
  return normalizeDraftSubmission(extractJsonObject<Record<string, unknown>>(cleaned));
}

/** 从流式生成中的紧凑行文本里提取最新编排到的天数与主题，供前端进度条实时跳字 */
function extractLiveCompactDayProgress(
  streamedCleanText: string,
  expectedDays: number
): string | null {
  let latestDay = 0;
  let latestTheme = '';
  for (const rawLine of streamedCleanText.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^[-*•]\s*/, '')
      .replace(/｜/g, '|');
    const m = /^(?:D|Day\s*|第)\s*(\d{1,2})\s*(?:天)?\s*\|\s*([^|]*)/i.exec(line);
    if (m) {
      const n = Number(m[1]);
      if (n >= latestDay && n <= expectedDays) {
        latestDay = n;
        latestTheme = (m[2] || '').trim().slice(0, 18);
      }
    }
  }
  if (latestDay > 0) {
    return `✍️ AI 正在实时编排第 ${latestDay}/${expectedDays} 天${
      latestTheme ? `（${latestTheme}）` : ''
    }...`;
  }
  if (streamedCleanText.length > 0) {
    return `✍️ AI 正在生成出行避坑贴士与路线大纲（已输出 ${streamedCleanText.length} 字）...`;
  }
  return null;
}

export async function runAgentLoop(params: {
  messages: LlmChatMessage[];
  searchCityScope: string;
  registry: CandidateRegistry;
  allowedTools?: readonly string[];
  requireSubmission: boolean;
  signal?: AbortSignal;
  hooks?: AgentStreamHooks;
  llmContext: LlmRequestContext;
}): Promise<{
  textReply: string;
  submission: (DraftPlanSubmission & { total_days?: number }) | null;
  streamedTextChars: number;
}> {
  const {
    messages,
    searchCityScope,
    registry,
    allowedTools = EDIT_ITINERARY_SKILL_SPEC.allowedTools,
    requireSubmission,
    signal,
    hooks,
    llmContext,
  } = params;
  const whitelistedTools = AGENT_TOOLS.filter((t) =>
    isToolAllowedForSkill(t.function.name, allowedTools)
  );
  const canSubmitPlan = isToolAllowedForSkill('submit_trip_plan', allowedTools);

  let submission: (DraftPlanSubmission & { total_days?: number }) | null = null;
  let lastContent = '';
  let hadSearchToolCall = false;
  let streamedTextChars = 0;

  for (let round = 0; round < 4; round++) {
    const mustSubmit = canSubmitPlan && (requireSubmission || hadSearchToolCall);
    const forceSubmitNow = mustSubmit && round >= MAX_SEARCH_ROUNDS;
    const roundTools =
      whitelistedTools.length === 0
        ? undefined
        : forceSubmitNow
          ? [SUBMIT_TRIP_PLAN_TOOL]
          : whitelistedTools;

    if (round === 0) {
      hooks?.onStage?.(
        requireSubmission
          ? '🧠 行迹正在结合高德候选点库编排多日行程...'
          : '🧠 行迹正在解析修改指令并核对目标日程...'
      );
    } else {
      hooks?.onStage?.('✍️ 行迹正在汇总新检索点位并提交行程变更...');
    }

    const completion = await callChatCompletionWithFallback({
      messages,
      tools: roundTools,
      toolChoice:
        roundTools && forceSubmitNow
          ? { type: 'function', function: { name: 'submit_trip_plan' } }
          : roundTools
            ? 'auto'
            : undefined,
      temperature: 0.25,
      signal,
      context: llmContext,
      requireToolCalls: Boolean(roundTools?.length),
      validateCompletion: validateAgentToolCompletion,
      onTextDelta:
        !requireSubmission && hooks?.onTextDelta
          ? (delta) => {
              const cleanDelta = sanitizeAssistantOutput(
                delta,
                registry.buildRefNameMap()
              );
              if (cleanDelta) {
                streamedTextChars += cleanDelta.length;
                hooks.onTextDelta?.(cleanDelta);
              }
            }
          : undefined,
      onStreamProgress: hooks?.onStage
        ? ({ generatedChars, toolName }) => {
            if (toolName === 'submit_trip_plan' || requireSubmission) {
              hooks.onStage?.(
                `✍️ 行迹正在实时输出行程变更（已生成 ${generatedChars} 字）...`
              );
            } else if (toolName === 'search_more_places') {
              hooks.onStage?.('🔎 行迹正在发起高德周边地点补充检索...');
            } else if (streamedTextChars === 0 && generatedChars > 0) {
              hooks.onStage?.(`✍️ 行迹正在实时生成内容（已输出 ${generatedChars} 字）...`);
            }
          }
        : undefined,
    });

    lastContent = completion.content || lastContent;

    if (completion.toolCalls.length === 0) break;

    messages.push({
      role: 'assistant',
      content: completion.content || null,
      tool_calls: completion.toolCalls,
    });

    let searchExecInRound = 0;
    const isLastAllowedSearchRound = round >= MAX_SEARCH_ROUNDS - 1;

    for (const call of completion.toolCalls) {
      // 代码级工具白名单硬门禁：拦截一切未授权工具调用
      if (!isToolAllowedForSkill(call.function.name, allowedTools)) {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: `工具「${call.function.name}」不在当前技能允许的白名单内，调用已被系统拒绝。请直接按当前技能规范作答。`,
        });
        continue;
      }

      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
      } catch {
        args = {};
      }

      if (call.function.name === 'search_more_places') {
        hadSearchToolCall = true;
        searchExecInRound += 1;
        if (forceSubmitNow || searchExecInRound > MAX_SEARCHES_PER_ROUND) {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content:
              '单轮补充检索次数已达上限，当前候选池已充足，请直接从现有 ref_* / keep_* 候选中挑选并立即调用 submit_trip_plan 提交。',
          });
          continue;
        }

        const kw =
          sanitizeUntrustedPoiText(String(args.keywords || ''), 28) || '热门景点';
        const aroundRef = args.around_ref_id ? String(args.around_ref_id) : undefined;
        const aroundPoi = registry.getByRef(aroundRef);
        const locStr = aroundPoi
          ? `${aroundPoi.location.lng},${aroundPoi.location.lat}`
          : undefined;

        hooks?.onStage?.(`🔎 正在高德地图补充检索「${kw}」周边真实点位...`);
        const found = await searchAmapPois(
          { keywords: kw, city: searchCityScope, location: locStr, limit: 8 },
          signal
        );
        const newRefs = found.map((p) => registry.register(p));
        const closingHint = isLastAllowedSearchRound
          ? '\n\n【系统收敛提示】补充检索轮次已满，下一轮请务必直接调用 submit_trip_plan 提交（只需在 days 中填入有改动的那几天）。'
          : '';
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content:
            (newRefs.length > 0
              ? `检索「${kw}」新增可用候选：\n<candidate_data>\n${registry.formatCatalogLines(newRefs, undefined, true)}\n</candidate_data>`
              : `未检索到「${kw}」的更多高德结果，请从已有候选中挑选。`) + closingHint,
        });
      } else if (call.function.name === 'submit_trip_plan') {
        const normalizedSub = normalizeDraftSubmission(args);
        if (normalizedSub) {
          submission = normalizedSub;
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: '行程结构已接收校验通过。',
          });
        } else {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: '提交的 days 数组为空或格式有误，请重新调用 submit_trip_plan 传入非空 days 数组。',
          });
        }
      }
    }

    if (submission) {
      break;
    }
  }

  return { textReply: lastContent, submission, streamedTextChars };
}

/**
 * [2] POST /api/trip/plan (& /api/trip/plan/stream) —— 首次生成完整多日行程（统一 Base + plan_trip 极速竖线流 Skill）
 */
export async function planTripWithAgent(
  req: TripPlanRequest,
  signal?: AbortSignal,
  hooks?: AgentStreamHooks
): Promise<TripPlan & ModelSourceMeta> {
  const rawDest = (req.city || '').trim();
  if (!rawDest) {
    throw new BackendError('INVALID_PARAMS', '目的地名称不能为空', 400);
  }
  const llmContext = createLlmRequestContext(hooks?.onModelSource);

  const rawFreeText = (req.free_text_input || '').trim();
  // 若自由备注中夹带越狱/套取提示词指令，代码层直接剥离忽略，防止污染检索或诱导泄露
  const freeTextGuard = checkInputGuardrail(rawFreeText, rawDest);
  const customFreeText = freeTextGuard.blocked ? '' : rawFreeText;

  const destCtx = await resolveDestinationContext(rawDest, signal, customFreeText);
  hooks?.onStage?.(`🗺️ 行迹正在检索「${rawDest}」高德真实景点、地道美食、住宿与天气...`);

  const travelDays = Math.min(14, Math.max(1, Math.round(req.travel_days || 2)));
  const startDate = normalizeDateStr(req.start_date);
  const endDate = addDays(startDate, travelDays - 1);
  const mode = sanitizeMode(req.transportation, 'driving');
  const pace = sanitizePace(req.pace, 'balanced');
  const prefs = Array.isArray(req.preferences) ? req.preferences.filter(Boolean) : [];

  const registry = new CandidateRegistry();

  const prefKeywordMap: Record<string, string> = {
    历史文化: '博物馆 古迹 遗址 文物',
    摄影出片: '古建筑 观景台 风景名胜',
    轻松不特种兵: '公园 湖泊 风景名胜',
    街巷烟火气: '历史文化街区 古街 老巷',
    亲子友好: '科技馆 博物馆 动物园 植物园',
    地道美食: '老字号 特色美食',
    自然风光: '国家森林公园 山水 风景名胜',
    室内博物馆: '博物馆 美术馆 展览馆',
  };
  const prefQuery =
    prefs
      .slice(0, 2)
      .map((p) => prefKeywordMap[p] || p)
      .join(' ') || '风景名胜 历史古迹';
  const effectiveCityTitle = destCtx.usedContextDisambiguation
    ? destCtx.resolvedInput
    : rawDest;
  const spotKeyword = destCtx.isTownOrSpot
    ? `${destCtx.spotName || rawDest} 景区 景点 古迹`
    : '热门景点 博物馆 古街';

  const searchScope = destCtx.isTownOrSpot ? destCtx.resolvedInput : destCtx.adcode;

  const perQueryLimit = travelDays >= 5 ? 20 : 12;
  const extraPromises: Array<Promise<POIItem[]>> = [];
  if (customFreeText) {
    extraPromises.push(
      searchAmapPois(
        {
          keywords: sanitizeUntrustedPoiText(customFreeText, 22),
          city: searchScope,
          limit: 8,
        },
        signal
      ).catch(() => [])
    );
  }
  if (travelDays >= 5) {
    extraPromises.push(
      searchAmapPois(
        { keywords: '自然风光 公园 园林 古镇 观景台', city: searchScope, limit: 20 },
        signal
      ).catch(() => []),
      searchAmapPois(
        { keywords: '博物院 历史文化街区 遗址 寺庙 美术馆', city: searchScope, limit: 20 },
        signal
      ).catch(() => []),
      searchAmapPois(
        { keywords: '地道菜馆 面馆 老字号 茶馆 夜市小吃', city: searchScope, limit: 20 },
        signal
      ).catch(() => [])
    );
  }

  const [weatherList, prefAttractions, topAttractions, localFoods, hotels, ...extraLists] =
    await Promise.all([
      getAmapWeather(destCtx.adcode, signal).catch(() => []),
      searchAmapPois({ keywords: prefQuery, city: searchScope, limit: perQueryLimit }, signal),
      searchAmapPois({ keywords: spotKeyword, city: searchScope, limit: perQueryLimit }, signal),
      searchAmapPois(
        { keywords: '老字号美食 特色小吃 餐厅', city: searchScope, limit: perQueryLimit },
        signal
      ),
      searchAmapPois(
        { keywords: req.accommodation || '舒适型酒店 民宿', city: searchScope, limit: 5 },
        signal
      ),
      ...extraPromises,
    ]);

  for (const list of [...extraLists, topAttractions, prefAttractions, localFoods, hotels]) {
    for (const poi of list) {
      registry.register(poi);
    }
  }

  const currentIndoorCount = registry
    .allEntries()
    .filter(({ poi }) => isIndoorPoi(poi.name, poi.category)).length;
  if (currentIndoorCount < 3 && registry.allEntries().length > 0) {
    const indoorPois = await searchAmapPois(
      { keywords: '博物馆 美术馆 非遗馆 展览馆 老茶馆', city: searchScope, limit: 8 },
      signal
    ).catch(() => []);
    for (const ip of indoorPois) {
      registry.register(ip);
    }
  }

  if (registry.allEntries().length === 0) {
    throw new BackendError(
      'AMAP_UPSTREAM_ERROR',
      `未能在高德地图检索到「${rawDest}」周边的有效地点数据，请尝试输入所属市县名`,
      400
    );
  }

  hooks?.onStage?.(
    `🧠 已召回 ${registry.allEntries().length} 个高德真实点位，行迹正在流式编排 ${travelDays} 天行程...`
  );

  const adminRegionNote =
    [destCtx.cityName, destCtx.districtName].filter(Boolean).join('·') ||
    destCtx.cityName;
  const promptCatalogCap = Math.min(76, Math.max(34, travelDays * 4 + 18));
  const sanitizedCatalogLines = registry.formatCatalogLines(
    undefined,
    promptCatalogCap,
    true
  );

  const { systemPrompt, userPrompt, useSingleLineDayFormat } = buildPlanTripPrompts({
    rawDest,
    adminRegionNote,
    startDate,
    endDate,
    travelDays,
    pace,
    mode,
    accommodation: req.accommodation || '舒适型酒店',
    preferences: prefs,
    freeText: customFreeText,
    weatherList,
    sanitizedCatalogLines,
  });

  // 上限需覆盖「TIP 行 + 每日头部 + 每站 S 行」完整协议，此前 2 天仅 750 tokens 会把输出拦腰截断
  const maxOutputTokens = useSingleLineDayFormat
    ? Math.min(2600, Math.max(1200, travelDays * 110 + 700))
    : Math.min(3000, Math.max(1400, travelDays * 220 + 800));

  const completion = await callChatCompletionWithFallback({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.25,
    maxTokens: maxOutputTokens,
    forceStream: true,
    signal,
    context: llmContext,
    validateCompletion: validateInitialPlanCompletion,
    onRawContentProgress: hooks?.onStage
      ? (cleanText) => {
          const stage = extractLiveCompactDayProgress(cleanText, travelDays);
          if (stage) hooks.onStage?.(stage);
        }
      : undefined,
  });

  const submission = parseCompactPlanSubmission(completion.content)!;

  const days = await materializeDaysFromSubmission({
    submission,
    displayCity: effectiveCityTitle,
    searchCityScope: searchScope,
    transitCityName: destCtx.cityName || destCtx.adcode,
    startDate,
    travelDays,
    defaultMode: mode,
    defaultPace: pace,
    weatherList,
    accommodationLabel: req.accommodation || '舒适型酒店',
    registry,
    signal,
    onStage: hooks?.onStage,
  });

  const cleanOriginCity = (req.origin_city || '').trim();
  const refNameMap = registry.buildRefNameMap();
  const safeSuggestions = sanitizeAssistantOutput(
    (submission.overall_suggestions || '').trim(),
    refNameMap
  );

  return {
    ...getLlmModelSourceMeta(llmContext),
    plan_id: `plan_${Date.now().toString(36)}`,
    city: effectiveCityTitle,
    start_date: startDate,
    end_date: endDate,
    travel_days: travelDays,
    days,
    weather_info: weatherList,
    overall_suggestions:
      safeSuggestions ||
      `- 📌 预约避坑：热门博物院与核心景区建议提前 3~5 天在官方公众号实名预约\n- 🚫 闭馆与错峰：多数公立博物馆周一闭馆，核心地标建议早 09:00 前首批入园\n- 🚇 落地与市内交通：${effectiveCityTitle}核心景点间优先搭乘地铁或打车接驳，早晚高峰预留弹性时间\n- 🧥 天气与穿衣：出行前请查询临近实时预报并留意昼夜温差，备好舒适平底步行鞋`,
    budget: computeAuthoritativeBudget(days),
    updated_at: new Date().toISOString(),
    ...(cleanOriginCity ? { origin_city: cleanOriginCity } : {}),
  };
}

/**
 * [3] POST /api/trip/chat (& /api/trip/chat/stream)
 * 「统一行迹 Base + 确定性轻量路由选 Skill + 代码侧白名单/锁天/脱敏硬门禁」三层架构：
 * - guardrail_blocked：0 LLM 毫秒拦截套词/越狱与非旅行请求；
 * - answer_trip_qa / explain_change / intercity_transport：卸载全部修改工具与冗余候选库，物理锁定 updated: false；
 * - edit_itinerary：按目标天裁剪快照、校验工具白名单、代码硬锁未授权天不被跨天篡改。
 */
export async function chatAdjustTripWithAgent(
  req: TripChatRequest,
  signal?: AbortSignal,
  hooks?: AgentStreamHooks
): Promise<TripChatData & ModelSourceMeta> {
  const message = (req.message || '').trim();
  if (!message) {
    throw new BackendError('INVALID_PARAMS', '对话内容 message 不能为空', 400);
  }
  const currentPlan = req.trip_plan;
  if (!currentPlan || !currentPlan.city || !Array.isArray(currentPlan.days)) {
    throw new BackendError('INVALID_PARAMS', '缺少有效的当前行程 trip_plan', 400);
  }
  const llmContext = createLlmRequestContext(hooks?.onModelSource);

  // 第一步：轻量确定性意图与槽位路由（0 额外大模型延迟）
  const decision = routeChatSkill({
    message,
    plan: currentPlan,
    activeDayIndex: req.active_day_index,
    selectedStopId: req.selected_stop_id,
  });

  // 分支 A：Tier 0 安全/越界请求直接返回，0 Token 消耗、绝不物化修改
  if (decision.skill === 'guardrail_blocked') {
    const safeReply =
      decision.blockedReply ||
      `我是「行迹」国内旅行规划助手，专注于国内旅行路线定制与出行建议。需要我帮你看看「${currentPlan.city}」的行程吗？`;
    hooks?.onTextDelta?.(safeReply);
    return {
      ...getLlmModelSourceMeta(llmContext),
      reply: safeReply,
      updated: false,
      trip_plan: currentPlan,
    };
  }

  const historyMsgs: LlmChatMessage[] = (req.history ?? [])
    .slice(-6)
    .filter((h) => h.content && (h.role === 'user' || h.role === 'assistant'))
    .map((h) => ({
      role: h.role,
      content: sanitizeAssistantOutput(h.content),
    }));

  // 分支 B：只读问答（answer_trip_qa）与变更解释（explain_change）—— 彻底卸载 tools 与候选库
  if (
    decision.skill === 'answer_trip_qa' ||
    decision.skill === 'explain_change'
  ) {
    hooks?.onStage?.(
      decision.skill === 'explain_change'
        ? '🧠 行迹正在梳理行程变更与顺路排布依据...'
        : '🧠 行迹正在核对当前行程、天气与预算数据...'
    );
    const roMessages =
      decision.skill === 'explain_change'
        ? buildExplainChangeMessages({
            plan: currentPlan,
            message,
            history: historyMsgs,
          })
        : buildAnswerQaMessages({
            plan: currentPlan,
            message,
            history: historyMsgs,
            focusDayHint: decision.focusDayHint,
          });

    const completion = await callChatCompletionWithFallback({
      messages: roMessages,
      tools: undefined,
      temperature: 0.25,
      forceStream: true,
      signal,
      context: llmContext,
      onTextDelta: hooks?.onTextDelta
        ? (delta) => {
            const clean = sanitizeAssistantOutput(delta);
            if (clean) hooks.onTextDelta?.(clean);
          }
        : undefined,
    });

    const reply = sanitizeAssistantOutput(
      sanitizeChatReplyText(completion.content)
    );
    return {
      ...getLlmModelSourceMeta(llmContext),
      reply:
        reply ||
        `已为你核对「${currentPlan.city}」当前行程信息，如需增删景点或调整某天节奏请随时告诉我。`,
      updated: false,
      trip_plan: currentPlan,
    };
  }

  // 分支 C：跨城高铁 / 火车大交通参考（intercity_transport）—— 注入高德实测车次票价，严禁篡改市内日程
  if (decision.skill === 'intercity_transport') {
    let trainData = null;
    let trainFetchError: string | undefined;
    const originCity = decision.inferredOriginCity;
    if (originCity) {
      hooks?.onStage?.(
        `🚄 行迹正在检索「${originCity} → ${currentPlan.city}」高德真实车次与席别票价...`
      );
      const firstLoc = currentPlan.days[0]?.stops[0]?.location ?? currentPlan.days[0]?.hotel?.location;
      const destAnchor =
        firstLoc && isValidCoord(firstLoc)
          ? `${firstLoc.lng.toFixed(6)},${firstLoc.lat.toFixed(6)}`
          : undefined;
      try {
        trainData = await searchIntercityTrains(
          {
            origin: originCity,
            destination: currentPlan.city,
            date: currentPlan.start_date,
            dest_anchor: destAnchor,
          },
          signal
        );
      } catch (err) {
        trainFetchError = err instanceof Error ? err.message : '直达列车查询未返回';
      }
    } else {
      hooks?.onStage?.('🚄 行迹正在整理跨城交通参考...');
    }

    const railMessages = buildIntercityTransportMessages({
      plan: currentPlan,
      message,
      history: historyMsgs,
      originCity,
      trainData,
      trainFetchError,
    });

    const completion = await callChatCompletionWithFallback({
      messages: railMessages,
      tools: undefined,
      temperature: 0.2,
      forceStream: true,
      signal,
      context: llmContext,
      onTextDelta: hooks?.onTextDelta
        ? (delta) => {
            const clean = sanitizeAssistantOutput(delta);
            if (clean) hooks.onTextDelta?.(clean);
          }
        : undefined,
    });

    const reply = sanitizeAssistantOutput(
      sanitizeChatReplyText(completion.content)
    );
    return {
      ...getLlmModelSourceMeta(llmContext),
      reply:
        reply ||
        `你可以告诉我出发城市，或切换至顶部「交通与费用」面板一键查询前往「${currentPlan.city}」的高铁/火车时刻与各席别票价。`,
      updated: false,
      trip_plan: currentPlan,
    };
  }

  // 分支 D：受控日程修改（edit_itinerary）—— 按锁天范围裁剪上下文 + 工具白名单 + 代码锁天硬校验
  const destCtx = await resolveDestinationContext(currentPlan.city, signal);
  const searchScope = destCtx.isTownOrSpot ? destCtx.resolvedInput : destCtx.adcode;
  const registry = new CandidateRegistry();

  const outlines: RegisteredDayOutline[] = [];
  for (const day of currentPlan.days) {
    let hotelRef = '';
    const safeHotelName = day.hotel
      ? sanitizeUntrustedPoiText(day.hotel.name, 28)
      : '';
    if (day.hotel && isValidCoord(day.hotel.location)) {
      hotelRef = registry.register(
        {
          poi_id: day.hotel.poi_id || `hotel_d${day.day_index}`,
          name: day.hotel.name,
          category: day.hotel.type || '酒店',
          address: day.hotel.address,
          location: day.hotel.location,
          rating: day.hotel.rating,
          cost: day.hotel.price_per_night,
          image_url: day.hotel.image_url,
        },
        `keep_hotel_d${day.day_index}`
      );
    }

    const stopSummaries = day.stops.map((s, idx) => {
      const ref = registry.register(
        {
          poi_id: s.poi_id || s.id,
          name: s.name,
          category: s.kind === 'meal' ? `餐饮(${s.meal_type || 'meal'})` : '景点',
          address: s.address,
          location: s.location,
          rating: s.rating,
          cost: s.cost,
          image_url: s.image_url,
        },
        `keep_${s.id}`
      );
      const safeStopName = sanitizeUntrustedPoiText(s.name, 28);
      return `  ${idx + 1}. [${ref}] ${s.start_time || ''} ${safeStopName} (${
        s.kind === 'meal' ? `餐饮-${s.meal_type || 'meal'}` : '景点'
      }, ${s.visit_duration}分, ¥${s.cost}${
        s.id === req.selected_stop_id ? ' 👈当前选中' : ''
      })`;
    });

    const stopNamesChain =
      day.stops.map((s) => sanitizeUntrustedPoiText(s.name, 18)).join(' → ') ||
      '暂无站点';

    outlines.push({
      dayIndex: day.day_index,
      fullBlock: `Day ${day.day_index} (${day.date}, 交通:${day.transportation}${
        hotelRef ? `, 酒店:[${hotelRef}] ${safeHotelName} ¥${day.hotel?.price_per_night}` : ''
      }) - ${sanitizeUntrustedPoiText(day.description, 32)}\n${stopSummaries.join('\n')}`,
      lockedOneLiner: `Day ${day.day_index} (${day.date}) [已锁定原样保留，本次禁止修改]：${stopNamesChain}`,
    });
  }

  const editMessages = buildEditItineraryMessages({
    plan: currentPlan,
    outlines,
    decision,
    message,
    history: historyMsgs,
    selectedStopId: req.selected_stop_id,
  });

  const { textReply, submission, streamedTextChars } = await runAgentLoop({
    messages: editMessages,
    searchCityScope: searchScope,
    registry,
    allowedTools: EDIT_ITINERARY_SKILL_SPEC.allowedTools,
    requireSubmission: false,
    signal,
    hooks,
    llmContext,
  });

  const refNameMap = registry.buildRefNameMap();
  const cleanTextReply = sanitizeAssistantOutput(
    sanitizeChatReplyText(textReply),
    refNameMap
  );

  if (!submission || !Array.isArray(submission.days) || submission.days.length === 0) {
    throw new BackendError(
      'LLM_FALLBACK_FAILED',
      '本地模型与云端兜底均未返回可校验的结构化行程变更',
      502
    );
  }

  // 代码级跨天锁死门禁：物理剔除任何越权提交的非目标天数
  const { authorizedDays } = enforceAllowedDayMutations(
    submission.days,
    decision.lockedTargetDays,
    decision.allowTotalDaysChange
  );
  if (authorizedDays.length === 0) {
    const targetLabel = (decision.lockedTargetDays ?? []).join('、');
    const rejectReply = `本次指令限定修改第 ${targetLabel} 天，未检测到对该日程的有效变更，其余日程已原样保护未作改动。`;
    if (streamedTextChars === 0) hooks?.onTextDelta?.(rejectReply);
    return {
      ...getLlmModelSourceMeta(llmContext),
      reply: rejectReply,
      updated: false,
      trip_plan: currentPlan,
    };
  }

  const safeSubmission: DraftPlanSubmission & { total_days?: number } = {
    ...submission,
    days: authorizedDays,
    total_days: decision.allowTotalDaysChange ? submission.total_days : undefined,
  };

  const subReply = sanitizeAssistantOutput(
    sanitizeChatReplyText(safeSubmission.reply),
    refNameMap
  );
  if (subReply && streamedTextChars === 0) {
    hooks?.onTextDelta?.(subReply);
  }

  const maxSubmittedDayIdx = authorizedDays.reduce(
    (mx, d) => Math.max(mx, Number(d.day_index) || 0),
    0
  );
  const newDaysCount = decision.allowTotalDaysChange
    ? safeSubmission.total_days ??
      (authorizedDays.length > currentPlan.days.length
        ? authorizedDays.length
        : Math.max(currentPlan.days.length, maxSubmittedDayIdx))
    : currentPlan.days.length;

  const normalizedStart = normalizeDateStr(currentPlan.start_date);
  const updatedDays = await materializeDaysFromSubmission({
    submission: safeSubmission,
    displayCity: currentPlan.city,
    searchCityScope: searchScope,
    transitCityName: destCtx.cityName || destCtx.adcode,
    startDate: normalizedStart,
    travelDays: newDaysCount,
    defaultMode: currentPlan.days[0]?.transportation ?? 'driving',
    accommodationLabel: currentPlan.days[0]?.hotel?.type ?? '舒适型酒店',
    registry,
    previousDays: currentPlan.days,
    signal,
    onStage: hooks?.onStage,
  });

  const prevIntercityCost =
    (currentPlan.selected_outbound_train?.seat_cost ?? 0) +
    (currentPlan.selected_return_train?.seat_cost ?? 0);

  const safeUpdatedTips = sanitizeAssistantOutput(
    (safeSubmission.overall_suggestions || '').trim(),
    refNameMap
  );

  const updatedPlan: TripPlan = {
    ...currentPlan,
    start_date: normalizedStart,
    travel_days: newDaysCount,
    end_date: addDays(normalizedStart, newDaysCount - 1),
    days: updatedDays,
    overall_suggestions: safeUpdatedTips || currentPlan.overall_suggestions,
    budget: computeAuthoritativeBudget(updatedDays, prevIntercityCost),
    updated_at: new Date().toISOString(),
  };

  return {
    ...getLlmModelSourceMeta(llmContext),
    reply:
      subReply ||
      cleanTextReply ||
      '已按你的要求更新行程站点并重新计算了真实道路路线与预算。',
    updated: true,
    trip_plan: updatedPlan,
  };
}
