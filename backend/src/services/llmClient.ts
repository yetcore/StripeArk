import type { ModelSource, ModelSourceMeta } from '../../../shared/protocol.ts';
import { getConfig, isLlmFallbackReady, isLlmReady } from '../config.ts';
import { appendBackendLog, BackendError } from '../utils/httpServer.ts';

export interface LlmToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type LlmToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; function: { name: string } };

export type LlmChatMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant';
      content?: string | null;
      tool_calls?: LlmToolCall[];
    }
  | {
      role: 'tool';
      tool_call_id: string;
      content: string;
    };

export interface LlmCompletionResult extends ModelSourceMeta {
  content: string;
  toolCalls: LlmToolCall[];
  /** 上游 finish_reason；length 表示输出被 max_tokens 截断 */
  finishReason?: string;
}

export interface LlmStreamProgressInfo {
  generatedChars: number;
  toolName?: string;
}

export type LlmFallbackReason =
  | 'local_upstream_error'
  | 'local_timeout'
  | 'invalid_response_json'
  | 'output_truncated'
  | 'missing_tool_calls'
  | 'invalid_tool_arguments'
  | 'invalid_tool_schema'
  | 'invalid_plan_content';

export interface LlmChatCompletionParams {
  messages: LlmChatMessage[];
  tools?: LlmToolSpec[];
  toolChoice?: LlmToolChoice;
  temperature?: number;
  maxTokens?: number;
  forceStream?: boolean;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onStreamProgress?: (info: LlmStreamProgressInfo) => void;
  onRawContentProgress?: (rawCleanContent: string) => void;
}

export interface LlmRequestContext {
  modelSource: ModelSource;
  fallbackReason: LlmFallbackReason | null;
  onModelSource?: (meta: Required<ModelSourceMeta>) => void;
}

export interface LlmAutoChatCompletionParams extends LlmChatCompletionParams {
  context?: LlmRequestContext;
  /** 当前轮必须调用任一工具时开启；缺失 tool_calls 会触发云端兜底 */
  requireToolCalls?: boolean;
  /** 业务结构校验，返回失败原因；null 表示结果可用 */
  validateCompletion?: (result: LlmCompletionResult) => LlmFallbackReason | null;
}

interface LlmProviderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

const RETRYABLE_HTTP_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function cancelledError(): BackendError {
  return new BackendError('LLM_UPSTREAM_ERROR', '大模型请求已取消', 502);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeBackoffMs(baseDelayMs: number, attempt: number): number {
  return Math.min(10_000, Math.max(0, baseDelayMs * 2 ** (attempt - 1)));
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(10_000, seconds * 1000);
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.min(10_000, Math.max(0, at - Date.now()));
  return 0;
}

function normalizeToolCallsFromResponse(
  rawToolCalls: unknown,
  cleanedContent: string,
  declaredTools?: LlmToolSpec[]
): { content: string; toolCalls: LlmToolCall[] } {
  if (Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
    const normalized: LlmToolCall[] = [];
    rawToolCalls.forEach((item, idx) => {
      if (!item || typeof item !== 'object') return;
      const tc = item as {
        id?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      };
      const fnName = typeof tc.function?.name === 'string' ? tc.function.name.trim() : '';
      if (!fnName) return;
      const rawArgs = tc.function?.arguments;
      const argsStr =
        typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
      normalized.push({
        id: typeof tc.id === 'string' && tc.id.trim() ? tc.id : `call_${idx + 1}`,
        type: 'function',
        function: {
          name: fnName,
          arguments: argsStr,
        },
      });
    });
    if (normalized.length > 0) {
      return { content: cleanedContent, toolCalls: normalized };
    }
  }

  if (!declaredTools || declaredTools.length === 0 || !cleanedContent) {
    return { content: cleanedContent, toolCalls: [] };
  }

  const allowedNames = new Set(declaredTools.map((t) => t.function.name));
  const recovered: LlmToolCall[] = [];

  const tagRegex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(cleanedContent)) !== null) {
    const parsed = extractJsonObject<Record<string, unknown>>(match[1]);
    const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
    if (parsed && allowedNames.has(name)) {
      const argsObj = parsed.arguments ?? parsed.parameters ?? {};
      recovered.push({
        id: `call_tag_${recovered.length + 1}`,
        type: 'function',
        function: {
          name,
          arguments: typeof argsObj === 'string' ? argsObj : JSON.stringify(argsObj),
        },
      });
    }
  }
  if (recovered.length > 0) {
    const stripped = cleanedContent.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '').trim();
    return { content: stripped, toolCalls: recovered };
  }

  const inlineJson = extractJsonObject<Record<string, unknown>>(cleanedContent);
  if (inlineJson) {
    const fnName =
      typeof inlineJson.name === 'string'
        ? inlineJson.name.trim()
        : typeof inlineJson.tool === 'string'
          ? inlineJson.tool.trim()
          : '';
    if (allowedNames.has(fnName) && ('arguments' in inlineJson || 'parameters' in inlineJson)) {
      const argsVal = inlineJson.arguments ?? inlineJson.parameters ?? {};
      return {
        content: '',
        toolCalls: [
          {
            id: 'call_inline_1',
            type: 'function',
            function: {
              name: fnName,
              arguments: typeof argsVal === 'string' ? argsVal : JSON.stringify(argsVal),
            },
          },
        ],
      };
    }
  }

  return { content: cleanedContent, toolCalls: [] };
}

