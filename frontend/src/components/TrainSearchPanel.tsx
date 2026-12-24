import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Loader2,
  MapPin,
  Navigation,
  Search,
  Ticket,
  TrainFront,
  X,
} from 'lucide-react';
import type {
  Location,
  SelectedTrainTicket,
  TrainOption,
  TrainSeatSpace,
  TripPlan,
} from '@/types/protocol';
import { searchTrains } from '@/services/api';
import { useTripStore } from '@/stores/tripStore';
import { formatDistance, formatDuration, getTodayDateStr } from '@/utils/format';
import { buildTrainBookingLinks } from '@/utils/trainBooking';
import {
  buildAmapMarkerUri,
  buildAmapNavigationToUri,
  buildAmapNavigationUri,
  isValidGcj02,
} from '@/utils/geo';

const QUICK_ORIGIN_CITIES = [
  '北京',
  '上海',
  '广州',
  '深圳',
  '成都',
  '杭州',
  '武汉',
  '南京',
  '重庆',
  '郑州',
];

type TrainFilterKey = 'all' | 'high_speed' | 'regular';
type TrainSortKey = 'earliest' | 'fastest' | 'cheapest';

function isHighSpeedType(trainType: string, trip: string): boolean {
  const code = trip.trim().toUpperCase();
  return (
    trainType === '高铁' ||
    trainType === '动车' ||
    trainType === '城际' ||
    code.startsWith('G') ||
    code.startsWith('D') ||
    code.startsWith('C')
  );
}

function getTrainBadgeClass(trainType: string, trip: string): string {
  if (isHighSpeedType(trainType, trip)) {
    return 'bg-blue-50 text-blue-700 border-blue-200';
  }
  return 'bg-amber-50 text-amber-800 border-amber-200';
}

function resolveOutboundAnchor(plan: TripPlan): {
  loc: Location;
  name: string;
} | null {
  const day1 = plan.days[0];
  if (!day1) return null;
  const firstStop = day1.stops.find((s) => isValidGcj02(s.location));
  if (firstStop) {
    return { loc: firstStop.location, name: firstStop.name };
  }
  if (day1.hotel && isValidGcj02(day1.hotel.location)) {
    return { loc: day1.hotel.location, name: day1.hotel.name };
  }
  return null;
}

