import { create } from 'zustand';
import type {
  HealthData,
  MealType,
  ModelSource,
  ModelSourceMeta,
  POIItem,
  SelectedTrainTicket,
  StopItem,
  StopKind,
  TransportMode,
  TripPace,
  TripPlan,
  TripPlanRequest,
} from '@/types/protocol';
import {
  calculateRoute,
  checkHealth,
  createTripPlanStream,
  getCityWeather,
} from '@/services/api';
import { ApiRequestError } from '@/services/http';
import {
  deleteCloudTrip,
  getAuthToken,
  listCloudTrips,
  saveCloudTrip,
} from '@/services/auth';
import { recalculatePlanBudget } from '@/utils/budget';
import { estimateDistanceMeters, isValidGcj02 } from '@/utils/geo';
import { resolveModelSourceMeta } from '@/utils/modelSource';
import {
  optimizeDayStopsOrder,
  pickBestDayForUnassignedStop,
} from '@/utils/routeOptimizer';
import { recomputeFrontendStopTimes } from '@/utils/stamina';

const LEGACY_GLOBAL_STATE_KEY = 'trip_planner_v1_state';
const LEGACY_GLOBAL_SAVED_KEY = 'trip_planner_saved_plans_v1';

const GUEST_SESSION_PLAN_KEY = 'trip_planner_guest_trial_plan_v2';
const GUEST_TRIAL_USED_KEY = 'trip_planner_guest_trial_used_v2';

const MAX_UNDO_STEPS = 5;
const MAX_SAVED_PLANS = 20;

function userStateKey(userId: string): string {
  return `trip_planner_v2_state_u_${userId}`;
}

function userSavedKey(userId: string): string {
  return `trip_planner_v2_saved_u_${userId}`;
}

export interface SavedPlanEntry {
  /** 与 plan.plan_id 一致的主键 */
  id: string;
  /** 用户可自定义的方案标题（默认如 "延安 · 2日游"） */
  title: string;
  /** 最近保存或修改时间 ISO-8601 */
  savedAt: string;
  /** 完整行程快照（含真实道路折线、换乘步骤、天气与预算） */
  plan: TripPlan;
  /** 是否收藏，收藏的方案在列表置顶 */
  favorite?: boolean;
}

// 每个 day_index 独立的算路竞态控制器与递增序号（边界 #8）
const dayRouteControllers = new Map<number, AbortController>();
const dayRouteSeqs = new Map<number, number>();
let planAbortController: AbortController | null = null;

function clonePlan(plan: TripPlan): TripPlan {
  return JSON.parse(JSON.stringify(plan)) as TripPlan;
}

function cloneStops(stops: StopItem[]): StopItem[] {
  return JSON.parse(JSON.stringify(stops)) as StopItem[];
}

function insertStopAtMinDetour(stops: StopItem[], candidate: StopItem): StopItem[] {
  if (stops.length === 0) return [candidate];
  const minIdx =
    stops[0]?.kind === 'meal' && stops[0]?.meal_type === 'breakfast' ? 1 : 0;
  const maxIdx =
    stops[stops.length - 1]?.kind === 'meal' &&
    stops[stops.length - 1]?.meal_type === 'dinner'
      ? stops.length - 1
      : stops.length;

  let bestPos = maxIdx;
  let bestExtra = Number.POSITIVE_INFINITY;
  for (let pos = minIdx; pos <= maxIdx; pos++) {
    const prev = stops[pos - 1];
    const next = stops[pos];
    const added =
      (prev ? estimateDistanceMeters(prev.location, candidate.location) : 0) +
      (next ? estimateDistanceMeters(candidate.location, next.location) : 0) -
      (prev && next ? estimateDistanceMeters(prev.location, next.location) : 0);
    if (added < bestExtra) {
      bestExtra = added;
      bestPos = pos;
    }
  }
  const out = cloneStops(stops);
  out.splice(bestPos, 0, candidate);
  return out;
}

function abortAllInFlightDayRoutes(): void {
  for (const [dayIdx, ctrl] of dayRouteControllers.entries()) {
    ctrl.abort();
    dayRouteSeqs.set(dayIdx, (dayRouteSeqs.get(dayIdx) ?? 0) + 1);
  }
  dayRouteControllers.clear();
}

function isValidPlanObject(parsed: unknown): parsed is TripPlan {
  const p = parsed as Partial<TripPlan> | null;
  return Boolean(
    p &&
      typeof p.plan_id === 'string' &&
      typeof p.city === 'string' &&
      Array.isArray(p.days) &&
      p.days.every((d) => typeof d.day_index === 'number' && Array.isArray(d.stops))
  );
}

function makeDefaultPlanTitle(plan: TripPlan): string {
  return `${plan.city} · ${plan.travel_days}日路线`;
}

/** 清理早期版本遗留的无用户归属全局 localStorage 键，杜绝跨账号串数据 */
function purgeLegacyGlobalStorage(): void {
  try {
    window.localStorage.removeItem(LEGACY_GLOBAL_STATE_KEY);
    window.localStorage.removeItem(LEGACY_GLOBAL_SAVED_KEY);
  } catch {
    // ignore
  }
}