/**
 * 为 Qwen3 系列模型自动附加 `/no_think` 软开关：
 * 不仅覆盖 system 与最后一条 user 消息，当最后一轮是 tool 结果回传时同样追加 `/no_think`，
 * 防止工具回调后第 2 轮意外切回慢速 `<think>` 推理模式。
 */
export function prepareMessagesForModel(
  messages: LlmChatMessage[],
  model: string
): LlmChatMessage[] {
  if (!/qwen3/i.test(model)) return messages;

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const lastMsgIdx = messages.length - 1;

  return messages.map((m, idx) => {
    const shouldTag =
      m.role === 'system' ||
      idx === lastUserIdx ||
      (idx === lastMsgIdx && m.role === 'tool');
    if (!shouldTag) return m;
    const text = m.content ?? '';
    if (/\/(?:no_)?think\b/i.test(text)) return m;
    return {
      ...m,
      content: `${text.trimEnd()}\n/no_think`,
    };
  });
}

/** 剥离 Qwen3 / R1 等模型返回中可能残留的空或非空 `<think>...</think>` 标签 */
export function stripThinkTags(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/<\/think>/gi, '')
    .trim();
}

/**
 * 从流式累积的原始文本中安全提取“当前可向用户气泡逐字展示的纯净自然语言前缀”：
 * - 若开头正处于未闭合的 `<think>` 或疑似 `<think` 前缀中，暂缓输出，杜绝标签闪烁；
 * - 若正处于 `<tool_call>` 或裸 JSON 代码块（`{...` / ```` ```json ````）中，拦截不往对话气泡里打印。
 */
