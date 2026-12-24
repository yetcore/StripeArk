import {
  API_ENDPOINTS,
  SHARE_API_ENDPOINTS,
  STREAM_API_ENDPOINTS,
  TRAIN_API_ENDPOINTS,
  FLIGHT_API_ENDPOINTS,
  type FlightSearchData,
  type FlightSearchQuery,
  type HealthData,
  type ModelSourceMeta,
  type POIDetail,
  type POIItem,
  type POISearchQuery,
  type RouteCalcData,
  type RouteCalcRequest,
  type ShareCreateData,
  type TrainSearchData,
  type TrainSearchQuery,
  type TripChatData,
  type TripChatRequest,
  type TripPlan,
  type TripPlanRequest,
  type WeatherInfo,
} from '@/types/protocol';
import { requestApi, requestSseStream } from './http';

// 边界 #11：POI 详情会话级内存缓存，重复点击同一气泡 0 重复请求
const poiDetailCache = new Map<string, POIDetail>();

/** [1] GET /api/health */
export async function checkHealth(signal?: AbortSignal): Promise<HealthData> {
  return requestApi<HealthData>(API_ENDPOINTS.HEALTH, {
    method: 'GET',
    signal,
    timeoutMs: 8_000,
  });
}

/** [2] POST /api/trip/plan（长耗时 380s 超时包络，覆盖后端 360s 大模型推理窗口） */
export async function createTripPlan(
  payload: TripPlanRequest,
  signal?: AbortSignal
): Promise<TripPlan> {
  return requestApi<TripPlan>(API_ENDPOINTS.TRIP_PLAN, {
    method: 'POST',
    body: payload,
    signal,
    timeoutMs: 380_000,
  });
}

/** [2-Stream] POST /api/trip/plan/stream（SSE 实时阶段与字数进度流） */
export async function createTripPlanStream(
  payload: TripPlanRequest,
  opts?: {
    signal?: AbortSignal;
    onStage?: (stage: string) => void;
    onModelSource?: (meta: ModelSourceMeta) => void;
  }
): Promise<TripPlan> {
  return requestSseStream<TripPlan>(STREAM_API_ENDPOINTS.TRIP_PLAN_STREAM, {
    body: payload,
    signal: opts?.signal,
    timeoutMs: 380_000,
    onStage: opts?.onStage,
    onModelSource: opts?.onModelSource,
  });
}

/** [3] POST /api/trip/chat（长耗时 380s 超时包络，覆盖后端 360s 大模型推理窗口） */
export async function chatTripPlan(
  payload: TripChatRequest,
  signal?: AbortSignal
): Promise<TripChatData> {
  return requestApi<TripChatData>(API_ENDPOINTS.TRIP_CHAT, {
    method: 'POST',
    body: payload,
    signal,
    timeoutMs: 380_000,
  });
}

/** [3-Stream] POST /api/trip/chat/stream（SSE 逐字打字机 + 算路实时阶段流） */
export async function chatTripPlanStream(
  payload: TripChatRequest,
  opts?: {
    signal?: AbortSignal;
    onStage?: (stage: string) => void;
    onDelta?: (delta: string) => void;
    onModelSource?: (meta: ModelSourceMeta) => void;
  }
): Promise<TripChatData> {
  return requestSseStream<TripChatData>(STREAM_API_ENDPOINTS.TRIP_CHAT_STREAM, {
    body: payload,
    signal: opts?.signal,
    timeoutMs: 380_000,
    onStage: opts?.onStage,
    onDelta: opts?.onDelta,
    onModelSource: opts?.onModelSource,
  });
}

/** [4] POST /api/map/route（开启 3 QPS 限流退避重试） */
export async function calculateRoute(
  payload: RouteCalcRequest,
  signal?: AbortSignal
): Promise<RouteCalcData> {
  return requestApi<RouteCalcData>(API_ENDPOINTS.MAP_ROUTE, {
    method: 'POST',
    body: payload,
    signal,
    timeoutMs: 45_000,
    retryOnRateLimit: true,
  });
}

/** [5] GET /api/map/poi（开启 3 QPS 限流退避重试） */
export async function searchPois(
  query: POISearchQuery,
  signal?: AbortSignal
): Promise<POIItem[]> {
  return requestApi<POIItem[]>(API_ENDPOINTS.MAP_POI_SEARCH, {
    method: 'GET',
    query: {
      keywords: query.keywords,
      city: query.city,
      location: query.location,
      limit: query.limit ?? 10,
    },
    signal,
    timeoutMs: 35_000,
    retryOnRateLimit: true,
  });
}

/** [6] GET /api/map/poi/:poi_id（带会话内存缓存） */
export async function getPoiDetail(
  poiId: string,
  signal?: AbortSignal
): Promise<POIDetail> {
  const cacheKey = poiId;
  const cached = poiDetailCache.get(cacheKey);
  if (cached) return cached;

  const detail = await requestApi<POIDetail>(API_ENDPOINTS.MAP_POI_DETAIL(poiId), {
    method: 'GET',
    signal,
    timeoutMs: 35_000,
    retryOnRateLimit: true,
  });

  poiDetailCache.set(cacheKey, detail);
  return detail;
}

/** [7] GET /api/map/weather */
export async function getCityWeather(
  city: string,
  signal?: AbortSignal
): Promise<WeatherInfo[]> {
  return requestApi<WeatherInfo[]>(API_ENDPOINTS.MAP_WEATHER, {
    method: 'GET',
    query: { city },
    signal,
    timeoutMs: 35_000,
    retryOnRateLimit: true,
  });
}

/** [S1] POST /api/shares —— 生成或复用 8 位 Base62 分享短码 */
export async function createShortShare(
  plan: TripPlan,
  signal?: AbortSignal
): Promise<ShareCreateData> {
  return requestApi<ShareCreateData>(SHARE_API_ENDPOINTS.CREATE, {
    method: 'POST',
    body: { plan },
    signal,
    timeoutMs: 12_000,
  });
}

/** [S2] GET /api/shares/:code —— 免登录读取只读分享行程快照 */
export async function getShortShare(
  code: string,
  signal?: AbortSignal
): Promise<TripPlan> {
  return requestApi<TripPlan>(SHARE_API_ENDPOINTS.GET(code), {
    method: 'GET',
    signal,
    timeoutMs: 12_000,
  });
}

/** [T1] GET /api/map/trains —— 跨城高铁/火车车次、分席别票价与落地市内接驳检索 */
export async function searchTrains(
  query: TrainSearchQuery,
  signal?: AbortSignal
): Promise<TrainSearchData> {
  return requestApi<TrainSearchData>(TRAIN_API_ENDPOINTS.SEARCH, {
    method: 'GET',
    query: {
      origin: query.origin,
      destination: query.destination,
      date: query.date,
      dest_anchor: query.dest_anchor,
    },
    signal,
    timeoutMs: 35_000,
    retryOnRateLimit: true,
  });
}

/** [F1] GET /api/map/flights —— 城市→机场解析与携程/去哪儿/Google Flights 精确查询链接（不含票价与航班号） */
export async function searchFlights(
  query: FlightSearchQuery,
  signal?: AbortSignal
): Promise<FlightSearchData> {
  return requestApi<FlightSearchData>(FLIGHT_API_ENDPOINTS.SEARCH, {
    method: 'GET',
    query: {
      origin: query.origin,
      destination: query.destination,
      date: query.date,
    },
    signal,
    timeoutMs: 35_000,
    retryOnRateLimit: true,
  });
}
