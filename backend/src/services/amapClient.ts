import crypto from 'node:crypto';
import type {
  Location,
  POIDetail,
  POIItem,
  POISearchQuery,
  RouteCalcData,
  RouteCalcRequest,
  RouteSegment,
  RouteTransferStep,
  TransportMode,
  WeatherInfo,
} from '../../../shared/protocol.ts';
import { getCachedJson, setCachedJson } from '../cache/sqliteCache.ts';
import { getConfig, isAmapReady } from '../config.ts';
import {
  cleanArr,
  cleanIntTemp,
  cleanObj,
  cleanOptionalNum,
  cleanOptionalStr,
  cleanStr,
  isValidCoord,
  parseAndSimplifyPolyline,
  parseLngLatPair,
  simplifyLocationsWithCap,
} from '../utils/amapNormalize.ts';
import { appendBackendLog, BackendError } from '../utils/httpServer.ts';
import { haversineMeters } from '../utils/tspOptimizer.ts';

const AMAP_BASE = 'https://restapi.amap.com/v3';
const TTL_POI = 7 * 24 * 3600;     // 7 天
const TTL_ROUTE = 3 * 24 * 3600;   // 3 天
const TTL_WEATHER = 3600;          // 1 小时

export interface DestinationContext {
  rawInput: string;
  resolvedInput: string;
  spotName: string;
  adcode: string;
  cityName: string;
  districtName: string;
  level: string;
  center?: Location;
  isTownOrSpot: boolean;
  usedContextDisambiguation?: boolean;
}

interface RegeoRegionInfo {
  adcode: string;
  citycode: string;
  provinceName: string;
  cityName: string;
  districtName: string;
}

interface DistrictApiItem {
  adcode: string;
  citycode: string;
  name: string;
  level: string;
  center?: Location;
}

const AMBIGUOUS_DEST_MARKER = '请点击你要去的具体位置：';

const DIRECT_MUNICIPALITY_ADCODES = new Set([
  '110000',
  '120000',
  '310000',
  '500000',
]);

const ICONIC_MULTI_CITY_STREETS: Record<string, string[]> = {
  南京路: [
    '上海市黄浦区·南京东路步行街',
    '天津市和平区·南京路',
    '青岛市市南区·南京路',
    '武汉市江岸区·南京路',
  ],
  南京路步行街: [
    '上海市黄浦区·南京东路步行街',
    '天津市和平区·南京路',
    '武汉市江岸区·南京路',
  ],
  中山路: [
    '厦门市思明区·中山路步行街',
    '青岛市市南区·中山路',
    '泉州市鲤城区·中山中路',
    '南京市鼓楼区·中山路',
  ],
  中山路步行街: [
    '厦门市思明区·中山路步行街',
    '青岛市市南区·中山路',
    '南宁市青秀区·中山路',
  ],
  解放路: [
    '杭州市上城区·解放路',
    '长沙市芙蓉区·解放西路',
    '西安市新城区·解放路',
    '济南市历下区·解放路',
  ],
};

interface TransitHubCandidate {
  poiId: string;
  name: string;
  location: Location;
}

/**
 * 边界 #2：全局 2 并发令牌门控 + 360ms 最小发包间隔，彻底规避高德个人版 3 QPS 限流报错
 */
class ConcurrencyGate {
  private active = 0;
  private lastLaunchAt = 0;
  private readonly queue: Array<() => void> = [];
  private readonly maxConcurrent: number;
  private readonly minIntervalMs: number;

  constructor(maxConcurrent = 2, minIntervalMs = 360) {
    this.maxConcurrent = maxConcurrent;
    this.minIntervalMs = minIntervalMs;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      const now = Date.now();
      const scheduledAt = Math.max(now, this.lastLaunchAt + this.minIntervalMs);
      this.lastLaunchAt = scheduledAt;
      const waitGap = scheduledAt - now;
      if (waitGap > 0) {
        await new Promise((r) => setTimeout(r, waitGap));
      }
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.active -= 1;
    const next = this.queue.shift();
    if (next) next();
  }
}

const amapGate = new ConcurrencyGate(3, 345);

export interface AmapRestCallOptions {
  /** 单次 HTTP 请求硬超时（毫秒），防止死连接长期霸占限流并发槽位 */
  timeoutMs?: number;
  /** 网络闪断重试次数（多日批量算路传 0 快速降级，交互单次请求默认 1） */
  maxNetworkRetries?: number;
}

function signAmapParams(
  params: Record<string, string>,
  secret: string
): string {
  const sorted = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return crypto
    .createHash('md5')
    .update(`${sorted}${secret}`, 'utf8')
    .digest('hex');
}

export async function callAmapRest<T extends Record<string, unknown>>(
  endpoint: string,
  rawParams: Record<string, string | number | undefined>,
  signal?: AbortSignal,
  attempt = 0,
  callOpts?: AmapRestCallOptions
): Promise<T> {
  const cfg = getConfig();
  if (!isAmapReady(cfg)) {
    throw new BackendError(
      'MISSING_CONFIG',
      '后端尚未配置 AMAP_WEB_SERVICE_KEY，请在 backend/.env 中填入高德“Web服务”类型 Key',
      503
    );
  }

  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('This operation was aborted');
  }

  const params: Record<string, string> = {
    key: cfg.amapKey,
    output: 'json',
  };
  for (const [k, v] of Object.entries(rawParams)) {
    if (v !== undefined && v !== '') {
      params[k] = String(v);
    }
  }
  if (cfg.amapSigSecret) {
    params.sig = signAmapParams(params, cfg.amapSigSecret);
  }

  const qs = new URLSearchParams(params).toString();
  const url = `${AMAP_BASE}${endpoint}?${qs}`;
  // 线上实测 /place/text?extensions=all&offset=20 单次耗时可达 7.5~10.5s，
  // 6s 硬超时会导致 POI 检索双双超时并让整个 SSE 规划失败，故放宽到 15s。
  const perCallTimeoutMs = callOpts?.timeoutMs ?? 15_000;
  const maxNetRetries = callOpts?.maxNetworkRetries ?? 1;

  let data: T & {
    status?: string;
    info?: string;
    infocode?: string;
  };
  try {
    data = await amapGate.run(async () => {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error('This operation was aborted');
      }
      const perCallSignal = AbortSignal.timeout(perCallTimeoutMs);
      const combinedSignal = signal
        ? AbortSignal.any([signal, perCallSignal])
        : perCallSignal;
      const res = await fetch(url, {
        method: 'GET',
        headers: attempt > 0 ? { Connection: 'close' } : undefined,
        signal: combinedSignal,
      });
      if (!res.ok) {
        throw new BackendError(
          'AMAP_UPSTREAM_ERROR',
          `高德服务 HTTP 异常 (${res.status})`,
          502
        );
      }
      return (await res.json()) as T & {
        status?: string;
        info?: string;
        infocode?: string;
      };
    });
  } catch (err) {
    appendBackendLog('WARN', 'amap_network_error', {
      endpoint,
      params: rawParams,
      attempt,
      error: err instanceof Error ? err.message : String(err),
    });
    if (!signal?.aborted && attempt < maxNetRetries) {
      await new Promise((r) => setTimeout(r, 200));
      return callAmapRest<T>(endpoint, rawParams, signal, attempt + 1, callOpts);
    }
    if (!(err instanceof BackendError) && !signal?.aborted) {
      throw new BackendError(
        'AMAP_UPSTREAM_ERROR',
        '高德地图服务请求超时，请稍后重试',
        502
      );
    }
    throw err;
  }

  if (data.status === '0') {
    const infocode = String(data.infocode ?? '');
    const info = String(data.info ?? '未知高德错误');

    appendBackendLog('WARN', 'amap_status_zero', {
      endpoint,
      params: rawParams,
      infocode,
      info,
      attempt,
    });

    if (infocode === '10001' || infocode === '10009' || infocode === '10012') {
      throw new BackendError(
        'AMAP_AUTH_FAILED',
        `高德鉴权失败 (${info})：请检查 backend/.env 中的 AMAP_WEB_SERVICE_KEY 是否为【Web服务】平台类型（不可混用前端 Web端 Key）`,
        401
      );
    }

    if (
      infocode === '10003' ||
      infocode === '10004' ||
      infocode === '10019' ||
      infocode === '10020' ||
      infocode === '10021'
    ) {
      if (attempt < 2 && (infocode === '10004' || infocode === '10019' || infocode === '10021')) {
        await new Promise((r) => setTimeout(r, 1100 * (attempt + 1)));
        return callAmapRest<T>(endpoint, rawParams, signal, attempt + 1);
      }
      throw new BackendError(
        'AMAP_RATE_LIMIT',
        `高德接口并发或配额达上限 (${info})，请稍后重试`,
        429
      );
    }

    if (infocode === '10045') {
      throw new BackendError(
        'AMAP_RATE_LIMIT',
        '高德海外服务日免费调用量已达上限 (10045)：当前网络出口或未识别地名触发了高德海外接口计费池。系统现已开启大陆行政编码锁定，请重试或切换国内直连网络（大陆基础配额不受影响）',
        429
      );
    }

    if (infocode === '10044') {
      throw new BackendError(
        'AMAP_RATE_LIMIT',
        '高德账号今日调用量已达上限 (10044)，请明日再试或在控制台检查日配额',
        429
      );
    }

    if (infocode === '20011') {
      throw new BackendError(
        'INVALID_PARAMS',
        '目的地超出高德中国大陆免费服务范围 (20011)：个人免费 Key 仅支持中国大陆境内规划（港澳台及海外独立计费）',
        400
      );
    }

    throw new BackendError(
      'AMAP_UPSTREAM_ERROR',
      `高德接口返回错误：${info} (${infocode})`,
      502
    );
  }

  return data;
}