export function extractStreamVisibleProse(rawAccumulated: string): string {
  if (!rawAccumulated) return '';

  const leadTrimmed = rawAccumulated.trimStart();
  if (!leadTrimmed) return '';

  if (
    leadTrimmed.length < 11 &&
    ('<think>'.startsWith(leadTrimmed.toLowerCase()) ||
      '<tool_call>'.startsWith(leadTrimmed.toLowerCase()))
  ) {
    return '';
  }

  let working = leadTrimmed.replace(/<think>[\s\S]*?<\/think>/gi, '');

  const openThinkIdx = working.toLowerCase().indexOf('<think>');
  if (openThinkIdx !== -1) {
    working = working.slice(0, openThinkIdx);
  }
  working = working.replace(/<\/think>/gi, '').trimStart();
  if (!working) return '';

  const toolTagIdx = working.toLowerCase().indexOf('<tool_call');
  if (toolTagIdx !== -1) {
    working = working.slice(0, toolTagIdx);
  }

  const trailingLt = working.lastIndexOf('<');
  if (trailingLt !== -1 && working.length - trailingLt < 12 && !working.slice(trailingLt).includes('>')) {
    working = working.slice(0, trailingLt);
  }

  const checkTrim = working.trimStart();
  if (
    checkTrim.startsWith('{') ||
    /^```(?:json)?/i.test(checkTrim)
  ) {
    return '';
  }

  const fenceIdx = working.search(/```(?:json)?/i);
  if (fenceIdx !== -1) {
    working = working.slice(0, fenceIdx);
  }
  const rawDaysJsonIdx = working.search(/\{\s*"days"\s*:/i);
  if (rawDaysJsonIdx !== -1) {
    working = working.slice(0, rawDaysJsonIdx);
  }

  return working;
}

interface ParsedUpstreamPayload {
  rawContent: string;
  rawToolCalls: unknown;
  finishReason?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

async function consumeSseResponseStream(
  res: Response,
  opts: {
    onTextDelta?: (delta: string) => void;
    onStreamProgress?: (info: LlmStreamProgressInfo) => void;
    onRawContentProgress?: (rawCleanContent: string) => void;
  }
): Promise<ParsedUpstreamPayload> {
  if (!res.body) {
    throw new BackendError('LLM_UPSTREAM_ERROR', '大模型流式响应体为空', 502);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let rawContent = '';
  let finishReason: string | undefined;
  let reasoningChars = 0;
  let emittedVisibleLen = 0;
  let lastProgressAt = 0;

  const toolCallMap = new Map<
    number,
    { id: string; name: string; arguments: string }
  >();
  let usage: ParsedUpstreamPayload['usage'];

  const processEventLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) return;
    const payloadStr = trimmed.slice(5).trim();
    if (!payloadStr || payloadStr === '[DONE]') return;

    let chunk: {
      choices?: Array<{
        finish_reason?: string | null;
        delta?: {
          content?: string | null;
          reasoning?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        message?: {
          content?: string | null;
          reasoning?: string | null;
          reasoning_content?: string | null;
          tool_calls?: unknown;
        };
      }>;
      usage?: ParsedUpstreamPayload['usage'];
    };
    try {
      chunk = JSON.parse(payloadStr) as typeof chunk;
    } catch {
      return;
    }

    if (chunk.usage) {
      usage = chunk.usage;
    }

    const choice = chunk.choices?.[0];
    if (!choice) return;

    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }

    const deltaReasoning =
      choice.delta?.reasoning ??
      choice.delta?.reasoning_content ??
      choice.message?.reasoning ??
      choice.message?.reasoning_content ??
      '';
    if (typeof deltaReasoning === 'string' && deltaReasoning.length > 0) {
      reasoningChars += deltaReasoning.length;
    }

    const deltaContent =
      choice.delta?.content ?? choice.message?.content ?? '';
    if (typeof deltaContent === 'string' && deltaContent.length > 0) {
      rawContent += deltaContent;
      if (opts.onTextDelta) {
        const visible = extractStreamVisibleProse(rawContent);
        if (visible.length > emittedVisibleLen) {
          const nextDelta = visible.slice(emittedVisibleLen);
          emittedVisibleLen = visible.length;
          opts.onTextDelta(nextDelta);
        }
      }
    }

    const deltaToolCalls = choice.delta?.tool_calls;
    if (Array.isArray(deltaToolCalls)) {
      deltaToolCalls.forEach((tc, fallbackIdx) => {
        const idx = typeof tc.index === 'number' ? tc.index : fallbackIdx;
        const cur = toolCallMap.get(idx) ?? {
          id: tc.id || `call_stream_${idx + 1}`,
          name: '',
          arguments: '',
        };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string') {
          cur.arguments += tc.function.arguments;
        }
        toolCallMap.set(idx, cur);
      });
    }

    if (opts.onStreamProgress || opts.onRawContentProgress) {
      const now = Date.now();
      if (now - lastProgressAt >= 240) {
        lastProgressAt = now;
        const cleaned = stripThinkTags(rawContent);
        if (cleaned && opts.onRawContentProgress) {
          opts.onRawContentProgress(cleaned);
        }
        if (opts.onStreamProgress) {
          let toolArgsChars = 0;
          let activeToolName: string | undefined;
          for (const v of toolCallMap.values()) {
            toolArgsChars += v.arguments.length;
            if (v.name) activeToolName = v.name;
          }
          const totalChars = cleaned.length + toolArgsChars + reasoningChars;
          if (totalChars > 0 || activeToolName) {
            opts.onStreamProgress({
              generatedChars: totalChars,
              toolName: activeToolName,
            });
          }
        }
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nlIdx = buffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      processEventLine(line);
      nlIdx = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const remLine of buffer.split('\n')) {
      processEventLine(remLine);
    }
  }

  if (opts.onRawContentProgress) {
    const finalCleaned = stripThinkTags(rawContent);
    if (finalCleaned) opts.onRawContentProgress(finalCleaned);
  }

  if (opts.onTextDelta) {
    const finalVisible = extractStreamVisibleProse(rawContent).trimEnd();
    if (finalVisible.length > emittedVisibleLen) {
      opts.onTextDelta(finalVisible.slice(emittedVisibleLen));
    }
  }

  const assembledToolCalls: LlmToolCall[] = Array.from(toolCallMap.entries())
    .sort((a, b) => a[0] - b[0])
    .filter(([, v]) => Boolean(v.name.trim()))
    .map(([, v]) => ({
      id: v.id,
      type: 'function',
      function: {
        name: v.name.trim(),
        arguments: v.arguments || '{}',
      },
    }));

  return {
    rawContent,
    rawToolCalls: assembledToolCalls.length > 0 ? assembledToolCalls : undefined,
    finishReason,
    usage,
  };
}

/**
 * 兼容 DeepSeek / 通义千问 / Ollama (qwen3:14b) / OpenAI 等端点的调用层。
 * 注意：对于无 tools 的 Ollama 请求默认强制开启 SSE 流式接收，确保首包数秒内到达，彻底免疫网关/Undici 300s 静默断连。
 */
async function callChatCompletionForProvider(
  params: LlmChatCompletionParams,
  provider: LlmProviderConfig
): Promise<LlmCompletionResult> {
  const cfg = getConfig();
  const endpoint = `${provider.baseUrl}/chat/completions`;
  const isOllamaTagModel = provider.model.includes(':');
  const isHybridThinkingModel = /qwen3|deepseek-r1|qwq|gemma4/i.test(provider.model);
  const hasTools = Boolean(params.tools && params.tools.length > 0);
  const wantStream = Boolean(
    params.forceStream ||
      params.onTextDelta ||
      params.onStreamProgress ||
      params.onRawContentProgress ||
      (isOllamaTagModel && !hasTools)
  );
  const preparedMessages = prepareMessagesForModel(params.messages, provider.model);
  // Ollama /v1/chat/completions 忽略 prompt 内的 /no_think 软标签，必须通过顶层 reasoning_effort: "none" (+ think: false) 在引擎层关闭慢思考
  const body: Record<string, unknown> = {
    model: provider.model,
    messages: preparedMessages,
    temperature: params.temperature ?? 0.3,
    ...(wantStream ? { stream: true } : {}),
    ...(isHybridThinkingModel ? { reasoning_effort: 'none' } : {}),
    ...(isOllamaTagModel && isHybridThinkingModel ? { think: false } : {}),
  };

  if (params.maxTokens !== undefined) {
    body.max_tokens = params.maxTokens;
  } else if (isOllamaTagModel) {
    body.max_tokens = 4096;
  }

  if (hasTools && params.tools) {
    body.tools = params.tools;
    const requestedChoice = params.toolChoice ?? 'auto';
    if (isOllamaTagModel && typeof requestedChoice === 'object') {
      body.tool_choice = 'auto';
    } else {
      body.tool_choice = requestedChoice;
    }
  }

  const maxAttempts = 1 + cfg.llmMaxRetries;
  const overallStartedAt = Date.now();
  let downgradedRequestCompat = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (params.signal?.aborted) throw cancelledError();

    const startedAt = Date.now();
    const remainingBudgetMs = Math.max(
      5_000,
      cfg.llmTimeoutMs - (startedAt - overallStartedAt)
    );
    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => timeoutController.abort(), remainingBudgetMs);
    const combinedSignal = params.signal
      ? AbortSignal.any([params.signal, timeoutController.signal])
      : timeoutController.signal;

    let res: Response;
    let parsedPayload: ParsedUpstreamPayload | null = null;
    let errorBodyText = '';

    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: combinedSignal,
      });

      if (!res.ok) {
        errorBodyText = await res.text();
      } else {
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (wantStream && contentType.includes('text/event-stream')) {
          parsedPayload = await consumeSseResponseStream(res, {
            onTextDelta: params.onTextDelta,
            onStreamProgress: params.onStreamProgress,
            onRawContentProgress: params.onRawContentProgress,
          });
        } else {
          const rawText = await res.text();
          let data: {
            choices?: Array<{
              finish_reason?: string | null;
              message?: {
                content?: string | null;
                tool_calls?: unknown;
              };
            }>;
            usage?: ParsedUpstreamPayload['usage'];
          };
          try {
            data = JSON.parse(rawText) as typeof data;
          } catch {
            appendBackendLog('ERROR', 'llm_call_failed', {
              model: provider.model,
              attempt,
              durationMs: Date.now() - startedAt,
              reason: 'invalid_json_response',
            });
            throw new BackendError('LLM_UPSTREAM_ERROR', '大模型响应不是合法 JSON', 502);
          }
          const msg = data.choices?.[0]?.message;
          if (!msg) {
            throw new BackendError('LLM_UPSTREAM_ERROR', '大模型未返回有效 choices 内容', 502);
          }
          const clean = stripThinkTags(msg.content);
          if (clean && params.onRawContentProgress) {
            params.onRawContentProgress(clean);
          }
          if (params.onTextDelta && clean && !Array.isArray(msg.tool_calls)) {
            const safeProse = extractStreamVisibleProse(clean);
            if (safeProse) params.onTextDelta(safeProse);
          }
          parsedPayload = {
            rawContent: msg.content ?? '',
            rawToolCalls: msg.tool_calls,
            finishReason:
              typeof data.choices?.[0]?.finish_reason === 'string'
                ? data.choices[0].finish_reason
                : undefined,
            usage: data.usage,
          };
        }
      }
    } catch (err) {
      clearTimeout(timeoutTimer);
      if (err instanceof BackendError) {
        throw err;
      }
      const durationMs = Date.now() - startedAt;
      const totalElapsedMs = Date.now() - overallStartedAt;
      if (params.signal?.aborted) {
        appendBackendLog('WARN', 'llm_call_cancelled', {
          model: provider.model,
          attempt,
          durationMs,
        });
        throw cancelledError();
      }
      const timedOut = timeoutController.signal.aborted;
      const detail = err instanceof Error ? err.message : '网络异常';
      // 仅在快速闪断/瞬时超时且总耗时未超过预算 45% 时才自动重试，避免耗时 300s 失败后再盲目重跑把用户卡满 380s
      const hasEnoughBudgetToRetry = totalElapsedMs < cfg.llmTimeoutMs * 0.45;
      if (attempt < maxAttempts && hasEnoughBudgetToRetry) {
        const delayMs = computeBackoffMs(cfg.llmRetryBaseDelayMs, attempt);
        appendBackendLog('WARN', 'llm_retry', {
          model: provider.model,
          attempt,
          maxAttempts,
          durationMs,
          delayMs,
          reason: timedOut ? 'timeout' : 'network',
          detail,
        });
        await sleepAbortable(delayMs, params.signal);
        continue;
      }
      appendBackendLog('ERROR', 'llm_call_failed', {
        model: provider.model,
        attempt,
        maxAttempts,
        durationMs,
        totalElapsedMs,
        reason: timedOut ? 'timeout' : 'network',
        detail,
      });
      if (timedOut) {
        const timeoutLabel =
          cfg.llmTimeoutMs >= 1000
            ? `${Math.round(cfg.llmTimeoutMs / 1000)} 秒`
            : `${cfg.llmTimeoutMs} 毫秒`;
        throw new BackendError(
          'LLM_TIMEOUT',
          `大模型响应超时（${timeoutLabel}），已尝试 ${attempt} 次，请稍后重试`,
          504
        );
      }
      throw new BackendError(
        'LLM_UPSTREAM_ERROR',
        `连接大模型接口失败：${detail}（耗时 ${Math.round(durationMs / 1000)}s）`,
        502
      );
    } finally {
      clearTimeout(timeoutTimer);
    }

    const durationMs = Date.now() - startedAt;
    const totalElapsedMs = Date.now() - overallStartedAt;

    if (!res.ok) {
      let errDetail = errorBodyText.slice(0, 260);
      try {
        const parsed = JSON.parse(errorBodyText) as { error?: { message?: string } };
        if (parsed.error?.message) errDetail = parsed.error.message;
      } catch {
        // keep raw slice
      }

      if (
        res.status === 400 &&
        !downgradedRequestCompat &&
        (body.options !== undefined ||
          body.reasoning_effort !== undefined ||
          body.think !== undefined ||
          (body.tools && body.tool_choice !== undefined && body.tool_choice !== 'auto'))
      ) {
        downgradedRequestCompat = true;
        delete body.options;
        delete body.reasoning_effort;
        delete body.think;
        if (body.tools) {
          body.tool_choice = 'auto';
        }
        attempt -= 1;
        continue;
      }

      const retryable = RETRYABLE_HTTP_STATUS.has(res.status);
      if (retryable && attempt < maxAttempts && totalElapsedMs < cfg.llmTimeoutMs * 0.45) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        const delayMs = Math.max(computeBackoffMs(cfg.llmRetryBaseDelayMs, attempt), retryAfterMs);
        appendBackendLog('WARN', 'llm_retry', {
          model: provider.model,
          attempt,
          maxAttempts,
          durationMs,
          delayMs,
          reason: 'http_error',
          httpStatus: res.status,
        });
        await sleepAbortable(delayMs, params.signal);
        continue;
      }
      appendBackendLog('ERROR', 'llm_call_failed', {
        model: provider.model,
        attempt,
        maxAttempts,
        durationMs,
        reason: 'http_error',
        httpStatus: res.status,
        detail: errDetail.slice(0, 160),
      });
      const retryNote = retryable && attempt > 1 ? `，已尝试 ${attempt} 次` : '';
      throw new BackendError(
        'LLM_UPSTREAM_ERROR',
        `大模型接口返回错误 (HTTP ${res.status}${retryNote})：${errDetail}`,
        502
      );
    }

    const rawCleanedContent = stripThinkTags(parsedPayload?.rawContent);
    const normalized = normalizeToolCallsFromResponse(
      parsedPayload?.rawToolCalls,
      rawCleanedContent,
      params.tools
    );

    appendBackendLog('INFO', 'llm_call', {
      model: provider.model,
      attempt,
      stream: wantStream,
      durationMs,
      finishReason: parsedPayload?.finishReason,
      promptTokens: parsedPayload?.usage?.prompt_tokens,
      completionTokens: parsedPayload?.usage?.completion_tokens,
      totalTokens: parsedPayload?.usage?.total_tokens,
      toolCallCount: normalized.toolCalls.length,
    });

    return { ...normalized, finishReason: parsedPayload?.finishReason };
  }

  throw new BackendError('LLM_UPSTREAM_ERROR', '大模型调用失败，请稍后重试', 502);
}

