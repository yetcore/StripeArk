import React, { useEffect, useMemo, useState } from 'react';
import {
  Bookmark,
  Check,
  Clock,
  ExternalLink,
  Hotel,
  Info,
  Loader2,
  MapPin,
  Navigation,
  Plus,
  Sparkles,
  Star,
  Ticket,
  Utensils,
  Wallet,
} from 'lucide-react';
import type { POIItem, StopItem, TripPlan } from '@/types/protocol';
import { searchPois } from '@/services/api';
import { useTripStore } from '@/stores/tripStore';
import {
  formatDistance,
  formatMealLabel,
  makeFallbackCoverSvg,
} from '@/utils/format';
import {
  buildAmapMarkerUri,
  buildAmapNavigationToUri,
  isValidGcj02,
} from '@/utils/geo';
import {
  buildFallbackStopFromExplorePoi,
  computeExploreSearchAnchor,
  computeMinDistanceToRoute,
  inferExplorePoiStopDefaults,
  type ExploreCategoryKey,
} from '@/utils/mapExplore';
import { TrainSearchPanel } from './TrainSearchPanel';
import { FlightSearchPanel } from './FlightSearchPanel';

interface InspirationCategory {
  key: string;
  label: string;
  keywords: string;
  exploreCat: ExploreCategoryKey;
  subtypeKey: string;
}

const INSPIRATION_TABS: InspirationCategory[] = [
  {
    key: 'local_food',
    label: '地道美食',
    keywords: '老字号 本地特色美食 必吃餐厅',
    exploreCat: 'food',
    subtypeKey: 'local',
  },
  {
    key: 'museum_culture',
    label: '博物与人文',
    keywords: '博物馆 历史文化街区 美术馆 非遗',
    exploreCat: 'attraction',
    subtypeKey: 'culture',
  },
  {
    key: 'night_walk',
    label: '夜游与街巷',
    keywords: '夜市 夜景 步行街 演艺 音乐喷泉',
    exploreCat: 'attraction',
    subtypeKey: 'street',
  },
];

const inspirationCache = new Map<string, POIItem[]>();

/**
 * 工作台 Tab 2：「周边灵感」（对标视频 01:32 ~ 01:44 旅行灵感流，100% 基于高德实测周边高分点位）
 * 支持标识「✓ 已添加至第X天 / 已在待安排」，或一键「+ 加入当天」「☆ 待安排」
 */