function isNonMainlandAdcode(adcode: string): boolean {
  return (
    adcode.startsWith('71') ||
    adcode.startsWith('81') ||
    adcode.startsWith('82') ||
    adcode === '900000'
  );
}

/**
 * 判断输入是否已包含明确的上级省/市/自治州行政前缀（如用户点击消歧候选胶囊后的完整限定地名）
 */
export function hasExplicitAdminPrefix(input: string): boolean {
  const clean = input.replace(/·/g, '').trim();
  if (/^.{2,10}(省|自治区|特别行政区).{2,}$/.test(clean)) return true;
  if (/^.{2,10}(市|自治州|地区|盟).{2,}$/.test(clean)) return true;
  return false;
}

function formatProvinceCityPrefix(
  provinceName: string,
  cityName: string,
  districtName?: string
): string {
  const base =
    provinceName && cityName && provinceName !== cityName
      ? `${provinceName}${cityName}`
      : cityName || provinceName || '';
  if (districtName && districtName !== cityName) {
    return `${base}${districtName}`;
  }
  return base;
}

function extractShortSpotName(
  fullInput: string,
  provinceName: string,
  cityName: string,
  districtName: string
): string {
  let rest = fullInput.replace(/·/g, '').trim();
  for (const prefix of [provinceName, cityName, districtName]) {
    if (prefix && rest.startsWith(prefix) && rest.length > prefix.length) {
      rest = rest.slice(prefix.length).trim();
    }
  }
  return rest || fullInput;
}

function extractRegionHintTokens(text: string): string[] {
  const clean = text.replace(/·/g, ' ').trim();
  const rawParts = clean
    .split(/[\s/|,，、]+/)
    .flatMap((chunk) =>
      chunk
        .split(/(?:特别行政区|维吾尔自治区|回族自治区|壮族自治区|自治区|白族自治州|傣族自治州|彝族自治州|藏族羌族自治州|藏族自治州|苗族侗族自治州|土家族苗族自治州|哈尼族彝族自治州|自治州|省|市|地区|盟|区|县)/)
        .map((s) => s.trim())
    )
    .filter((s) => s.length >= 2);
  return Array.from(new Set(rawParts));
}

function pickUniqueCandidateByContextHint<T extends { label: string }>(
  candidates: T[],
  rawInput: string,
  contextHint?: string
): T | null {
  const hint = (contextHint || '').trim();
  if (!hint || candidates.length < 2) return null;

  const strippedRaw = rawInput
    .replace(/(古镇|古村|水乡|步行街|风景区|景区|市|区|县|镇|乡|街道)$/g, '')
    .trim();

  const tokenLists = candidates.map((c) =>
    extractRegionHintTokens(c.label).filter(
      (tok) => tok !== rawInput && tok !== strippedRaw
    )
  );

  const matchedIndexes: number[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const uniqueTokens = tokenLists[i].filter((tok) =>
      tokenLists.every((otherList, j) => j === i || !otherList.includes(tok))
    );
    if (uniqueTokens.some((tok) => hint.includes(tok))) {
      matchedIndexes.push(i);
    }
  }

  return matchedIndexes.length === 1 ? candidates[matchedIndexes[0]] : null;
}

function throwAmbiguousDestination(
  rawInput: string,
  candidateLabels: string[],
  customLead?: string
): never {
  const unique = Array.from(
    new Set(candidateLabels.map((s) => s.trim()).filter(Boolean))
  ).slice(0, 6);
  const lead =
    customLead || `检测到 ${unique.length} 个同名「${rawInput}」，`;
  throw new BackendError(
    'AMBIGUOUS_DESTINATION',
    `${lead}${AMBIGUOUS_DEST_MARKER}${unique.join('｜')}`,
    400
  );
}

async function fetchAdminDistricts(
  keywords: string,
  signal?: AbortSignal
): Promise<DistrictApiItem[]> {
  const cleanKw = keywords.trim();
  if (!cleanKw) return [];

  const cacheKey = `district_cfg:v1:${cleanKw}`;
  const cached = getCachedJson<DistrictApiItem[]>(cacheKey);
  if (cached) return cached;

  try {
    const res = await callAmapRest<{ districts?: unknown }>(
      '/config/district',
      {
        keywords: cleanKw,
        subdistrict: 0,
        extensions: 'base',
      },
      signal
    );

    const list: DistrictApiItem[] = [];
    for (const raw of cleanArr(res.districts)) {
      const obj = cleanObj(raw);
      if (!obj) continue;
      const adcode = cleanStr(obj.adcode);
      const name = cleanStr(obj.name);
      const level = cleanStr(obj.level);
      if (!/^\d{6}$/.test(adcode) || !name || !level) continue;
      list.push({
        adcode,
        citycode: cleanStr(obj.citycode),
        name,
        level,
        center: parseLngLatPair(obj.center) ?? undefined,
      });
    }

    setCachedJson(cacheKey, list, TTL_POI);
    return list;
  } catch (err) {
    if (
      err instanceof BackendError &&
      (err.code === 'AMAP_AUTH_FAILED' ||
        err.code === 'MISSING_CONFIG' ||
        err.code === 'AMAP_RATE_LIMIT')
    ) {
      throw err;
    }
    return [];
  }
}

async function resolveViaGeocode(
  rawInput: string,
  lookupAddress: string,
  signal: AbortSignal | undefined,
  contextHint: string | undefined,
  allowAmbiguityCheck: boolean
): Promise<DestinationContext> {
  const res = await callAmapRest<{ geocodes?: unknown }>(
    '/geocode/geo',
    { address: lookupAddress },
    signal
  );

  const rawList = cleanArr(res.geocodes)
    .map((g) => cleanObj(g))
    .filter((g): g is Record<string, unknown> => Boolean(g));

  const validGeos = rawList.filter((g) => /^\d{6}$/.test(cleanStr(g.adcode)));
  if (validGeos.length === 0) {
    throw new BackendError(
      'INVALID_PARAMS',
      `未能在高德中国大陆行政库中识别「${rawInput}」，请输入国内有效的城市、区县或知名古镇/景区（如“南京”、“西安”或“楼观新镇”）`,
      400
    );
  }

  const mainlandGeos = validGeos.filter(
    (g) => !isNonMainlandAdcode(cleanStr(g.adcode))
  );
  if (mainlandGeos.length === 0) {
    throw new BackendError(
      'INVALID_PARAMS',
      `「${rawInput}」位于港澳台或境外区域：自 2026-10-30 起高德将该区域归入境外独立计费服务，个人免费版仅支持中国大陆目的地`,
      400
    );
  }

  let chosen = mainlandGeos[0];
  let usedContextDisambiguation = false;

  if (allowAmbiguityCheck && mainlandGeos.length >= 2) {
    const byCityPrefix = new Map<
      string,
      { label: string; geo: Record<string, unknown> }
    >();
    for (const g of mainlandGeos) {
      const adcode = cleanStr(g.adcode);
      const cityKey = DIRECT_MUNICIPALITY_ADCODES.has(`${adcode.slice(0, 2)}0000`)
        ? adcode.slice(0, 2)
        : adcode.slice(0, 4);
      if (byCityPrefix.has(cityKey)) continue;
      const prov = cleanStr(g.province);
      const city = cleanStr(g.city) || prov;
      const dist = cleanStr(g.district);
      const prefix = formatProvinceCityPrefix(prov, city, dist);
      const shortSpot = extractShortSpotName(rawInput, prov, city, dist);
      const label = prefix ? `${prefix}·${shortSpot}` : `${city}·${rawInput}`;
      byCityPrefix.set(cityKey, { label, geo: g });
    }

    const distinctCities = Array.from(byCityPrefix.values());
    if (distinctCities.length >= 2) {
      const hinted = pickUniqueCandidateByContextHint(
        distinctCities,
        rawInput,
        contextHint
      );
      if (hinted) {
        chosen = hinted.geo;
        usedContextDisambiguation = true;
      } else {
        throwAmbiguousDestination(
          rawInput,
          distinctCities.map((c) => c.label)
        );
      }
    }
  }

  const adcode = cleanStr(chosen.adcode);
  const province = cleanStr(chosen.province);
  const cityName = cleanStr(chosen.city) || province || rawInput;
  const districtName = cleanStr(chosen.district);
  const level = cleanStr(chosen.level) || '市';
  const center = parseLngLatPair(chosen.location) ?? undefined;
  const spotName = extractShortSpotName(
    lookupAddress,
    province,
    cityName,
    districtName
  );
  const fullPrefix = formatProvinceCityPrefix(province, cityName, districtName);
  const resolvedInput =
    fullPrefix && !lookupAddress.startsWith(province || cityName)
      ? `${fullPrefix}${spotName}`
      : lookupAddress;

  const macroLevels = new Set(['省', '市', '区县']);
  const strippedSpot = spotName.replace(/[市县区州盟旗]$/, '');
  const matchesAdminName =
    macroLevels.has(level) ||
    (strippedSpot.length >= 2 &&
      (cityName.replace(/[市州盟地区]$/, '') === strippedSpot ||
        districtName.replace(/[市县区旗]$/, '') === strippedSpot));
  const isTownOrSpot = Boolean(
    center && !macroLevels.has(level) && !matchesAdminName
  );

  return {
    rawInput,
    resolvedInput,
    spotName,
    adcode,
    cityName,
    districtName,
    level,
    center,
    isTownOrSpot,
    usedContextDisambiguation,
  };
}

