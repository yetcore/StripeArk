import type { IncomingMessage } from 'node:http';
import { getConfig } from '../config.ts';
import { verifyJwt } from '../services/userStore.ts';
import { BackendError } from './httpServer.ts';

/**
 * 进程内限流与成本保护（单实例部署够用；多实例部署时换成 Redis 等共享存储即可，接口保持不变）。
 * - FixedWindowLimiter：按 key 计数的固定窗口，用于登录限流、每日模型配额、地图接口限流
 * - ConcurrencyLimiter：全局在途并发上限，防止大模型请求同时打满把账单和连接池拖垮
 */

export interface ConsumeResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export class FixedWindowLimiter {
  readonly limit: number;
  readonly windowMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private lastPrune = 0;

  constructor(opts: { limit: number; windowMs: number; now?: () => number }) {
    this.limit = Math.max(1, Math.floor(opts.limit));
    this.windowMs = opts.windowMs;
    this.now = opts.now ?? (() => Date.now());
  }

  consume(key: string, cost = 1): ConsumeResult {
    const now = this.now();
    this.maybePrune(now);
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.count + cost > this.limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
      };
    }
    bucket.count += cost;
    return {
      allowed: true,
      remaining: Math.max(0, this.limit - bucket.count),
      retryAfterSec: 0,
    };
  }

  reset(key?: string): void {
    if (key === undefined) this.buckets.clear();
    else this.buckets.delete(key);
  }

  /** 归还一次已消耗的额度（生成失败时调用）；窗口已过期则不处理，避免出现负计数或延长窗口 */
  refund(key: string, cost = 1): void {
    const bucket = this.buckets.get(key);
    if (!bucket) return;
    if (bucket.resetAt <= this.now()) return;
    bucket.count = Math.max(0, bucket.count - Math.max(0, Math.floor(cost)));
  }

  get size(): number {
    return this.buckets.size;
  }

  private maybePrune(now: number): void {
    if (this.buckets.size < 2000 || now - this.lastPrune < 30_000) return;
    this.lastPrune = now;
    for (const [k, v] of this.buckets) {
      if (v.resetAt <= now) this.buckets.delete(k);
    }
  }
}

export class ConcurrencyLimiter {
  readonly max: number;
  private active = 0;
  private readonly message: string;

  constructor(max: number, message = '当前请求较多，请稍后再试') {
    this.max = Math.max(1, Math.floor(max));
    this.message = message;
  }

  get inFlight(): number {
    return this.active;
  }

  /** 占用一个并发名额；立即返回释放函数。满载时直接拒绝，不排队堆积请求。 */
  acquire(): () => void {
    if (this.active >= this.max) {
      throw new BackendError('RATE_LIMITED', this.message, 429, { retryAfterSec: 3 });
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
    };
  }
}

export function formatRetryAfter(seconds: number): string {
  if (seconds >= 3600) return `${Math.ceil(seconds / 3600)} 小时`;
  if (seconds >= 60) return `${Math.ceil(seconds / 60)} 分钟`;
  return `${Math.max(1, seconds)} 秒`;
}

export function enforceLimit(
  limiter: FixedWindowLimiter,
  key: string,
  what: string
): ConsumeResult {
  const result = limiter.consume(key);
  if (!result.allowed) {
    throw new BackendError(
      'RATE_LIMITED',
      `${what}（${formatRetryAfter(result.retryAfterSec)}后可重试）`,
      429,
      { retryAfterSec: result.retryAfterSec }
    );
  }
  return result;
}

/** 取客户端 IP：只有显式配置 TRUST_PROXY 时才采信 X-Forwarded-For 第一项 */
export function getClientIp(req: IncomingMessage): string {
  if (getConfig().trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const first = Array.isArray(xff) ? xff[0] : xff;
    const ip = first?.split(',')[0]?.trim();
    if (ip) return ip;
  }
  return req.socket.remoteAddress || 'unknown';
}

