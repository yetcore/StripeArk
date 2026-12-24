import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Calendar,
  ExternalLink,
  Loader2,
  MapPin,
  Plane,
  PlaneLanding,
  PlaneTakeoff,
  Search,
} from 'lucide-react';
import type { FlightSearchData, TripPlan } from '@/types/protocol';
import { searchFlights } from '@/services/api';
import { getTodayDateStr } from '@/utils/format';

const NO_AIRPORT_TIP = '未解析到机场，可按城市查询';

/**
 * 跨城航班查询面板：仅做城市→机场解析并跳转携程/去哪儿/Google Flights 精确查询，
 * 不展示任何虚构航班号、票价或余票。
 */
export const FlightSearchPanel: React.FC<{ plan: TripPlan }> = ({ plan }) => {
  const [originInput, setOriginInput] = useState<string>(plan.origin_city ?? '');
  const [queryDate, setQueryDate] = useState<string>(
    plan.start_date || getTodayDateStr()
  );
  const [data, setData] = useState<FlightSearchData | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const executeSearch = useCallback(
    async (customOrigin?: string) => {
      const homeCity = (customOrigin ?? originInput).trim();
      if (!homeCity) {
        setErrorMsg('请先输入出发城市（例如：北京、上海、成都）');
        return;
      }

      if (abortRef.current) abortRef.current.abort();
      const ac = new AbortController();
      abortRef.current = ac;

      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await searchFlights(
          { origin: homeCity, destination: plan.city, date: queryDate },
          ac.signal
        );
        if (ac.signal.aborted) return;
        setData(res);
        setLoading(false);
      } catch (err) {
        if (ac.signal.aborted) return;
        setData(null);
        setLoading(false);
        setErrorMsg(err instanceof Error ? err.message : '航班查询失败，请稍后重试');
      }
    },
    [originInput, plan.city, queryDate]
  );

  // 切入「飞机」子页签时，若行程已填出发城市则自动查一次
  const executeSearchRef = useRef(executeSearch);
  useEffect(() => {
    executeSearchRef.current = executeSearch;
  }, [executeSearch]);

  const autoSearchedKeyRef = useRef<string>('');
  useEffect(() => {
    const cleanHome = (plan.origin_city ?? '').trim();
    if (!cleanHome) return;
    const autoKey = `${plan.plan_id}::${cleanHome}::${plan.city}`;
    if (autoSearchedKeyRef.current === autoKey) return;
    autoSearchedKeyRef.current = autoKey;
    void executeSearchRef.current(cleanHome);

    // StrictMode 会模拟卸载再挂载并中断首次请求；重置标记让重新挂载时补发查询，
    // 否则请求被 abort 后既无新请求也无 setLoading(false)，界面会永久转圈。
    return () => {
      autoSearchedKeyRef.current = '';
    };
  }, [plan.city, plan.origin_city, plan.plan_id]);

  useEffect(() => {
    return () => {
      if (abortRef.current) abortRef.current.abort();
    };
  }, []);

  const originAirportText = data?.origin_airport?.name ?? NO_AIRPORT_TIP;
  const destAirportText = data?.destination_airport?.name ?? NO_AIRPORT_TIP;

  return (
    <section
      data-testid="flight-search-panel"
      className="bg-white border border-slate-200/90 rounded-2xl p-3.5 sm:p-4 shadow-sm space-y-3"
    >
      {/* 标题 */}
      <div className="flex items-center gap-1.5">
        <div className="w-7 h-7 rounded-xl bg-sky-50 border border-sky-200/80 text-sky-700 flex items-center justify-center shrink-0">
          <Plane className="w-4 h-4" />
        </div>
        <div>
          <h3 className="text-xs font-extrabold text-slate-900">跨城航班查询</h3>
          <p className="text-[10px] text-slate-500">
            高德无航班时刻接口 · 机场解析后跳转携程/去哪儿/Google Flights 实时比价
          </p>
        </div>
      </div>

      {/* 出发城市 + 日期 + 查询表单 */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void executeSearch();
        }}
        className="space-y-2"
      >
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
          <div className="sm:col-span-5 relative flex items-center">
            <MapPin className="w-3.5 h-3.5 text-slate-400 absolute left-3 pointer-events-none" />
            <input
              type="text"
              value={originInput}
              onChange={(e) => setOriginInput(e.target.value)}
              placeholder="输入出发城市（如：北京）"
              className="w-full rounded-xl border border-slate-300 pl-8 pr-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500"
            />
          </div>

          <div className="sm:col-span-4 relative flex items-center">
            <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 pointer-events-none" />
            <input
              type="date"
              value={queryDate}
              onChange={(e) => setQueryDate(e.target.value)}
              className="w-full rounded-xl border border-slate-300 pl-8 pr-2.5 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500"
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="sm:col-span-3 inline-flex items-center justify-center gap-1.5 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-60 text-white text-xs font-bold py-2 px-3 shadow-sm transition"
          >
            {loading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Search className="w-3.5 h-3.5" />
            )}
            <span>查询航班</span>
          </button>
        </div>
      </form>

      {/* 加载态 / 错误态 / 结果 */}
      {loading ? (
        <div className="py-8 flex flex-col items-center justify-center gap-2 text-xs text-slate-500">
          <Loader2 className="w-5 h-5 animate-spin text-sky-600" />
          <span>
            正在解析 {originInput || plan.origin_city} → {plan.city} 的出发与到达机场...
          </span>
        </div>
      ) : errorMsg ? (
        <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2.5 text-xs text-amber-900">
          {errorMsg}
        </div>
      ) : data ? (
        <div className="space-y-2.5">
          {/* 出发/到达机场与直线距离 */}
          <div className="rounded-2xl border border-slate-200/90 bg-slate-50/40 p-3 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1 text-[11px] text-slate-500">
                <PlaneTakeoff className="w-3 h-3" />
                出发
              </div>
              <div className="mt-0.5 text-xs font-bold text-slate-900 truncate">
                {originAirportText}
              </div>
              <div className="text-[10px] text-slate-500">{data.origin_city}</div>
            </div>

            <div className="flex flex-col items-center px-2 shrink-0 text-[10px] text-slate-500">
              <ArrowRight className="w-4 h-4 text-slate-400" />
              {typeof data.distance_km === 'number' ? (
                <span className="mt-0.5">约 {data.distance_km} km</span>
              ) : (
                <span className="mt-0.5">直线距离未知</span>
              )}
            </div>

            <div className="min-w-0 text-right">
              <div className="flex items-center justify-end gap-1 text-[11px] text-slate-500">
                <PlaneLanding className="w-3 h-3" />
                到达
              </div>
              <div className="mt-0.5 text-xs font-bold text-slate-900 truncate">
                {destAirportText}
              </div>
              <div className="text-[10px] text-slate-500">
                {data.destination_city}
              </div>
            </div>
          </div>

          {/* 三个外部平台精确查询链接 */}
          <div
            data-testid="flight-query-links"
            className="grid grid-cols-1 sm:grid-cols-3 gap-2"
          >
            {data.query_links.map((link) => (
              <a
                key={link.provider}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-sky-300 bg-white hover:bg-sky-50 text-sky-800 text-xs font-bold py-2 px-3 shadow-sm transition"
              >
                <span>{link.label}</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            ))}
          </div>

          <p className="text-[10px] text-slate-500 leading-relaxed" data-testid="flight-notice">
            {data.notice}
          </p>
        </div>
      ) : (
        <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-5 text-center text-xs text-slate-500">
          输入出发城市后点击「查询航班」，即可获取两座城市的机场信息与外部平台精确查询入口
        </div>
      )}

      <div className="text-[10px] text-slate-400 leading-relaxed">
        本页不显示票价与航班号，点击平台实时查询。
      </div>
    </section>
  );
};