/**
 * 三级目的地判定与跨省市同名消歧：
 * 1. 优先查高德 `/v3/config/district` 行政区划字典：市级名（如“南京”、“西安”、“大同”）直接锁定 `level=city`，绝不与同名道路（“南京路”）或外省同名区（“牡丹江西安区”）混淆；
 * 2. 跨省市重名区县/古镇/知名商业街（如“鼓楼”、“长安”、“沙溪古镇”、“南京路”）自动结合 `contextHint` 消歧，无法唯一确定时 0.5 秒返回 `AMBIGUOUS_DESTINATION` 供前端点击选择；
 * 3. 非行政区划自然景区/特色小镇（如“楼观新镇”）回退 `/v3/geocode/geo` 并锁定 6 位大陆 adcode + 15km 周边锚点。
 */
export async function resolveDestinationContext(
  rawDestination: string,
  signal?: AbortSignal,
  contextHint?: string
): Promise<DestinationContext> {
  const clean = rawDestination.replace(/·/g, '').trim();
  if (!clean) {
    throw new BackendError('INVALID_PARAMS', '目的地名称不能为空', 400);
  }

  if (/^\d{6}$/.test(clean)) {
    if (isNonMainlandAdcode(clean)) {
      throw new BackendError(
        'INVALID_PARAMS',
        '自 2026-10-30 起高德开放平台将港澳台及境外服务独立计费，当前个人免费 Key 仅支持中国大陆目的地',
        400
      );
    }
    return {
      rawInput: clean,
      resolvedInput: clean,
      spotName: clean,
      adcode: clean,
      cityName: clean,
      districtName: '',
      level: '区县',
      isTownOrSpot: false,
    };
  }

  const cacheKey = `dest_ctx:v2:${clean}`;
  const cached = getCachedJson<DestinationContext>(cacheKey);
  if (cached) return cached;

  const persistAndReturn = (ctx: DestinationContext): DestinationContext => {
    if (!ctx.usedContextDisambiguation) {
      setCachedJson(cacheKey, ctx, TTL_POI);
    }
    if (ctx.resolvedInput) {
      setCachedJson(
        `dest_ctx:v2:${ctx.resolvedInput}`,
        { ...ctx, usedContextDisambiguation: false },
        TTL_POI
      );
    }
    appendBackendLog('INFO', 'resolved_destination_context', {
      input: clean,
      resolvedInput: ctx.resolvedInput,
      adcode: ctx.adcode,
      cityName: ctx.cityName,
      districtName: ctx.districtName,
      level: ctx.level,
      isTownOrSpot: ctx.isTownOrSpot,
      usedContextDisambiguation: Boolean(ctx.usedContextDisambiguation),
    });
    return ctx;
  };

  // 分支 A：已带明确省/市/州前缀的复合限定名（含用户点击消歧胶囊后的回传值），单次地理编码直通
  if (hasExplicitAdminPrefix(clean)) {
    const ctx = await resolveViaGeocode(clean, clean, signal, contextHint, false);
    return persistAndReturn(ctx);
  }

  // 分支 B：全国高频同名商业步行街（如“南京路”、“中山路”、“解放路”），防止静默落到随机省份
  const presetStreets = ICONIC_MULTI_CITY_STREETS[clean];
  if (presetStreets && presetStreets.length >= 2) {
    const streetObjs = presetStreets.map((label) => ({ label }));
    const hinted = pickUniqueCandidateByContextHint(
      streetObjs,
      clean,
      contextHint
    );
    if (hinted) {
      const targetAddr = hinted.label.replace(/·/g, '');
      const ctx = await resolveViaGeocode(
        clean,
        targetAddr,
        signal,
        contextHint,
        false
      );
      return persistAndReturn({
        ...ctx,
        rawInput: clean,
        usedContextDisambiguation: true,
      });
    }
    throwAmbiguousDestination(
      clean,
      presetStreets,
      `「${clean}」在全国多个城市均有知名同名街区，`
    );
  }

  // 分支 C：第一级高德行政区划字典精确匹配（/v3/config/district）
  let adminMatches = await fetchAdminDistricts(clean, signal);
  const townSuffixStripped = clean
    .replace(/(古镇|古村|水乡|风景区|景区)$/, '')
    .trim();
  if (
    adminMatches.length === 0 &&
    townSuffixStripped.length >= 2 &&
    townSuffixStripped !== clean
  ) {
    adminMatches = await fetchAdminDistricts(townSuffixStripped, signal);
  }

  const validAdmin = adminMatches.filter((m) => m.level !== 'country');
  if (validAdmin.length > 0) {
    const mainlandAdmin = validAdmin.filter(
      (m) => !isNonMainlandAdcode(m.adcode)
    );
    if (mainlandAdmin.length === 0) {
      throw new BackendError(
        'INVALID_PARAMS',
        `「${clean}」位于港澳台或境外区域：自 2026-10-30 起高德将该区域归入境外独立计费服务，个人免费版仅支持中国大陆目的地`,
        400
      );
    }

    const dedupByAdcode = (items: DistrictApiItem[]) => {
      const seen = new Set<string>();
      return items.filter((it) => {
        if (seen.has(it.adcode)) return false;
        seen.add(it.adcode);
        return true;
      });
    };

    const cities = dedupByAdcode(
      mainlandAdmin.filter((m) => m.level === 'city')
    );
    const provinces = dedupByAdcode(
      mainlandAdmin.filter((m) => m.level === 'province')
    );
    const districts = dedupByAdcode(
      mainlandAdmin.filter((m) => m.level === 'district')
    );
    const streets = dedupByAdcode(
      mainlandAdmin.filter((m) => m.level === 'street')
    );

    // 1. 唯一地级市/副省级市命中（如 "南京" -> 南京市、"西安" -> 西安市，天然压过外省同名区与同名路）
    if (cities.length === 1) {
      const c = cities[0];
      return persistAndReturn({
        rawInput: clean,
        resolvedInput: c.name,
        spotName: c.name,
        adcode: c.adcode,
        cityName: c.name,
        districtName: '',
        level: '市',
        center: c.center,
        isTownOrSpot: false,
      });
    }

    // 2. 唯一省级/直辖市命中（如 "北京"、"上海"、"重庆" 或省名）
    if (provinces.length === 1 && cities.length === 0) {
      const p = provinces[0];
      if (DIRECT_MUNICIPALITY_ADCODES.has(p.adcode)) {
        return persistAndReturn({
          rawInput: clean,
          resolvedInput: p.name,
          spotName: p.name,
          adcode: p.adcode,
          cityName: p.name,
          districtName: '',
          level: '市',
          center: p.center,
          isTownOrSpot: false,
        });
      }
      if (p.center) {
        const reg = await reverseGeocodeRegion(p.center, signal);
        if (reg && /^\d{6}$/.test(reg.adcode)) {
          const capCity = reg.cityName || p.name;
          return persistAndReturn({
            rawInput: clean,
            resolvedInput: `${p.name}${capCity}`,
            spotName: capCity,
            adcode: reg.adcode.slice(0, 4) + '00',
            cityName: capCity,
            districtName: '',
            level: '省',
            center: p.center,
            isTownOrSpot: false,
          });
        }
      }
    }

    // 3. 区县级或乡镇街道级匹配（唯一命中直接锚定；跨城重名如 4 个“鼓楼区”或多个“沙溪镇”触发消歧）
    const prefersTownLevel = /(镇|乡|街道|古镇|古村|水乡)$/.test(clean);
    const subCandidates =
      prefersTownLevel && streets.length > 0
        ? streets
        : districts.length > 0
        ? districts
        : streets;

    if (subCandidates.length > 0) {
      const topItems = subCandidates.slice(0, 5);
      const regions = await Promise.all(
        topItems.map((it) =>
          it.center ? reverseGeocodeRegion(it.center, signal) : Promise.resolve(null)
        )
      );

      const enriched = topItems.map((it, idx) => {
        const reg = regions[idx];
        const prov = reg?.provinceName || '';
        const city = reg?.cityName || prov || it.name;
        const dist =
          it.level === 'district' ? it.name : reg?.districtName || '';
        const prefix =
          it.level === 'district'
            ? formatProvinceCityPrefix(prov, city)
            : formatProvinceCityPrefix(prov, city, dist);
        const label = prefix ? `${prefix}·${it.name}` : it.name;
        return {
          item: it,
          reg,
          city,
          dist,
          label,
        };
      });

      const byCountyOrCity = new Map<string, (typeof enriched)[number]>();
      for (const entry of enriched) {
        const key =
          entry.item.level === 'district'
            ? entry.item.adcode.slice(0, 4)
            : entry.item.adcode;
        if (!byCountyOrCity.has(key)) {
          byCountyOrCity.set(key, entry);
        }
      }
      const distinctEntries = Array.from(byCountyOrCity.values());

      let picked = distinctEntries.length === 1 ? distinctEntries[0] : null;
      let usedContextDisambiguation = false;

      if (!picked && distinctEntries.length >= 2) {
        const hinted = pickUniqueCandidateByContextHint(
          distinctEntries,
          clean,
          contextHint
        );
        if (hinted) {
          picked = hinted;
          usedContextDisambiguation = true;
        } else {
          throwAmbiguousDestination(
            clean,
            distinctEntries.map((e) => e.label)
          );
        }
      }

      if (picked) {
        const isTown = picked.item.level === 'street';
        const resolvedInput = picked.label.replace(/·/g, '');
        return persistAndReturn({
          rawInput: clean,
          resolvedInput,
          spotName: picked.item.name,
          adcode: picked.item.adcode,
          cityName: picked.city,
          districtName: picked.dist,
          level: isTown ? '乡镇' : '区县',
          center: picked.item.center,
          isTownOrSpot: Boolean(isTown && picked.item.center),
          usedContextDisambiguation,
        });
      }
    }
  }

  // 分支 D：第二级地理编码回退（覆盖“楼观新镇”、“宏村”、“兵马俑”等非标准行政建制古镇/景区）
  const geoCtx = await resolveViaGeocode(
    clean,
    clean,
    signal,
    contextHint,
    true
  );
  return persistAndReturn(geoCtx);
}