function loadGuestSessionPlan(): TripPlan | null {
  try {
    const raw = window.sessionStorage.getItem(GUEST_SESSION_PLAN_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (isValidPlanObject(parsed)) return parsed;
    window.sessionStorage.removeItem(GUEST_SESSION_PLAN_KEY);
  } catch {
    // ignore
  }
  return null;
}

function saveGuestSessionPlan(plan: TripPlan | null): void {
  try {
    if (!plan) {
      window.sessionStorage.removeItem(GUEST_SESSION_PLAN_KEY);
    } else {
      window.sessionStorage.setItem(GUEST_SESSION_PLAN_KEY, JSON.stringify(plan));
      window.sessionStorage.setItem(GUEST_TRIAL_USED_KEY, '1');
    }
  } catch {
    // ignore
  }
}

function loadGuestTrialUsedFlag(): boolean {
  try {
    return window.sessionStorage.getItem(GUEST_TRIAL_USED_KEY) === '1';
  } catch {
    return false;
  }
}

function loadUserScopedPlan(userId: string): TripPlan | null {
  try {
    const raw = window.localStorage.getItem(userStateKey(userId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (isValidPlanObject(parsed)) return parsed;
    window.localStorage.removeItem(userStateKey(userId));
  } catch {
    // ignore
  }
  return null;
}

function persistUserScopedPlan(userId: string, plan: TripPlan | null): void {
  try {
    if (!plan) {
      window.localStorage.removeItem(userStateKey(userId));
    } else {
      window.localStorage.setItem(userStateKey(userId), JSON.stringify(plan));
    }
  } catch {
    // ignore
  }
}

function loadUserScopedSavedPlans(userId: string): SavedPlanEntry[] {
  try {
    const raw = window.localStorage.getItem(userSavedKey(userId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .filter(
          (item): item is SavedPlanEntry =>
            Boolean(
              item &&
                typeof item.id === 'string' &&
                typeof item.title === 'string' &&
                isValidPlanObject(item.plan)
            )
        )
        .slice(0, MAX_SAVED_PLANS);
    }
  } catch {
    // ignore
  }
  return [];
}

function persistUserScopedSavedPlans(userId: string, list: SavedPlanEntry[]): void {
  let trimmed = list.slice(0, MAX_SAVED_PLANS);
  while (trimmed.length > 0) {
    try {
      window.localStorage.setItem(userSavedKey(userId), JSON.stringify(trimmed));
      return;
    } catch {
      trimmed = trimmed.slice(0, trimmed.length - 1);
    }
  }
  try {
    window.localStorage.removeItem(userSavedKey(userId));
  } catch {
    // ignore
  }
}

/**
 * 按当前身份严格隔离归档：
 * - 未登录游客（ownerUserId === null）：仅更新当前标签页 sessionStorage 临时预览，绝不写入 savedPlans 历史列表或 localStorage；
 * - 已登录用户（ownerUserId !== null）：严格写入该 userId 专属的本地桶与历史列表。
 */
function persistAndArchiveForOwner(
  plan: TripPlan,
  currentList: SavedPlanEntry[],
  ownerUserId: string | null,
  overrideTitle?: string,
  syncToCloud = true
): SavedPlanEntry[] {
  if (!ownerUserId) {
    saveGuestSessionPlan(plan);
    return [];
  }

  const existing = currentList.find((e) => e.id === plan.plan_id);
  const nowIso = plan.updated_at || new Date().toISOString();
  const title = overrideTitle?.trim() || existing?.title || makeDefaultPlanTitle(plan);
  const entry: SavedPlanEntry = {
    id: plan.plan_id,
    title,
    savedAt: nowIso,
    plan: clonePlan(plan),
    favorite: existing?.favorite,
  };
  const nextList = [
    entry,
    ...currentList.filter((e) => e.id !== plan.plan_id),
  ].slice(0, MAX_SAVED_PLANS);

  persistUserScopedPlan(ownerUserId, plan);
  persistUserScopedSavedPlans(ownerUserId, nextList);

  if (syncToCloud && getAuthToken()) {
    void saveCloudTrip({ plan, title }).catch(() => {});
  }
  return nextList;
}

export interface InspectingPoiTarget {
  poiId: string;
  fallbackStop?: StopItem;
}

export interface TripStoreState {
  /** 当前工作区归属的登录用户 ID；未登录游客为 null */
  activeOwnerUserId: string | null;
  /** 当前展示的 tripPlan 是否为未登录游客免费试用的那 1 份临时行程 */
  isGuestTrialPlan: boolean;
  /** 当前会话游客是否已消耗过免费 1 次额度 */
  guestTrialUsed: boolean;

  tripPlan: TripPlan | null;
  savedPlans: SavedPlanEntry[];
  isSavedDrawerOpen: boolean;

  activeDayIndex: 'all' | number;
  selectedStopId: string | null;
  hoveredStopId: string | null;
  inspectingPoi: InspectingPoiTarget | null;

  healthStatus: HealthData | null;
  healthChecking: boolean;
  healthError: string | null;

  isGeneratingPlan: boolean;
  generatingStageLabel: string;
  planError: null | string;
  planErrorCode: null | string;

  recalculatingDays: Record<number, boolean>;
  routeErrors: Record<number, string>;
  isRefreshingWeather: boolean;
  toastNotice: string | null;

  /** 当前/最近一次模型生成实际来源（旧后端缺省字段时按本地模型显示） */
  modelSource: ModelSource;
  /** 触发云端兜底的原因（仅 modelSource === 'cloud' 时有值） */
  fallbackReason: string | null;

  undoStack: TripPlan[];
  /** 工作台顶部三大视图 Tab：行程详情 / 周边灵感 / 费用与预约 */
  workspaceTab: 'itinerary' | 'inspiration' | 'budget';
  /** 行程详情内的子视图：按日细览 / 总览大纲 / 待安排心愿单 */
  itinerarySubView: 'days' | 'overview' | 'unassigned';
  /** 移动端（< lg）主视图与半屏联动地图抽屉档位：half(上图下表) / expanded(满屏列表) / map(全屏地图) */
  mobileTab: 'itinerary' | 'map' | 'chat';
  mobileSheetSnap: 'half' | 'expanded' | 'map';
  /** 移动端悬浮「继续问 AI 调整线路」抽屉开关 */
  isMobileChatOpen: boolean;
  isFormModalOpen: boolean;
  /** 一键复用历史行程时的表单预填参数；打开表单后消费一次即清空 */
  formPrefill: TripPlanRequest | null;
  addingPoiForDayIndex: number | 'unassigned' | null;

  // Actions
  setWorkspaceTab: (tab: 'itinerary' | 'inspiration' | 'budget') => void;
  setItinerarySubView: (view: 'days' | 'overview' | 'unassigned') => void;
  setMobileTab: (tab: 'itinerary' | 'map' | 'chat') => void;
  setMobileSheetSnap: (snap: 'half' | 'expanded' | 'map') => void;
  setMobileChatOpen: (open: boolean) => void;
  setToastNotice: (msg: string | null) => void;
  /** 接收 SSE done / 独立 model_source 事件中的模型来源字段并归一化 */
  setModelSourceMeta: (meta?: ModelSourceMeta | null) => void;
  /** 新一轮生成开始时重置为本地模型，避免残留上一轮兜底提示 */
  resetModelSource: () => void;
  setFormModalOpen: (open: boolean) => void;
  reusePlanAsForm: (planId: string) => void;
  setSavedDrawerOpen: (open: boolean) => void;
  setAddingPoiForDayIndex: (dayIndex: number | 'unassigned' | null) => void;
  setActiveDayIndex: (dayIndex: 'all' | number) => void;
  setSelectedStopId: (stopId: string | null) => void;
  setHoveredStopId: (stopId: string | null) => void;
  setInspectingPoi: (target: InspectingPoiTarget | null) => void;

  /** 登录/注册成功或刷新恢复登录态后：切入该 userId 独立隔离空间（若刚有游客试用单则自动认领归档） */
  activateUserWorkspace: (userId: string) => Promise<void>;
  /** 退出登录或凭证失效时：彻底清空当前账号内存状态，回到干净游客态 */
  clearWorkspaceOnLogout: () => void;

  switchToSavedPlan: (planId: string) => void;
  importSharedPlan: (plan: TripPlan) => void;
  duplicateSavedPlan: (planId?: string) => void;
  renameSavedPlan: (planId: string, newTitle: string) => void;
  toggleFavoriteSavedPlan: (planId: string) => void;
  deleteSavedPlan: (planId: string) => void;

  refreshHealth: () => Promise<void>;
  syncCloudTrips: () => Promise<void>;

  generatePlan: (req: TripPlanRequest) => Promise<boolean>;
  cancelPlanGeneration: () => void;

  applyAiUpdatedPlan: (newPlan: TripPlan, focusDayIndex?: number) => void;
  undoLastChange: () => void;

  moveStop: (dayIndex: number, stopIndex: number, direction: 'up' | 'down') => void;
  removeStop: (dayIndex: number, stopIndex: number) => void;
  addStopFromPoi: (
    dayIndex: number,
    poi: POIItem,
    opts: {
      kind: StopKind;
      mealType?: MealType;
      cost: number;
      visitDuration: number;
      smartInsert?: boolean;
    }
  ) => void;
  setDayHotelFromPoi: (target: number | 'all', poi: POIItem, typeHint?: string) => void;
  optimizeDayRouteOrder: (dayIndex: number) => void;
  addUnassignedStopFromPoi: (
    poi: POIItem,
    opts?: { kind?: StopKind; mealType?: MealType; cost?: number; visitDuration?: number }
  ) => void;
  moveStopToUnassigned: (dayIndex: number, stopIndex: number) => void;
  assignUnassignedStopToDay: (unassignedStopId: string, dayIndex: number) => void;
  autoAssignAllUnassignedStops: () => void;
  removeUnassignedStop: (unassignedStopId: string) => void;
  updateTripNotes: (notes: string) => void;
  setOriginCity: (originCity: string) => void;
  setSelectedTrainTicket: (
    direction: 'outbound' | 'return',
    ticket: SelectedTrainTicket | null
  ) => void;
  updateStopMeta: (
    dayIndex: number,
    stopId: string,
    patch: Partial<Pick<StopItem, 'cost' | 'visit_duration' | 'start_time' | 'description'>>
  ) => void;
  changeDayTransportMode: (dayIndex: number, mode: TransportMode) => void;
  toggleDayPlanB: (dayIndex: number) => void;
  changeDayPace: (dayIndex: number, nextPace: TripPace) => void;
  recalculateDayRoute: (
    dayIndex: number,
    opts?: { preserveSegmentsOnError?: boolean }
  ) => Promise<void>;
  refreshWeather: () => Promise<void>;
}

purgeLegacyGlobalStorage();
const hasBootAuthToken = Boolean(getAuthToken());
const initialGuestPlan = hasBootAuthToken ? null : loadGuestSessionPlan();
const initialGuestUsed = loadGuestTrialUsedFlag() || Boolean(initialGuestPlan);

export const useTripStore = create<TripStoreState>((set, get) => ({
  activeOwnerUserId: null,
  isGuestTrialPlan: Boolean(initialGuestPlan),
  guestTrialUsed: initialGuestUsed,

  tripPlan: initialGuestPlan,
  savedPlans: [],
  isSavedDrawerOpen: false,

  activeDayIndex: initialGuestPlan?.days[0]?.day_index ?? 'all',
  selectedStopId: null,
  hoveredStopId: null,
  inspectingPoi: null,

  healthStatus: null,
  healthChecking: false,
  healthError: null,

  isGeneratingPlan: false,
  generatingStageLabel: '',
  planError: null,
  planErrorCode: null,

  recalculatingDays: {},
  routeErrors: {},
  isRefreshingWeather: false,
  toastNotice: null,

  modelSource: 'local',
  fallbackReason: null,

  undoStack: [],
  workspaceTab: 'itinerary',
  itinerarySubView: 'days',
  mobileTab: 'itinerary',
  mobileSheetSnap: 'half',
  isMobileChatOpen: false,
  isFormModalOpen: !hasBootAuthToken && !initialGuestPlan,
  formPrefill: null,
  addingPoiForDayIndex: null,

  setWorkspaceTab: (tab) => set({ workspaceTab: tab }),
  setItinerarySubView: (view) => set({ itinerarySubView: view }),
  setMobileTab: (tab) =>
    set({
      mobileTab: tab,
      mobileSheetSnap: tab === 'map' ? 'map' : 'half',
      isMobileChatOpen: tab === 'chat',
    }),
  setMobileSheetSnap: (snap) =>
    set({
      mobileSheetSnap: snap,
      mobileTab: snap === 'map' ? 'map' : 'itinerary',
    }),
  setMobileChatOpen: (open) => set({ isMobileChatOpen: open }),
  setToastNotice: (msg) => set({ toastNotice: msg }),
  setModelSourceMeta: (meta) => set(resolveModelSourceMeta(meta)),
  resetModelSource: () => set({ modelSource: 'local', fallbackReason: null }),
  setFormModalOpen: (open) =>
    set({ isFormModalOpen: open, planError: null, planErrorCode: null }),

  reusePlanAsForm: (planId) => {
    const entry = get().savedPlans.find((e) => e.id === planId);
    if (!entry) return;
    const p = entry.plan;
    const prefill: TripPlanRequest = {
      city: p.city,
      start_date: p.start_date,
      end_date: p.end_date,
      travel_days: p.travel_days,
      transportation: p.days[0]?.transportation ?? 'driving',
      accommodation: p.days[0]?.hotel?.type ?? '舒适型酒店',
      preferences: [],
      free_text_input: p.overall_suggestions?.slice(0, 200) || undefined,
      pace: p.days[0]?.pace ?? 'balanced',
      origin_city: p.origin_city,
    };
    set({
      formPrefill: prefill,
      isFormModalOpen: true,
      planError: null,
      planErrorCode: null,
    });
  },
  setSavedDrawerOpen: (open) => set({ isSavedDrawerOpen: open }),

  activateUserWorkspace: async (userId) => {
    if (!userId) return;
    abortAllInFlightDayRoutes();

    const prevState = get();
    // 仅当切换前确实是未登录游客态且屏幕上有一份刚试用的路线时，才自动认领到新登录账号；严禁跨两个已登录账号搬运数据
    const unclaimedGuestPlan =
      prevState.activeOwnerUserId === null &&
      prevState.isGuestTrialPlan &&
      prevState.tripPlan
        ? clonePlan(prevState.tripPlan)
        : null;

    let userSaved = loadUserScopedSavedPlans(userId);
    const userLocalActive = loadUserScopedPlan(userId);

    if (getAuthToken()) {
      try {
        const cloudRecords = await listCloudTrips();
        // 以云端该 userId 名下的真实记录合并该用户自己的本地桶（保留本地收藏标记）
        const favMap = new Map(userSaved.map((e) => [e.id, e.favorite]));
        const cloudEntries: SavedPlanEntry[] = cloudRecords
          .filter((r) => isValidPlanObject(r.plan))
          .map((r) => ({
            id: r.plan.plan_id,
            title: r.title || makeDefaultPlanTitle(r.plan),
            savedAt: r.updated_at || r.plan.updated_at || new Date().toISOString(),
            plan: clonePlan(r.plan),
            favorite: favMap.get(r.plan.plan_id),
          }));

        const cloudIds = new Set(cloudEntries.map((c) => c.id));
        const localOnly = userSaved.filter((e) => !cloudIds.has(e.id));
        userSaved = [...cloudEntries, ...localOnly].slice(0, MAX_SAVED_PLANS);
        persistUserScopedSavedPlans(userId, userSaved);
      } catch {
        // 网络抖动时降级使用该 userId 自己隔离桶中的缓存
      }
    }

    if (unclaimedGuestPlan) {
      saveGuestSessionPlan(null);
      const mergedWithClaim = persistAndArchiveForOwner(
        unclaimedGuestPlan,
        userSaved,
        userId,
        undefined,
        true
      );
      set({
        activeOwnerUserId: userId,
        isGuestTrialPlan: false,
        tripPlan: unclaimedGuestPlan,
        savedPlans: mergedWithClaim,
        activeDayIndex: 'all',
        selectedStopId: null,
        hoveredStopId: null,
        inspectingPoi: null,
        undoStack: [],
        recalculatingDays: {},
        routeErrors: {},
        isFormModalOpen: false,
        toastNotice: `已登录，刚才试用的「${unclaimedGuestPlan.city}」路线已自动保存到你的账号`,
      });
      return;
    }

    const activePlan =
      userLocalActive && userSaved.some((e) => e.id === userLocalActive.plan_id)
        ? userLocalActive
        : userSaved[0]
          ? clonePlan(userSaved[0].plan)
          : null;

    persistUserScopedPlan(userId, activePlan);
    set({
      activeOwnerUserId: userId,
      isGuestTrialPlan: false,
      tripPlan: activePlan,
      savedPlans: userSaved,
      activeDayIndex: activePlan ? 'all' : 'all',
      selectedStopId: null,
      hoveredStopId: null,
      inspectingPoi: null,
      undoStack: [],
      recalculatingDays: {},
      routeErrors: {},
      isSavedDrawerOpen: false,
      isFormModalOpen: !activePlan,
    });
  },

  clearWorkspaceOnLogout: () => {
    if (planAbortController) {
      planAbortController.abort();
      planAbortController = null;
    }
    abortAllInFlightDayRoutes();
    saveGuestSessionPlan(null);

    set({
      activeOwnerUserId: null,
      isGuestTrialPlan: false,
      tripPlan: null,
      savedPlans: [],
      isSavedDrawerOpen: false,
      activeDayIndex: 'all',
      selectedStopId: null,
      hoveredStopId: null,
      inspectingPoi: null,
      isGeneratingPlan: false,
      generatingStageLabel: '',
      planError: null,
      planErrorCode: null,
      modelSource: 'local',
      fallbackReason: null,
      recalculatingDays: {},
      routeErrors: {},
      undoStack: [],
      formPrefill: null,
      addingPoiForDayIndex: null,
      isFormModalOpen: false,
    });
  },

  importSharedPlan: (plan) => {
    const ownerId = get().activeOwnerUserId;
    if (!ownerId) {
      set({
        toastNotice: '请先登录或注册账号，即可将好友分享的行程永久保存到你的行程库',
      });
      return;
    }
    const nextList = persistAndArchiveForOwner(plan, get().savedPlans, ownerId);
    set({
      savedPlans: nextList,
      toastNotice: `已保存「${plan.city} · ${plan.travel_days}日路线」到我的行程`,
    });
  },
  setAddingPoiForDayIndex: (dayIndex) => set({ addingPoiForDayIndex: dayIndex }),
  setActiveDayIndex: (dayIndex) => set({ activeDayIndex: dayIndex }),
  setSelectedStopId: (stopId) => set({ selectedStopId: stopId }),
  setHoveredStopId: (stopId) => set({ hoveredStopId: stopId }),
  setInspectingPoi: (target) => set({ inspectingPoi: target }),

  switchToSavedPlan: (planId) => {
    const ownerId = get().activeOwnerUserId;
    if (!ownerId) return;
    const entry = get().savedPlans.find((e) => e.id === planId);
    if (!entry) return;
    abortAllInFlightDayRoutes();
    const loaded = clonePlan(entry.plan);
    persistUserScopedPlan(ownerId, loaded);
    set({
      tripPlan: loaded,
      activeDayIndex: 'all',
      selectedStopId: null,
      hoveredStopId: null,
      inspectingPoi: null,
      undoStack: [],
      recalculatingDays: {},
      routeErrors: {},
      workspaceTab: 'itinerary',
      itinerarySubView: 'days',
      mobileTab: 'itinerary',
      mobileSheetSnap: 'half',
      isMobileChatOpen: false,
      isSavedDrawerOpen: false,
      isFormModalOpen: false,
      toastNotice: `已切换至「${entry.title}」`,
    });
  },

  duplicateSavedPlan: (targetPlanId) => {
    const state = get();
    const ownerId = state.activeOwnerUserId;
    if (!ownerId) return;
    const sourceId = targetPlanId ?? state.tripPlan?.plan_id;
    const sourceEntry = sourceId
      ? state.savedPlans.find((e) => e.id === sourceId)
      : undefined;
    const basePlan = sourceEntry?.plan ?? state.tripPlan;
    if (!basePlan) return;

    abortAllInFlightDayRoutes();
    const nowIso = new Date().toISOString();
    const copyPlan: TripPlan = {
      ...clonePlan(basePlan),
      plan_id: `plan_${Date.now().toString(36)}_copy`,
      updated_at: nowIso,
    };
    const baseTitle = sourceEntry?.title || makeDefaultPlanTitle(basePlan);
    const copyTitle = `${baseTitle} (副本)`;
    const nextSaved = persistAndArchiveForOwner(
      copyPlan,
      state.savedPlans,
      ownerId,
      copyTitle
    );

    set({
      tripPlan: copyPlan,
      savedPlans: nextSaved,
      activeDayIndex: 'all',
      selectedStopId: null,
      undoStack: [],
      recalculatingDays: {},
      routeErrors: {},
      toastNotice: `已另存并切换至「${copyTitle}」，原方案已保留在历史库`,
    });
  },

  renameSavedPlan: (planId, newTitle) => {
    const ownerId = get().activeOwnerUserId;
    if (!ownerId) return;
    const trimmed = newTitle.trim();
    if (!trimmed) return;
    const target = get().savedPlans.find((e) => e.id === planId);
    const nextList = get().savedPlans.map((e) =>
      e.id === planId ? { ...e, title: trimmed } : e
    );
    persistUserScopedSavedPlans(ownerId, nextList);
    if (target && getAuthToken()) {
      void saveCloudTrip({ plan: target.plan, title: trimmed }).catch(() => {});
    }
    set({ savedPlans: nextList, toastNotice: `方案已重命名为「${trimmed}」` });
  },

  toggleFavoriteSavedPlan: (planId) => {
    const ownerId = get().activeOwnerUserId;
    if (!ownerId) return;
    const target = get().savedPlans.find((e) => e.id === planId);
    if (!target) return;
    const nextFav = !target.favorite;
    const nextList = get().savedPlans.map((e) =>
      e.id === planId ? { ...e, favorite: nextFav } : e
    );
    persistUserScopedSavedPlans(ownerId, nextList);
    set({
      savedPlans: nextList,
      toastNotice: nextFav ? `已收藏「${target.title}」` : `已取消收藏「${target.title}」`,
    });
  },

  deleteSavedPlan: (planId) => {
    const state = get();
    const ownerId = state.activeOwnerUserId;
    if (!ownerId) return;
    const target = state.savedPlans.find((e) => e.id === planId);
    const nextList = state.savedPlans.filter((e) => e.id !== planId);
    persistUserScopedSavedPlans(ownerId, nextList);

    if (getAuthToken()) {
      void deleteCloudTrip(planId).catch(() => {});
    }

    if (state.tripPlan?.plan_id === planId) {
      abortAllInFlightDayRoutes();
      const fallbackNext = nextList[0] ? clonePlan(nextList[0].plan) : null;
      persistUserScopedPlan(ownerId, fallbackNext);
      set({
        savedPlans: nextList,
        tripPlan: fallbackNext,
        activeDayIndex: 'all',
        selectedStopId: null,
        undoStack: [],
        recalculatingDays: {},
        routeErrors: {},
        toastNotice: fallbackNext
          ? `已删除「${target?.title ?? '旧方案'}」，自动切至最近一份规划`
          : '已删除最后一份规划',
      });
    } else {
      set({
        savedPlans: nextList,
        toastNotice: `已从历史库删除「${target?.title ?? '该方案'}」`,
      });
    }
  },

  refreshHealth: async () => {
    set({ healthChecking: true, healthError: null });
    try {
      const status = await checkHealth();
      set({ healthStatus: status, healthChecking: false });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '后端未连接';
      set({ healthStatus: null, healthChecking: false, healthError: msg });
    }
  },

  syncCloudTrips: async () => {
    const ownerId = get().activeOwnerUserId;
    if (!ownerId || !getAuthToken()) return;
    await get().activateUserWorkspace(ownerId);
  },

  generatePlan: async (req) => {
    if (planAbortController) {
      planAbortController.abort();
    }
    const controller = new AbortController();
    planAbortController = controller;

    const stages = [
      `正在检索 ${req.city} 高分景点与地道美食...`,
      `正在查询 ${req.city} 天气预报与住宿位置...`,
      `正在按顺路原则规划每日真实道路路线与预算...`,
    ];
    let stageIdx = 0;
    let receivedLiveSseStage = false;
    set({
      isGeneratingPlan: true,
      generatingStageLabel: stages[0],
      planError: null,
      planErrorCode: null,
      modelSource: 'local',
      fallbackReason: null,
    });

    const stageTimer = window.setInterval(() => {
      if (receivedLiveSseStage) return;
      stageIdx = Math.min(stages.length - 1, stageIdx + 1);
      set({ generatingStageLabel: stages[stageIdx] });
    }, 2800);

    try {
      const plan = await createTripPlanStream(req, {
        signal: controller.signal,
        onStage: (stage) => {
          receivedLiveSseStage = true;
          set({ generatingStageLabel: stage });
        },
        onModelSource: (meta) => {
          set(resolveModelSourceMeta(meta));
        },
      });
      // 非 SSE JSON 降级响应也会走到这里：补齐 done 负载中的可选模型来源字段
      if (plan.model_source !== undefined || plan.fallback_reason !== undefined) {
        set(resolveModelSourceMeta(plan));
      }
      abortAllInFlightDayRoutes();
      const normalized: TripPlan = {
        ...plan,
        budget: recalculatePlanBudget(plan),
      };
      const ownerId = get().activeOwnerUserId;
      const isGuest = !ownerId;
      const nextSaved = persistAndArchiveForOwner(
        normalized,
        get().savedPlans,
        ownerId
      );

      set({
        tripPlan: normalized,
        savedPlans: nextSaved,
        isGuestTrialPlan: isGuest,
        guestTrialUsed: isGuest ? true : get().guestTrialUsed,
        activeDayIndex: 'all',
        selectedStopId: null,
        undoStack: [],
        recalculatingDays: {},
        routeErrors: {},
        workspaceTab: 'itinerary',
        itinerarySubView: 'days',
        mobileTab: 'itinerary',
        mobileSheetSnap: 'half',
        isMobileChatOpen: false,
        isGeneratingPlan: false,
        isFormModalOpen: false,
        toastNotice: isGuest
          ? `已生成「${normalized.city}」体验路线（游客免费 1 次已使用，登录可永久保存并继续规划）`
          : `已生成并自动保存「${normalized.city} · ${normalized.travel_days}日路线」`,
      });
      return true;
    } catch (err) {
      if (err instanceof ApiRequestError && err.isCancelled) {
        set({ isGeneratingPlan: false, planError: null, planErrorCode: null });
        return false;
      }
      const msg = err instanceof Error ? err.message : '生成行程失败';
      const code = err instanceof ApiRequestError ? String(err.code) : null;
      if (code === 'AUTH_REQUIRED' && !get().activeOwnerUserId) {
        try {
          window.sessionStorage.setItem(GUEST_TRIAL_USED_KEY, '1');
        } catch {
          // ignore
        }
        set({
          isGeneratingPlan: false,
          guestTrialUsed: true,
          planError: msg,
          planErrorCode: code,
        });
        return false;
      }
      set({ isGeneratingPlan: false, planError: msg, planErrorCode: code });
      return false;
    } finally {
      window.clearInterval(stageTimer);
      if (planAbortController === controller) {
        planAbortController = null;
      }
    }
  },

  cancelPlanGeneration: () => {
    if (planAbortController) {
      planAbortController.abort();
      planAbortController = null;
    }
    set({ isGeneratingPlan: false, generatingStageLabel: '' });
  },

  applyAiUpdatedPlan: (newPlan, focusDayIndex) => {
    const prev = get().tripPlan;
    const ownerId = get().activeOwnerUserId;
    const nextUndo = prev
      ? [clonePlan(prev), ...get().undoStack].slice(0, MAX_UNDO_STEPS)
      : get().undoStack;
    const normalized: TripPlan = {
      ...newPlan,
      budget: recalculatePlanBudget(newPlan),
      updated_at: new Date().toISOString(),
    };
    const nextSaved = persistAndArchiveForOwner(
      normalized,
      get().savedPlans,
      ownerId
    );
    set({
      tripPlan: normalized,
      savedPlans: nextSaved,
      undoStack: nextUndo,
      activeDayIndex: focusDayIndex ?? get().activeDayIndex,
      toastNotice: 'AI 已更新行程与地图路线（已同步保存，支持一键撤销）',
    });
  },

  undoLastChange: () => {
    const [latest, ...rest] = get().undoStack;
    if (!latest) return;
    const nextSaved = persistAndArchiveForOwner(
      latest,
      get().savedPlans,
      get().activeOwnerUserId
    );
    set({
      tripPlan: latest,
      savedPlans: nextSaved,
      undoStack: rest,
      routeErrors: {},
      toastNotice: '已撤销刚才的行程修改',
    });
  },

  moveStop: (dayIndex, stopIndex, direction) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const targetIdx = direction === 'up' ? stopIndex - 1 : stopIndex + 1;
    const day = plan.days.find((d) => d.day_index === dayIndex);
    if (!day || targetIdx < 0 || targetIdx >= day.stops.length) return;

    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const nextDay = nextPlan.days.find((d) => d.day_index === dayIndex)!;
    const temp = nextDay.stops[stopIndex];
    nextDay.stops[stopIndex] = nextDay.stops[targetIdx];
    nextDay.stops[targetIdx] = temp;
    nextDay.route_segments = [];
    nextPlan.updated_at = new Date().toISOString();

    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId,
      undefined,
      false
    );
    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
    });
    void get().recalculateDayRoute(dayIndex, { preserveSegmentsOnError: false });
  },

  removeStop: (dayIndex, stopIndex) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const day = plan.days.find((d) => d.day_index === dayIndex);
    if (!day || stopIndex < 0 || stopIndex >= day.stops.length) return;

    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const nextDay = nextPlan.days.find((d) => d.day_index === dayIndex)!;
    const removed = nextDay.stops[stopIndex];
    nextDay.stops.splice(stopIndex, 1);
    nextDay.route_segments = [];

    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();

    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId,
      undefined,
      false
    );
    set((state) => ({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      selectedStopId: state.selectedStopId === removed?.id ? null : state.selectedStopId,
      undoStack: [prevSnapshot, ...state.undoStack].slice(0, MAX_UNDO_STEPS),
    }));
    void get().recalculateDayRoute(dayIndex, { preserveSegmentsOnError: false });
  },

  addStopFromPoi: (dayIndex, poi, opts) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const existingDay = plan.days.find((d) => d.day_index === dayIndex);
    if (!existingDay) return;
    if (poi.poi_id && existingDay.stops.some((s) => s.poi_id === poi.poi_id)) {
      set({ toastNotice: `「${poi.name}」已在第 ${dayIndex} 天行程中` });
      return;
    }

    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const nextDay = nextPlan.days.find((d) => d.day_index === dayIndex);
    if (!nextDay) return;

    const newStop: StopItem = {
      id: `d${dayIndex}_s${Date.now().toString(36)}`,
      poi_id: poi.poi_id,
      kind: opts.kind,
      meal_type: opts.kind === 'meal' ? opts.mealType ?? 'lunch' : undefined,
      name: poi.name,
      address: poi.address,
      location: poi.location,
      visit_duration: Math.max(15, opts.visitDuration),
      cost: Math.max(0, opts.cost),
      rating: poi.rating,
      image_url: poi.image_url,
      description: poi.category ? `${poi.category} · 手动加入行程` : '手动加入行程站点',
      open_time: poi.open_time,
    };

    if (opts.smartInsert) {
      nextDay.stops = recomputeFrontendStopTimes(
        insertStopAtMinDetour(nextDay.stops, newStop),
        [],
        nextDay.date,
        nextDay.pace ?? 'balanced'
      );
    } else {
      nextDay.stops.push(newStop);
    }
    nextDay.route_segments = [];
    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();

    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId,
      undefined,
      false
    );
    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      activeDayIndex: dayIndex,
      selectedStopId: newStop.id,
      addingPoiForDayIndex: null,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice: opts.smartInsert
        ? `已顺路将「${poi.name}」插入第 ${dayIndex} 天并重算路线`
        : `已将「${poi.name}」加入第 ${dayIndex} 天`,
    });
    void get().recalculateDayRoute(dayIndex, { preserveSegmentsOnError: false });
  },

  setDayHotelFromPoi: (target, poi, typeHint) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const estPrice =
      poi.cost !== undefined && poi.cost >= 80 ? Math.round(poi.cost) : 350;

    let changedCount = 0;
    for (const day of nextPlan.days) {
      if (target === 'all' || day.day_index === target) {
        day.hotel = {
          poi_id: poi.poi_id,
          name: poi.name,
          address: poi.address,
          location: poi.location,
          price_per_night: estPrice,
          rating: poi.rating,
          image_url: poi.image_url,
          type: typeHint || poi.category || day.hotel?.type || '精选住宿',
        };
        changedCount += 1;
      }
    }
    if (changedCount === 0) return;

    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();
    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId
    );
    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice:
        target === 'all'
          ? `已将全程 ${changedCount} 晚住宿更换为「${poi.name}」`
          : `已将 Day ${target} 住宿更换为「${poi.name}」`,
    });
  },

  optimizeDayRouteOrder: (dayIndex) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const day = plan.days.find((d) => d.day_index === dayIndex);
    if (!day || day.stops.length <= 1) {
      set({ toastNotice: `Day ${dayIndex} 站点数不足，无需顺路重排` });
      return;
    }
    const { stops: reordered, savedMeters, changed } = optimizeDayStopsOrder(
      day.stops,
      day.hotel?.location
    );
    if (!changed) {
      set({
        toastNotice: `Day ${dayIndex} 当前站点顺序已是顺路最优，无需调整`,
      });
      return;
    }

    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const nextDay = nextPlan.days.find((d) => d.day_index === dayIndex)!;
    nextDay.stops = recomputeFrontendStopTimes(
      reordered,
      [],
      nextDay.date,
      nextDay.pace ?? 'balanced'
    );
    nextDay.route_segments = [];
    nextPlan.updated_at = new Date().toISOString();

    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId,
      undefined,
      false
    );
    const savedNote =
      savedMeters >= 200 ? `（预计少绕路 ${(savedMeters / 1000).toFixed(1)} km）` : '';
    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      activeDayIndex: dayIndex,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice: `Day ${dayIndex} 已完成顺路优化并正在重绘真实道路折线${savedNote}`,
    });
    void get().recalculateDayRoute(dayIndex, { preserveSegmentsOnError: false });
  },

  addUnassignedStopFromPoi: (poi, opts) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const existingUnassigned = plan.unassigned_stops ?? [];
    if (
      poi.poi_id &&
      (existingUnassigned.some((u) => u.poi_id === poi.poi_id) ||
        plan.days.some((d) => d.stops.some((s) => s.poi_id === poi.poi_id)))
    ) {
      set({ toastNotice: `「${poi.name}」已在行程或待安排心愿单中` });
      return;
    }

    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const kind: StopKind = opts?.kind ?? 'attraction';
    const newStop: StopItem = {
      id: `wish_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      poi_id: poi.poi_id,
      kind,
      meal_type: kind === 'meal' ? opts?.mealType ?? 'lunch' : undefined,
      name: poi.name,
      address: poi.address,
      location: poi.location,
      visit_duration: Math.max(15, opts?.visitDuration ?? (kind === 'meal' ? 60 : 90)),
      cost: Math.max(0, opts?.cost ?? (poi.cost ? Math.round(poi.cost) : 0)),
      rating: poi.rating,
      image_url: poi.image_url,
      description: poi.category ? `${poi.category} · 待安排备选地点` : '待安排备选地点',
      open_time: poi.open_time,
    };

    nextPlan.unassigned_stops = [...(nextPlan.unassigned_stops ?? []), newStop];
    nextPlan.updated_at = new Date().toISOString();
    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId
    );
    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      addingPoiForDayIndex: null,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice: `已将「${poi.name}」暂存至「待安排」心愿单`,
    });
  },

  moveStopToUnassigned: (dayIndex, stopIndex) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const day = plan.days.find((d) => d.day_index === dayIndex);
    if (!day || stopIndex < 0 || stopIndex >= day.stops.length) return;

    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const nextDay = nextPlan.days.find((d) => d.day_index === dayIndex)!;
    const [moved] = nextDay.stops.splice(stopIndex, 1);
    nextDay.route_segments = [];
    nextPlan.unassigned_stops = [...(nextPlan.unassigned_stops ?? []), moved];
    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();

    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId,
      undefined,
      false
    );
    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice: `已将「${moved.name}」移入「待安排」暂存池`,
    });
    void get().recalculateDayRoute(dayIndex, { preserveSegmentsOnError: false });
  },

  assignUnassignedStopToDay: (unassignedStopId, dayIndex) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const pool = plan.unassigned_stops ?? [];
    const item = pool.find((u) => u.id === unassignedStopId);
    if (!item) return;

    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const nextDay = nextPlan.days.find((d) => d.day_index === dayIndex);
    if (!nextDay) return;

    const assigned: StopItem = {
      ...cloneStops([item])[0],
      id: `d${dayIndex}_w_${Date.now().toString(36).slice(-4)}`,
    };
    nextDay.stops = recomputeFrontendStopTimes(
      insertStopAtMinDetour(nextDay.stops, assigned),
      [],
      nextDay.date,
      nextDay.pace ?? 'balanced'
    );
    nextDay.route_segments = [];
    nextPlan.unassigned_stops = (nextPlan.unassigned_stops ?? []).filter(
      (u) => u.id !== unassignedStopId
    );
    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();

    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId,
      undefined,
      false
    );
    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      activeDayIndex: dayIndex,
      itinerarySubView: 'days',
      selectedStopId: assigned.id,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice: `已将「${item.name}」顺路排入第 ${dayIndex} 天`,
    });
    void get().recalculateDayRoute(dayIndex, { preserveSegmentsOnError: false });
  },

  autoAssignAllUnassignedStops: () => {
    const plan = get().tripPlan;
    const pool = plan?.unassigned_stops ?? [];
    if (!plan || pool.length === 0) return;

    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const dirtyDayIndices = new Set<number>();

    pool.forEach((item, idx) => {
      const targetDayIdx = pickBestDayForUnassignedStop(nextPlan, item);
      const targetDay = nextPlan.days.find((d) => d.day_index === targetDayIdx);
      if (!targetDay) return;
      const assigned: StopItem = {
        ...cloneStops([item])[0],
        id: `d${targetDayIdx}_aw${idx + 1}_${Date.now().toString(36).slice(-3)}`,
      };
      targetDay.stops = insertStopAtMinDetour(targetDay.stops, assigned);
      dirtyDayIndices.add(targetDayIdx);
    });

    for (const dIdx of dirtyDayIndices) {
      const d = nextPlan.days.find((x) => x.day_index === dIdx);
      if (d) {
        const opt = optimizeDayStopsOrder(d.stops, d.hotel?.location);
        d.stops = recomputeFrontendStopTimes(
          opt.changed ? opt.stops : d.stops,
          [],
          d.date,
          d.pace ?? 'balanced'
        );
        d.route_segments = [];
      }
    }

    nextPlan.unassigned_stops = [];
    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();

    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId,
      undefined,
      false
    );
    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      activeDayIndex: 'all',
      itinerarySubView: 'days',
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice: `已将 ${pool.length} 个待安排地点按最近片区顺路分配至日程并重算路线`,
    });

    for (const dIdx of dirtyDayIndices) {
      void get().recalculateDayRoute(dIdx, { preserveSegmentsOnError: false });
    }
  },

  removeUnassignedStop: (unassignedStopId) => {
    const plan = get().tripPlan;
    if (!plan || !plan.unassigned_stops) return;
    const target = plan.unassigned_stops.find((u) => u.id === unassignedStopId);
    if (!target) return;
    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    nextPlan.unassigned_stops = (nextPlan.unassigned_stops ?? []).filter(
      (u) => u.id !== unassignedStopId
    );
    nextPlan.updated_at = new Date().toISOString();
    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId
    );
    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice: `已从待安排中移除「${target.name}」`,
    });
  },

  updateTripNotes: (notes) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const nextPlan = clonePlan(plan);
    nextPlan.trip_notes = notes;
    nextPlan.updated_at = new Date().toISOString();
    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId
    );
    set({ tripPlan: nextPlan, savedPlans: nextSaved });
  },

  setOriginCity: (originCity) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const trimmed = originCity.trim();
    if ((plan.origin_city ?? '') === trimmed) return;
    const nextPlan = clonePlan(plan);
    nextPlan.origin_city = trimmed || undefined;
    nextPlan.updated_at = new Date().toISOString();
    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId
    );
    set({ tripPlan: nextPlan, savedPlans: nextSaved });
  },

  setSelectedTrainTicket: (direction, ticket) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    if (direction === 'outbound') {
      nextPlan.selected_outbound_train = ticket ?? undefined;
      if (ticket?.origin_city) nextPlan.origin_city = ticket.origin_city;
    } else {
      nextPlan.selected_return_train = ticket ?? undefined;
      if (ticket?.destination_city) nextPlan.origin_city = ticket.destination_city;
    }
    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();
    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId
    );
    const dirLabel = direction === 'outbound' ? '去程' : '返程';
    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice: ticket
        ? `已将 ${ticket.trip}（${ticket.seat_label} ¥${ticket.seat_cost}）设为${dirLabel}并计入总预算`
        : `已取消${dirLabel}车次绑定，预算已同步更新`,
    });
  },

  updateStopMeta: (dayIndex, stopId, patch) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const nextPlan = clonePlan(plan);
    const nextDay = nextPlan.days.find((d) => d.day_index === dayIndex);
    const stop = nextDay?.stops.find((s) => s.id === stopId);
    if (!nextDay || !stop) return;

    Object.assign(stop, patch);
    if (patch.visit_duration !== undefined && patch.start_time === undefined) {
      nextDay.stops = recomputeFrontendStopTimes(
        nextDay.stops,
        nextDay.route_segments,
        nextDay.date,
        nextDay.pace ?? 'balanced'
      );
    }
    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();
    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId
    );
    set({ tripPlan: nextPlan, savedPlans: nextSaved });
  },

  changeDayTransportMode: (dayIndex, mode) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const nextPlan = clonePlan(plan);
    const nextDay = nextPlan.days.find((d) => d.day_index === dayIndex);
    if (!nextDay || nextDay.transportation === mode) return;

    nextDay.transportation = mode;
    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();
    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId,
      undefined,
      false
    );
    set({ tripPlan: nextPlan, savedPlans: nextSaved });
    void get().recalculateDayRoute(dayIndex, { preserveSegmentsOnError: true });
  },

  toggleDayPlanB: (dayIndex) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const day = plan.days.find((d) => d.day_index === dayIndex);
    if (!day) return;

    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const nextDay = nextPlan.days.find((d) => d.day_index === dayIndex)!;

    if (nextDay.plan_variant === 'indoor_plan_b') {
      if (!nextDay.primary_stops_snapshot || nextDay.primary_stops_snapshot.length === 0) {
        nextDay.plan_variant = 'primary';
        const nextSaved = persistAndArchiveForOwner(
          nextPlan,
          get().savedPlans,
          get().activeOwnerUserId
        );
        set({ tripPlan: nextPlan, savedPlans: nextSaved });
        return;
      }
      nextDay.stops = recomputeFrontendStopTimes(
        cloneStops(nextDay.primary_stops_snapshot),
        [],
        nextDay.date,
        nextDay.pace ?? 'balanced'
      );
      nextDay.plan_variant = 'primary';
      nextDay.route_segments = [];
      nextPlan.budget = recalculatePlanBudget(nextPlan);
      nextPlan.updated_at = new Date().toISOString();
      const nextSaved = persistAndArchiveForOwner(
        nextPlan,
        get().savedPlans,
        get().activeOwnerUserId,
        undefined,
        false
      );
      set({
        tripPlan: nextPlan,
        savedPlans: nextSaved,
        activeDayIndex: dayIndex,
        undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
        toastNotice: `Day ${dayIndex} 已切回原主行程 Plan A，正在重算道路折线...`,
      });
      void get().recalculateDayRoute(dayIndex, { preserveSegmentsOnError: false });
      return;
    }
    const swappable = nextDay.stops.filter((s) => Boolean(s.alt_indoor_stop));
    if (swappable.length === 0) {
      const allIndoor = nextDay.stops
        .filter((s) => s.kind === 'attraction')
        .every((s) => Boolean(s.is_indoor));
      set({
        toastNotice: allIndoor
          ? `Day ${dayIndex} 景点本身已全部为室内场馆，雨天/高温可直接安心游览`
          : `Day ${dayIndex} 远郊景区周边 8km 内暂无合适室内替代场馆，建议备好雨具或与晴天日程对调`,
      });
      return;
    }

    nextDay.primary_stops_snapshot = cloneStops(nextDay.stops);
    const usedPoiIds = new Set(
      nextDay.stops.filter((s) => !s.alt_indoor_stop).map((s) => s.poi_id)
    );
    const replacedNames: string[] = [];

    const planBStops = nextDay.stops.map((s, idx) => {
      if (s.alt_indoor_stop && !usedPoiIds.has(s.alt_indoor_stop.poi_id)) {
        usedPoiIds.add(s.alt_indoor_stop.poi_id);
        replacedNames.push(s.alt_indoor_stop.name);
        const alt = cloneStops([s.alt_indoor_stop])[0];
        return {
          ...alt,
          id: `d${dayIndex}_pb${idx + 1}_${Date.now().toString(36).slice(-3)}`,
          is_indoor: true,
        };
      }
      return cloneStops([s])[0];
    });

    nextDay.stops = recomputeFrontendStopTimes(
      planBStops,
      [],
      nextDay.date,
      nextDay.pace ?? 'balanced'
    );
    nextDay.plan_variant = 'indoor_plan_b';
    nextDay.route_segments = [];
    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();
    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId,
      undefined,
      false
    );

    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      activeDayIndex: dayIndex,
      selectedStopId: null,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice: `Day ${dayIndex} 已一键切换室内 Plan B（换入：${replacedNames.join('、')}）`,
    });
    void get().recalculateDayRoute(dayIndex, { preserveSegmentsOnError: false });
  },

  changeDayPace: (dayIndex, nextPace) => {
    const plan = get().tripPlan;
    if (!plan) return;
    const day = plan.days.find((d) => d.day_index === dayIndex);
    if (!day || (day.pace ?? 'balanced') === nextPace) return;

    const prevSnapshot = clonePlan(plan);
    const nextPlan = clonePlan(plan);
    const nextDay = nextPlan.days.find((d) => d.day_index === dayIndex)!;

    if (!nextDay.primary_stops_snapshot || nextDay.primary_stops_snapshot.length === 0) {
      nextDay.primary_stops_snapshot = cloneStops(nextDay.stops);
    }
    const baseline = cloneStops(nextDay.primary_stops_snapshot);
    let targetStops: StopItem[] = baseline;
    let paceToast = '';

    if (nextPace === 'relaxed') {
      const attractions = baseline.filter((s) => s.kind === 'attraction');
      if (attractions.length > 2) {
        const scored = attractions.map((att) => {
          const idx = baseline.findIndex((x) => x.id === att.id);
          const prev = baseline[idx - 1];
          const next = baseline[idx + 1];
          const detourMeters =
            (prev ? estimateDistanceMeters(prev.location, att.location) : 0) +
            (next ? estimateDistanceMeters(att.location, next.location) : 0) -
            (prev && next ? estimateDistanceMeters(prev.location, next.location) : 0);
          const keepScore = (att.rating ?? 4.4) * 1000 - detourMeters * 0.12;
          return { id: att.id, keepScore };
        });
        scored.sort((a, b) => b.keepScore - a.keepScore);
        const keepAttIds = new Set(scored.slice(0, 2).map((x) => x.id));
        targetStops = baseline.filter(
          (s) =>
            (s.kind === 'meal' && s.meal_type !== 'snack') || keepAttIds.has(s.id)
        );
      } else if (baseline.length > 3) {
        const snackIdx = baseline.findIndex(
          (s) => s.kind === 'meal' && s.meal_type === 'snack'
        );
        if (snackIdx !== -1) {
          targetStops = baseline.filter((_, i) => i !== snackIdx);
        }
      }
      paceToast = `Day ${dayIndex} 已切至「松弛漫游」：09:30 出发，精简至 ${targetStops.length} 站轻松不赶路`;
    } else if (nextPace === 'balanced') {
      targetStops = baseline;
      paceToast = `Day ${dayIndex} 已恢复「舒适均衡」基准行程（09:00 出发）`;
    } else {
      let expanded = cloneStops(baseline);
      const seenPoi = new Set(expanded.map((s) => s.poi_id));
      const extraPool: StopItem[] = [
        ...(nextDay.backup_stops ?? []),
        ...baseline
          .map((s) => s.alt_indoor_stop)
          .filter((x): x is StopItem => Boolean(x)),
      ].filter((cand) => cand.poi_id && !seenPoi.has(cand.poi_id));

      const currentAttCount = expanded.filter((s) => s.kind === 'attraction').length;
      const addQuota = Math.max(1, Math.min(2, 5 - currentAttCount));
      const addedNames: string[] = [];

      for (const cand of extraPool.slice(0, addQuota)) {
        seenPoi.add(cand.poi_id);
        addedNames.push(cand.name);
        expanded = insertStopAtMinDetour(expanded, {
          ...cloneStops([cand])[0],
          id: `d${dayIndex}_int_${Date.now().toString(36).slice(-3)}_${addedNames.length}`,
        });
      }
      targetStops = expanded;
      paceToast =
        addedNames.length > 0
          ? `Day ${dayIndex} 已切至「特种兵打卡」：08:00 出发，顺路加站「${addedNames.join('、')}」`
          : `Day ${dayIndex} 已切至「特种兵紧凑时间轴」（08:00 出发，可点下方按钮继续加站）`;
    }

    nextDay.pace = nextPace;
    nextDay.plan_variant = 'primary';
    nextDay.stops = recomputeFrontendStopTimes(
      targetStops,
      [],
      nextDay.date,
      nextPace
    );
    nextDay.route_segments = [];
    nextPlan.budget = recalculatePlanBudget(nextPlan);
    nextPlan.updated_at = new Date().toISOString();
    const nextSaved = persistAndArchiveForOwner(
      nextPlan,
      get().savedPlans,
      get().activeOwnerUserId,
      undefined,
      false
    );

    set({
      tripPlan: nextPlan,
      savedPlans: nextSaved,
      activeDayIndex: dayIndex,
      undoStack: [prevSnapshot, ...get().undoStack].slice(0, MAX_UNDO_STEPS),
      toastNotice: paceToast,
    });
    void get().recalculateDayRoute(dayIndex, { preserveSegmentsOnError: false });
  },

  recalculateDayRoute: async (dayIndex, opts) => {
    const plan = get().tripPlan;
    const day = plan?.days.find((d) => d.day_index === dayIndex);
    if (!plan || !day) return;
    const originPlanId = plan.plan_id;

    const prevCtrl = dayRouteControllers.get(dayIndex);
    if (prevCtrl) prevCtrl.abort();

    const validEntries = day.stops
      .map((s, originalIdx) => ({ loc: s.location, originalIdx }))
      .filter((entry) => isValidGcj02(entry.loc));

    if (validEntries.length < 2) {
      const cleaned = clonePlan(plan);
      const target = cleaned.days.find((d) => d.day_index === dayIndex);
      if (target) target.route_segments = [];
      cleaned.budget = recalculatePlanBudget(cleaned);
      const nextSaved = persistAndArchiveForOwner(
        cleaned,
        get().savedPlans,
        get().activeOwnerUserId
      );
      set((state) => {
        const nextErrs = { ...state.routeErrors };
        delete nextErrs[dayIndex];
        return {
          tripPlan: cleaned,
          savedPlans: nextSaved,
          recalculatingDays: { ...state.recalculatingDays, [dayIndex]: false },
          routeErrors: nextErrs,
        };
      });
      return;
    }

    const seq = (dayRouteSeqs.get(dayIndex) ?? 0) + 1;
    dayRouteSeqs.set(dayIndex, seq);
    const controller = new AbortController();
    dayRouteControllers.set(dayIndex, controller);

    set((state) => {
      const nextErrs = { ...state.routeErrors };
      delete nextErrs[dayIndex];
      return {
        recalculatingDays: { ...state.recalculatingDays, [dayIndex]: true },
        routeErrors: nextErrs,
      };
    });

    try {
      const routeData = await calculateRoute(
        {
          city: plan.city,
          mode: day.transportation,
          points: validEntries.map((e) => e.loc),
        },
        controller.signal
      );

      if (
        dayRouteSeqs.get(dayIndex) !== seq ||
        get().tripPlan?.plan_id !== originPlanId
      ) {
        return;
      }

      const remappedSegments = routeData.segments.map((seg, idx) => {
        const fromEntry = validEntries[seg.from_index] ?? validEntries[idx];
        const toEntry = validEntries[seg.to_index] ?? validEntries[idx + 1];
        return {
          ...seg,
          from_index: fromEntry ? fromEntry.originalIdx : seg.from_index,
          to_index: toEntry ? toEntry.originalIdx : seg.to_index,
        };
      });

      const latestPlan = get().tripPlan;
      if (!latestPlan || latestPlan.plan_id !== originPlanId) return;
      const updated = clonePlan(latestPlan);
      const targetDay = updated.days.find((d) => d.day_index === dayIndex);
      if (targetDay) {
        targetDay.route_segments = remappedSegments;
        targetDay.stops = recomputeFrontendStopTimes(
          targetDay.stops,
          remappedSegments,
          targetDay.date,
          targetDay.pace ?? 'balanced'
        );
      }
      updated.budget = recalculatePlanBudget(updated);
      updated.updated_at = new Date().toISOString();
      const nextSaved = persistAndArchiveForOwner(
        updated,
        get().savedPlans,
        get().activeOwnerUserId
      );
      set((state) => ({
        tripPlan: updated,
        savedPlans: nextSaved,
        recalculatingDays: { ...state.recalculatingDays, [dayIndex]: false },
      }));
    } catch (err) {
      if (err instanceof ApiRequestError && err.isCancelled) {
        return;
      }
      if (
        dayRouteSeqs.get(dayIndex) !== seq ||
        get().tripPlan?.plan_id !== originPlanId
      ) {
        return;
      }

      const latestPlan = get().tripPlan;
      if (latestPlan && latestPlan.plan_id === originPlanId) {
        const degraded = clonePlan(latestPlan);
        const targetDay = degraded.days.find((d) => d.day_index === dayIndex);
        const keepOldSegments =
          (opts?.preserveSegmentsOnError ?? true) &&
          (targetDay?.route_segments?.length ?? 0) === validEntries.length - 1;

        if (targetDay && !keepOldSegments) {
          targetDay.route_segments = [];
        }
        const nextSaved = persistAndArchiveForOwner(
          degraded,
          get().savedPlans,
          get().activeOwnerUserId
        );
        set((state) => ({
          tripPlan: degraded,
          savedPlans: nextSaved,
          recalculatingDays: { ...state.recalculatingDays, [dayIndex]: false },
          routeErrors: {
            ...state.routeErrors,
            [dayIndex]: err instanceof Error ? err.message : '路线重算失败',
          },
        }));
      }
    } finally {
      if (dayRouteControllers.get(dayIndex) === controller) {
        dayRouteControllers.delete(dayIndex);
      }
    }
  },

  refreshWeather: async () => {
    const plan = get().tripPlan;
    if (!plan || get().isRefreshingWeather) return;
    const originPlanId = plan.plan_id;
    set({ isRefreshingWeather: true });
    try {
      const forecasts = await getCityWeather(plan.city);
      const latest = get().tripPlan;
      if (!latest || latest.plan_id !== originPlanId) {
        set({ isRefreshingWeather: false });
        return;
      }
      const next = {
        ...clonePlan(latest),
        weather_info: forecasts,
        updated_at: new Date().toISOString(),
      };
      const nextSaved = persistAndArchiveForOwner(
        next,
        get().savedPlans,
        get().activeOwnerUserId
      );
      set({
        tripPlan: next,
        savedPlans: nextSaved,
        isRefreshingWeather: false,
        toastNotice: '天气预报已刷新',
      });
    } catch (err) {
      set({
        isRefreshingWeather: false,
        toastNotice: err instanceof Error ? `天气刷新失败：${err.message}` : '天气刷新失败',
      });
    }
  },
}));
