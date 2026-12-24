import React, { useEffect, useState } from 'react';
import {
  Calendar,
  Gauge,
  Info,
  Loader2,
  Lock,
  MapPin,
  Sparkles,
  StopCircle,
  X,
} from 'lucide-react';
import type { TransportMode, TripPace, TripPlanRequest } from '@/types/protocol';
import { useTripStore } from '@/stores/tripStore';
import { useAuthStore } from '@/stores/authStore';
import { UsagePolicyModal } from './UsagePolicyModal';
import { ModelFallbackNotice, ModelSourceBadge } from './ModelSourceBadge';
import { loadPrefsMemory, savePrefsMemory } from '@/utils/prefsMemory';
import {
  ACCOMMODATION_OPTIONS,
  HOT_CITIES,
  PREFERENCE_TAGS,
} from '@/utils/travelOptions';
import {
  addDaysToDate,
  clampTravelDays,
  diffTravelDays,
  getTodayDateStr,
  MAX_TRAVEL_DAYS,
  MIN_TRAVEL_DAYS,
} from '@/utils/format';

const AMBIGUOUS_MARKER = '请点击你要去的具体位置：';

function parseAmbiguousCandidates(errMsg: string | null): {
  promptText: string;
  candidates: string[];
} | null {
  if (!errMsg) return null;
  const idx = errMsg.indexOf(AMBIGUOUS_MARKER);
  if (idx === -1) return null;
  const rawPrompt = errMsg.slice(0, idx).replace(/^生成失败：/, '').trim();
  const rawList = errMsg.slice(idx + AMBIGUOUS_MARKER.length);
  const candidates = rawList
    .split('｜')
    .map((s) => s.trim())
    .filter(Boolean);
  if (candidates.length < 2) return null;
  return {
    promptText: rawPrompt || '检测到多个同名地点，请点击确认你要去哪一个：',
    candidates,
  };
}

