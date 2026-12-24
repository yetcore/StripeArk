/**
 * 国内旅行推荐规划 Agent —— 前后端接口层唯一冻结规范 (Single Source of Truth IDL)
 *
 * 全局冻结约定（前后端联调严禁私自改名或增删必填字段）：
 * 1. 坐标系：全栈统一采用高德地图 GCJ-02（国测局火星坐标系），lng 为经度，lat 为纬度。
 * 2. 单位规范：
 *    - 道路距离 distance / total_distance：米 (number)
 *    - 通行耗时 duration / total_duration：秒 (number)
 *    - 站点游玩停留时长 visit_duration：分钟 (number)
 *    - 预算与花费金额 cost / price_per_night / total_*：人民币元 (number)
 *    - 温度 day_temp / night_temp：摄氏度纯数字 (number，不带 "°C")
 * 3. 时间格式：
 *    - 日期 date / start_date / end_date："YYYY-MM-DD"
 *    - 站点建议到达时间 start_time："HH:mm"（24 小时制）
 *    - 更新时间戳 updated_at：ISO-8601 字符串
 * 4. 响应外壳：所有接口统一返回 ApiResponse<T>。
 *    - 成功：HTTP 200，{ success: true, message: "ok", data: T }
 *    - 失败：{ success: false, message: "可读错误说明", error_code?: ApiErrorCode, data: null }
 *
 * 冻结接口清单（共 7 个）：
 * [1] GET  /api/health            - 服务、LLM 与高德密钥就绪自检
 * [2] POST /api/trip/plan         - 表单首次生成完整多日行程（含天气、预算、实拍图与每日真实道路折线）
 * [3] POST /api/trip/chat         - Agent 对话问答与局部改行程（改完自动重算对应天真实道路折线）
 * [4] POST /api/map/route         - 前端手动增删/调序站点或切交通方式后，按坐标数组重算真实道路折线与耗时
 * [5] GET  /api/map/poi           - 按关键词或周边坐标搜索高德真实 POI（手动加站弹窗使用）
 * [6] GET  /api/map/poi/:poi_id   - 查询单个高德 POI 详情（营业时间、电话、多张实拍图）
 * [7] GET  /api/map/weather       - 查询城市未来 4 天天气预报
 */

export const API_ENDPOINTS = {
  HEALTH: '/api/health',
  TRIP_PLAN: '/api/trip/plan',
  TRIP_CHAT: '/api/trip/chat',
  MAP_ROUTE: '/api/map/route',
  MAP_POI_SEARCH: '/api/map/poi',
  MAP_POI_DETAIL: (poiId: string) => `/api/map/poi/${encodeURIComponent(poiId)}`,
  MAP_WEATHER: '/api/map/weather',
} as const;

export type ApiErrorCode =
  | 'INVALID_PARAMS'
  | 'AMBIGUOUS_DESTINATION'
  | 'AUTH_REQUIRED'
  | 'MISSING_CONFIG'
  | 'AMAP_AUTH_FAILED'
  | 'AMAP_RATE_LIMIT'
  | 'AMAP_UPSTREAM_ERROR'
  | 'LLM_UPSTREAM_ERROR'
  | 'LLM_TIMEOUT'
  | 'LLM_FALLBACK_NOT_CONFIGURED'
  | 'LLM_FALLBACK_FAILED'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

export interface ApiResponse<T> {
  success: boolean;
  message: string;
  error_code?: ApiErrorCode | string;
  data: T | null;
}

// ==================== 基础地理与枚举类型 ====================

/** 高德 GCJ-02 经纬度坐标 */
export interface Location {
  lng: number;
  lat: number;
}

/** 出行交通方式：驾车/打车 | 步行 | 地铁优先 | 纯公交 | 综合公共交通(旧数据向后兼容) */
export type TransportMode = 'driving' | 'walking' | 'subway' | 'bus' | 'transit';

/** 出行节奏强度档位：松弛漫游 | 舒适均衡 | 特种兵高密打卡 */
export type TripPace = 'relaxed' | 'balanced' | 'intensive';

/** 餐饮时段类型 */
export type MealType = 'breakfast' | 'lunch' | 'dinner' | 'snack';

/** 行程站点类别：景点 | 餐饮 */
export type StopKind = 'attraction' | 'meal';

