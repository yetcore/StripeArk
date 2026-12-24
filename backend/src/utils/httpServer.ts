import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiErrorCode, ApiResponse, ModelSourceMeta } from '../../../shared/protocol.ts';

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 边界 #16：2MB 请求体上限防护
const MAX_LOG_BYTES = 5 * 1024 * 1024;  // 日志文件超 5MB 自动轮转截断

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.resolve(__dirname, '../../data');
const LOG_FILE = path.join(LOG_DIR, 'backend.log');

const SENSITIVE_KEYS = new Set(['key', 'sig', 'authorization', 'api_key', 'llm_api_key']);

function sanitizeLogMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (SENSITIVE_KEYS.has(k.toLowerCase())) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeLogMeta(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 持久化诊断日志（落盘至 backend/data/backend.log，自动脱敏密钥并限制文件体积）
 */
export function appendBackendLog(
  level: 'INFO' | 'WARN' | 'ERROR',
  event: string,
  meta?: Record<string, unknown>
): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(sanitizeLogMeta(meta) ?? {}),
  };
  const line = `${JSON.stringify(entry)}\n`;

  // 单测环境不落生产日志、不刷屏
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;

  if (level === 'ERROR' || level === 'WARN') {
    console.error(`[${entry.ts}] [${level}] ${event}`, entry);
  }

  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    try {
      const st = fs.statSync(LOG_FILE);
      if (st.size > MAX_LOG_BYTES) {
        fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
      }
    } catch {
      // 文件尚不存在
    }
    fs.appendFileSync(LOG_FILE, line, 'utf-8');
  } catch {
    // 忽略极端磁盘只读错误，不阻塞主请求响应
  }
}

export class BackendError extends Error {
  readonly code: ApiErrorCode;
  readonly httpStatus: number;
  readonly retryAfterSec?: number;

  constructor(
    code: ApiErrorCode,
    message: string,
    httpStatus = 400,
    opts?: { retryAfterSec?: number }
  ) {
    super(message);
    this.name = 'BackendError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryAfterSec = opts?.retryAfterSec;
  }
}

// 每个请求一个关联 ID：响应头、错误体与日志用同一个，方便按 ID 追踪问题
const requestIds = new WeakMap<ServerResponse, string>();

export function setRequestId(res: ServerResponse, requestId: string): void {
  requestIds.set(res, requestId);
  if (!res.headersSent) res.setHeader('X-Request-Id', requestId);
}

export function getRequestId(res: ServerResponse): string | undefined {
  return requestIds.get(res);
}

export function applyCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

export function sendApiSuccess<T>(
  res: ServerResponse,
  data: T,
  message = 'ok'
): void {
  if (res.writableEnded) return;
  applyCorsHeaders(res);
  const payload: ApiResponse<T> = {
    success: true,
    message,
    data,
  };
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

export function sendApiError(
  res: ServerResponse,
  err: unknown
): void {
  if (res.writableEnded) return;
  applyCorsHeaders(res);

  const isBackendErr = err instanceof BackendError;
  const status = isBackendErr ? err.httpStatus : 500;
  const code: ApiErrorCode = isBackendErr ? err.code : 'INTERNAL_ERROR';
  const requestId = getRequestId(res);

  // 未预期的内部异常只记日志，不把 SQL/堆栈/上游细节原样透给客户端
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const message = isBackendErr
    ? err.message || '请求处理失败'
    : '服务器内部处理异常，请稍后重试（可用响应头 X-Request-Id 反馈排查）';

  if (isBackendErr && err.retryAfterSec) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.retryAfterSec))));
  }
  if (requestId) res.setHeader('X-Request-Id', requestId);

  appendBackendLog(isBackendErr && status < 500 ? 'WARN' : 'ERROR', 'api_request_error', {
    requestId,
    method: res.req?.method,
    url: res.req?.url,
    httpStatus: status,
    code,
    message: rawMessage || message,
    ...(isBackendErr ? {} : { stack: err instanceof Error ? err.stack?.slice(0, 1200) : undefined }),
  });

  const payload: ApiResponse<null> = {
    success: false,
    message,
    error_code: code,
    data: null,
  };
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

export async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(
          new BackendError('INVALID_PARAMS', '请求体超过 2MB 限制', 413)
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        reject(new BackendError('INVALID_PARAMS', '请求体不能为空', 400));
        return;
      }
      try {
        resolve(JSON.parse(raw) as T);
      } catch {
        reject(new BackendError('INVALID_PARAMS', '请求体不是合法的 JSON 格式', 400));
      }
    });

    req.on('error', (err) => {
      reject(new BackendError('INVALID_PARAMS', `读取请求失败：${err.message}`, 400));
    });
  });
}

/**
 * 边界 #15：当浏览器端断开连接（用户点击“停止生成”）时，立即触发 AbortSignal 级联中止后续外部调用
 */
export function createRequestAbortSignal(
  req: IncomingMessage,
  res: ServerResponse
): AbortSignal {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  req.on('aborted', onClose);
  res.on('close', onClose);
  return controller.signal;
}

export interface SseStreamChannel {
  sendStage: (stage: string) => void;
  sendDelta: (delta: string) => void;
  sendModelSource: (meta: Required<ModelSourceMeta>) => void;
  sendDone: <T>(data: T) => void;
  sendError: (err: unknown) => void;
  close: () => void;
}

/**
 * 开启标准 Server-Sent Events (SSE) 实时流通道（含 15s 保活心跳与防代理缓冲头）
 */
export function startSseStream(res: ServerResponse): SseStreamChannel {
  applyCorsHeaders(res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  let closed = false;
  const writeEvent = (event: string, payload: unknown) => {
    if (closed || res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const heartbeat = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return;
    res.write(': ping\n\n');
  }, 15_000);
  heartbeat.unref?.();

  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  };

  res.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
  });

  return {
    sendStage: (stage) => {
      if (stage) writeEvent('stage', { stage });
    },
    sendDelta: (delta) => {
      if (delta) writeEvent('delta', { delta });
    },
    sendModelSource: (meta) => {
      writeEvent('model_source', meta);
    },
    sendDone: (data) => {
      writeEvent('done', { data });
      close();
    },
    sendError: (err) => {
      const isBackendErr = err instanceof BackendError;
      const code: ApiErrorCode = isBackendErr ? err.code : 'INTERNAL_ERROR';
      const message = isBackendErr
        ? err.message || '请求处理失败'
        : '服务器内部处理异常，请稍后重试';
      appendBackendLog(isBackendErr && err.httpStatus < 500 ? 'WARN' : 'ERROR', 'sse_stream_error', {
        requestId: getRequestId(res),
        code,
        message: err instanceof Error ? err.message : String(err ?? ''),
      });
      writeEvent('error', { message, error_code: code });
      close();
    },
    close,
  };
}