/**
 * 逆地理编码获取坐标精确所属省、市与区县（按 ~1.1km 网格缓存，用于跨市同名消歧、city/cityd 修正与县城枢纽检索）
 */
async function reverseGeocodeRegion(
  loc: Location,
  signal?: AbortSignal
): Promise<RegeoRegionInfo | null> {
  const cacheKey = `regeo:v2:${loc.lng.toFixed(2)},${loc.lat.toFixed(2)}`;
  const cached = getCachedJson<RegeoRegionInfo>(cacheKey);
  if (cached) return cached;

  try {
    const res = await callAmapRest<{ regeocode?: unknown }>(
      '/geocode/regeo',
      {
        location: `${loc.lng.toFixed(6)},${loc.lat.toFixed(6)}`,
        extensions: 'base',
      },
      signal
    );
    const regeo = cleanObj(res.regeocode);
    const comp = cleanObj(regeo?.addressComponent);
    if (!comp) return null;

    const adcode = cleanStr(comp.adcode);
    const citycode = cleanStr(comp.citycode);
    const provinceName = cleanStr(comp.province);
    const cityName = cleanStr(comp.city) || provinceName;
    const districtName = cleanStr(comp.district);
    if (!adcode && !citycode && !cityName) return null;

    const info: RegeoRegionInfo = {
      adcode,
      citycode,
      provinceName,
      cityName,
      districtName,
    };
    setCachedJson(cacheKey, info, TTL_POI);
    return info;
  } catch {
    return null;
  }
}

/**
 * 在远郊景区/起点周边 38km 内查找最近的火车站、高铁站或长途汽车客运站（高德分类 150200|150400）
 */
async function findNearestTransitHubs(
  center: Location,
  adcode: string,
  maxRadiusMeters: number,
  signal?: AbortSignal
): Promise<TransitHubCandidate[]> {
  const safeRadius = Math.min(50_000, Math.max(3000, Math.round(maxRadiusMeters)));
  const cacheKey = `hubs:v1:${center.lng.toFixed(3)},${center.lat.toFixed(3)}:${safeRadius}`;
  const cached = getCachedJson<TransitHubCandidate[]>(cacheKey);
  if (cached) return cached;

  try {
    const res = await callAmapRest<{ pois?: unknown }>(
      '/place/around',
      {
        location: `${center.lng.toFixed(6)},${center.lat.toFixed(6)}`,
        radius: safeRadius,
        keywords: '火车站|高铁站|汽车站|客运站',
        types: '150200|150400',
        city: /^\d{6}$/.test(adcode) ? adcode : undefined,
        offset: 8,
        page: 1,
        extensions: 'base',
      },
      signal
    );

    const excludeNoiseRe = /(停车场|代售点|取票|售票处|警务|公厕|卫生间|洗手间|超市|便利店)/;
    const hubs: TransitHubCandidate[] = [];
    for (const rawItem of cleanArr(res.pois)) {
      const obj = cleanObj(rawItem);
      if (!obj) continue;
      const name = cleanStr(obj.name);
      const poiId = cleanStr(obj.id);
      const loc = parseLngLatPair(obj.location);
      if (!name || !poiId || !loc || excludeNoiseRe.test(name)) continue;
      hubs.push({ poiId, name, location: loc });
    }

    setCachedJson(cacheKey, hubs, TTL_POI);
    return hubs;
  } catch {
    return [];
  }
}

function normalizeAmapImageUrl(val: unknown): string | undefined {
  const url = cleanOptionalStr(val);
  if (!url) return undefined;
  return url.startsWith('http://') ? `https://${url.slice(7)}` : url;
}

const FREE_OPEN_BLOCK_RE =
  /(步行街|商业街|特色商业街|城市广场|商场|购物中心|综合市场|百货)/;
const PAID_VENUE_KEEP_RE =
  /(景区|风景区|博物|故居|乐园|海底|世界|剧场|演艺|游船|索道|温泉|动物园|植物园)/;

function sanitizePoiCost(
  rawType: string,
  shortCategory: string,
  name: string,
  rawCost: number | undefined
): number | undefined {
  if (rawCost === undefined || rawCost < 0) return undefined;
  if (rawType.includes('餐饮服务') || rawType.includes('住宿服务')) {
    return rawCost;
  }
  if (
    rawType.includes('购物服务') ||
    ((FREE_OPEN_BLOCK_RE.test(shortCategory) || FREE_OPEN_BLOCK_RE.test(name)) &&
      !PAID_VENUE_KEEP_RE.test(name))
  ) {
    return 0;
  }
  return rawCost;
}

function mapRawPoiToItem(rawInput: unknown): POIItem | null {
  const raw = cleanObj(rawInput);
  if (!raw) return null;

  const loc = parseLngLatPair(raw.location);
  const name = cleanStr(raw.name);
  const poiId = cleanStr(raw.id);
  if (!loc || !name || !poiId) return null;

  const bizExt = cleanObj(raw.biz_ext);
  const photosArr = cleanArr(raw.photos);
  const firstPhoto = photosArr
    .map((p) => normalizeAmapImageUrl(cleanObj(p)?.url))
    .find(Boolean);

  const rawType = cleanStr(raw.type);
  if (
    /(摄影冲印|房产中介|搬家公司|丧葬|驾校|汽车维修|维修站点|图文快印|公共厕所)/.test(
      rawType
    )
  ) {
    return null;
  }
  const shortCategory = rawType ? rawType.split(';').slice(-1)[0] : '地点';
  const adname = cleanStr(raw.adname);
  const rawAddr = cleanStr(raw.address);
  const addr = rawAddr
    ? adname && !rawAddr.startsWith(adname)
      ? `${adname}·${rawAddr}`
      : rawAddr
    : `${cleanStr(raw.cityname)}${adname}${name}`;

  return {
    poi_id: poiId,
    name,
    category: shortCategory || '景点',
    address: addr,
    location: loc,
    rating: cleanOptionalNum(bizExt?.rating),
    cost: sanitizePoiCost(
      rawType,
      shortCategory,
      name,
      cleanOptionalNum(bizExt?.cost)
    ),
    image_url: firstPhoto,
    tel: cleanOptionalStr(raw.tel),
    open_time:
      cleanOptionalStr(bizExt?.open_time) ??
      cleanOptionalStr(bizExt?.opentime2),
  };
}