// ==================== 核心行程与路线领域模型 ====================

/** 分段换乘/接驳子步骤类型 */
export type RouteStepKind = 'walk' | 'subway' | 'bus' | 'railway' | 'driving';

/** 复杂路线的单跳换乘或接驳步骤明细 */
export interface RouteTransferStep {
  kind: RouteStepKind;
  /** 线路或动作名称（如 "地铁2号线"、"K208路"、"步行 320m"、"D5095次动车"、"打车/自驾"） */
  label: string;
  /** 上车站点或进站口（如 "钟楼站 (B口进)"） */
  from_stop?: string;
  /** 下车站点或出站口（如 "小寨站 (C口出)"） */
  to_stop?: string;
  /** 乘坐站数（如 5） */
  stop_count?: number;
  /** 子段距离（米） */
  distance?: number;
  /** 子段耗时（秒） */
  duration?: number;
}

/**
 * 相邻两站之间的真实道路路线段
 * 由后端调用高德路径规划算出，前端直接取 path 渲染 AMap.Polyline 贴路折线
 */
export interface RouteSegment {
  /** 起点在当日 stops 数组中的下标（如 0） */
  from_index: number;
  /** 终点在当日 stops 数组中的下标（如 1） */
  to_index: number;
  /** 该段实际执行的交通方式（如选了 subway 但无地铁降级为 bus 或远郊降级为 driving） */
  mode: TransportMode;
  /** 真实道路距离（米） */
  distance: number;
  /** 真实通行耗时（秒） */
  duration: number;
  /** 简短通行指引摘要 */
  instruction?: string;
  /** 按真实换乘先后顺序排列的分段跳转明细链 */
  steps?: RouteTransferStep[];
  /** 当发生跨交通方式自动降级跳转时的明确原因提示 */
  fallback_reason?: string;
  /** 是否为无陆路路网覆盖下的两点直线保底（为 true 时前端强制渲染灰色虚线） */
  is_straight_fallback?: boolean;
  /** 贴合真实道路的完整折线坐标序列（GCJ-02，按行驶顺序排列） */
  path: Location[];
}

/** 单日时间轴上的有序站点（景点与早中晚餐统一编排，确保就餐路线同样顺路可视） */
export interface StopItem {
  /** 前端唯一节点 ID（如 "d1_s1"） */
  id: string;
  /** 高德 POI ID（如 "B0FFG8..."） */
  poi_id: string;
  kind: StopKind;
  /** 当 kind === 'meal' 时标识早/午/晚/小吃 */
  meal_type?: MealType;
  name: string;
  address: string;
  location: Location;
  /** 建议到达时间，格式 "HH:mm" */
  start_time?: string;
  /** 建议停留时长（分钟） */
  visit_duration: number;
  /** 预估单人花费：门票或人均餐费（元） */
  cost: number;
  /** 高德评分（0 ~ 5） */
  rating?: number;
  /** 高德 POI 自带实拍首图 URL */
  image_url?: string;
  /** 推荐理由、游玩看点或必点特色菜 */
  description: string;
  /** 高德营业时间原文（如 "08:30-17:30" 或 "周一闭馆"） */
  open_time?: string;
  /** 基于真实通行耗时与营业时间窗推算的闭馆/晚到风险提示 */
  time_warning?: string;
  /** 是否为室内场馆（博物馆/展览馆/茶馆/商场等雨天友好点位） */
  is_indoor?: boolean;
  /** 生成期预配对的同片区 5~8km 内室内替代站点（供雨天/高温 Plan B 秒切） */
  alt_indoor_stop?: StopItem;
}

/** 当日推荐落脚酒店 */
export interface HotelInfo {
  poi_id?: string;
  name: string;
  address: string;
  location: Location;
  /** 预估每晚房价（元） */
  price_per_night: number;
  rating?: number;
  image_url?: string;
  /** 住宿档次或类型描述（如 "舒适型酒店"、"古城民宿"） */
  type: string;
}