export const InspirationFeedPanel: React.FC<{ plan: TripPlan }> = ({ plan }) => {
  const activeDayIndex = useTripStore((s) => s.activeDayIndex);
  const addStopFromPoi = useTripStore((s) => s.addStopFromPoi);
  const addUnassignedStopFromPoi = useTripStore(
    (s) => s.addUnassignedStopFromPoi
  );
  const setInspectingPoi = useTripStore((s) => s.setInspectingPoi);

  const [catKey, setCatKey] = useState<string>(INSPIRATION_TABS[0].key);
  const [items, setItems] = useState<POIItem[]>([]);
  const [loading, setLoading] = useState(false);

  const currentCat =
    INSPIRATION_TABS.find((t) => t.key === catKey) ?? INSPIRATION_TABS[0];
  const anchor = useMemo(
    () => computeExploreSearchAnchor(plan, 'all'),
    [plan]
  );

  useEffect(() => {
    if (!anchor) return;
    const cacheKey = `${anchor.cacheGridKey}::insp::${currentCat.key}`;
    const cached = inspirationCache.get(cacheKey);
    if (cached) {
      setItems(cached);
      setLoading(false);
      return;
    }

    const ac = new AbortController();
    setLoading(true);
    searchPois(
      {
        keywords: currentCat.keywords,
        city: plan.city,
        location: anchor.locationStr,
        limit: 16,
      },
      ac.signal
    )
      .then((res) => {
        const sorted = [...res].sort(
          (a, b) => (b.rating ?? 4.2) - (a.rating ?? 4.2)
        );
        inspirationCache.set(cacheKey, sorted);
        setItems(sorted);
        setLoading(false);
      })
      .catch(() => {
        if (!ac.signal.aborted) setLoading(false);
      });

    return () => ac.abort();
  }, [anchor, currentCat.key, currentCat.keywords, plan.city]);

  // 建立当前已在哪一天或已在待安排的映射，像视频一样清晰展示「✓ 已添加至第X天」
  const placementMap = useMemo(() => {
    const byPoi = new Map<string, string>();
    const byName = new Map<string, string>();
    for (const d of plan.days) {
      for (const s of d.stops) {
        const label = `已添加至第${d.day_index}天`;
        if (s.poi_id) byPoi.set(s.poi_id, label);
        byName.set(s.name.trim().toLowerCase(), label);
      }
    }
    for (const u of plan.unassigned_stops ?? []) {
      if (u.poi_id) byPoi.set(u.poi_id, '已在待安排');
      byName.set(u.name.trim().toLowerCase(), '已在待安排');
    }
    return { byPoi, byName };
  }, [plan]);

  const targetDay =
    typeof activeDayIndex === 'number'
      ? activeDayIndex
      : plan.days[0]?.day_index ?? 1;

  return (
    <div className="space-y-3">
      {/* 灵感分类胶囊条 */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5">
        {INSPIRATION_TABS.map((t) => {
          const active = t.key === catKey;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => setCatKey(t.key)}
              className={`px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap shrink-0 transition ${
                active
                  ? 'bg-slate-900 text-white shadow-sm'
                  : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="py-12 flex items-center justify-center gap-2 text-xs text-slate-500">
          <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
          正在加载「{plan.city}」{currentCat.label}灵感...
        </div>
      ) : items.length === 0 ? (
        <div className="bg-white border border-slate-200/80 rounded-2xl p-6 text-center text-xs text-slate-400">
          暂无匹配的周边灵感点位
        </div>
      ) : (
        <div className="space-y-2.5">
          {items.map((poi, idx) => {
            const placedLabel =
              placementMap.byPoi.get(poi.poi_id) ??
              placementMap.byName.get(poi.name.trim().toLowerCase());
            const dist = anchor
              ? computeMinDistanceToRoute(poi.location, anchor.routePoints)
              : null;
            const defaults = inferExplorePoiStopDefaults(
              currentCat.exploreCat,
              currentCat.subtypeKey,
              poi
            );

            return (
              <div
                key={poi.poi_id}
                className="bg-white border border-slate-200/90 rounded-2xl p-3 shadow-sm flex items-start gap-3"
              >
                <img
                  src={poi.image_url || makeFallbackCoverSvg(poi.name, idx)}
                  alt={poi.name}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  onClick={() =>
                    setInspectingPoi({
                      poiId: poi.poi_id,
                      fallbackStop: buildFallbackStopFromExplorePoi(
                        currentCat.exploreCat,
                        poi
                      ),
                    })
                  }
                  onError={(e) => {
                    e.currentTarget.onerror = null;
                    e.currentTarget.src = makeFallbackCoverSvg(poi.name, idx);
                  }}
                  className="w-20 h-20 rounded-xl object-cover shrink-0 bg-slate-100 border border-slate-200/70 cursor-pointer"
                />

                <div className="flex-1 min-w-0">
                  <div className="flex items-start justify-between gap-2">
                    <h4
                      onClick={() =>
                        setInspectingPoi({
                          poiId: poi.poi_id,
                          fallbackStop: buildFallbackStopFromExplorePoi(
                            currentCat.exploreCat,
                            poi
                          ),
                        })
                      }
                      className="text-sm font-bold text-slate-900 leading-snug line-clamp-1 cursor-pointer hover:text-blue-600"
                    >
                      {poi.name}
                    </h4>

                    {poi.rating !== undefined && poi.rating > 0 && (
                      <span className="inline-flex items-center gap-0.5 text-xs font-bold text-amber-600 shrink-0">
                        <Star className="w-3 h-3 fill-amber-400 text-amber-500" />
                        {poi.rating}
                      </span>
                    )}
                  </div>

                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="px-1.5 py-0.5 rounded bg-orange-50 text-orange-700 font-semibold">
                      <Sparkles className="w-2.5 h-2.5 inline mr-0.5 -mt-0.5" />
                      {currentCat.label}
                    </span>
                    {poi.cost !== undefined && poi.cost > 0 && (
                      <span className="text-emerald-700 font-semibold">
                        参考 ¥{Math.round(poi.cost)}
                      </span>
                    )}
                    {dist !== null && (
                      <span className="text-slate-500">
                        · 距路线 {formatDistance(dist)}
                      </span>
                    )}
                  </div>

                  <div className="mt-1 text-[11px] text-slate-500 flex items-center gap-1 truncate">
                    <MapPin className="w-3 h-3 text-slate-400 shrink-0" />
                    <span className="truncate">{poi.address || poi.category}</span>
                  </div>

                  <div className="mt-2 flex items-center justify-between gap-2">
                    {placedLabel ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-600">
                        <Check className="w-3.5 h-3.5" />
                        {placedLabel}
                      </span>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            addStopFromPoi(targetDay, poi, {
                              ...defaults,
                              smartInsert: true,
                            })
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold transition"
                        >
                          <Plus className="w-3 h-3" />
                          加至第{targetDay}天
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            addUnassignedStopFromPoi(poi, defaults)
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700 text-[11px] font-semibold transition"
                        >
                          <Bookmark className="w-3 h-3 text-amber-500" />
                          待安排
                        </button>
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        setInspectingPoi({
                          poiId: poi.poi_id,
                          fallbackStop: buildFallbackStopFromExplorePoi(
                            currentCat.exploreCat,
                            poi
                          ),
                        })
                      }
                      className="text-[11px] text-slate-500 hover:text-blue-600 font-medium shrink-0"
                    >
                      详情 →
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

function inferReservationTip(stop: StopItem): string {
  const nameAndDesc = `${stop.name} ${stop.description || ''}`;
  if (/(博物院|博物馆|纪念馆|美术馆|科技馆)/.test(nameAndDesc)) {
    return stop.cost <= 0
      ? '免费公立场馆 · 建议提前在官方公众号实名预约入馆'
      : `门票参考 ¥${stop.cost} · 热门展馆建议提前官方渠道预约`;
  }
  if (/(兵马俑|故宫|莫高窟|九寨沟|黄山|华清宫|大熊猫|拙政园)/.test(stop.name)) {
    return `门票参考 ¥${stop.cost} · 热门景区建议提前实名预约购票`;
  }
  if (stop.cost <= 0) {
    return '免费开放 · 无需首道大门票';
  }
  return `门票参考 ¥${stop.cost} · 具体收费及优惠政策以景区官方公示为准`;
}

/**
 * 工作台 Tab 3：「费用与预约」（对标视频 01:46 ~ 01:51 预订与费用管理清单，不伪造 OTA 下单）
 */
export const BudgetAndBookingPanel: React.FC<{ plan: TripPlan }> = ({
  plan,
}) => {
  const setInspectingPoi = useTripStore((s) => s.setInspectingPoi);
  const budget = plan.budget;
  // 跨城交通子页签：火车（默认，保持原有行为）/ 飞机（外部平台精确查询）
  const [intercityTab, setIntercityTab] = useState<'train' | 'flight'>('train');

  const attractionItems = useMemo(
    () =>
      plan.days.flatMap((d) =>
        d.stops
          .filter((s) => s.kind === 'attraction')
          .map((stop) => ({ dayIndex: d.day_index, mode: d.transportation, stop }))
      ),
    [plan.days]
  );

  const mealItems = useMemo(
    () =>
      plan.days.flatMap((d) =>
        d.stops
          .filter((s) => s.kind === 'meal')
          .map((stop) => ({ dayIndex: d.day_index, mode: d.transportation, stop }))
      ),
    [plan.days]
  );

  const hotelItems = useMemo(
    () =>
      plan.days
        .filter((d) => Boolean(d.hotel))
        .map((d) => ({ dayIndex: d.day_index, date: d.date, hotel: d.hotel! })),
    [plan.days]
  );

  const intercityCost = budget.total_intercity ?? 0;
  const budgetCells = [
    { label: '景点门票', val: budget.total_attractions, cls: 'text-blue-700 bg-blue-50/70' },
    { label: '酒店住宿', val: budget.total_hotels, cls: 'text-indigo-700 bg-indigo-50/70' },
    { label: '地道餐饮', val: budget.total_meals, cls: 'text-orange-700 bg-orange-50/70' },
    { label: '市内交通', val: budget.total_transportation, cls: 'text-slate-700 bg-slate-100' },
    ...(intercityCost > 0
      ? [{ label: '跨城火车', val: intercityCost, cls: 'text-cyan-700 bg-cyan-50/80' }]
      : []),
  ];

  return (
    <div className="space-y-3">
      {/* 总预估费用卡 */}
      <section className="bg-white border border-slate-200/90 rounded-2xl p-4 shadow-sm space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-[11px] text-slate-500">
              {intercityCost > 0
                ? `费用为高德参考单人预估（已含选定跨城火车票 ¥${intercityCost}）`
                : '费用为高德参考单人预估（可在下方查询往返高铁/火车票并计入总预算）'}
            </div>
            <div className="text-base font-extrabold text-slate-900 flex items-center gap-1.5 mt-0.5">
              <Wallet className="w-4 h-4 text-emerald-600" />
              行程总预估：约 ¥{budget.total}
            </div>
          </div>
          <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-bold">
            {plan.travel_days} 天 {attractionItems.length} 景
          </span>
        </div>

        <div
          className={`grid gap-2 text-center ${
            intercityCost > 0 ? 'grid-cols-2 sm:grid-cols-5' : 'grid-cols-4'
          }`}
        >
          {budgetCells.map((item) => (
            <div
              key={item.label}
              className={`rounded-xl px-2 py-2 border border-slate-200/60 ${item.cls}`}
            >
              <div className="text-[10px] opacity-80">{item.label}</div>
              <div className="text-xs font-extrabold mt-0.5">¥{item.val}</div>
            </div>
          ))}
        </div>
      </section>

      {/* 跨城交通：火车 / 飞机 二选一子页签 */}
      <div className="space-y-2">
        <div className="inline-flex rounded-xl bg-slate-100 p-0.5 border border-slate-200/70">
          <button
            type="button"
            onClick={() => setIntercityTab('train')}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${
              intercityTab === 'train'
                ? 'bg-white text-cyan-700 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            火车 / 高铁
          </button>
          <button
            type="button"
            onClick={() => setIntercityTab('flight')}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${
              intercityTab === 'flight'
                ? 'bg-white text-sky-700 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            飞机
          </button>
        </div>

        {intercityTab === 'train' ? (
          <TrainSearchPanel plan={plan} />
        ) : (
          <FlightSearchPanel plan={plan} />
        )}
      </div>

      {/* 景点门票与预约提醒清单 */}
      <section className="bg-white border border-slate-200/90 rounded-2xl p-3.5 shadow-sm space-y-2.5">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
            <Ticket className="w-3.5 h-3.5 text-emerald-600" />
            景点玩乐与预约清单（{attractionItems.length} 处）
          </h3>
          <span className="text-[11px] font-semibold text-slate-500">
            小计 ¥{budget.total_attractions}
          </span>
        </div>

        <div className="divide-y divide-slate-100">
          {attractionItems.map(({ dayIndex, mode, stop }) => (
            <div
              key={stop.id}
              className="py-2.5 first:pt-1 last:pb-0 flex items-center justify-between gap-2.5"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-bold text-slate-900 truncate">
                    {stop.name}
                  </span>
                  {stop.is_indoor && (
                    <span className="px-1.5 py-0.2 rounded bg-indigo-50 text-indigo-700 text-[10px] font-semibold shrink-0">
                      室内
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  第{dayIndex}天 · {inferReservationTip(stop)}
                </div>
                {stop.open_time && (
                  <div className="text-[10px] text-slate-400 mt-0.5 flex items-center gap-1">
                    <Clock className="w-2.5 h-2.5 shrink-0" />
                    <span className="truncate">开放：{stop.open_time}</span>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    setInspectingPoi({
                      poiId: stop.poi_id || stop.id,
                      fallbackStop: stop,
                    })
                  }
                  className="px-2.5 py-1 rounded-lg border border-blue-200 bg-blue-50/70 hover:bg-blue-100 text-blue-700 text-[11px] font-semibold transition"
                >
                  <Info className="w-3 h-3 inline mr-0.5 -mt-0.5" />
                  详情
                </button>
                {isValidGcj02(stop.location) && (
                  <a
                    href={buildAmapNavigationToUri(stop.location, stop.name, mode)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="p-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
                    title="高德导航"
                  >
                    <Navigation className="w-3.5 h-3.5 text-blue-600" />
                  </a>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 每日住宿清单 */}
      {hotelItems.length > 0 && (
        <section className="bg-white border border-slate-200/90 rounded-2xl p-3.5 shadow-sm space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
              <Hotel className="w-3.5 h-3.5 text-indigo-600" />
              推荐住宿安排（{hotelItems.length} 晚）
            </h3>
            <span className="text-[11px] font-semibold text-slate-500">
              小计 ¥{budget.total_hotels}
            </span>
          </div>

          <div className="divide-y divide-slate-100">
            {hotelItems.map(({ dayIndex, date, hotel }) => (
              <div
                key={`h_${dayIndex}`}
                className="py-2 first:pt-0.5 last:pb-0 flex items-center justify-between gap-2.5"
              >
                <div className="min-w-0">
                  <div className="text-xs font-bold text-slate-900 truncate">
                    {hotel.name}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate mt-0.5">
                    第{dayIndex}天 ({date}) · 参考 ¥{hotel.price_per_night}/晚 ·{' '}
                    {hotel.type}
                  </div>
                </div>
                {isValidGcj02(hotel.location) && (
                  <a
                    href={buildAmapMarkerUri(hotel.location, hotel.name)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 shrink-0"
                  >
                    高德查看
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 餐饮参考清单 */}
      {mealItems.length > 0 && (
        <section className="bg-white border border-slate-200/90 rounded-2xl p-3.5 shadow-sm space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
              <Utensils className="w-3.5 h-3.5 text-orange-600" />
              地道餐饮预算明细（{mealItems.length} 顿）
            </h3>
            <span className="text-[11px] font-semibold text-slate-500">
              小计 ¥{budget.total_meals}
            </span>
          </div>

          <div className="divide-y divide-slate-100">
            {mealItems.map(({ dayIndex, stop }) => (
              <div
                key={stop.id}
                className="py-2 first:pt-0.5 last:pb-0 flex items-center justify-between gap-2 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-bold text-slate-900">{stop.name}</span>
                  <span className="text-[11px] text-slate-500 ml-1.5">
                    第{dayIndex}天 · {formatMealLabel(stop.meal_type)}
                  </span>
                </div>
                <span className="text-[11px] font-semibold text-amber-800 shrink-0">
                  {stop.cost > 0 ? `参考人均 ¥${stop.cost}` : '丰俭由人'}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
