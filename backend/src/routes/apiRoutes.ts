import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  API_ENDPOINTS,
  SHARE_API_ENDPOINTS,
  STREAM_API_ENDPOINTS,
  TRAIN_API_ENDPOINTS,
  FLIGHT_API_ENDPOINTS,
  type HealthData,
  type RouteCalcRequest,
  type ShareCreateRequest,
  type TripChatRequest,
  type TripPlanRequest,
  USER_API_ENDPOINTS,
  type AuthLoginRequest,
  type AuthRegisterRequest,
  type AuthSendCodeData,
  type AuthSendCodeRequest,
  type TripSaveRequest,
} from '../../../shared/protocol.ts';
import {
  chatAdjustTripWithAgent,
  planTripWithAgent,
} from '../agent/tripAgent.ts';
import { getConfig, isAmapReady, isLlmReady } from '../config.ts';
import {
  calculateMultiPointRoute,
  getAmapPoiDetail,
  getAmapWeather,
  resolveDestinationContext,
  searchAmapPois,
} from '../services/amapClient.ts';
import { searchIntercityTrains } from '../services/trainSearch.ts';
import { searchIntercityFlights } from '../services/flightSearch.ts';
import {
  BackendError,
  createRequestAbortSignal,
  readJsonBody,
  sendApiSuccess,
  startSseStream,
} from '../utils/httpServer.ts';
import {
  authLimiter,
  chatDailyQuota,
  emailCodeIpLimiter,
  enforceLimit,
  enforcePlanQuotaOrAuth,
  getClientIp,
  llmConcurrency,
  mapLimiter,
  resolveIdentity,
} from '../utils/rateLimit.ts';
import {
  authSendCodeRequestSchema,
  authLoginRequestSchema,
  authRegisterRequestSchema,
  parseBody,
  profileUpdateSchema,
  routeCalcRequestSchema,
  shareCreateRequestSchema,
  tripChatRequestSchema,
  tripPlanRequestSchema,
  tripSaveRequestSchema,
} from '../utils/validation.ts';
import {
  createSharedTrip,
  deleteTrip,
  extractBearerToken,
  getProfile,
  getSharedTrip,
  getTrip,
  getUserById,
  listTrips,
  loginUser,
  registerUser,
  saveTrip,
  sendEmailVerificationCode,
  updateProfile,
  verifyJwt,
} from '../services/userStore.ts';
import { MailerError } from '../services/mailer.ts';

const POI_DETAIL_PREFIX = '/api/map/poi/';