/** 单日完整行程 */
export interface DayPlan {
  /** 第几天，从 1 开始（1 = Day 1） */
  day_index: number;
  /** 日期 "YYYY-MM-DD" */
  date: string;
  /** 当日主题概述 */
  description: string;
  /** 当日默认交通方式 */
  transportation: TransportMode;
  hotel?: HotelInfo;
  /** 当日按游览时间先后排列的站点列表 */
  stops: StopItem[];
  /** 与 stops 相邻站点一一对应的真实马路折线段（长度为 max(0, stops.length - 1)） */
  route_segments: RouteSegment[];
  /** 当日节奏档位：松弛 | 均衡 | 特种兵 */
  pace?: TripPace;
  /** 当日当前激活的方案轨：主行程 Plan A | 雨天/避暑室内 Plan B */
  plan_variant?: 'primary' | 'indoor_plan_b';
  /** 当日恶劣天气或高温/严寒预警说明 */
  weather_alert?: string;
  /** 切换 Plan B 或松弛减负前保存的主行程完整快照（支持随时无损切回） */
  primary_stops_snapshot?: StopItem[];
  /** 生成期预留的同片区高分顺路候补点（供切向“特种兵”档位时秒级插入） */
  backup_stops?: StopItem[];
}

/** 单日天气预报 */
export interface WeatherInfo {
  /** 日期 "YYYY-MM-DD" */
  date: string;
  day_weather: string;
  night_weather: string;
  /** 白天温度（摄氏度纯数字） */
  day_temp: number;
  night_temp: number;
  wind_direction: string;
  wind_power: string;
}

/** 行程总预算明细（单位：元） */
export interface Budget {
  total_attractions: number;
  total_hotels: number;
  total_meals: number;
  total_transportation: number;
  /** 已选定的跨城往返高铁/火车票总费用（可选，选定车次后自动计入 total） */
  total_intercity?: number;
  total: number;
}

/** 已绑定到当前行程的去程或返程跨城火车方案 */
export interface SelectedTrainTicket {
  direction: 'outbound' | 'return';
  origin_city: string;
  destination_city: string;
  date: string;
  trip: string;
  train_type: string;
  departure_station: string;
  departure_location?: Location;
  departure_time: string;
  arrival_station: string;
  arrival_location?: Location;
  arrival_time: string;
  day_offset: number;
  duration: number;
  seat_label: string;
  seat_cost: number;
  arrival_transit_tip?: string;
}

/** 顶层完整旅行计划对象 */
export interface TripPlan extends ModelSourceMeta {
  plan_id: string;
  city: string;
  start_date: string;
  end_date: string;
  travel_days: number;
  days: DayPlan[];
  weather_info: WeatherInfo[];
  overall_suggestions: string;
  budget: Budget;
  updated_at: string;
  /** 待安排（心愿单暂存池）：用户暂存但尚未分配到具体某天的地点列表 */
  unassigned_stops?: StopItem[];
  /** 行程全局自由备注（总览视图可随时编辑） */
  trip_notes?: string;
  /** 用户设置的出发城市（供跨城火车/高铁一键查询与落地接驳） */
  origin_city?: string;
  /** 已选定的去程火车/高铁车次与席别票价 */
  selected_outbound_train?: SelectedTrainTicket;
  /** 已选定的返程火车/高铁车次与席别票价 */
  selected_return_train?: SelectedTrainTicket;
}

// ==================== 7 个接口入参与出参定义 ====================

/** 当前生效的使用额度与限流参数（由后端环境变量配置，前端「使用须知」按此展示真实数字） */
export interface UsagePolicy {
  llm_timeout_ms: number;
  llm_max_retries: number;
  llm_daily_plan_limit: number;
  llm_daily_chat_limit: number;
  llm_max_concurrency: number;
  auth_rate_limit_per_min: number;
  map_rate_limit_per_min: number;
  /** 未登录游客免费体验生成行程次数上限（默认 1 次） */
  guest_plan_limit?: number;
}

export interface HealthData {
  ok: boolean;
  llm_ready: boolean;
  amap_ready: boolean;
  /** 扩展字段（可选，兼容旧客户端）：当前生效的额度与限流配置 */
  usage_policy?: UsagePolicy;
}

