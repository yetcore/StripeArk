import type { ApiErrorCode, ApiResponse, ModelSourceMeta } from '@/types/protocol';
import {
  extractModelSourceMeta,
  mergeModelSourceMeta,
} from '@/utils/modelSource';

export class ApiRequestError extends Error {
  readonly code: ApiErrorCode | string;
  readonly status?: number;
  readonly isCancelled: boolean;

  constructor(
    message: string,
    options?: { code?: ApiErrorCode | string; status?: number; isCancelled?: boolean }
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = options?.code ?? 'INTERNAL_ERROR';
    this.status = options?.status;
    this.isCancelled = options?.isCancelled ?? false;
  }
}

export interface HttpRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  retryOnRateLimit?: boolean;
  headers?: Record<string, string>;
}

export interface SseStreamOptions {
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
  onStage?: (stage: string) => void;
  onDelta?: (delta: string) => void;
  /** 模型来源元信息回调：支持 done 事件 data/顶层字段或独立 model_source 事件 */
  onModelSource?: (meta: ModelSourceMeta) => void;
}

const BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '');

function buildUrl(
  path: string,
  query?: Record<string, string | number | boolean | undefined>
): string {
  const prefix = BASE_URL ? `${BASE_URL}${path}` : path;
  if (!query) return prefix;
  const params = new URLSearchParams();
  for (const [key, val] of Object.entries(query)) {
    if (val !== undefined && val !== '') {
      params.set(key, String(val));
    }
  }
  const qs = params.toString();
  return qs ? `${prefix}?${qs}` : prefix;
}