export async function dispatchApiRequest(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();
  const parsedUrl = new URL(req.url || '/', 'http://localhost');
  const pathname = parsedUrl.pathname;
  const signal = createRequestAbortSignal(req, res);

  // [1] GET /api/health
  if (method === 'GET' && pathname === API_ENDPOINTS.HEALTH) {
    const cfg = getConfig();
    const amapReady = isAmapReady(cfg);
    const llmReady = isLlmReady(cfg);
    const data: HealthData = {
      ok: true,
      llm_ready: llmReady,
      amap_ready: amapReady,
      usage_policy: {
        llm_timeout_ms: cfg.llmTimeoutMs,
        llm_max_retries: cfg.llmMaxRetries,
        llm_daily_plan_limit: cfg.llmPlanDailyLimit,
        llm_daily_chat_limit: cfg.llmChatDailyLimit,
        llm_max_concurrency: cfg.llmMaxConcurrency,
        auth_rate_limit_per_min: cfg.authRateLimitPerMin,
        map_rate_limit_per_min: cfg.mapRateLimitPerMin,
        guest_plan_limit: cfg.guestPlanLimit,
      },
    };
    sendApiSuccess(res, data);
    return;
  }

  // [2] POST /api/trip/plan
  if (method === 'POST' && pathname === API_ENDPOINTS.TRIP_PLAN) {
    const rawBody = await readJsonBody<unknown>(req);
    const body = parseBody<TripPlanRequest>(tripPlanRequestSchema, rawBody);
    const identity = resolveIdentity(req);
    // 前置执行目的地行政定级与重名消歧（结果进 SQLite 缓存）：避免游客输重名地点弹选择胶囊时误扣唯一的 1 次免费额度
    await resolveDestinationContext(body.city.trim(), signal, body.free_text_input);

    // 先占并发名额，再扣配额：因并发满载被拒的请求不消耗用户/游客额度
    const release = llmConcurrency.acquire();
    try {
      const quota = enforcePlanQuotaOrAuth(identity);
      try {
        const plan = await planTripWithAgent(body, signal);
        sendApiSuccess(res, plan, '旅行计划生成成功');
      } catch (err) {
        // 生成失败（含上游异常/输出不可用/取消）不消耗用户额度
        quota.refund();
        throw err;
      }
    } finally {
      release();
    }
    return;
  }

  // [3] POST /api/trip/chat
  if (method === 'POST' && pathname === API_ENDPOINTS.TRIP_CHAT) {
    const identity = resolveIdentity(req);
    if (!identity.authenticated) {
      throw new BackendError(
        'AUTH_REQUIRED',
        'AI 对话微调与多轮修改为登录用户专属功能，请先登录或注册',
        401
      );
    }
    const rawBody = await readJsonBody<unknown>(req);
    const body = parseBody<TripChatRequest>(tripChatRequestSchema, rawBody);
    // 先占并发名额，再扣当日配额：因并发满载被拒的请求不消耗用户额度
    const release = llmConcurrency.acquire();
    try {
      const chatKey = `chat:${identity.key}`;
      enforceLimit(
        chatDailyQuota,
        chatKey,
        `AI 调行程次数已达当前上限（每 24 小时 ${chatDailyQuota.limit} 次）`
      );
      try {
        const result = await chatAdjustTripWithAgent(body, signal);
        sendApiSuccess(res, result);
      } catch (err) {
        // 对话调行程失败时归还额度
        chatDailyQuota.refund(chatKey);
        throw err;
      }
    } finally {
      release();
    }
    return;
  }

  // [2-Stream] POST /api/trip/plan/stream —— SSE 实时阶段流式生成行程
  if (method === 'POST' && pathname === STREAM_API_ENDPOINTS.TRIP_PLAN_STREAM) {
    const rawBody = await readJsonBody<unknown>(req);
    const body = parseBody<TripPlanRequest>(tripPlanRequestSchema, rawBody);
    const identity = resolveIdentity(req);
    // 前置消歧（若遇重名地点，开流前直接返回 JSON 错误码 AMBIGUOUS_DESTINATION 供前端弹消歧胶囊，不扣免费额度）
    await resolveDestinationContext(body.city.trim(), signal, body.free_text_input);

    const release = llmConcurrency.acquire();
    try {
      const quota = enforcePlanQuotaOrAuth(identity);
      const sse = startSseStream(res);
      try {
        sse.sendStage('🚀 已建立实时流式通道，正在准备目的地检索...');
        const plan = await planTripWithAgent(body, signal, {
          onStage: sse.sendStage,
          onModelSource: sse.sendModelSource,
        });
        sse.sendDone(plan);
      } catch (err) {
        // 未产出有效行程即失败时归还额度，避免「失败仍扣次数」
        quota.refund();
        sse.sendError(err);
      }
    } finally {
      release();
    }
    return;
  }

  // [3-Stream] POST /api/trip/chat/stream —— SSE 逐字打字机 + 算路实时阶段流
  if (method === 'POST' && pathname === STREAM_API_ENDPOINTS.TRIP_CHAT_STREAM) {
    const identity = resolveIdentity(req);
    if (!identity.authenticated) {
      throw new BackendError(
        'AUTH_REQUIRED',
        'AI 对话微调与多轮修改为登录用户专属功能，请先登录或注册',
        401
      );
    }
    const rawBody = await readJsonBody<unknown>(req);
    const body = parseBody<TripChatRequest>(tripChatRequestSchema, rawBody);
    const release = llmConcurrency.acquire();
    try {
      const chatKey = `chat:${identity.key}`;
      enforceLimit(
        chatDailyQuota,
        chatKey,
        `AI 调行程次数已达当前上限（每 24 小时 ${chatDailyQuota.limit} 次）`
      );
      const sse = startSseStream(res);
      try {
        sse.sendStage('🧠 AI 已连接，正在读取当前行程上下文...');
        const result = await chatAdjustTripWithAgent(body, signal, {
          onStage: sse.sendStage,
          onTextDelta: sse.sendDelta,
          onModelSource: sse.sendModelSource,
        });
        sse.sendDone(result);
      } catch (err) {
        // 对话调行程失败时归还额度
        chatDailyQuota.refund(chatKey);
        sse.sendError(err);
      }
    } finally {
      release();
    }
    return;
  }

  // [4] POST /api/map/route
  if (method === 'POST' && pathname === API_ENDPOINTS.MAP_ROUTE) {
    enforceLimit(mapLimiter, resolveIdentity(req).key, '地图接口请求过于频繁');
    const rawBody = await readJsonBody<unknown>(req);
    const body = parseBody<RouteCalcRequest>(routeCalcRequestSchema, rawBody);
    const routeData = await calculateMultiPointRoute(body, signal);
    sendApiSuccess(res, routeData);
    return;
  }

  // [5] GET /api/map/poi
  if (method === 'GET' && pathname === API_ENDPOINTS.MAP_POI_SEARCH) {
    enforceLimit(mapLimiter, resolveIdentity(req).key, '地图接口请求过于频繁');
    const keywords = (parsedUrl.searchParams.get('keywords') || '').trim();
    const city = (parsedUrl.searchParams.get('city') || '').trim();
    const location = (parsedUrl.searchParams.get('location') || '').trim() || undefined;
    const rawLimit = Number(parsedUrl.searchParams.get('limit') || 10);

    if (!keywords || !city) {
      throw new BackendError('INVALID_PARAMS', 'keywords 与 city 参数均为必填', 400);
    }

    const items = await searchAmapPois(
      {
        keywords,
        city,
        location,
        limit: Number.isFinite(rawLimit) ? rawLimit : 10,
      },
      signal
    );
    sendApiSuccess(res, items);
    return;
  }

  // [6] GET /api/map/poi/:poi_id
  if (method === 'GET' && pathname.startsWith(POI_DETAIL_PREFIX)) {
    enforceLimit(mapLimiter, resolveIdentity(req).key, '地图接口请求过于频繁');
    const poiId = decodeURIComponent(pathname.slice(POI_DETAIL_PREFIX.length)).trim();
    if (!poiId) {
      throw new BackendError('INVALID_PARAMS', '缺少有效的 poi_id 路径参数', 400);
    }
    const detail = await getAmapPoiDetail(poiId, signal);
    sendApiSuccess(res, detail);
    return;
  }

  // [7] GET /api/map/weather
  if (method === 'GET' && pathname === API_ENDPOINTS.MAP_WEATHER) {
    const city = (parsedUrl.searchParams.get('city') || '').trim();
    if (!city) {
      throw new BackendError('INVALID_PARAMS', '缺少必填的 city 查询参数', 400);
    }
    enforceLimit(mapLimiter, resolveIdentity(req).key, '地图接口请求过于频繁');
    const weather = await getAmapWeather(city, signal);
    sendApiSuccess(res, weather);
    return;
  }

  // ============ 扩展协议：用户模块 v2 ============
  // [U1] POST /api/auth/send-code —— 向 QQ 邮箱发送注册验证码（未登录可调用）
  if (method === 'POST' && pathname === USER_API_ENDPOINTS.SEND_CODE) {
    enforceLimit(
      emailCodeIpLimiter,
      `email-code:${getClientIp(req)}`,
      '验证码发送请求过于频繁'
    );
    const rawBody = await readJsonBody<unknown>(req);
    const body = parseBody<AuthSendCodeRequest>(authSendCodeRequestSchema, rawBody);
    try {
      const data: AuthSendCodeData = await sendEmailVerificationCode(body.email);
      sendApiSuccess(res, data, '验证码已发送');
    } catch (err) {
      if (err instanceof MailerError) {
        if (err.code === 'SMTP_NOT_CONFIGURED') {
          throw new BackendError(
            'MISSING_CONFIG',
            '邮箱服务未配置，暂时无法发送验证码，请稍后重试',
            503
          );
        }
        throw new BackendError('INTERNAL_ERROR', '验证码邮件发送失败，请稍后重试', 502);
      }
      throw err;
    }
    return;
  }

  // [U1] POST /api/auth/register
  if (method === 'POST' && pathname === USER_API_ENDPOINTS.REGISTER) {
    enforceLimit(authLimiter, `auth:${getClientIp(req)}`, '注册/登录请求过于频繁');
    const rawBody = await readJsonBody<unknown>(req);
    const body = parseBody<AuthRegisterRequest>(authRegisterRequestSchema, rawBody);
    sendApiSuccess(res, registerUser(body.email, body.password, body.code), '注册成功');
    return;
  }

  // [U1] POST /api/auth/login
  if (method === 'POST' && pathname === USER_API_ENDPOINTS.LOGIN) {
    enforceLimit(authLimiter, `auth:${getClientIp(req)}`, '登录请求过于频繁');
    const rawBody = await readJsonBody<unknown>(req);
    const body = parseBody<AuthLoginRequest>(authLoginRequestSchema, rawBody);
    sendApiSuccess(res, loginUser(body.email, body.password), '登录成功');
    return;
  }

  // [U1] GET /api/auth/me
  if (method === 'GET' && pathname === USER_API_ENDPOINTS.ME) {
    const userId = verifyJwt(extractBearerToken(req));
    sendApiSuccess(res, getUserById(userId));
    return;
  }

  // [U2] GET /api/user/profile
  if (method === 'GET' && pathname === USER_API_ENDPOINTS.PROFILE) {
    const userId = verifyJwt(extractBearerToken(req));
    sendApiSuccess(res, getProfile(userId));
    return;
  }

  // [U2] PUT /api/user/profile —— readJsonBody 支持 PUT（仅解析 JSON 流，不限制 method）
  if (method === 'PUT' && pathname === USER_API_ENDPOINTS.PROFILE) {
    const userId = verifyJwt(extractBearerToken(req));
    const rawBody = await readJsonBody<unknown>(req);
    const body = parseBody<Parameters<typeof updateProfile>[1]>(profileUpdateSchema, rawBody);
    sendApiSuccess(res, updateProfile(userId, body), '档案已保存');
    return;
  }

  // [U3] GET /api/trips / POST /api/trips
  if (pathname === USER_API_ENDPOINTS.TRIPS) {
    const userId = verifyJwt(extractBearerToken(req));
    if (method === 'GET') {
      sendApiSuccess(res, listTrips(userId));
      return;
    }
    if (method === 'POST') {
      const rawBody = await readJsonBody<unknown>(req);
      const body = parseBody<TripSaveRequest>(tripSaveRequestSchema, rawBody);
      sendApiSuccess(res, saveTrip(userId, body.plan, body.title), '行程已保存');
      return;
    }
  }

  // [U3] GET /api/trips/:id / DELETE /api/trips/:id
  const TRIPS_PREFIX = `${USER_API_ENDPOINTS.TRIPS}/`;
  if (pathname.startsWith(TRIPS_PREFIX)) {
    const tripId = decodeURIComponent(pathname.slice(TRIPS_PREFIX.length)).trim();
    const userId = verifyJwt(extractBearerToken(req));
    if (method === 'GET') {
      sendApiSuccess(res, getTrip(userId, tripId));
      return;
    }
    if (method === 'DELETE') {
      deleteTrip(userId, tripId);
      sendApiSuccess(res, { deleted: tripId }, '行程已删除');
      return;
    }
  }

  // ============ 扩展协议：短链分享 v3 ============
  // [S1] POST /api/shares —— 生成或去重复用 8 位 Base62 分享短码（支持未登录游客与登录用户）
  if (method === 'POST' && pathname === SHARE_API_ENDPOINTS.CREATE) {
    const identity = resolveIdentity(req);
    enforceLimit(mapLimiter, `share:${identity.key}`, '分享短链生成请求过于频繁');
    const rawBody = await readJsonBody<unknown>(req);
    const body = parseBody<ShareCreateRequest>(shareCreateRequestSchema, rawBody);
    const data = createSharedTrip(body.plan, identity.userId ?? null);
    sendApiSuccess(res, data, '短链已生成');
    return;
  }

  // [S2] GET /api/shares/:code —— 免登录读取只读行程快照
  const SHARE_GET_PREFIX = `${SHARE_API_ENDPOINTS.CREATE}/`;
  if (method === 'GET' && pathname.startsWith(SHARE_GET_PREFIX)) {
    const identity = resolveIdentity(req);
    enforceLimit(mapLimiter, `share_read:${identity.key}`, '分享链接访问过于频繁');
    const code = decodeURIComponent(pathname.slice(SHARE_GET_PREFIX.length)).trim();
    sendApiSuccess(res, getSharedTrip(code));
    return;
  }

  // ============ 扩展协议：跨城高铁/火车搜索 v4 ============
  // [T1] GET /api/map/trains?origin=...&destination=...&date=...&dest_anchor=...
  if (method === 'GET' && pathname === TRAIN_API_ENDPOINTS.SEARCH) {
    enforceLimit(mapLimiter, resolveIdentity(req).key, '火车车次查询过于频繁');
    const origin = (parsedUrl.searchParams.get('origin') || '').trim();
    const destination = (parsedUrl.searchParams.get('destination') || '').trim();
    const date = (parsedUrl.searchParams.get('date') || '').trim() || undefined;
    const destAnchor = (parsedUrl.searchParams.get('dest_anchor') || '').trim() || undefined;
    const data = await searchIntercityTrains(
      {
        origin,
        destination,
        date,
        dest_anchor: destAnchor,
      },
      signal
    );
    sendApiSuccess(res, data);
    return;
  }

  // ============ 扩展协议：跨城航班精确外部查询 v5 ============
  // [F1] GET /api/map/flights?origin=...&destination=...&date=...
  if (method === 'GET' && pathname === FLIGHT_API_ENDPOINTS.SEARCH) {
    enforceLimit(mapLimiter, resolveIdentity(req).key, '航班查询过于频繁');
    const origin = (parsedUrl.searchParams.get('origin') || '').trim();
    const destination = (parsedUrl.searchParams.get('destination') || '').trim();
    const date = (parsedUrl.searchParams.get('date') || '').trim() || undefined;
    const data = await searchIntercityFlights(
      {
        origin,
        destination,
        date,
      },
      signal
    );
    sendApiSuccess(res, data);
    return;
  }

  throw new BackendError('INVALID_PARAMS', `未定义的 API 路径: ${method} ${pathname}`, 404);
}