/** [5] 搜索高德真实 POI */
export async function searchAmapPois(
  query: POISearchQuery & { radiusMeters?: number },
  signal?: AbortSignal
): Promise<POIItem[]> {
  const limit = Math.min(20, Math.max(1, query.limit ?? 10));
  const cleanKw = query.keywords.trim();
  const destCtx = await resolveDestinationContext(query.city, signal);
  const explicitCenter = query.location ? parseLngLatPair(query.location) : null;
  const locCenter =
    explicitCenter ?? (destCtx.isTownOrSpot ? destCtx.center ?? null : null);
  const radius = Math.min(
    50_000,
    Math.max(1000, query.radiusMeters ?? (explicitCenter ? 5000 : 15_000))
  );

  const cacheKey = `poi:v5:${destCtx.adcode}:${cleanKw}:${
    locCenter ? `${locCenter.lng.toFixed(4)},${locCenter.lat.toFixed(4)}:${radius}` : ''
  }:${limit}`;
  const cached = getCachedJson<POIItem[]>(cacheKey);
  if (cached) return cached;

  let rawRes = locCenter
    ? await callAmapRest<{ pois?: unknown }>(
        '/place/around',
        {
          keywords: cleanKw,
          location: `${locCenter.lng.toFixed(6)},${locCenter.lat.toFixed(6)}`,
          city: destCtx.adcode,
          radius,
          offset: limit,
          page: 1,
          extensions: 'all',
        },
        signal
      )
    : await callAmapRest<{ pois?: unknown }>(
        '/place/text',
        {
          keywords: cleanKw,
          city: destCtx.adcode,
          citylimit: 'true',
          offset: limit,
          page: 1,
          extensions: 'all',
        },
        signal
      );

  let items = cleanArr(rawRes.pois)
    .map(mapRawPoiToItem)
    .filter((item): item is POIItem => item !== null);

  if (items.length < 2 && locCenter && !explicitCenter) {
    rawRes = await callAmapRest<{ pois?: unknown }>(
      '/place/text',
      {
        keywords: cleanKw,
        city: destCtx.adcode,
        citylimit: 'true',
        offset: limit,
        page: 1,
        extensions: 'all',
      },
      signal
    );
    const countyItems = cleanArr(rawRes.pois)
      .map(mapRawPoiToItem)
      .filter((item): item is POIItem => item !== null);
    const seen = new Set(items.map((x) => x.poi_id));
    for (const ci of countyItems) {
      if (!seen.has(ci.poi_id)) {
        items.push(ci);
        seen.add(ci.poi_id);
      }
    }
    items = items.slice(0, limit);
  }

  if (items.length > 0) {
    setCachedJson(cacheKey, items, TTL_POI);
  }
  return items;
}

/** [5.1] 按城市名检索机场 */
export interface AmapAirportCandidate {
  name: string;
  address: string;
  location: { lng: number; lat: number };
}

/**
 * 机场检索必须用「城市名」而不是区级 adcode：
 * 高德对 310100 这类区级 adcode + citylimit 会退化为全国检索（上海会返回北京机场）。
 */
export async function searchAmapAirports(
  cityName: string,
  signal?: AbortSignal
): Promise<AmapAirportCandidate[]> {
  const cleanCity = cityName.trim();
  if (!cleanCity) return [];

  const cacheKey = `airport:v1:${cleanCity}`;
  const cached = getCachedJson<AmapAirportCandidate[]>(cacheKey);
  if (cached) return cached;

  const rawRes = await callAmapRest<{ pois?: unknown }>(
    '/place/text',
    {
      keywords: '机场',
      city: cleanCity,
      citylimit: 'true',
      offset: 10,
      page: 1,
      extensions: 'all',
    },
    signal
  );

  const candidates = cleanArr(rawRes.pois)
    .map(mapRawPoiToItem)
    .filter((item): item is POIItem => item !== null)
    .filter(
      (item) =>
        isValidCoord(item.location) &&
        (item.category.includes('机场') || item.name.includes('机场'))
    )
    .map((item) => ({
      name: item.name,
      address: item.address,
      location: item.location,
    }));

  if (candidates.length > 0) {
    setCachedJson(cacheKey, candidates, TTL_POI);
  }
  return candidates;
}

/** [6] 查询单个高德 POI 详情 */
export async function getAmapPoiDetail(
  poiId: string,
  signal?: AbortSignal
): Promise<POIDetail> {
  const cleanId = poiId.trim();
  if (!cleanId) {
    throw new BackendError('INVALID_PARAMS', 'poi_id 不能为空', 400);
  }

  const cacheKey = `poi_detail:v3:${cleanId}`;
  const cached = getCachedJson<POIDetail>(cacheKey);
  if (cached) return cached;

  const rawRes = await callAmapRest<{ pois?: unknown }>(
    '/place/detail',
    { id: cleanId },
    signal
  );

  const raw = cleanObj(cleanArr(rawRes.pois)[0]);
  const base = raw ? mapRawPoiToItem(raw) : null;
  if (!raw || !base) {
    throw new BackendError('INVALID_PARAMS', `未找到 POI (${cleanId}) 的高德详情`, 404);
  }

  const bizExt = cleanObj(raw.biz_ext);
  const photos = cleanArr(raw.photos)
    .map((p) => normalizeAmapImageUrl(cleanObj(p)?.url))
    .filter((u): u is string => Boolean(u));

  const detail: POIDetail = {
    ...base,
    photos,
    open_time:
      cleanOptionalStr(bizExt?.open_time) ??
      cleanOptionalStr(bizExt?.opentime2),
    business_area: cleanOptionalStr(raw.business_area),
  };

  setCachedJson(cacheKey, detail, TTL_POI);
  return detail;
}

/** [7] 查询城市/区县/古镇未来 4 天天气预报 */
export async function getAmapWeather(
  city: string,
  signal?: AbortSignal
): Promise<WeatherInfo[]> {
  const cleanCity = city.trim();
  if (!cleanCity) {
    throw new BackendError('INVALID_PARAMS', 'city 参数不能为空', 400);
  }

  const destCtx = await resolveDestinationContext(cleanCity, signal);
  const cacheKey = `weather:v2:${destCtx.adcode}`;
  const cached = getCachedJson<WeatherInfo[]>(cacheKey);
  if (cached) return cached;

  const raw = await callAmapRest<{ forecasts?: unknown }>(
    '/weather/weatherInfo',
    { city: destCtx.adcode, extensions: 'all' },
    signal
  );

  const firstForecast = cleanObj(cleanArr(raw.forecasts)[0]);
  const casts = cleanArr(firstForecast?.casts);

  const list: WeatherInfo[] = casts.map((rawCast) => {
    const c = cleanObj(rawCast) ?? {};
    return {
      date: cleanStr(c.date) || new Date().toISOString().slice(0, 10),
      day_weather: cleanStr(c.dayweather) || '多云',
      night_weather: cleanStr(c.nightweather) || '多云',
      day_temp: cleanIntTemp(c.daytemp, 22),
      night_temp: cleanIntTemp(c.nighttemp, 15),
      wind_direction: cleanStr(c.daywind) || '微风',
      wind_power: cleanStr(c.daypower) ? `${cleanStr(c.daypower)}级` : '≤3级',
    };
  });

  if (list.length > 0) {
    setCachedJson(cacheKey, list, TTL_WEATHER);
  }
  return list;
}

type LegResult = Omit<RouteSegment, 'from_index' | 'to_index'>;

function formatShortWalkLabel(meters: number): string {
  return meters >= 1000
    ? `步行 ${(meters / 1000).toFixed(1)}km`
    : `步行 ${Math.round(meters)}m`;
}

function isSubwayBusline(busline: Record<string, unknown>): boolean {
  const lineType = cleanStr(busline.type);
  const lineName = cleanStr(busline.name);
  return (
    lineType.includes('地铁') ||
    lineType.includes('轻轨') ||
    /^(地铁|轨道交通)/.test(lineName) ||
    /地铁\d+号线/.test(lineName)
  );
}