/**
 * 模型接口的计费/配额身份：带了有效登录凭证按用户维度（user:<userId>），否则按匿名游客 IP 维度（ip:<ip>）。
 */
export function resolveIdentity(req: IncomingMessage): {
  key: string;
  authenticated: boolean;
  userId?: string;
} {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer\s+(.+)$/i.exec(header.trim()) : null;
  if (match) {
    try {
      const userId = verifyJwt(match[1]);
      return { key: `user:${userId}`, authenticated: true, userId };
    } catch (err) {
      if (err instanceof BackendError && err.code === 'MISSING_CONFIG') {
        throw err;
      }
      // 凭证过期或无效时按未登录处理
    }
  }
  return { key: `ip:${getClientIp(req)}`, authenticated: false };
}

export interface PlanQuotaGrant {
  /** 生成失败（抛错、取消或未产出有效行程）时归还本次占用的额度 */
  refund: () => void;
}

/**
 * 校验路线规划额度：
 * - 未登录游客：仅允许免费试用 `guestMaxAllowed` 次（默认 1 次），超出立即返回 401 AUTH_REQUIRED 引导注册登录；
 * - 已登录用户：按独立 userId 享受每 24 小时 `userLimiter.limit` 次（默认 20 次）配额，多账号互不干扰。
 *
 * 返回的 refund 供调用方在生成失败时归还额度，保证「失败不扣次数」。
 */
export function enforcePlanQuotaOrAuth(
  identity: { key: string; authenticated: boolean },
  guestLimiter: FixedWindowLimiter = guestPlanQuota,
  userLimiter: FixedWindowLimiter = planDailyQuota,
  guestMaxAllowed: number = getConfig().guestPlanLimit
): PlanQuotaGrant {
  let refunded = false;
  const once = (limiter: FixedWindowLimiter, key: string) => () => {
    if (refunded) return;
    refunded = true;
    limiter.refund(key);
  };

  if (!identity.authenticated) {
    if (guestMaxAllowed <= 0) {
      throw new BackendError(
        'AUTH_REQUIRED',
        '请先登录或注册账号后再生成旅行路线',
        401
      );
    }
    const key = `guest_plan:${identity.key}`;
    const res = guestLimiter.consume(key);
    if (!res.allowed) {
      throw new BackendError(
        'AUTH_REQUIRED',
        `未登录游客默认仅支持免费查询 ${guestMaxAllowed} 次路线，请登录或注册后解锁专属行程库与每日 ${userLimiter.limit} 次规划额度`,
        401
      );
    }
    return { refund: once(guestLimiter, key) };
  }

  const key = `plan:${identity.key}`;
  enforceLimit(
    userLimiter,
    key,
    `AI 规划次数已达当前上限（每 24 小时 ${userLimiter.limit} 次）`
  );
  return { refund: once(userLimiter, key) };
}

const cfg = getConfig();

export const authLimiter = new FixedWindowLimiter({
  limit: cfg.authRateLimitPerMin,
  windowMs: 60_000,
});
/** 发送邮箱验证码专用 IP 限流（独立于邮箱计数与登录限流） */
export const emailCodeIpLimiter = new FixedWindowLimiter({
  limit: cfg.emailCodeIpRateLimitPerMin,
  windowMs: 60_000,
});
export const mapLimiter = new FixedWindowLimiter({
  limit: cfg.mapRateLimitPerMin,
  windowMs: 60_000,
});
export const guestPlanQuota = new FixedWindowLimiter({
  limit: Math.max(1, cfg.guestPlanLimit),
  windowMs: 24 * 3600_000,
});
export const planDailyQuota = new FixedWindowLimiter({
  limit: cfg.llmPlanDailyLimit,
  windowMs: 24 * 3600_000,
});
export const chatDailyQuota = new FixedWindowLimiter({
  limit: cfg.llmChatDailyLimit,
  windowMs: 24 * 3600_000,
});
export const llmConcurrency = new ConcurrencyLimiter(
  cfg.llmMaxConcurrency,
  '当前使用 AI 规划的用户较多，请稍等几秒再试'
);