export interface TripPlanRequest {
  city: string;
  start_date: string;
  end_date: string;
  travel_days: number;
  transportation: TransportMode;
  accommodation: string;
  preferences: string[];
  free_text_input?: string;
  pace?: TripPace;
  /** 可选：出发城市（填写后自动记录至 TripPlan.origin_city 供跨城高铁/火车查询） */
  origin_city?: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface TripChatRequest {
  message: string;
  trip_plan: TripPlan;
  history: ChatMessage[];
  active_day_index?: number;
  selected_stop_id?: string;
}

export interface TripChatData extends ModelSourceMeta {
  reply: string;
  updated: boolean;
  trip_plan: TripPlan;
}

export interface RouteCalcRequest {
  city: string;
  mode: TransportMode;
  points: Location[];
}

export interface RouteCalcData {
  total_distance: number;
  total_duration: number;
  segments: RouteSegment[];
}

export interface POISearchQuery {
  keywords: string;
  city: string;
  location?: string;
  limit?: number;
}

export interface POIItem {
  poi_id: string;
  name: string;
  category: string;
  address: string;
  location: Location;
  rating?: number;
  cost?: number;
  image_url?: string;
  tel?: string;
  open_time?: string;
}

export interface POIDetail extends POIItem {
  photos: string[];
  open_time?: string;
  business_area?: string;
}

export interface WeatherQuery {
  city: string;
}

// ==================== 扩展协议：用户模块 v2（2026-12-22）====================
// 原有 7 个接口保持冻结不变；以下为扩展能力，新增接口必须版本化追加，不改已有接口形状。

export interface AuthRegisterRequest {
  email: string;
  password: string;
  /** 6 位数字邮箱验证码（QQ 邮箱注册，10 分钟内有效） */
  code: string;
}

export interface AuthSendCodeRequest {
  email: string;
}

export interface AuthSendCodeData {
  /** 验证码有效期（秒），默认 600 */
  expires_in: number;
  /** 重发冷却时间（秒），默认 60 */
  resend_after: number;
}

export interface AuthLoginRequest {
  email: string;
  password: string;
}

export interface AuthUser {
  id: string;
  email: string;
  created_at: string;
}

export interface AuthData {
  token: string;
  user: AuthUser;
}

/** 自定义偏好条目：任意类别（吃辣否 / 晕车否 / 同行人 / 忌口……）的自由键值 */
export interface CustomPrefItem {
  label: string;
  value: string;
}

export interface UserProfile {
  preferences: string[];
  accommodation: string;
  transportation: TransportMode;
  favorite_cities: string[];
  companion_note?: string;
  /** 自定义偏好（任意类别自由填写） */
  custom_prefs?: CustomPrefItem[];
  updated_at: string;
}

export interface TripRecord {
  id: string;
  user_id: string;
  plan: TripPlan;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface TripSaveRequest {
  plan: TripPlan;
  title?: string;
}

export const USER_API_ENDPOINTS = {
  REGISTER: '/api/auth/register',
  SEND_CODE: '/api/auth/send-code',
  LOGIN: '/api/auth/login',
  ME: '/api/auth/me',
  PROFILE: '/api/user/profile',
  TRIPS: '/api/trips',
} as const;

// ==================== 扩展协议：模型来源可见性预留（前端协议层）====================

/** 模型来源：local=本地模型，cloud=云端兜底；旧后端缺省字段时前端按 local 处理 */
export type ModelSource = 'local' | 'cloud';

/**
 * SSE / done 负载中的模型来源元信息（全部可选，兼容未实现该字段的旧后端）：
 * - 可挂在 done 事件的 data 内（与 TripPlan / TripChatData 同级字段）；
 * - 也可通过独立 SSE 事件 `event: model_source` 发送 { model_source, fallback_reason }；
 * - model_source 缺省时前端一律按 'local'（本地模型）展示。
 */
export interface ModelSourceMeta {
  /** 本次生成实际使用的模型来源 */
  model_source?: ModelSource;
  /** 本地模型输出异常并切换云端时记录的原因（非 cloud 时可为空） */
  fallback_reason?: string | null;
}

/** SSE 独立 model_source 事件负载 */
export interface SseModelSourceEvent extends ModelSourceMeta {}

/** SSE done 事件 data（与具体业务负载交叉，保留可选模型来源字段） */
export type SseDonePayload<T> = T & ModelSourceMeta;

// ==================== 扩展协议：短链分享与 SSE 流式通道 v3 ====================

export interface ShareCreateRequest {
  plan: TripPlan;
}

export interface ShareCreateData {
  code: string;
  created_at: string;
}

export const SHARE_API_ENDPOINTS = {
  CREATE: '/api/shares',
  GET: (code: string) => `/api/shares/${encodeURIComponent(code)}`,
} as const;

export const STREAM_API_ENDPOINTS = {
  TRIP_PLAN_STREAM: '/api/trip/plan/stream',
  TRIP_CHAT_STREAM: '/api/trip/chat/stream',
} as const;

// ==================== 扩展协议：跨城高铁/火车搜索与席别票价 v4 ====================

export interface TrainSeatSpace {
  /** 高德仓位编码（如 "13" 二等座、"12" 一等座、"21" 商务座、"10" 硬座、"14"/"15"/"16" 硬卧上/中/下、"17"/"18" 软卧上/下） */
  code: string;
  /** 可读席别名称（如 "二等座"、"一等座"、"商务座"、"硬卧下铺"） */
  label: string;
  /** 席别票价（人民币元） */
  cost: number;
}

export interface TrainViaStop {
  name: string;
  arrival_time?: string;
  wait_minutes?: number;
}

export interface TrainOption {
  /** 精确车次号（如 "G87"、"D5095"、"Z19"） */
  trip: string;
  /** 完整线路名（如 "G87(北京西--西安北)"） */
  line_name: string;
  /** 车型标签（"高铁" | "动车" | "城际" | "直达特快" | "特快" | "快速" | "普速"） */
  train_type: string;
  departure_station: string;
  departure_location?: Location;
  /** 发车时刻 "HH:mm" */
  departure_time: string;
  is_start_station: boolean;
  arrival_station: string;
  arrival_location?: Location;
  /** 到达时刻 "HH:mm" */
  arrival_time: string;
  /** 跨天天数（0 当日到达，1 次日到达） */
  day_offset: number;
  is_end_station: boolean;
  /** 火车运行耗时（秒） */
  duration: number;
  /** 铁路运行里程（米） */
  distance: number;
  /** 分席别票价明细（按价格升序排列） */
  spaces: TrainSeatSpace[];
  /** 最低席别票价（元） */
  lowest_cost: number;
  /** 沿途经停站列表 */
  via_stops: TrainViaStop[];
  /** 同线路聚合的备选车次号列表 */
  alter_trains: string[];
  /** 高德顺带算出的下火车后市内地铁/公交接驳指引（如 "出站乘地铁2号线 → 钟楼站"） */
  arrival_transit_tip?: string;
}

export interface TrainSearchQuery {
  origin: string;
  destination: string;
  date?: string;
  /** 可选：目的地落地接驳目标坐标 "lng,lat"（如 Day 1 首站或酒店坐标） */
  dest_anchor?: string;
}

export interface TrainSearchData {
  origin_city: string;
  destination_city: string;
  date: string;
  trains: TrainOption[];
}

export const TRAIN_API_ENDPOINTS = {
  SEARCH: '/api/map/trains',
} as const;

// ==================== 扩展协议：跨城航班精确外部查询 v5 ====================
// 高德 Web 服务不提供航班时刻/票价接口，因此航班只做「城市→机场解析 + 外部平台精确查询链接」，
// 后端绝不返回或编造航班号、时刻与票价。

export interface FlightAirport {
  /** 机场名称（如 "北京首都国际机场"） */
  name: string;
  /** 机场所在城市名（如 "北京市"） */
  city: string;
  location: Location;
  /** 与对侧机场的直线距离（公里，缺少任一机场时不返回） */
  distance_km?: number;
}

export interface FlightQueryLink {
  provider: 'ctrip' | 'qunar' | 'google';
  /** 平台按钮文案（如 "携程机票"） */
  label: string;
  /** 已编码的外部平台精确查询链接 */
  url: string;
}

export interface FlightSearchQuery {
  origin: string;
  destination: string;
  /** 可选出发日期 "YYYY-MM-DD"，缺省为今天 */
  date?: string;
}

export interface FlightSearchData {
  origin_city: string;
  destination_city: string;
  date: string;
  origin_airport?: FlightAirport;
  destination_airport?: FlightAirport;
  /** 两机场直线距离（公里） */
  distance_km?: number;
  query_links: FlightQueryLink[];
  /** 固定免责声明：本页不提供票价与余票，也不生成航班号 */
  notice: string;
}

export const FLIGHT_API_ENDPOINTS = {
  SEARCH: '/api/map/flights',
} as const;