function parseTransitPlanCandidate(transitInput: unknown): {
  poly: Location[];
  steps: RouteTransferStep[];
  hasSubway: boolean;
  hasBus: boolean;
  hasRailway: boolean;
  summaryLabels: string[];
} {
  const transitObj = cleanObj(transitInput) ?? {};
  const segments = cleanArr(transitObj.segments);

  const polyChunks: string[] = [];
  const steps: RouteTransferStep[] = [];
  const summaryLabels: string[] = [];
  let hasSubway = false;
  let hasBus = false;
  let hasRailway = false;

  for (const rawSeg of segments) {
    const seg = cleanObj(rawSeg);
    if (!seg) continue;

    // 1. 步行接驳段（使用 cleanObj 免疫高德 seg.walking = [] 空数组陷阱）
    const walk = cleanObj(seg.walking);
    if (walk) {
      for (const rawWs of cleanArr(walk.steps)) {
        const ws = cleanObj(rawWs);
        const pl = cleanStr(ws?.polyline);
        if (pl) polyChunks.push(pl);
      }
      const walkDist = cleanOptionalNum(walk.distance) ?? 0;
      const walkDur = cleanOptionalNum(walk.duration);
      if (walkDist >= 60) {
        steps.push({
          kind: 'walk',
          label: formatShortWalkLabel(walkDist),
          distance: Math.round(walkDist),
          duration: walkDur ? Math.round(walkDur) : undefined,
        });
      }
    }

    // 2. 地铁或地面公交段
    const bus = cleanObj(seg.bus);
    const firstBusLine = cleanObj(cleanArr(bus?.buslines)[0]);
    if (firstBusLine) {
      const pl = cleanStr(firstBusLine.polyline);
      if (pl) polyChunks.push(pl);

      const rawName = cleanStr(firstBusLine.name);
      const shortName = rawName.split('(')[0].trim() || rawName || '公共交通';
      const subway = isSubwayBusline(firstBusLine);
      if (subway) hasSubway = true;
      else hasBus = true;

      const depStop = cleanObj(firstBusLine.departure_stop);
      const arrStop = cleanObj(firstBusLine.arrival_stop);
      const entrance = cleanObj(seg.entrance);
      const exit = cleanObj(seg.exit);

      const depName = cleanStr(depStop?.name);
      const arrName = cleanStr(arrStop?.name);
      const entranceName = cleanStr(entrance?.name);
      const exitName = cleanStr(exit?.name);
      const viaNum = cleanOptionalNum(firstBusLine.via_num);
      const lineDist = cleanOptionalNum(firstBusLine.distance);
      const lineDur = cleanOptionalNum(firstBusLine.duration);

      steps.push({
        kind: subway ? 'subway' : 'bus',
        label: shortName,
        from_stop: depName
          ? entranceName
            ? `${depName} (${entranceName}进)`
            : depName
          : undefined,
        to_stop: arrName
          ? exitName
            ? `${arrName} (${exitName}出)`
            : arrName
          : undefined,
        stop_count: viaNum !== undefined ? viaNum + 1 : undefined,
        distance: lineDist ? Math.round(lineDist) : undefined,
        duration: lineDur ? Math.round(lineDur) : undefined,
      });
      summaryLabels.push(shortName);
    }

    // 3. 跨区县/跨城火车高铁段
    const rail = cleanObj(seg.railway);
    if (rail && (cleanStr(rail.name) || cleanStr(rail.trip))) {
      hasRailway = true;
      const tripCode = cleanStr(rail.trip) || cleanStr(rail.name);
      const depStop = cleanObj(rail.departure_stop);
      const arrStop = cleanObj(rail.arrival_stop);
      const depName = cleanStr(depStop?.name);
      const arrName = cleanStr(arrStop?.name);
      const depLoc = parseLngLatPair(depStop?.location);
      const arrLoc = parseLngLatPair(arrStop?.location);

      const railCoords: string[] = [];
      if (depLoc) railCoords.push(`${depLoc.lng},${depLoc.lat}`);
      for (const rawVs of cleanArr(rail.via_stop)) {
        const vLoc = parseLngLatPair(cleanObj(rawVs)?.location);
        if (vLoc) railCoords.push(`${vLoc.lng},${vLoc.lat}`);
      }
      if (arrLoc) railCoords.push(`${arrLoc.lng},${arrLoc.lat}`);
      if (railCoords.length >= 2) {
        polyChunks.push(railCoords.join(';'));
      }

      const railDist = cleanOptionalNum(rail.distance);
      const railDur = cleanOptionalNum(rail.time);
      const fmtStation = (s: string) => (s ? (s.endsWith('站') ? s : `${s}站`) : undefined);

      steps.push({
        kind: 'railway',
        label: `火车/动车 ${tripCode}`,
        from_stop: fmtStation(depName),
        to_stop: fmtStation(arrName),
        distance: railDist ? Math.round(railDist) : undefined,
        duration: railDur ? Math.round(railDur) : undefined,
      });
      summaryLabels.push(`火车${tripCode}`);
    }
  }

  return {
    poly: parseAndSimplifyPolyline(polyChunks),
    steps,
    hasSubway,
    hasBus,
    hasRailway,
    summaryLabels,
  };
}

function isPurePublicLeg(leg: LegResult): boolean {
  if (leg.is_straight_fallback) return false;
  if (leg.mode !== 'subway' && leg.mode !== 'bus') return false;
  const steps = leg.steps ?? [];
  return steps.some((s) => s.kind === 'subway' || s.kind === 'bus' || s.kind === 'railway');
}

/**
 * 第二级求解器：当远郊景区因末段无村镇公交导致高德返回 transits: []（或铁路站缺口 > 3km）时，
 * 自动搜索景区 38km 内最近的火车站/客运汽车站作为枢纽 Hub，规划「公共交通至枢纽 + 出站打车至景区」（或反向）两段式真实联程路线
 */
async function tryHubRelayTransit(params: {
  from: Location;
  to: Location;
  mode: TransportMode;
  origCityKey: string;
  destCityKey: string;
  origAdcode: string;
  destAdcode: string;
  straightMeters: number;
  signal?: AbortSignal;
}): Promise<LegResult | null> {
  const {
    from,
    to,
    mode,
    origCityKey,
    destCityKey,
    origAdcode,
    destAdcode,
    straightMeters,
    signal,
  } = params;

  const maxTaxiMeters = Math.min(38_000, Math.round(straightMeters * 0.65));

  // 方向 A：起点 -> [公共交通] -> 终点区县枢纽站 -> [出站打车] -> 远郊景区终点
  const destHubs = await findNearestTransitHubs(to, destAdcode, maxTaxiMeters, signal);
  const pickedDestHub = destHubs.find((h) => {
    const hubToDest = haversineMeters(h.location, to);
    const origToHub = haversineMeters(from, h.location);
    return hubToDest >= 700 && hubToDest <= maxTaxiMeters && origToHub >= 4000;
  });

  if (pickedDestHub) {
    const transitLeg = await planSingleLegRoute(
      from,
      pickedDestHub.location,
      mode,
      origCityKey,
      signal,
      { allowHubRelay: false, destCityOverride: destCityKey }
    );
    if (isPurePublicLeg(transitLeg)) {
      const taxiLeg = await planSingleLegRoute(
        pickedDestHub.location,
        to,
        'driving',
        destCityKey,
        signal,
        { allowHubRelay: false }
      );
      if (!taxiLeg.is_straight_fallback) {
        const taxiKm = (taxiLeg.distance / 1000).toFixed(1);
        const relayStep: RouteTransferStep = {
          kind: 'driving',
          label: `出「${pickedDestHub.name}」打车 ${taxiKm}km`,
          from_stop: pickedDestHub.name,
          distance: taxiLeg.distance,
          duration: taxiLeg.duration,
        };
        const prefixNote = transitLeg.fallback_reason ? `${transitLeg.fallback_reason}；` : '';
        return {
          mode: transitLeg.mode,
          distance: transitLeg.distance + taxiLeg.distance,
          duration: transitLeg.duration + taxiLeg.duration,
          instruction: `${transitLeg.instruction || '公共交通'} → 出${pickedDestHub.name}打车 ${taxiKm}km`,
          steps: [...(transitLeg.steps ?? []), relayStep],
          fallback_reason: `${prefixNote}景区末段无直达公交，已自动规划「公共交通至${pickedDestHub.name} + 出站打车 ${taxiKm}km」联程方案`,
          path: simplifyLocationsWithCap([...transitLeg.path, ...taxiLeg.path], 400),
        };
      }
    }
  }

  // 方向 B：远郊景区起点 -> [打车至区县枢纽站] -> 起点枢纽站 -> [公共交通] -> 终点
  const origHubs = await findNearestTransitHubs(from, origAdcode, maxTaxiMeters, signal);
  const pickedOrigHub = origHubs.find((h) => {
    const origToHub = haversineMeters(from, h.location);
    const hubToDest = haversineMeters(h.location, to);
    return origToHub >= 700 && origToHub <= maxTaxiMeters && hubToDest >= 4000;
  });

  if (pickedOrigHub) {
    const transitLeg = await planSingleLegRoute(
      pickedOrigHub.location,
      to,
      mode,
      origCityKey,
      signal,
      { allowHubRelay: false, destCityOverride: destCityKey }
    );
    if (isPurePublicLeg(transitLeg)) {
      const taxiLeg = await planSingleLegRoute(
        from,
        pickedOrigHub.location,
        'driving',
        origCityKey,
        signal,
        { allowHubRelay: false }
      );
      if (!taxiLeg.is_straight_fallback) {
        const taxiKm = (taxiLeg.distance / 1000).toFixed(1);
        const relayStep: RouteTransferStep = {
          kind: 'driving',
          label: `打车 ${taxiKm}km 至「${pickedOrigHub.name}」`,
          to_stop: pickedOrigHub.name,
          distance: taxiLeg.distance,
          duration: taxiLeg.duration,
        };
        const suffixNote = transitLeg.fallback_reason ? `（${transitLeg.fallback_reason}）` : '';
        return {
          mode: transitLeg.mode,
          distance: taxiLeg.distance + transitLeg.distance,
          duration: taxiLeg.duration + transitLeg.duration,
          instruction: `打车至${pickedOrigHub.name} → ${transitLeg.instruction || '公共交通'}`,
          steps: [relayStep, ...(transitLeg.steps ?? [])],
          fallback_reason: `景区起点无公交站，已自动规划「打车 ${taxiKm}km 至${pickedOrigHub.name} + 换乘公共交通」联程方案${suffixNote}`,
          path: simplifyLocationsWithCap([...taxiLeg.path, ...transitLeg.path], 400),
        };
      }
    }
  }

  return null;
}