function getBearerHeader(customHeaders?: Record<string, string>): Record<string, string> {
  try {
    const savedToken = window.localStorage.getItem('trip_planner_auth_token');
    if (savedToken && !customHeaders?.Authorization) {
      return { Authorization: `Bearer ${savedToken}` };
    }
  } catch {
    // ignore storage access errors
  }
  return {};
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiRequestError('请求已取消', { isCancelled: true }));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new ApiRequestError('请求已取消', { isCancelled: true }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function requestApi<T>(
  path: string,
  options: HttpRequestOptions = {},
  attempt = 0
): Promise<T> {
  const {
    method = 'GET',
    query,
    body,
    signal: externalSignal,
    timeoutMs = 15_000,
    retryOnRateLimit = false,
  } = options;

  if (externalSignal?.aborted) {
    throw new ApiRequestError('请求已取消', { isCancelled: true });
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const bearerHeader = getBearerHeader(options.headers);

  try {
    const response = await fetch(buildUrl(path, query), {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...bearerHeader,
        ...(options.headers ?? {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsed: Partial<ApiResponse<T>> & { detail?: unknown } = {};
    if (rawText) {
      try {
        parsed = JSON.parse(rawText) as Partial<ApiResponse<T>> & { detail?: unknown };
      } catch {
        throw new ApiRequestError(`服务响应非 JSON 格式 (HTTP ${response.status})`, {
          status: response.status,
        });
      }
    }

    // 只有高德上游限流才自动退避重试；后端自身的配额/登录限流(429 RATE_LIMITED)直接提示用户
    const isAmapRateLimited =
      parsed.error_code === 'AMAP_RATE_LIMIT' ||
      (response.status === 429 && !parsed.error_code);

    // 边界 #12：遇到高德 3 QPS 限流自动延迟 1200ms 静默重试 1 次
    if (isAmapRateLimited && retryOnRateLimit && attempt < 1) {
      await sleep(1200, externalSignal);
      return requestApi<T>(path, options, attempt + 1);
    }

    if (!response.ok || parsed.success === false || parsed.data === undefined || parsed.data === null) {
      const detailMsg =
        typeof parsed.detail === 'string'
          ? parsed.detail
          : parsed.message || `请求失败 (HTTP ${response.status})`;
      throw new ApiRequestError(detailMsg, {
        code:
          parsed.error_code ??
          (isAmapRateLimited
            ? 'AMAP_RATE_LIMIT'
            : response.status === 401
              ? 'AUTH_REQUIRED'
              : response.status === 429
                ? 'RATE_LIMITED'
                : 'INTERNAL_ERROR'),
        status: response.status,
      });
    }

    return parsed.data as T;
  } catch (err) {
    if (err instanceof ApiRequestError) {
      throw err;
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      if (timedOut) {
        throw new ApiRequestError(
          `请求超时（${Math.round(timeoutMs / 1000)}秒），请检查后端服务或稍后重试`,
          { code: 'INTERNAL_ERROR' }
        );
      }
      throw new ApiRequestError('已停止当前请求', { isCancelled: true });
    }
    const msg = err instanceof Error ? err.message : '网络连接异常，请确认后端服务已启动';
    throw new ApiRequestError(msg, { code: 'INTERNAL_ERROR' });
  } finally {
    window.clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * 发起 POST + Server-Sent Events (SSE) 实时流式请求：
 * - 开流前若命中参数校验、重名地点消歧（AMBIGUOUS_DESTINATION）、未登录（401）或限流（429），无缝解析 JSON 错误抛出 ApiRequestError；
 * - 开流后实时消费 `stage`（阶段进度）、`delta`（逐字文本块）、`model_source`（可选模型来源）、`done`（最终强类型结果）与 `error`（流内异常）。
 * - 旧后端不发送 `model_source` / `fallback_reason` 字段时完全兼容，不阻塞原有 done 流程；缺省由界面按本地模型处理。
 */
export async function requestSseStream<T>(
  path: string,
  options: SseStreamOptions = {}
): Promise<T> {
  const {
    body,
    signal: externalSignal,
    timeoutMs = 380_000,
    onStage,
    onDelta,
    onModelSource,
  } = options;

  if (externalSignal?.aborted) {
    throw new ApiRequestError('请求已取消', { isCancelled: true });
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  // 双层看门狗：只要后端仍在持续推送 stage/delta/ping 数据帧就刷新空闲定时器，杜绝正在算路最后几天时被死板墙钟误杀
  const idleBudgetMs = Math.min(timeoutMs, 180_000);
  const hardCeilingMs = Math.max(timeoutMs, 540_000);
  let idleTimer = 0;
  const resetIdleTimer = () => {
    window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleBudgetMs);
  };
  resetIdleTimer();

  const hardCeilingTimer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, hardCeilingMs);

  const bearerHeader = getBearerHeader(options.headers);

  try {
    const response = await fetch(buildUrl(path), {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...bearerHeader,
        ...(options.headers ?? {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    resetIdleTimer();

    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    // 非 SSE 响应（例如前置消歧、401 登录拦截、429 限流或降级 JSON 响应）
    if (!response.ok || !contentType.includes('text/event-stream')) {
      const rawText = await response.text();
      let parsed: Partial<ApiResponse<T>> & { detail?: unknown } = {};
      if (rawText) {
        try {
          parsed = JSON.parse(rawText) as Partial<ApiResponse<T>> & { detail?: unknown };
        } catch {
          throw new ApiRequestError(`服务响应异常 (HTTP ${response.status})`, {
            status: response.status,
          });
        }
      }
      if (response.ok && parsed.success !== false && parsed.data !== undefined && parsed.data !== null) {
        return parsed.data as T;
      }
      const detailMsg =
        typeof parsed.detail === 'string'
          ? parsed.detail
          : parsed.message || `请求失败 (HTTP ${response.status})`;
      throw new ApiRequestError(detailMsg, {
        code:
          parsed.error_code ??
          (response.status === 401
            ? 'AUTH_REQUIRED'
            : response.status === 429
              ? 'RATE_LIMITED'
              : 'INTERNAL_ERROR'),
        status: response.status,
      });
    }

    if (!response.body) {
      throw new ApiRequestError('浏览器未获取到流式响应通道', { code: 'INTERNAL_ERROR' });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let hasDone = false;
    let donePayload: T | undefined;

    const handleFrame = (rawFrame: string) => {
      const lines = rawFrame.split('\n');
      let eventName = 'message';
      const dataLines: string[] = [];

      for (const line of lines) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return;

      const joined = dataLines.join('\n');
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(joined) as Record<string, unknown>;
      } catch {
        return;
      }

      if (eventName === 'stage') {
        if (typeof parsed.stage === 'string' && parsed.stage) {
          onStage?.(parsed.stage);
        }
      } else if (eventName === 'delta') {
        if (typeof parsed.delta === 'string' && parsed.delta) {
          onDelta?.(parsed.delta);
        }
      } else if (eventName === 'model_source' || eventName === 'model-source') {
        const meta = mergeModelSourceMeta(
          extractModelSourceMeta(parsed.data),
          extractModelSourceMeta(parsed)
        );
        if (meta) onModelSource?.(meta);
      } else if (eventName === 'done') {
        hasDone = true;
        donePayload = parsed.data as T;
        // 兼容 done.data 内字段与 done 顶层字段；两者都没有时不打断既有流程（界面按本地模型显示）
        const meta = mergeModelSourceMeta(
          extractModelSourceMeta(parsed.data),
          extractModelSourceMeta(parsed)
        );
        if (meta) onModelSource?.(meta);
      } else if (eventName === 'error') {
        const msg =
          typeof parsed.message === 'string' && parsed.message
            ? parsed.message
            : '流式生成失败，请稍后重试';
        const code =
          typeof parsed.error_code === 'string' ? parsed.error_code : 'INTERNAL_ERROR';
        throw new ApiRequestError(msg, { code });
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      resetIdleTimer();
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx !== -1) {
        const frame = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        handleFrame(frame);
        sepIdx = buffer.indexOf('\n\n');
      }
    }

    buffer += decoder.decode().replace(/\r\n/g, '\n');
    if (buffer.trim()) {
      for (const rem of buffer.split('\n\n')) {
        if (rem.trim()) handleFrame(rem);
      }
    }

    if (hasDone && donePayload !== undefined) {
      return donePayload;
    }

    throw new ApiRequestError('流式连接在完成前意外断开，请稍后重试', {
      code: 'INTERNAL_ERROR',
    });
  } catch (err) {
    if (err instanceof ApiRequestError) {
      throw err;
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      if (timedOut) {
        throw new ApiRequestError(
          `请求超时（${Math.round(timeoutMs / 1000)}秒），请检查后端服务或稍后重试`,
          { code: 'LLM_TIMEOUT' }
        );
      }
      throw new ApiRequestError('已停止当前请求', { isCancelled: true });
    }
    const msg = err instanceof Error ? err.message : '网络连接异常，请确认后端服务已启动';
    throw new ApiRequestError(msg, { code: 'INTERNAL_ERROR' });
  } finally {
    window.clearTimeout(idleTimer);
    window.clearTimeout(hardCeilingTimer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}