export const PlanFormModal: React.FC = () => {
  const isOpen = useTripStore((s) => s.isFormModalOpen);
  const formPrefill = useTripStore((s) => s.formPrefill);
  const setFormPrefill = useTripStore.setState;
  const tripPlan = useTripStore((s) => s.tripPlan);
  const guestTrialUsed = useTripStore((s) => s.guestTrialUsed);
  const isGenerating = useTripStore((s) => s.isGeneratingPlan);
  const stageLabel = useTripStore((s) => s.generatingStageLabel);
  const planError = useTripStore((s) => s.planError);
  const planErrorCode = useTripStore((s) => s.planErrorCode);
  const modelSource = useTripStore((s) => s.modelSource);
  const fallbackReason = useTripStore((s) => s.fallbackReason);
  const usagePolicy = useTripStore((s) => s.healthStatus?.usage_policy);

  const setFormModalOpen = useTripStore((s) => s.setFormModalOpen);
  const generatePlan = useTripStore((s) => s.generatePlan);
  const cancelPlanGeneration = useTripStore((s) => s.cancelPlanGeneration);
  const user = useAuthStore((s) => s.user);
  const profile = useAuthStore((s) => s.profile);
  const setAuthModalOpen = useAuthStore((s) => s.setAuthModalOpen);
  const updateProfile = useAuthStore((s) => s.updateProfile);

  const today = getTodayDateStr();
  const initialDays = clampTravelDays(tripPlan?.travel_days || 2);
  const initialStart =
    tripPlan?.start_date && tripPlan.start_date >= today
      ? tripPlan.start_date
      : today;
  const [city, setCity] = useState(tripPlan?.city || '泉州');
  const [originCity, setOriginCity] = useState(tripPlan?.origin_city || '');
  const [startDate, setStartDate] = useState(initialStart);
  const [travelDays, setTravelDays] = useState(initialDays);
  const [endDate, setEndDate] = useState(
    addDaysToDate(initialStart, initialDays - 1)
  );
  const [transportation, setTransportation] =
    useState<TransportMode>('driving');
  const [pace, setPace] = useState<TripPace>(
    tripPlan?.days[0]?.pace || 'balanced'
  );
  const [accommodation, setAccommodation] = useState('舒适型酒店');
  const [preferences, setPreferences] = useState<string[]>([
    '历史文化',
    '地道美食',
  ]);
  const [freeText, setFreeText] = useState('');
  const [memoryHint, setMemoryHint] = useState('');
  const [usageOpen, setUsageOpen] = useState(false);

  useEffect(() => {
    if (isOpen) {
      const safeDays = clampTravelDays(travelDays);
      const safeStart = startDate || getTodayDateStr();
      setTravelDays(safeDays);
      setStartDate(safeStart);
      setEndDate(addDaysToDate(safeStart, safeDays - 1));
      // 一键复用历史行程：优先使用预填参数
      if (formPrefill) {
        setCity(formPrefill.city);
        setOriginCity(formPrefill.origin_city || '');
        setStartDate(formPrefill.start_date);
        setTravelDays(formPrefill.travel_days);
        setEndDate(formPrefill.end_date);
        setTransportation(formPrefill.transportation);
        if (formPrefill.pace) setPace(formPrefill.pace);
        setAccommodation(formPrefill.accommodation);
        if (formPrefill.preferences.length > 0) {
          setPreferences(formPrefill.preferences);
        }
        setFreeText(formPrefill.free_text_input || '');
        setFormPrefill({ formPrefill: null });
      } else if (user && profile) {
        // 仅在登录状态下使用当前账号专属的云端档案预填，绝不向游客泄露上一位账号的偏好
        if (profile.accommodation) setAccommodation(profile.accommodation);
        if (profile.transportation) setTransportation(profile.transportation);
        if (
          Array.isArray(profile.preferences) &&
          profile.preferences.length > 0
        ) {
          setPreferences(profile.preferences);
        }
        if (
          Array.isArray(profile.favorite_cities) &&
          profile.favorite_cities.length > 0 &&
          !tripPlan
        ) {
          setCity(profile.favorite_cities[0]);
        }
        setMemoryHint('');
      } else if (user) {
        const mem = loadPrefsMemory();
        if (mem) {
          if (mem.preferences.length > 0) setPreferences(mem.preferences);
          if (mem.accommodation) setAccommodation(mem.accommodation);
          if (mem.transportation) setTransportation(mem.transportation);
          setMemoryHint('已按你的偏好预填，可随时修改');
        }
      } else {
        setMemoryHint('');
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, user]);

  if (!isOpen) return null;

  const handleStartDateChange = (nextStart: string) => {
    setStartDate(nextStart);
    setEndDate(addDaysToDate(nextStart, travelDays - 1));
  };

  const handleEndDateChange = (nextEnd: string) => {
    if (nextEnd < startDate) {
      setEndDate(startDate);
      setTravelDays(1);
      return;
    }
    const days = diffTravelDays(startDate, nextEnd);
    setTravelDays(days);
    setEndDate(addDaysToDate(startDate, days - 1));
  };

  const handleDaysChange = (rawDays: number) => {
    const clamped = clampTravelDays(rawDays);
    setTravelDays(clamped);
    setEndDate(addDaysToDate(startDate, clamped - 1));
  };

  const togglePref = (tag: string) => {
    setPreferences((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]
    );
  };

  const submitWithCity = async (targetCity: string) => {
    const cleanCity = targetCity.trim();
    if (!cleanCity || isGenerating) return;

    if (!useAuthStore.getState().user && guestTrialUsed) {
      setAuthModalOpen(true);
      return;
    }

    const safeDays = clampTravelDays(travelDays);
    const alignedEnd = addDaysToDate(startDate, safeDays - 1);

    const payload: TripPlanRequest = {
      city: cleanCity,
      start_date: startDate,
      end_date: alignedEnd,
      travel_days: safeDays,
      transportation,
      accommodation,
      preferences,
      free_text_input: freeText.trim() || undefined,
      pace,
      origin_city: originCity.trim() || undefined,
    };

    const ok = await generatePlan(payload);
    if (ok && useAuthStore.getState().user) {
      // 仅在登录账号下沉淀偏好记忆与云端档案
      savePrefsMemory(payload);
      void updateProfile({
        preferences,
        accommodation,
        transportation,
        favorite_cities: Array.from(
          new Set([...(profile?.favorite_cities?.slice(0, 4) ?? []), cleanCity])
        ).slice(0, 5),
      }).catch(() => {});
    } else if (!ok && useTripStore.getState().planErrorCode === 'AUTH_REQUIRED') {
      setAuthModalOpen(true);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitWithCity(city);
  };

  const handlePickDisambiguatedCity = (candidateLabel: string) => {
    const normalizedDest = candidateLabel.replace(/·/g, '').trim();
    setCity(normalizedDest);
    void submitWithCity(normalizedDest);
  };

  const ambiguousInfo = parseAmbiguousCandidates(planError);
  const isAuthRequiredErr = planErrorCode === 'AUTH_REQUIRED';
  const guestLimit = usagePolicy?.guest_plan_limit ?? 1;
  const planLimit = usagePolicy?.llm_daily_plan_limit ?? 20;
  const retryCount = usagePolicy?.llm_max_retries ?? 1;
  const timeoutLabel = usagePolicy
    ? usagePolicy.llm_timeout_ms >= 1000
      ? `${Math.round(usagePolicy.llm_timeout_ms / 1000)} 秒`
      : `${usagePolicy.llm_timeout_ms} 毫秒`
    : '360 秒';

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 no-print">
      <div className="bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl border border-slate-200 max-w-lg w-full max-h-[92dvh] sm:max-h-[92vh] overflow-y-auto">
        <div className="px-4 sm:px-6 py-3.5 sm:py-4 border-b border-slate-100 flex items-center justify-between sticky top-0 bg-white z-10">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-blue-600 shrink-0" />
              定制国内旅行路线规划
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              自动检索高德真实景点与地道餐饮，生成按天顺路折线与预算
            </p>
          </div>
          {!isGenerating && (
            <button
              type="button"
              onClick={() => setFormModalOpen(false)}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 shrink-0"
              title="关闭弹窗"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="p-4 sm:p-6 pb-safe space-y-4">
          {/* 未登录游客单次体验提示条 */}
          {!user && (
            <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 flex items-center justify-between gap-2 text-[11px] text-amber-900">
              <span className="leading-snug">
                {guestTrialUsed
                  ? `游客免费 ${guestLimit} 次查询已用完，请登录或注册后继续规划并保存历史方案`
                  : `当前未登录：默认可免费体验查询 ${guestLimit} 次，登录后开启专属行程库与每日 ${planLimit} 次额度`}
              </span>
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold shrink-0"
              >
                登录 / 注册
              </button>
            </div>
          )}

          {user && memoryHint && (
            <div className="rounded-xl bg-violet-50 border border-violet-200 px-3 py-2 text-[11px] text-violet-800">
              {memoryHint}
            </div>
          )}

          {/* 目的地输入 + 热门快捷城市 */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              目的地（支持国内城市 / 区县 / 古镇景区） *
            </label>
            <input
              type="text"
              required
              disabled={isGenerating}
              value={city}
              onChange={(e) => setCity(e.target.value)}
              placeholder="例如：南京、泉州、楼观新镇、沙溪古镇（重名会自动提示选省市）..."
              className="w-full rounded-xl border border-slate-300 px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:bg-slate-100"
            />
            <div className="flex flex-wrap gap-1.5 mt-2">
              {HOT_CITIES.map((c) => (
                <button
                  key={c}
                  type="button"
                  disabled={isGenerating}
                  onClick={() => setCity(c)}
                  className={`px-2.5 py-0.5 rounded-full text-xs transition ${
                    city === c
                      ? 'bg-blue-600 text-white font-medium'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {c}
                </button>
              ))}
            </div>
          </div>

          {/* 可选：出发城市（关联跨城高铁/火车查询） */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              出发城市（选填，用于一键查询跨城高铁 / 火车车次与票价）
            </label>
            <input
              type="text"
              disabled={isGenerating}
              value={originCity}
              onChange={(e) => setOriginCity(e.target.value)}
              placeholder="例如：北京、上海、深圳（选填，生成后也可随时切换出发地）"
              className="w-full rounded-xl border border-slate-300 px-3.5 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:bg-slate-100"
            />
          </div>

          {/* 日期与天数双向联动（手机端 2 列折行防日期控件截断，桌面端 3 列并排） */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                出发日期
              </label>
              <div className="relative">
                <input
                  type="date"
                  required
                  disabled={isGenerating}
                  value={startDate}
                  onChange={(e) => handleStartDateChange(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                返程日期
              </label>
              <input
                type="date"
                required
                min={startDate}
                disabled={isGenerating}
                value={endDate}
                onChange={(e) => handleEndDateChange(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div className="col-span-2 sm:col-span-1">
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                天数 ({MIN_TRAVEL_DAYS}~{MAX_TRAVEL_DAYS}天)
              </label>
              <div className="flex items-center gap-1">
                <Calendar className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <input
                  type="number"
                  min={MIN_TRAVEL_DAYS}
                  max={MAX_TRAVEL_DAYS}
                  disabled={isGenerating}
                  value={travelDays}
                  onChange={(e) => handleDaysChange(Number(e.target.value))}
                  className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
            </div>
          </div>

          {/* 交通方式与住宿偏好（手机端单列不截断下拉文案，>=sm 双列） */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 sm:gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                主要市内交通
              </label>
              <select
                disabled={isGenerating}
                value={transportation}
                onChange={(e) =>
                  setTransportation(e.target.value as TransportMode)
                }
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                <option value="driving">打车 / 自驾（公路实线）</option>
                <option value="subway">地铁优先（无地铁自动转公交）</option>
                <option value="bus">纯公交出行（不乘地铁）</option>
                <option value="walking">步行漫游 Citywalk（虚线步道）</option>
                <option value="transit">公共交通综合（地铁+公交）</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                住宿档次偏好
              </label>
              <select
                disabled={isGenerating}
                value={accommodation}
                onChange={(e) => setAccommodation(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                {ACCOMMODATION_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* 出行体力与节奏滑块 */}
          <div>
            <label className="text-xs font-semibold text-slate-700 mb-1.5 flex flex-wrap items-center justify-between gap-1">
              <span className="inline-flex items-center gap-1">
                <Gauge className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                出行节奏强度
              </span>
              <span className="text-[11px] font-normal text-slate-500">
                {pace === 'relaxed'
                  ? '09:30出发 · 每日2景+正餐'
                  : pace === 'intensive'
                    ? '08:00出发 · 每日4~5景高密打卡'
                    : '09:00出发 · 每日3景劳逸结合'}
              </span>
            </label>
            <div className="grid grid-cols-3 gap-2 rounded-xl bg-slate-100 p-1">
              {(
                [
                  { key: 'relaxed', title: '🟢 松弛漫游', sub: '带长辈/不赶路' },
                  { key: 'balanced', title: '⚖️ 舒适均衡', sub: '经典顺路节奏' },
                  { key: 'intensive', title: '🔥 特种兵打卡', sub: '高密串联加站' },
                ] as const
              ).map((item) => {
                const active = pace === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    disabled={isGenerating}
                    onClick={() => setPace(item.key)}
                    className={`rounded-lg px-2 py-1.5 text-center transition ${
                      active
                        ? 'bg-white text-blue-700 shadow-sm ring-1 ring-blue-500/30'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <div className="text-xs font-bold">{item.title}</div>
                    <div className="text-[10px] text-slate-500 mt-0.5">
                      {item.sub}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 旅行风格标签 */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              旅行偏好标签（可多选）
            </label>
            <div className="flex flex-wrap gap-1.5">
              {PREFERENCE_TAGS.map((tag) => {
                const active = preferences.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    disabled={isGenerating}
                    onClick={() => togglePref(tag)}
                    className={`px-3 py-1 rounded-full text-xs border transition ${
                      active
                        ? 'bg-blue-50 border-blue-500 text-blue-700 font-semibold'
                        : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 自由要求 */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              额外定制要求（选填）
            </label>
            <textarea
              rows={2}
              disabled={isGenerating}
              value={freeText}
              onChange={(e) => setFreeText(e.target.value)}
              placeholder="如：住在西街附近，每天不超过4个点，想吃姜母鸭和石花膏..."
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* 同名多地交互消歧选择卡（0.5 秒前置拦截，不扣游客唯一 1 次额度） */}
          {ambiguousInfo && !isGenerating && (
            <div className="rounded-xl bg-amber-50 border border-amber-300 p-3.5 text-xs text-amber-950 space-y-2.5">
              <div className="font-semibold text-amber-900">
                {ambiguousInfo.promptText}请点击确认你要去哪一个：
              </div>
              <div className="flex flex-wrap gap-2">
                {ambiguousInfo.candidates.map((cand) => (
                  <button
                    key={cand}
                    type="button"
                    onClick={() => handlePickDisambiguatedCity(cand)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white hover:bg-blue-600 text-slate-800 hover:text-white border border-amber-300 hover:border-blue-600 font-semibold shadow-sm transition"
                  >
                    <MapPin className="w-3.5 h-3.5 text-blue-600 group-hover:text-white shrink-0" />
                    <span>{cand}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 游客额度耗尽需登录引导 或 常规错误反馈 */}
          {planError && !ambiguousInfo && (
            <div
              className={`rounded-xl border p-3 text-xs space-y-2 leading-relaxed ${
                isAuthRequiredErr
                  ? 'bg-amber-50 border-amber-300 text-amber-950'
                  : 'bg-red-50 border-red-200 text-red-700'
              }`}
            >
              <div className="flex items-start gap-1.5">
                {isAuthRequiredErr && (
                  <Lock className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                )}
                <span>{isAuthRequiredErr ? planError : `生成失败：${planError}`}</span>
              </div>
              {!isGenerating &&
                (isAuthRequiredErr ? (
                  <button
                    type="button"
                    onClick={() => setAuthModalOpen(true)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold"
                  >
                    立即登录 / 注册账号解锁
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void submitWithCity(city)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-red-300 text-red-700 font-semibold hover:bg-red-100/50"
                  >
                    重试一次
                  </button>
                ))}
            </div>
          )}

          {/* 额度与超时明文说明 */}
          <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-[11px] leading-relaxed text-slate-500">
            <Info className="w-3 h-3 inline-block mr-1 -mt-0.5 text-slate-400" />
            <b className="font-semibold text-slate-600">AI 规划额度：</b>
            {user
              ? `当前登录账号每 24 小时 ${planLimit} 次`
              : `未登录游客默认免费 ${guestLimit} 次，登录后每账号每 24 小时 ${planLimit} 次`}
            ；单次模型调用超时 {timeoutLabel}
            {retryCount > 0 ? `，自动重试最多 ${retryCount} 次` : ''}。
            <button
              type="button"
              onClick={() => setUsageOpen(true)}
              className="ml-1 font-semibold text-blue-600 hover:underline"
            >
              查看完整规则
            </button>
          </div>

          {/* 生成中状态条与主动取消 */}
          {isGenerating ? (
            <div className="rounded-xl bg-blue-50 border border-blue-200 p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
                  <Loader2 className="w-4 h-4 text-blue-600 animate-spin shrink-0" />
                  <span className="text-xs font-medium text-blue-800 min-w-0 break-words">
                    {stageLabel || '正在规划行程与真实道路折线...'}
                  </span>
                  <ModelSourceBadge
                    modelSource={modelSource}
                    fallbackReason={fallbackReason}
                  />
                </div>
                <button
                  type="button"
                  onClick={cancelPlanGeneration}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-blue-300 text-xs font-semibold text-slate-700 hover:bg-slate-50 shrink-0"
                >
                  <StopCircle className="w-3.5 h-3.5 text-red-500" />
                  停止
                </button>
              </div>
              {modelSource === 'cloud' && (
                <ModelFallbackNotice
                  fallbackReason={fallbackReason}
                  showReason
                  className="justify-start text-left"
                />
              )}
            </div>
          ) : (
            <div className="flex items-center justify-end gap-2 pt-1">
              {(tripPlan || (!user && guestTrialUsed)) && (
                <button
                  type="button"
                  onClick={() => setFormModalOpen(false)}
                  className="px-4 py-2 rounded-xl text-xs font-medium text-slate-600 hover:bg-slate-100"
                >
                  取消
                </button>
              )}
              {!user && guestTrialUsed ? (
                <button
                  type="button"
                  onClick={() => setAuthModalOpen(true)}
                  className="px-5 py-2.5 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white shadow-sm transition"
                >
                  登录 / 注册以继续生成
                </button>
              ) : (
                <button
                  type="submit"
                  className="px-5 py-2.5 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white shadow-sm transition"
                >
                  {!user ? '免费体验生成（限 1 次）' : '开始生成路线规划'}
                </button>
              )}
            </div>
          )}
        </form>
      </div>
      <UsagePolicyModal open={usageOpen} onClose={() => setUsageOpen(false)} />
    </div>
  );
};