/**
 * 单段两点高德真实道路路径规划（含三级公共交通空数组求解：跨市 city/cityd 修正 -> 县城枢纽两段式接驳 -> 公路折线终极保底）
 */
export async function planSingleLegRoute(
  from: Location,
  to: Location,
  mode: TransportMode,
  city: string,
  signal?: AbortSignal,
  internalOpts?: {
    allowHubRelay?: boolean;
    destCityOverride?: string;
    fastBatch?: boolean;
  }
): Promise<LegResult> {
  const allowHubRelay = internalOpts?.allowHubRelay ?? true;
  const fastBatch = internalOpts?.fastBatch ?? false;
  const amapCallOpts: AmapRestCallOptions | undefined = fastBatch
    ? { timeoutMs: 10_000, maxNetworkRetries: 1 }
    : { timeoutMs: 15_000, maxNetworkRetries: 1 };
  const straightMeters = haversineMeters(from, to);

  if (straightMeters < 25) {
    return {
      mode: 'walking',
      distance: straightMeters,
      duration: 60,
      instruction: '两处紧邻，步行即达',
      steps: [
        {
          kind: 'walk',
          label: '两处紧邻，步行即达',
          distance: straightMeters,
          duration: 60,
        },
      ],
      path: [from, to],
    };
  }

  const isPublicMode = mode === 'subway' || mode === 'bus' || mode === 'transit';

  // 多日长行程批量合成时：<500m 邻近点（如苏博->拙政园 218m）直接生成街区步行段，省去大量低价值网络请求
  if (fastBatch && (mode === 'walking' || isPublicMode) && straightMeters < 500) {
    const walkDist = Math.max(40, Math.round(straightMeters * 1.22));
    const walkDur = Math.max(60, Math.round(walkDist / 1.25));
    const mins = Math.max(1, Math.round(walkDur / 60));
    return {
      mode: 'walking',
      distance: walkDist,
      duration: walkDur,
      instruction: `沿街步行约 ${mins} 分钟`,
      steps: [
        {
          kind: 'walk',
          label: `${formatShortWalkLabel(walkDist)}（约 ${mins} 分钟）`,
          distance: walkDist,
          duration: walkDur,
        },
      ],
      ...(isPublicMode
        ? { fallback_reason: '两站相距不足 500 米，步行即可直达' }
        : {}),
      path: [from, to],
    };
  }

  if (mode === 'walking' && straightMeters > 95_000) {
    const drivingFallback = await planSingleLegRoute(from, to, 'driving', city, signal, {
      allowHubRelay: false,
      fastBatch,
    });
    return {
      ...drivingFallback,
      fallback_reason: '两站相距超过 95km 超出步行上限，已自动切换为打车/自驾公路路线',
    };
  }

  if (isPublicMode && straightMeters < 650) {
    const walkLeg = await planSingleLegRoute(from, to, 'walking', city, signal, {
      allowHubRelay: false,
      fastBatch,
    });
    return {
      ...walkLeg,
      fallback_reason: '两站相距不足 650 米，无需乘车，已自动转为步行直达',
    };
  }

  let transitCityParam = city || '北京';
  if (isPublicMode && city && !/^\d{3,6}$/.test(city)) {
    try {
      const ctx = await resolveDestinationContext(city, signal);
      transitCityParam = ctx.cityName || ctx.adcode;
    } catch {
      transitCityParam = city;
    }
  }
  const destTransitCityParam = internalOpts?.destCityOverride || transitCityParam;

  const originStr = `${from.lng.toFixed(6)},${from.lat.toFixed(6)}`;
  const destStr = `${to.lng.toFixed(6)},${to.lat.toFixed(6)}`;
  const cacheKey = `route:v3:${mode}:${transitCityParam}->${destTransitCityParam}:${
    allowHubRelay ? 'hub1' : 'hub0'
  }:${from.lng.toFixed(5)},${from.lat.toFixed(5)}->${to.lng.toFixed(5)},${to.lat.toFixed(5)}`;

  const cached = getCachedJson<LegResult>(cacheKey);
  if (cached) return cached;

  try {
    if (mode === 'walking') {
      const res = await callAmapRest<{ route?: unknown }>(
        '/direction/walking',
        { origin: originStr, destination: destStr },
        signal,
        0,
        amapCallOpts
      );
      const routeObj = cleanObj(res.route);
      const firstPath = cleanObj(cleanArr(routeObj?.paths)[0]);
      const rawSteps = cleanArr(firstPath?.steps);
      const poly = parseAndSimplifyPolyline(
        rawSteps.map((s) => cleanStr(cleanObj(s)?.polyline))
      );
      if (poly.length >= 2) {
        const distance = Math.round(Number(firstPath?.distance) || straightMeters);
        const duration = Math.round(
          Number(firstPath?.duration) || Math.round(distance / 1.25)
        );
        const mins = Math.max(1, Math.round(duration / 60));
        const out: LegResult = {
          mode: 'walking',
          distance,
          duration,
          instruction: `沿街步行约 ${mins} 分钟`,
          steps: [
            {
              kind: 'walk',
              label: `${formatShortWalkLabel(distance)}（约 ${mins} 分钟）`,
              distance,
              duration,
            },
          ],
          path: poly,
        };
        setCachedJson(cacheKey, out, TTL_ROUTE);
        return out;
      }
    } else if (isPublicMode) {
      const strategy = mode === 'bus' ? 5 : 0;
      let res = await callAmapRest<{ route?: unknown }>(
        '/direction/transit/integrated',
        {
          origin: originStr,
          destination: destStr,
          city: transitCityParam,
          cityd: destTransitCityParam,
          strategy,
          extensions: 'base',
        },
        signal,
        0,
        amapCallOpts
      );

      let routeObj = cleanObj(res.route);
      let transits = cleanArr(routeObj?.transits);
      let origReg: RegeoRegionInfo | null = null;
      let destReg: RegeoRegionInfo | null = null;

      // 第一级空数组求解：若 >= 10km 且首次返回空 transits: []，逆地理编码核查起终点是否跨城市并填入真实 city/cityd 重试（长行程批量模式下跳过级联探测）
      if (!fastBatch && transits.length === 0 && straightMeters >= 10_000) {
        [origReg, destReg] = await Promise.all([
          reverseGeocodeRegion(from, signal),
          reverseGeocodeRegion(to, signal),
        ]);
        const realOrigCity = origReg?.citycode || origReg?.cityName || transitCityParam;
        const realDestCity = destReg?.citycode || destReg?.cityName || destTransitCityParam;
        if (
          realOrigCity &&
          realDestCity &&
          (realOrigCity !== transitCityParam || realDestCity !== destTransitCityParam)
        ) {
          res = await callAmapRest<{ route?: unknown }>(
            '/direction/transit/integrated',
            {
              origin: originStr,
              destination: destStr,
              city: realOrigCity,
              cityd: realDestCity,
              strategy,
              extensions: 'all',
            },
            signal
          );
          routeObj = cleanObj(res.route);
          transits = cleanArr(routeObj?.transits);
        }
      }

      // 第二级空数组求解：若仍为 transits: [] 且距离 >= 12km，尝试「县城火车站/汽车站枢纽 + 末段打车接驳」两段式联程
      if (transits.length === 0) {
        if (allowHubRelay && straightMeters >= 12_000) {
          if (!origReg || !destReg) {
            [origReg, destReg] = await Promise.all([
              reverseGeocodeRegion(from, signal),
              reverseGeocodeRegion(to, signal),
            ]);
          }
          const relayed = await tryHubRelayTransit({
            from,
            to,
            mode,
            origCityKey: origReg?.citycode || origReg?.cityName || transitCityParam,
            destCityKey: destReg?.citycode || destReg?.cityName || destTransitCityParam,
            origAdcode: origReg?.adcode || '',
            destAdcode: destReg?.adcode || '',
            straightMeters,
            signal,
          });
          if (relayed) {
            setCachedJson(cacheKey, relayed, TTL_ROUTE);
            return relayed;
          }
        }

        // 第三级终极保底：近距回退步行贴路，远距回退打车/包车真实公路贴路
        if (straightMeters < 3500) {
          const walkLeg = await planSingleLegRoute(from, to, 'walking', city, signal, {
            allowHubRelay: false,
            fastBatch,
          });
          const out: LegResult = {
            ...walkLeg,
            fallback_reason:
              mode === 'subway'
                ? '该短途无直达地铁/公交，已自动切换为步行贴路路线'
                : '该短途暂无合适直达公交，已自动切换为步行贴路路线',
          };
          setCachedJson(cacheKey, out, TTL_ROUTE);
          return out;
        }
        const driveLeg = await planSingleLegRoute(from, to, 'driving', city, signal, {
          allowHubRelay: false,
          fastBatch,
        });
        const out: LegResult = {
          ...driveLeg,
          fallback_reason:
            mode === 'subway'
              ? '该路段无地铁、公交或区县客运枢纽覆盖，已自动切换为打车/包车公路路线'
              : '远郊及周边枢纽暂无直达公共交通，已自动切换为打车/包车公路路线',
        };
        setCachedJson(cacheKey, out, TTL_ROUTE);
        return out;
      }

      const parsedCandidates = transits
        .slice(0, 5)
        .map((t) => ({ raw: cleanObj(t) ?? {}, parsed: parseTransitPlanCandidate(t) }));

      let chosen = parsedCandidates[0];
      let fallbackReason: string | undefined;
      let actualMode: TransportMode = mode;

      if (mode === 'subway') {
        const withSubway = parsedCandidates.find((c) => c.parsed.hasSubway);
        if (withSubway) {
          chosen = withSubway;
          actualMode = 'subway';
        } else {
          chosen = parsedCandidates[0];
          actualMode = 'bus';
          fallbackReason = '当前城市或路段暂无地铁覆盖，已自动切换为地面公交方案';
        }
      } else if (mode === 'bus') {
        const pureBus = parsedCandidates.find((c) => !c.parsed.hasSubway);
        chosen = pureBus ?? parsedCandidates[0];
        actualMode = 'bus';
      } else {
        actualMode = chosen.parsed.hasSubway ? 'subway' : 'bus';
      }

      const { poly, steps, hasRailway, summaryLabels } = chosen.parsed;
      const startGap = poly.length > 0 ? haversineMeters(from, poly[0]) : Number.POSITIVE_INFINITY;
      const endGap =
        poly.length > 0
          ? haversineMeters(poly[poly.length - 1], to)
          : Number.POSITIVE_INFINITY;

      // 首尾锚点缺口 > 3km 时，同样优先尝试第二级枢纽接驳把断头补齐，再兜底全程打车
      if (poly.length < 2 || startGap > 3000 || endGap > 3000) {
        if (allowHubRelay && straightMeters >= 12_000) {
          if (!origReg || !destReg) {
            [origReg, destReg] = await Promise.all([
              reverseGeocodeRegion(from, signal),
              reverseGeocodeRegion(to, signal),
            ]);
          }
          const relayed = await tryHubRelayTransit({
            from,
            to,
            mode,
            origCityKey: origReg?.citycode || origReg?.cityName || transitCityParam,
            destCityKey: destReg?.citycode || destReg?.cityName || destTransitCityParam,
            origAdcode: origReg?.adcode || '',
            destAdcode: destReg?.adcode || '',
            straightMeters,
            signal,
          });
          if (relayed) {
            setCachedJson(cacheKey, relayed, TTL_ROUTE);
            return relayed;
          }
        }

        const maxGapKm = Math.max(3, Math.round(Math.max(startGap, endGap) / 1000));
        const driveLeg = await planSingleLegRoute(from, to, 'driving', city, signal, {
          allowHubRelay: false,
          fastBatch,
        });
        const out: LegResult = {
          ...driveLeg,
          fallback_reason: hasRailway
            ? `跨区县公共交通需绕行铁路且距景区/站点约 ${maxGapKm}km 无公交接驳，已自动切换为打车/包车公路路线`
            : `起终点距最近公交站约 ${maxGapKm}km 无接驳线路，已自动切换为打车/包车公路路线`,
        };
        setCachedJson(cacheKey, out, TTL_ROUTE);
        return out;
      }

      const distance = Math.round(
        Number(chosen.raw.distance) ||
          Number(routeObj?.distance) ||
          Math.round(straightMeters * 1.3)
      );
      const duration = Math.round(
        Number(chosen.raw.duration) || Math.round(distance / 5.2)
      );

      const instruction =
        summaryLabels.length > 0
          ? `乘坐 ${summaryLabels.join(' → ')}`
          : `公共交通约 ${Math.max(1, Math.round(duration / 60))} 分钟`;

      const out: LegResult = {
        mode: actualMode,
        distance,
        duration,
        instruction,
        steps:
          steps.length > 0
            ? steps
            : [
                {
                  kind: actualMode === 'subway' ? 'subway' : 'bus',
                  label: instruction,
                  distance,
                  duration,
                },
              ],
        fallback_reason: fallbackReason,
        path: poly,
      };
      setCachedJson(cacheKey, out, TTL_ROUTE);
      return out;
    } else {
      const res = await callAmapRest<{ route?: unknown }>(
        '/direction/driving',
        { origin: originStr, destination: destStr, extensions: 'base' },
        signal,
        0,
        amapCallOpts
      );
      const routeObj = cleanObj(res.route);
      const firstPath = cleanObj(cleanArr(routeObj?.paths)[0]);
      const rawSteps = cleanArr(firstPath?.steps);
      const poly = parseAndSimplifyPolyline(
        rawSteps.map((s) => cleanStr(cleanObj(s)?.polyline))
      );
      if (poly.length >= 2) {
        const distance = Math.round(
          Number(firstPath?.distance) || Math.round(straightMeters * 1.28)
        );
        const duration = Math.round(
          Number(firstPath?.duration) || Math.round(distance / 8.5)
        );
        const tolls = cleanOptionalNum(firstPath?.tolls);
        const mins = Math.max(1, Math.round(duration / 60));
        const tollNote = tolls && tolls > 0 ? `（过路费 ¥${tolls}）` : '';
        const out: LegResult = {
          mode: 'driving',
          distance,
          duration,
          instruction: `打车/自驾约 ${mins} 分钟${tollNote}`,
          steps: [
            {
              kind: 'driving',
              label: `打车/自驾 ${(distance / 1000).toFixed(1)}km${tollNote}`,
              distance,
              duration,
            },
          ],
          path: poly,
        };
        setCachedJson(cacheKey, out, TTL_ROUTE);
        return out;
      }
    }
  } catch (err) {
    if (
      err instanceof BackendError &&
      (err.code === 'AMAP_AUTH_FAILED' ||
        err.code === 'MISSING_CONFIG' ||
        err.code === 'AMAP_RATE_LIMIT')
    ) {
      throw err;
    }
  }

  const estDist = Math.max(100, Math.round(straightMeters * 1.28));
  const speed = mode === 'walking' ? 1.25 : isPublicMode ? 5.5 : 8.5;
  const estDur = Math.max(60, Math.round(estDist / speed));
  return {
    mode,
    distance: estDist,
    duration: estDur,
    instruction: '两地间暂无陆路导航路网，按直线距离估算',
    fallback_reason: '两地间暂无高德陆路导航路网（如跨海/景区内部封闭区），仅显示直线方位参考',
    is_straight_fallback: true,
    path: [from, to],
  };
}

/** [4] 多点顺序真实道路路径规划 */
export async function calculateMultiPointRoute(
  req: RouteCalcRequest,
  signal?: AbortSignal,
  opts?: { allowHubRelay?: boolean; fastBatch?: boolean }
): Promise<RouteCalcData> {
  const validPts = (req.points ?? []).filter(isValidCoord);
  if (validPts.length < 2) {
    throw new BackendError(
      'INVALID_PARAMS',
      '路线规划至少需要 2 个合法的 GCJ-02 坐标点',
      400
    );
  }

  const segments: RouteSegment[] = await Promise.all(
    Array.from({ length: validPts.length - 1 }, async (_, i) => {
      const leg = await planSingleLegRoute(
        validPts[i],
        validPts[i + 1],
        req.mode || 'driving',
        req.city || '',
        signal,
        opts
          ? { allowHubRelay: opts.allowHubRelay, fastBatch: opts.fastBatch }
          : undefined
      );
      return {
        from_index: i,
        to_index: i + 1,
        ...leg,
      };
    })
  );

  return {
    total_distance: segments.reduce((acc, s) => acc + s.distance, 0),
    total_duration: segments.reduce((acc, s) => acc + s.duration, 0),
    segments,
  };
}
