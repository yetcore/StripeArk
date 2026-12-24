import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeCacheDb } from '../../cache/sqliteCache.ts';
import { searchIntercityFlights } from '../flightSearch.ts';

interface MockDistrict {
  adcode: string;
  name: string;
  level: string;
  center: string;
}

const MOCK_DISTRICTS: Record<string, MockDistrict> = {
  北京: {
    adcode: '110000',
    name: '北京市',
    level: 'province',
    center: '116.407526,39.904030',
  },
  上海: {
    adcode: '310000',
    name: '上海市',
    level: 'province',
    center: '121.473701,31.230416',
  },
};

const MOCK_AIRPORTS: Record<string, { id: string; name: string; location: string }> =
  {
    // 北京首都国际机场
    '110000': { id: 'B000A8PEK', name: '北京首都国际机场', location: '116.592918,40.079912' },
    // 上海虹桥国际机场
    '310000': { id: 'B000A8SHA', name: '上海虹桥国际机场', location: '121.336319,31.199173' },
  };

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 模拟高德行政区划字典与 POI 关键词（机场）检索响应 */
function installAmapMock(): void {
  vi.stubGlobal('fetch', async (url: unknown) => {
    const parsed = new URL(String(url));

    if (parsed.pathname.endsWith('/config/district')) {
      const keywords = parsed.searchParams.get('keywords') ?? '';
      const district = MOCK_DISTRICTS[keywords];
      return jsonResponse({
        status: '1',
        districts: district ? [district] : [],
      });
    }

    if (parsed.pathname.endsWith('/place/text')) {
      // 机场检索按城市名限定（区级 adcode 会退化为全国检索）
      const rawCity = parsed.searchParams.get('city') ?? '';
      const city = rawCity.replace(/(市|城区)$/u, '');
      const cityAdcode =
        city === '北京' ? '110000' : city === '上海' ? '310000' : rawCity;
      const airport = MOCK_AIRPORTS[cityAdcode];
      return jsonResponse({
        status: '1',
        pois: airport
          ? [
              {
                id: airport.id,
                name: airport.name,
                type: '交通设施服务;机场;机场',
                location: airport.location,
                adname: cityAdcode === '110000' ? '朝阳区' : '长宁区',
                cityname: cityAdcode === '110000' ? '北京市' : '上海市',
              },
            ]
          : [],
      });
    }

    throw new Error(`未预期的高德请求: ${String(url)}`);
  });
}

function ymdAfterDays(days: number): string {
  return new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);
}

describe('跨城航班精确外部查询（机场解析 + 平台链接）', () => {
  const savedEnv = new Map<string, string | undefined>();
  let tempDir: string | null = null;

  function setEnv(key: string, val: string) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    process.env[key] = val;
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xingji-flight-test-'));
    closeCacheDb();
    setEnv('SQLITE_CACHE_PATH', path.join(tempDir, 'amap_cache.sqlite'));
    setEnv('AMAP_WEB_SERVICE_KEY', 'test-amap-key');
    installAmapMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    closeCacheDb();
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
    for (const [k, v] of savedEnv.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    savedEnv.clear();
  });

  it('正常生成三条已编码的外部查询链接，机场、直线距离、notice 与日期透传正确', async () => {
    const date = ymdAfterDays(2);
    const data = await searchIntercityFlights({
      origin: '北京',
      destination: '上海',
      date,
    });

    expect(data.origin_city).toBe('北京市');
    expect(data.destination_city).toBe('上海市');
    expect(data.date).toBe(date);
    expect(data.origin_airport?.name).toBe('北京首都国际机场');
    expect(data.destination_airport?.name).toBe('上海虹桥国际机场');
    expect(typeof data.distance_km).toBe('number');
    expect(data.distance_km).toBeGreaterThan(900);
    expect(data.notice).toBe(
      '航班时刻与票价需在以下平台实时查询，本页不提供票价与余票，也不生成航班号。'
    );

    expect(data.query_links).toHaveLength(3);
    const [ctrip, qunar, google] = data.query_links;
    const originEncoded = encodeURIComponent('北京市');
    const destEncoded = encodeURIComponent('上海市');

    expect(ctrip.provider).toBe('ctrip');
    expect(ctrip.label).toBe('携程机票');
    expect(ctrip.url).toBe(
      `https://flights.ctrip.com/itinerary/oneway/${originEncoded}-${destEncoded}?date=${date}`
    );

    expect(qunar.provider).toBe('qunar');
    expect(qunar.label).toBe('去哪儿机票');
    expect(qunar.url).toBe(
      `https://flight.qunar.com/site/oneway_list.htm?searchDepartureAirport=${originEncoded}&searchArrivalAirport=${destEncoded}&searchDepartureTime=${date}`
    );

    expect(google.provider).toBe('google');
    expect(google.label).toBe('Google Flights');
    expect(google.url).toBe(
      `https://www.google.com/travel/flights?q=${encodeURIComponent(
        `Flights from 北京市 to 上海市 on ${date}`
      )}`
    );

    // 链接中的中文城市名必须已完成百分号编码，不允许出现裸中文
    for (const link of data.query_links) {
      expect(link.url).not.toContain('北京市');
      expect(link.url).not.toContain('上海市');
    }
  });

  it('同城请求直接抛 INVALID_PARAMS，不返回任何查询链接', async () => {
    await expect(
      searchIntercityFlights({ origin: '北京', destination: '北京' })
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  it('超过 14 天的日期不透传给外部链接，但仍可生成按城市的查询链接', async () => {
    const farDate = ymdAfterDays(30);
    const data = await searchIntercityFlights({
      origin: '北京',
      destination: '上海',
      date: farDate,
    });

    expect(data.date).toBe(farDate);
    expect(data.query_links).toHaveLength(3);
    for (const link of data.query_links) {
      expect(link.url).not.toContain(farDate);
    }
    expect(data.query_links[0].url).toBe(
      `https://flights.ctrip.com/itinerary/oneway/${encodeURIComponent(
        '北京市'
      )}-${encodeURIComponent('上海市')}`
    );
  });
});
