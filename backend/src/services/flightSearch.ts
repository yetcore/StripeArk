import type {
  FlightAirport,
  FlightQueryLink,
  FlightSearchData,
  FlightSearchQuery,
} from '../../../shared/protocol.ts';
import { getCachedJson, setCachedJson } from '../cache/sqliteCache.ts';
import { BackendError } from '../utils/httpServer.ts';
import { haversineMeters } from '../utils/tspOptimizer.ts';
import { resolveDestinationContext, searchAmapAirports } from './amapClient.ts';

const TTL_FLIGHT_SEARCH = 10 * 60; // 10 分钟缓存
/** 机场解析最长等待：超时就用城市名生成链接，避免整页卡住 */
const AIRPORT_LOOKUP_TIMEOUT_MS = 4_000;

const FLIGHT_NOTICE =
  '航班时刻与票价需在以下平台实时查询，本页不提供票价与余票，也不生成航班号。';

/**
 * 按城市名查机场；`searchAmapAirports` 内部按城市名限定检索范围。
 * 超时、上游异常或结果不属于该城市时返回 null，不阻断查询链接生成。
 */
async function lookupAirportByCity(
  city: string,
  signal?: AbortSignal
): Promise<FlightAirport | null> {
  const cleanCity = city.trim();
  if (!cleanCity) return null;

  const timeoutSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(AIRPORT_LOOKUP_TIMEOUT_MS)])
    : AbortSignal.timeout(AIRPORT_LOOKUP_TIMEOUT_MS);

  // "上海城区" -> "上海"，用于校验机场是否真属于该城市，避免串到其它城市机场
  const coreName = cleanCity
    .replace(/(市|省|自治区|特别行政区)$/u, '')
    .replace(/城区$/u, '')
    .trim();

  try {
    const candidates = await searchAmapAirports(cleanCity, timeoutSignal);
    // 优先取城市主机场，排除「2 号航站楼」这类附属点位
    const own = candidates.filter(
      (poi) => !coreName || poi.name.includes(coreName) || poi.address.includes(coreName)
    );
    const hit = own.find((poi) => !/航站楼|航站楼站/.test(poi.name)) ?? own[0];
    if (!hit) return null;
    return {
      name: hit.name,
      city: cleanCity,
      location: hit.location,
    };
  } catch {
    return null;
  }
}

/**
 * 解析城市对应的机场（高德 `/place/text` 关键词「机场」检索）。
 * 找不到机场或检索异常时一律返回 null，不阻断查询链接生成。
 */
export async function resolveAirport(
  city: string,
  signal?: AbortSignal
): Promise<FlightAirport | null> {
  return lookupAirportByCity(city, signal);
}

function isYmdString(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  return Number.isFinite(Date.parse(`${dateStr}T00:00:00Z`));
}

/** 仅 14 天内的日期才透传给外部平台链接，远期日期保留纯城市查询 */
function isDateWithinNextDays(dateStr: string, maxDays = 14): boolean {
  if (!isYmdString(dateStr)) return false;
  const targetMs = Date.parse(`${dateStr}T00:00:00Z`);
  const nowMs = Date.now() - 12 * 3600_000;
  return targetMs >= nowMs && targetMs <= nowMs + maxDays * 86400_000;
}

/** 外部平台不认「上海城区」这类行政区展示名，链接里统一去掉「城区」后缀 */
function toPlatformCityName(cityName: string): string {
  return cityName.replace(/城区$/u, '').trim();
}

function buildQueryLinks(
  originCity: string,
  destCity: string,
  linkDate?: string
): FlightQueryLink[] {
  const o = encodeURIComponent(toPlatformCityName(originCity));
  const d = encodeURIComponent(toPlatformCityName(destCity));
  const readableOrigin = toPlatformCityName(originCity);
  const readableDest = toPlatformCityName(destCity);
  return [
    {
      provider: 'ctrip',
      label: '携程机票',
      url: `https://flights.ctrip.com/itinerary/oneway/${o}-${d}${
        linkDate ? `?date=${linkDate}` : ''
      }`,
    },
    {
      provider: 'qunar',
      label: '去哪儿机票',
      url: `https://flight.qunar.com/site/oneway_list.htm?searchDepartureAirport=${o}&searchArrivalAirport=${d}${
        linkDate ? `&searchDepartureTime=${linkDate}` : ''
      }`,
    },
    {
      provider: 'google',
      label: 'Google Flights',
      url: `https://www.google.com/travel/flights?q=${encodeURIComponent(
        `Flights from ${readableOrigin} to ${readableDest}${
          linkDate ? ` on ${linkDate}` : ''
        }`
      )}`,
    },
  ];
}

/**
 * [F1] GET /api/map/flights —— 城市→机场解析 + 携程/去哪儿/Google Flights 精确查询链接。
 * 不返回航班号、时刻与票价，避免任何形式的航班信息编造。
 */
export async function searchIntercityFlights(
  query: FlightSearchQuery,
  signal?: AbortSignal
): Promise<FlightSearchData> {
  const rawOrigin = (query.origin || '').trim();
  const rawDest = (query.destination || '').trim();
  if (!rawOrigin || !rawDest) {
    throw new BackendError('INVALID_PARAMS', '出发城市与目的地均不能为空', 400);
  }

  // 城市定级与机场检索互不依赖，四路并发，避免先解析城市再查机场的串行等待
  const [originCtx, destCtx, originAirport, destAirport] = await Promise.all([
    resolveDestinationContext(rawOrigin, signal),
    resolveDestinationContext(rawDest, signal),
    lookupAirportByCity(rawOrigin, signal),
    lookupAirportByCity(rawDest, signal),
  ]);

  const originAnchor = originAirport?.location ?? originCtx.center;
  const destAnchor = destAirport?.location ?? destCtx.center;
  const straightMeters =
    originAnchor && destAnchor ? haversineMeters(originAnchor, destAnchor) : 0;

  const sameCityPrefix =
    originCtx.adcode.slice(0, 4) === destCtx.adcode.slice(0, 4);
  if (sameCityPrefix && straightMeters < 35_000) {
    throw new BackendError(
      'INVALID_PARAMS',
      `出发地「${originCtx.cityName}」与目的地属于同一城市，同城出行无需查询航班`,
      400
    );
  }

  const todayYmd = new Date().toISOString().slice(0, 10);
  const safeDate = isYmdString((query.date || '').trim())
    ? (query.date || '').trim()
    : todayYmd;

  const cacheKey = `flights:v1:${originCtx.adcode}->${destCtx.adcode}:${safeDate}`;
  const cached = getCachedJson<FlightSearchData>(cacheKey);
  if (cached) return cached;

  const originCity = toPlatformCityName(originCtx.cityName || rawOrigin);
  const destCity = toPlatformCityName(destCtx.cityName || rawDest);
  const linkDate = isDateWithinNextDays(safeDate, 14) ? safeDate : undefined;

  const result: FlightSearchData = {
    origin_city: originCity,
    destination_city: destCity,
    date: safeDate,
    ...(originAirport ? { origin_airport: originAirport } : {}),
    ...(destAirport ? { destination_airport: destAirport } : {}),
    ...(originAirport && destAirport
      ? { distance_km: Math.round(straightMeters / 1000) }
      : {}),
    query_links: buildQueryLinks(originCity, destCity, linkDate),
    notice: FLIGHT_NOTICE,
  };

  setCachedJson(cacheKey, result, TTL_FLIGHT_SEARCH);
  return result;
}