export async function callChatCompletion(
  params: LlmChatCompletionParams
): Promise<LlmCompletionResult> {
  const cfg = getConfig();
  if (!isLlmReady(cfg)) {
    throw new BackendError(
      'MISSING_CONFIG',
      '后端尚未配置 LLM_API_KEY，请在 backend/.env 中填入大模型 API Key（支持 DeepSeek / 通义千问 / Ollama / OpenAI 等）',
      503
    );
  }
  return callChatCompletionForProvider(params, {
    apiKey: cfg.llmApiKey,
    baseUrl: cfg.llmBaseUrl,
    model: cfg.llmModel,
  });
}

export function getLlmModelSourceMeta(
  context: LlmRequestContext
): Required<ModelSourceMeta> {
  return {
    model_source: context.modelSource,
    fallback_reason: context.fallbackReason,
  };
}

export function createLlmRequestContext(
  onModelSource?: (meta: Required<ModelSourceMeta>) => void
): LlmRequestContext {
  const context: LlmRequestContext = {
    modelSource: 'local',
    fallbackReason: null,
    onModelSource,
  };
  onModelSource?.(getLlmModelSourceMeta(context));
  return context;
}

function classifyLocalFailure(err: unknown): LlmFallbackReason {
  if (err instanceof BackendError) {
    if (err.code === 'LLM_TIMEOUT') return 'local_timeout';
    if (err.message.includes('合法 JSON')) return 'invalid_response_json';
  }
  return 'local_upstream_error';
}

