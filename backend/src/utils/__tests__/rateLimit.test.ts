import { describe, expect, it } from 'vitest';
import { BackendError } from '../httpServer.ts';
import {
  ConcurrencyLimiter,
  FixedWindowLimiter,
  enforceLimit,
  enforcePlanQuotaOrAuth,
  formatRetryAfter,
} from '../rateLimit.ts';

describe('FixedWindowLimiter 固定窗口限流', () => {
  it('达到上限后拒绝并给出重试等待秒数，窗口过期后恢复', () => {
    let now = 1_000;
    const limiter = new FixedWindowLimiter({ limit: 3, windowMs: 60_000, now: () => now });
    expect(limiter.consume('k').allowed).toBe(true);
    expect(limiter.consume('k').remaining).toBe(1);
    expect(limiter.consume('k').allowed).toBe(true);
    const denied = limiter.consume('k');
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
    expect(denied.retryAfterSec).toBe(60);

    // 其它 key 不受影响
    expect(limiter.consume('other').allowed).toBe(true);

    now += 60_001;
    expect(limiter.consume('k').allowed).toBe(true);
  });

  it('enforceLimit 把拒绝转成 429 RATE_LIMITED 且带 Retry-After 秒数', () => {
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 3600_000, now: () => 0 });
    enforceLimit(limiter, 'user:1', 'AI 规划次数已达当前上限');
    try {
      enforceLimit(limiter, 'user:1', 'AI 规划次数已达当前上限');
      throw new Error('预期被限流');
    } catch (err) {
      expect(err).toBeInstanceOf(BackendError);
      const e = err as BackendError;
      expect(e.code).toBe('RATE_LIMITED');
      expect(e.httpStatus).toBe(400 + 29);
      expect(e.retryAfterSec).toBe(3600);
      expect(e.message).toContain('1 小时');
    }
  });

  it('formatRetryAfter 按秒/分钟/小时给出可读文案', () => {
    expect(formatRetryAfter(30)).toBe('30 秒');
    expect(formatRetryAfter(61)).toBe('2 分钟');
    expect(formatRetryAfter(7200)).toBe('2 小时');
  });
});

describe('生成失败退回配额', () => {
  it('refund 归还已消耗的一次额度，失败后用户可立即重试', () => {
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 60_000, now: () => 1_000 });
    expect(limiter.consume('k').allowed).toBe(true);
    expect(limiter.consume('k').allowed).toBe(false);

    limiter.refund('k');
    expect(limiter.consume('k').allowed).toBe(true);
  });

  it('窗口已过期时 refund 不产生负数额度', () => {
    let now = 0;
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 1_000, now: () => now });
    limiter.consume('k');
    now += 5_000;
    limiter.refund('k');

    expect(limiter.consume('k').remaining).toBe(0);
  });

  it('enforcePlanQuotaOrAuth 返回的 refund 让登录用户失败后不扣次数', () => {
    const guest = new FixedWindowLimiter({ limit: 1, windowMs: 86_400_000, now: () => 100 });
    const user = new FixedWindowLimiter({ limit: 1, windowMs: 86_400_000, now: () => 100 });
    const identity = { key: 'user:u_alice', authenticated: true };

    const grant = enforcePlanQuotaOrAuth(identity, guest, user, 0);
    grant.refund();

    expect(() => enforcePlanQuotaOrAuth(identity, guest, user, 0)).not.toThrow();
  });

  it('游客生成失败退款后仍保留唯一一次免费体验', () => {
    const guest = new FixedWindowLimiter({ limit: 1, windowMs: 86_400_000, now: () => 100 });
    const user = new FixedWindowLimiter({ limit: 20, windowMs: 86_400_000, now: () => 100 });
    const identity = { key: 'ip:1.2.3.4', authenticated: false };

    const grant = enforcePlanQuotaOrAuth(identity, guest, user, 1);
    grant.refund();

    expect(() => enforcePlanQuotaOrAuth(identity, guest, user, 1)).not.toThrow();
    expect(() => enforcePlanQuotaOrAuth(identity, guest, user, 1)).toThrow(BackendError);
  });
});

describe('游客单次试用与登录多用户配额隔离', () => {
  it('未登录游客仅允许免费查询 1 次，第 2 次抛出 401 AUTH_REQUIRED；登录后同一 IP 下不同账号独立计次', () => {
    const guestLimiter = new FixedWindowLimiter({ limit: 1, windowMs: 86_400_000, now: () => 100 });
    const userLimiter = new FixedWindowLimiter({ limit: 2, windowMs: 86_400_000, now: () => 100 });

    // 游客第 1 次免费放行
    expect(() =>
      enforcePlanQuotaOrAuth({ key: 'ip:1.2.3.4', authenticated: false }, guestLimiter, userLimiter, 1)
    ).not.toThrow();

    // 游客第 2 次被拦截要求登录 (401 AUTH_REQUIRED)
    try {
      enforcePlanQuotaOrAuth({ key: 'ip:1.2.3.4', authenticated: false }, guestLimiter, userLimiter, 1);
      throw new Error('预期触发 AUTH_REQUIRED');
    } catch (err) {
      expect(err).toBeInstanceOf(BackendError);
      const e = err as BackendError;
      expect(e.code).toBe('AUTH_REQUIRED');
      expect(e.httpStatus).toBe(401);
    }

    // 同一出口 IP 下，登录账号 A 与账号 B 均不受游客已耗尽影响，且 A 与 B 配额彼此独立隔离
    expect(() =>
      enforcePlanQuotaOrAuth({ key: 'user:u_alice', authenticated: true }, guestLimiter, userLimiter, 1)
    ).not.toThrow();
    expect(() =>
      enforcePlanQuotaOrAuth({ key: 'user:u_alice', authenticated: true }, guestLimiter, userLimiter, 1)
    ).not.toThrow();
    expect(() =>
      enforcePlanQuotaOrAuth({ key: 'user:u_alice', authenticated: true }, guestLimiter, userLimiter, 1)
    ).toThrow(/AI 规划次数已达当前上限/);

    // 账号 A 用满后，账号 B 依然拥有完整独立配额
    expect(() =>
      enforcePlanQuotaOrAuth({ key: 'user:u_bob', authenticated: true }, guestLimiter, userLimiter, 1)
    ).not.toThrow();
  });
});

describe('ConcurrencyLimiter 并发上限', () => {
  it('满载时拒绝新请求，释放后恢复，重复释放不会把计数减成负数', () => {
    const limiter = new ConcurrencyLimiter(2, '当前请求较多');
    const r1 = limiter.acquire();
    const r2 = limiter.acquire();
    expect(limiter.inFlight).toBe(2);
    try {
      limiter.acquire();
      throw new Error('预期被拒绝');
    } catch (err) {
      expect(err).toBeInstanceOf(BackendError);
      expect((err as BackendError).code).toBe('RATE_LIMITED');
      expect((err as BackendError).httpStatus).toBe(429);
    }
    r1();
    r1();
    expect(limiter.inFlight).toBe(1);
    const r3 = limiter.acquire();
    expect(limiter.inFlight).toBe(2);
    r2();
    r3();
    expect(limiter.inFlight).toBe(0);
  });
});