export const TrainSearchPanel: React.FC<{ plan: TripPlan }> = ({ plan }) => {
  const setOriginCity = useTripStore((s) => s.setOriginCity);
  const setSelectedTrainTicket = useTripStore((s) => s.setSelectedTrainTicket);

  const [direction, setDirection] = useState<'outbound' | 'return'>('outbound');
  const [originInput, setOriginInput] = useState<string>(plan.origin_city ?? '');
  const [queryDate, setQueryDate] = useState<string>(
    plan.start_date || getTodayDateStr()
  );

  const [filterKey, setFilterKey] = useState<TrainFilterKey>('all');
  const [sortKey, setSortKey] = useState<TrainSortKey>('earliest');

  const [trains, setTrains] = useState<TrainOption[]>([]);
  const [resolvedOrigin, setResolvedOrigin] = useState<string>('');
  const [resolvedDest, setResolvedDest] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState<boolean>(false);

  // 每趟车当前高亮选中的席别 label
  const [pickedSeatByTrip, setPickedSeatByTrip] = useState<Record<string, string>>(
    {}
  );
  // 展开经停站详情的车次 key
  const [expandedViaKey, setExpandedViaKey] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const autoSearchedKeyRef = useRef<string>('');

  // 当切换行程方案时同步预填出发城市与起止日期
  useEffect(() => {
    setOriginInput(plan.origin_city ?? '');
    setQueryDate(
      direction === 'outbound'
        ? plan.start_date || getTodayDateStr()
        : plan.end_date || plan.start_date || getTodayDateStr()
    );
    setTrains([]);
    setErrorMsg(null);
    setHasSearched(false);
  }, [plan.plan_id]); // eslint-disable-line react-hooks/exhaustive-deps

  const outboundAnchor = useMemo(() => resolveOutboundAnchor(plan), [plan]);

  const executeSearch = useCallback(
    async (
      customOrigin?: string,
      customDir?: 'outbound' | 'return',
      customDate?: string
    ) => {
      const homeCity = (customOrigin ?? originInput).trim();
      const activeDir = customDir ?? direction;
      const activeDate =
        customDate ??
        (activeDir === 'outbound'
          ? queryDate || plan.start_date
          : queryDate || plan.end_date || plan.start_date);

      if (!homeCity) {
        setErrorMsg('请先输入或点击选择你的出发城市（例如：北京、上海、成都）');
        return;
      }

      setOriginCity(homeCity);

      if (abortRef.current) {
        abortRef.current.abort();
      }
      const ac = new AbortController();
      abortRef.current = ac;

      const searchOrigin = activeDir === 'outbound' ? homeCity : plan.city;
      const searchDest = activeDir === 'outbound' ? plan.city : homeCity;
      const destAnchorStr =
        activeDir === 'outbound' && outboundAnchor
          ? `${outboundAnchor.loc.lng.toFixed(6)},${outboundAnchor.loc.lat.toFixed(6)}`
          : undefined;

      setLoading(true);
      setErrorMsg(null);
      setHasSearched(true);

      try {
        const res = await searchTrains(
          {
            origin: searchOrigin,
            destination: searchDest,
            date: activeDate,
            dest_anchor: destAnchorStr,
          },
          ac.signal
        );
        if (ac.signal.aborted) return;

        setResolvedOrigin(res.origin_city);
        setResolvedDest(res.destination_city);
        setTrains(res.trains);
        setExpandedViaKey(null);

        const defaultSeats: Record<string, string> = {};
        for (const t of res.trains) {
          const secondClass = t.spaces.find((sp) => sp.label.includes('二等'));
          defaultSeats[t.trip] = secondClass?.label ?? t.spaces[0]?.label ?? '参考票价';
        }
        setPickedSeatByTrip(defaultSeats);
        setLoading(false);
      } catch (err) {
        if (ac.signal.aborted) return;
        setLoading(false);
        setTrains([]);
        setErrorMsg(
          err instanceof Error ? err.message : '车次查询失败，请稍后重试'
        );
      }
    },
    [direction, originInput, outboundAnchor, plan.city, plan.end_date, plan.start_date, queryDate, setOriginCity]
  );

  // 若行程创建时已填写了 origin_city，打开面板自动查一次去程车次
  useEffect(() => {
    const cleanHome = (plan.origin_city ?? '').trim();
    if (!cleanHome) return;
    const autoKey = `${plan.plan_id}::${cleanHome}::${direction}`;
    if (autoSearchedKeyRef.current === autoKey) return;
    autoSearchedKeyRef.current = autoKey;
    const targetDate =
      direction === 'outbound'
        ? plan.start_date || getTodayDateStr()
        : plan.end_date || plan.start_date || getTodayDateStr();
    setQueryDate(targetDate);
    void executeSearch(cleanHome, direction, targetDate);
  }, [direction, executeSearch, plan.end_date, plan.origin_city, plan.plan_id, plan.start_date]);

  useEffect(() => {
    return () => {
      if (abortRef.current) abortRef.current.abort();
    };
  }, []);

  const handleSwitchDirection = (nextDir: 'outbound' | 'return') => {
    if (nextDir === direction) return;
    const nextDate =
      nextDir === 'outbound'
        ? plan.start_date || getTodayDateStr()
        : plan.end_date || plan.start_date || getTodayDateStr();
    setDirection(nextDir);
    setQueryDate(nextDate);
    if (originInput.trim()) {
      autoSearchedKeyRef.current = `${plan.plan_id}::${originInput.trim()}::${nextDir}`;
      void executeSearch(originInput.trim(), nextDir, nextDate);
    }
  };

  const filteredTrains = useMemo(() => {
    const list = trains.filter((t) => {
      if (filterKey === 'high_speed') {
        return isHighSpeedType(t.train_type, t.trip);
      }
      if (filterKey === 'regular') {
        return !isHighSpeedType(t.train_type, t.trip);
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortKey === 'fastest') {
        return a.duration - b.duration;
      }
      if (sortKey === 'cheapest') {
        const ca = a.lowest_cost > 0 ? a.lowest_cost : Number.MAX_SAFE_INTEGER;
        const cb = b.lowest_cost > 0 ? b.lowest_cost : Number.MAX_SAFE_INTEGER;
        return ca - cb || a.duration - b.duration;
      }
      return a.departure_time.localeCompare(b.departure_time);
    });
  }, [filterKey, sortKey, trains]);

  const boundOutbound = plan.selected_outbound_train;
  const boundReturn = plan.selected_return_train;
  const activeBound = direction === 'outbound' ? boundOutbound : boundReturn;

  const quickCities = useMemo(
    () =>
      QUICK_ORIGIN_CITIES.filter(
        (c) => !plan.city.includes(c) && !c.includes(plan.city)
      ).slice(0, 8),
    [plan.city]
  );

  const handleToggleBindTicket = (
    train: TrainOption,
    selectedSpace: TrainSeatSpace | undefined
  ) => {
    const seatLabel = selectedSpace?.label ?? '二等座/参考';
    const seatCost = selectedSpace?.cost ?? train.lowest_cost ?? 0;

    const isSameAlreadyBound =
      activeBound &&
      activeBound.trip === train.trip &&
      activeBound.seat_label === seatLabel;

    if (isSameAlreadyBound) {
      setSelectedTrainTicket(direction, null);
      return;
    }

    const homeCity = originInput.trim() || plan.origin_city || resolvedOrigin;
    const ticket: SelectedTrainTicket = {
      direction,
      origin_city:
        direction === 'outbound' ? resolvedOrigin || homeCity : resolvedOrigin || plan.city,
      destination_city:
        direction === 'outbound' ? resolvedDest || plan.city : resolvedDest || homeCity,
      date: queryDate,
      trip: train.trip,
      train_type: train.train_type,
      departure_station: train.departure_station,
      departure_location: train.departure_location,
      departure_time: train.departure_time,
      arrival_station: train.arrival_station,
      arrival_location: train.arrival_location,
      arrival_time: train.arrival_time,
      day_offset: train.day_offset,
      duration: train.duration,
      seat_label: seatLabel,
      seat_cost: seatCost,
      arrival_transit_tip: train.arrival_transit_tip,
    };
    setSelectedTrainTicket(direction, ticket);
  };

  return (
    <section className="bg-white border border-slate-200/90 rounded-2xl p-3.5 sm:p-4 shadow-sm space-y-3">
      {/* 标题与去返程切换胶囊 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <div className="w-7 h-7 rounded-xl bg-cyan-50 border border-cyan-200/80 text-cyan-700 flex items-center justify-center shrink-0">
            <TrainFront className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-xs font-extrabold text-slate-900">
              跨城高铁 / 火车车次与票价
            </h3>
            <p className="text-[10px] text-slate-500">
              高德实时铁路时刻表 · 分席别票价 · 落地地铁接驳
            </p>
          </div>
        </div>

        <div className="inline-flex rounded-xl bg-slate-100 p-0.5 border border-slate-200/70">
          <button
            type="button"
            onClick={() => handleSwitchDirection('outbound')}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${
              direction === 'outbound'
                ? 'bg-white text-cyan-700 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            去程 → {plan.city}
            {boundOutbound ? ` (${boundOutbound.trip})` : ''}
          </button>
          <button
            type="button"
            onClick={() => handleSwitchDirection('return')}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${
              direction === 'return'
                ? 'bg-white text-cyan-700 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            返程 ← {plan.city}
            {boundReturn ? ` (${boundReturn.trip})` : ''}
          </button>
        </div>
      </div>

      {/* 已选定往返火车摘要条 */}
      {(boundOutbound || boundReturn) && (
        <div className="rounded-xl bg-cyan-50/70 border border-cyan-200/80 px-3 py-2 space-y-1.5 text-[11px]">
          {boundOutbound && (
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 truncate text-cyan-950">
                <span className="inline-block px-1.5 py-0.2 rounded bg-cyan-600 text-white text-[10px] font-bold mr-1.5">
                  去程
                </span>
                <span className="font-bold">{boundOutbound.trip}</span>{' '}
                {boundOutbound.departure_station} {boundOutbound.departure_time} →{' '}
                {boundOutbound.arrival_station} {boundOutbound.arrival_time} ·{' '}
                <span className="font-semibold text-cyan-800">
                  {boundOutbound.seat_label} ¥{boundOutbound.seat_cost}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSelectedTrainTicket('outbound', null)}
                className="text-slate-400 hover:text-red-600 shrink-0"
                title="移除去程车次"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          {boundReturn && (
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 truncate text-cyan-950">
                <span className="inline-block px-1.5 py-0.2 rounded bg-indigo-600 text-white text-[10px] font-bold mr-1.5">
                  返程
                </span>
                <span className="font-bold">{boundReturn.trip}</span>{' '}
                {boundReturn.departure_station} {boundReturn.departure_time} →{' '}
                {boundReturn.arrival_station} {boundReturn.arrival_time} ·{' '}
                <span className="font-semibold text-indigo-800">
                  {boundReturn.seat_label} ¥{boundReturn.seat_cost}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSelectedTrainTicket('return', null)}
                className="text-slate-400 hover:text-red-600 shrink-0"
                title="移除返程车次"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* 出发城市 + 日期 + 搜索表单 */}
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
              placeholder={
                direction === 'outbound'
                  ? '输入出发城市（如：北京）'
                  : '输入返程目的城市（如：北京）'
              }
              className="w-full rounded-xl border border-slate-300 pl-8 pr-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-cyan-500"
            />
          </div>

          <div className="sm:col-span-4 relative flex items-center">
            <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 pointer-events-none" />
            <input
              type="date"
              value={queryDate}
              onChange={(e) => setQueryDate(e.target.value)}
              className="w-full rounded-xl border border-slate-300 pl-8 pr-2.5 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-cyan-500"
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="sm:col-span-3 inline-flex items-center justify-center gap-1.5 rounded-xl bg-cyan-600 hover:bg-cyan-700 disabled:opacity-60 text-white text-xs font-bold py-2 px-3 shadow-sm transition"
          >
            {loading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Search className="w-3.5 h-3.5" />
            )}
            <span>查车次票价</span>
          </button>
        </div>

        {/* 热门出发城市快捷胶囊 */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-0.5">
          <span className="text-[10px] text-slate-400 shrink-0">快捷城市：</span>
          {quickCities.map((c) => {
            const active = originInput.trim() === c;
            return (
              <button
                key={c}
                type="button"
                onClick={() => {
                  setOriginInput(c);
                  void executeSearch(c, direction, queryDate);
                }}
                className={`px-2 py-0.5 rounded-full text-[11px] shrink-0 transition ${
                  active
                    ? 'bg-cyan-600 text-white font-semibold'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {c}
              </button>
            );
          })}
        </div>
      </form>

      {/* 筛选与排序工具条 */}
      {trains.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-100">
          <div className="flex items-center gap-1">
            {(
              [
                { key: 'all', label: `全部 (${trains.length})` },
                { key: 'high_speed', label: '高铁/动车' },
                { key: 'regular', label: '普速/卧铺' },
              ] as const
            ).map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => setFilterKey(f.key)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition ${
                  filterKey === f.key
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 text-[11px]">
            <ArrowLeftRight className="w-3 h-3 text-slate-400 rotate-90" />
            {(
              [
                { key: 'earliest', label: '发车最早' },
                { key: 'fastest', label: '耗时最短' },
                { key: 'cheapest', label: '票价最低' },
              ] as const
            ).map((s) => (
              <button
                key={s.key}
                type="button"
                onClick={() => setSortKey(s.key)}
                className={`px-2 py-0.5 rounded-md font-semibold transition ${
                  sortKey === s.key
                    ? 'text-cyan-700 bg-cyan-50'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 加载态 / 错误态 / 结果列表 */}
      {loading ? (
        <div className="py-8 flex flex-col items-center justify-center gap-2 text-xs text-slate-500">
          <Loader2 className="w-5 h-5 animate-spin text-cyan-600" />
          <span>
            正在检索 {direction === 'outbound' ? `${originInput} → ${plan.city}` : `${plan.city} → ${originInput}`} 跨城列车与分席别票价...
          </span>
        </div>
      ) : errorMsg ? (
        <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2.5 text-xs text-amber-900">
          {errorMsg}
        </div>
      ) : hasSearched && filteredTrains.length === 0 ? (
        <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-5 text-center text-xs text-slate-500">
          {trains.length > 0
            ? '当前车型筛选条件下暂无车次，请切回「全部」查看'
            : '暂未查到两地直达铁路车次，可能需中转换乘或改选邻近枢纽城市'}
        </div>
      ) : (
        filteredTrains.length > 0 && (
          <div className="space-y-2.5">
            {filteredTrains.map((train) => {
              const cardKey = `${train.trip}_${train.departure_station}_${train.arrival_station}`;
              const chosenLabel =
                pickedSeatByTrip[train.trip] ?? train.spaces[0]?.label;
              const chosenSpace =
                train.spaces.find((sp) => sp.label === chosenLabel) ??
                train.spaces[0];
              const displayPrice = chosenSpace?.cost ?? train.lowest_cost;
              const isBound =
                activeBound?.trip === train.trip &&
                activeBound?.seat_label ===
                  (chosenSpace?.label ?? '二等座/参考');
              const viaExpanded = expandedViaKey === cardKey;
              const bookingLinks = buildTrainBookingLinks({
                fromStation: train.departure_station,
                toStation: train.arrival_station,
                date: queryDate,
              });
              const railBooking = bookingLinks[0];
              const ctripBooking = bookingLinks[1];

              return (
                <div
                  key={cardKey}
                  className={`rounded-2xl border p-3 transition ${
                    isBound
                      ? 'border-cyan-500 bg-cyan-50/35 ring-1 ring-cyan-500/20'
                      : 'border-slate-200/90 bg-slate-50/40 hover:border-slate-300'
                  }`}
                >
                  {/* 顶部：发车时刻 — 车次/耗时轴 — 到达时刻 + 最低起价 */}
                  <div className="flex items-center justify-between gap-2">
                    {/* 发车侧 */}
                    <div className="min-w-0">
                      <div className="text-base font-extrabold text-slate-900 leading-none">
                        {train.departure_time}
                      </div>
                      <div className="mt-1 flex items-center gap-1 text-[11px] text-slate-700">
                        <span
                          className={`inline-block px-1 py-0.2 rounded text-[9px] font-bold ${
                            train.is_start_station
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-slate-200 text-slate-700'
                          }`}
                        >
                          {train.is_start_station ? '始' : '过'}
                        </span>
                        {train.departure_location &&
                        isValidGcj02(train.departure_location) ? (
                          <a
                            href={buildAmapMarkerUri(
                              train.departure_location,
                              train.departure_station
                            )}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-semibold hover:text-cyan-700 hover:underline truncate"
                            title="在高德地图查看出发车站位置"
                          >
                            {train.departure_station}
                          </a>
                        ) : (
                          <span className="font-semibold truncate">
                            {train.departure_station}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* 中间车次与耗时 */}
                    <div className="flex flex-col items-center px-2 shrink-0">
                      <div className="flex items-center gap-1">
                        <span className="text-xs font-extrabold text-slate-900">
                          {train.trip}
                        </span>
                        <span
                          className={`px-1.5 py-0.2 rounded border text-[10px] font-bold ${getTrainBadgeClass(
                            train.train_type,
                            train.trip
                          )}`}
                        >
                          {train.train_type}
                        </span>
                      </div>
                      <div className="w-20 sm:w-24 h-px bg-slate-300 my-1 relative">
                        <span className="absolute -right-0.5 -top-1 w-1.5 h-1.5 border-t border-r border-slate-400 rotate-45" />
                      </div>
                      <div className="text-[10px] text-slate-500 flex items-center gap-1">
                        <Clock className="w-2.5 h-2.5" />
                        {formatDuration(train.duration)}
                        {train.distance > 0
                          ? ` · ${formatDistance(train.distance)}`
                          : ''}
                      </div>
                    </div>

                    {/* 到达侧 */}
                    <div className="min-w-0 text-right">
                      <div className="text-base font-extrabold text-slate-900 leading-none inline-flex items-start justify-end gap-0.5">
                        <span>{train.arrival_time}</span>
                        {train.day_offset > 0 && (
                          <span className="text-[10px] font-bold text-amber-700 bg-amber-100 px-1 rounded">
                            +{train.day_offset}天
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex items-center justify-end gap-1 text-[11px] text-slate-700">
                        <span
                          className={`inline-block px-1 py-0.2 rounded text-[9px] font-bold ${
                            train.is_end_station
                              ? 'bg-blue-100 text-blue-800'
                              : 'bg-slate-200 text-slate-700'
                          }`}
                        >
                          {train.is_end_station ? '终' : '过'}
                        </span>
                        {train.arrival_location &&
                        isValidGcj02(train.arrival_location) ? (
                          <a
                            href={buildAmapMarkerUri(
                              train.arrival_location,
                              train.arrival_station
                            )}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-semibold hover:text-cyan-700 hover:underline truncate"
                            title="在高德地图查看到达车站位置"
                          >
                            {train.arrival_station}
                          </a>
                        ) : (
                          <span className="font-semibold truncate">
                            {train.arrival_station}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* 分席别票价选择胶囊（二等座 / 一等座 / 商务座 / 硬座 / 硬卧等） */}
                  {train.spaces.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      {train.spaces.map((sp) => {
                        const activeSeat = chosenSpace?.label === sp.label;
                        return (
                          <button
                            key={`${train.trip}_${sp.code}_${sp.label}`}
                            type="button"
                            onClick={() =>
                              setPickedSeatByTrip((prev) => ({
                                ...prev,
                                [train.trip]: sp.label,
                              }))
                            }
                            className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition ${
                              activeSeat
                                ? 'border-cyan-600 bg-cyan-50 text-cyan-900 shadow-sm'
                                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            <span>{sp.label}</span>{' '}
                            <span className="font-extrabold text-emerald-700">
                              ¥{sp.cost}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {/* 落地地铁/公交接驳指引 & 车站到首站高德导航 */}
                  {(train.arrival_transit_tip ||
                    (direction === 'outbound' &&
                      outboundAnchor &&
                      train.arrival_location &&
                      isValidGcj02(train.arrival_location))) && (
                    <div className="mt-2 rounded-xl bg-white border border-slate-200/80 px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]">
                      <span className="text-slate-600 truncate">
                        {train.arrival_transit_tip
                          ? `🚇 ${train.arrival_transit_tip}`
                          : `📍 抵达${train.arrival_station}后可一键导航前往首站「${outboundAnchor?.name}」`}
                      </span>
                      {direction === 'outbound' &&
                        outboundAnchor &&
                        train.arrival_location &&
                        isValidGcj02(train.arrival_location) && (
                          <a
                            href={buildAmapNavigationUri(
                              train.arrival_location,
                              train.arrival_station,
                              outboundAnchor.loc,
                              outboundAnchor.name,
                              'subway'
                            )}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-0.5 text-cyan-700 hover:text-cyan-800 font-bold shrink-0"
                          >
                            <Navigation className="w-3 h-3" />
                            出站接驳
                          </a>
                        )}
                    </div>
                  )}

                  {/* 底部：经停站展开 + 同线备选车次 + 计入行程预算按钮 */}
                  <div className="mt-2.5 pt-2 border-t border-slate-200/70 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                      {train.via_stops.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedViaKey(viaExpanded ? null : cardKey)
                          }
                          className="inline-flex items-center gap-0.5 font-semibold text-slate-600 hover:text-cyan-700"
                        >
                          <span>经停 {train.via_stops.length} 站</span>
                          {viaExpanded ? (
                            <ChevronUp className="w-3 h-3" />
                          ) : (
                            <ChevronDown className="w-3 h-3" />
                          )}
                        </button>
                      )}
                      {train.alter_trains.length > 0 && (
                        <span className="text-[10px] text-slate-400 truncate max-w-[180px]">
                          同线备选：{train.alter_trains.slice(0, 3).join(' / ')}
                        </span>
                      )}
                      {train.arrival_location &&
                        isValidGcj02(train.arrival_location) &&
                        direction === 'return' && (
                          <a
                            href={buildAmapNavigationToUri(
                              train.departure_location ?? train.arrival_location,
                              train.departure_station,
                              'subway'
                            )}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-0.5 text-[11px] text-cyan-700 font-semibold hover:underline"
                          >
                            <Navigation className="w-3 h-3" />
                            去车站路线
                          </a>
                        )}
                    </div>

                    <div className="flex items-center gap-2 ml-auto">
                      {railBooking && (
                        <a
                          href={railBooking.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`在 12306 查询 ${train.departure_station} → ${train.arrival_station} 余票并下单`}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-[11px] font-bold bg-amber-500 text-white shadow-sm hover:bg-amber-600 transition"
                        >
                          <Ticket className="w-3.5 h-3.5" />
                          去订票
                        </a>
                      )}
                      {ctripBooking && (
                        <a
                          href={ctripBooking.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="在携程火车票查询该线路"
                          className="text-[11px] font-semibold text-slate-500 hover:text-cyan-700 hover:underline"
                        >
                          携程
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => handleToggleBindTicket(train, chosenSpace)}
                        className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-[11px] font-bold transition ${
                          isBound
                            ? 'bg-cyan-600 text-white shadow-sm hover:bg-cyan-700'
                            : 'bg-white border border-cyan-300 text-cyan-800 hover:bg-cyan-50'
                        }`}
                      >
                        {isBound ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            已选为{direction === 'outbound' ? '去程' : '返程'}（¥
                            {displayPrice}）
                          </>
                        ) : (
                          <>
                            选为{direction === 'outbound' ? '去程' : '返程'} · 计入预算
                            {displayPrice > 0 ? ` ¥${displayPrice}` : ''}
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  {/* 经停站折叠明细 */}
                  {viaExpanded && train.via_stops.length > 0 && (
                    <div className="mt-2 rounded-xl bg-white border border-slate-200/80 p-2.5 grid grid-cols-2 sm:grid-cols-3 gap-1.5 text-[11px]">
                      {train.via_stops.map((vs, vIdx) => (
                        <div
                          key={`${cardKey}_via_${vIdx}`}
                          className="flex items-center justify-between gap-1 px-2 py-1 rounded-lg bg-slate-50 text-slate-700"
                        >
                          <span className="font-medium truncate">
                            {vIdx + 1}. {vs.name}
                          </span>
                          <span className="text-[10px] text-slate-400 shrink-0">
                            {vs.arrival_time || ''}
                            {vs.wait_minutes ? ` 停${vs.wait_minutes}分` : ''}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      )}

      <div className="text-[10px] text-slate-400 leading-relaxed">
        注：车次时刻与各席别票价源自高德地图跨城铁路公开时刻表，余票及最终出票价格请以铁路官方购票渠道实时公示为准。
      </div>
    </section>
  );
};