function validateCommonOutput(
  result: LlmCompletionResult,
  opts: { requireToolCalls?: boolean; requiresStructuredOutput?: boolean }
): LlmFallbackReason | null {
  // 结构化输出（行程/工具调用）被 max_tokens 截断时必然是残缺内容，直接判截断，避免误报 schema 非法
  if (opts.requiresStructuredOutput && result.finishReason === 'length') {
    return 'output_truncated';
  }
  if (opts.requireToolCalls && result.toolCalls.length === 0) {
    return 'missing_tool_calls';
  }
  for (const call of result.toolCalls) {
    try {
      JSON.parse(call.function.arguments || '{}');
    } catch {
      return 'invalid_tool_arguments';
    }
  }
  return null;
}

/**
 * 固定 auto 策略：本地主模型先执行既有网络重试，随后做公共与业务结构校验。
 * 文本统一缓冲到校验通过后展示；一旦切换云端，同一请求的后续轮次保持云端。
 */
export async function callChatCompletionWithFallback(
  params: LlmAutoChatCompletionParams
): Promise<LlmCompletionResult> {
  const {
    context = createLlmRequestContext(),
    requireToolCalls,
    validateCompletion,
    ...rawParams
  } = params;
  const cfg = getConfig();

  const execute = async (
    source: ModelSource
  ): Promise<
    | { ok: true; result: LlmCompletionResult }
    | { ok: false; reason: LlmFallbackReason }
  > => {
    const bufferedDeltas: string[] = [];
    const requestParams: LlmChatCompletionParams = {
      ...rawParams,
      onTextDelta: rawParams.onTextDelta
        ? (delta) => bufferedDeltas.push(delta)
        : undefined,
    };

    const result =
      source === 'local'
        ? await callChatCompletion(requestParams)
        : await callChatCompletionForProvider(requestParams, {
            apiKey: cfg.llmFallbackApiKey,
            baseUrl: cfg.llmFallbackBaseUrl,
            model: cfg.llmFallbackModel,
          });
    const reason =
      validateCommonOutput(result, {
        requireToolCalls,
        requiresStructuredOutput: Boolean(validateCompletion || requireToolCalls),
      }) ??
      validateCompletion?.(result) ??
      null;
    if (reason) return { ok: false, reason };

    if (bufferedDeltas.length === 0 && rawParams.onTextDelta && result.toolCalls.length === 0) {
      const visible = extractStreamVisibleProse(result.content);
      if (visible) bufferedDeltas.push(visible);
    }
    for (const delta of bufferedDeltas) rawParams.onTextDelta?.(delta);
    return {
      ok: true,
      result: { ...result, ...getLlmModelSourceMeta(context) },
    };
  };

  if (context.modelSource === 'local') {
    let fallbackReason: LlmFallbackReason;
    try {
      const local = await execute('local');
      if (local.ok) return local.result;
      fallbackReason = local.reason;
    } catch (err) {
      if (rawParams.signal?.aborted) throw err;
      fallbackReason = classifyLocalFailure(err);
    }

    if (!isLlmFallbackReady(cfg)) {
      throw new BackendError(
        'LLM_FALLBACK_NOT_CONFIGURED',
        '本地模型调用或输出校验失败，且后端未完整配置 LLM_FALLBACK_BASE_URL / LLM_FALLBACK_MODEL / LLM_FALLBACK_API_KEY',
        503
      );
    }
    context.modelSource = 'cloud';
    context.fallbackReason = fallbackReason;
    appendBackendLog('WARN', 'llm_fallback_started', {
      reason: fallbackReason,
      fallbackModel: cfg.llmFallbackModel,
    });
    context.onModelSource?.(getLlmModelSourceMeta(context));
  }

  try {
    const cloud = await execute('cloud');
    if (cloud.ok) return cloud.result;
    throw new BackendError(
      'LLM_FALLBACK_FAILED',
      cloud.reason === 'output_truncated'
        ? '模型输出被长度限制截断（finish_reason=length），请重试或减少行程天数'
        : `云端兜底输出仍未通过校验（${cloud.reason}）`,
      502
    );
  } catch (err) {
    if (rawParams.signal?.aborted) throw err;
    appendBackendLog('ERROR', 'llm_fallback_failed', {
      reason: context.fallbackReason,
      detail: err instanceof Error ? err.message : String(err ?? ''),
    });
    if (err instanceof BackendError && err.code === 'LLM_FALLBACK_FAILED') {
      throw err;
    }
    throw new BackendError(
      'LLM_FALLBACK_FAILED',
      '本地模型输出异常，云端兜底也未能生成有效结果，请稍后重试',
      502
    );
  }
}

/** 从模型输出文本中稳健提取 JSON 对象（剥离 ```json 代码块围栏与前后说明文字） */
export function extractJsonObject<T>(raw: string): T | null {
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();

  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;

  const jsonSlice = candidate.slice(firstBrace, lastBrace + 1);
  try {
    return JSON.parse(jsonSlice) as T;
  } catch {
    return null;
  }
}
