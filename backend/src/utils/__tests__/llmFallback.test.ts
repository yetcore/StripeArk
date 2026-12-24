import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  callChatCompletionWithFallback,
  createLlmRequestContext,
  type LlmToolSpec,
} from '../../services/llmClient.ts';
import {
  CandidateRegistry,
  runAgentLoop,
  validateAgentToolCompletion,
  validateInitialPlanCompletion,
} from '../../agent/tripAgent.ts';
import { startSseStream } from '../httpServer.ts';

const ENV_KEYS = [
  'LLM_API_KEY',
  'LLM_BASE_URL',
  'LLM_MODEL',
  'LLM_TIMEOUT_MS',
  'LLM_MAX_RETRIES',
  'LLM_RETRY_BASE_DELAY_MS',
  'LLM_FALLBACK_API_KEY',
  'LLM_FALLBACK_BASE_URL',
  'LLM_FALLBACK_MODEL',
] as const;

const savedEnv = new Map<string, string | undefined>();
const servers: http.Server[] = [];

const SUBMIT_TOOL: LlmToolSpec = {
  type: 'function',
  function: {
    name: 'submit_trip_plan',
    description: '提交行程',
    parameters: { type: 'object' },
  },
};

const VALID_SUBMISSION = {
  reply: '已生成完整行程',
  days: [{ day_index: 1, stops: [{ ref_id: 'ref_1', kind: 'attraction' }] }],
};

function setEnv(key: (typeof ENV_KEYS)[number], value: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  process.env[key] = value;
}

async function startStub(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}/v1`;
}

function configure(primaryBaseUrl: string, fallbackBaseUrl?: string): void {
  setEnv('LLM_API_KEY', 'local-test-key');
  setEnv('LLM_BASE_URL', primaryBaseUrl);
  setEnv('LLM_MODEL', 'qwen3:14b');
  setEnv('LLM_TIMEOUT_MS', '1000');
  setEnv('LLM_MAX_RETRIES', '0');
  setEnv('LLM_RETRY_BASE_DELAY_MS', '0');
  setEnv('LLM_FALLBACK_API_KEY', fallbackBaseUrl ? 'cloud-test-key' : '');
  setEnv('LLM_FALLBACK_BASE_URL', fallbackBaseUrl ?? '');
  setEnv('LLM_FALLBACK_MODEL', fallbackBaseUrl ? 'cloud-test-model' : '');
}

function sendJson(res: http.ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function contentBody(content: string): unknown {
  return { choices: [{ message: { content, tool_calls: [] } }] };
}

function toolBody(name: string, args: unknown): unknown {
  return {
    choices: [
      {
        message: {
          content: '',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: {
                name,
                arguments: typeof args === 'string' ? args : JSON.stringify(args),
              },
            },
          ],
        },
      },
    ],
  };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

describe('LLM auto 云端兜底', () => {
  it('本地结果合法时不调用云端，并标记本地来源', async () => {
    let cloudCalls = 0;
    const local = await startStub((_req, res) => sendJson(res, contentBody('本地答案')));
    const cloud = await startStub((_req, res) => {
      cloudCalls += 1;
      sendJson(res, contentBody('云端答案'));
    });
    configure(local, cloud);
    const events: unknown[] = [];
    const context = createLlmRequestContext((meta) => events.push(meta));

    const out = await callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '你好' }],
      context,
    });

    expect(out.content).toBe('本地答案');
    expect(out.model_source).toBe('local');
    expect(out.fallback_reason).toBeNull();
    expect(cloudCalls).toBe(0);
    expect(events).toEqual([{ model_source: 'local', fallback_reason: null }]);
  });

  it('主模型 HTTP 重试耗尽后在同一轮切换云端', async () => {
    let localCalls = 0;
    const local = await startStub((_req, res) => {
      localCalls += 1;
      sendJson(res, { error: { message: 'busy' } }, 503);
    });
    const cloud = await startStub((_req, res) => sendJson(res, contentBody('云端恢复')));
    configure(local, cloud);
    setEnv('LLM_MAX_RETRIES', '1');

    const out = await callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '生成' }],
      context: createLlmRequestContext(),
    });

    expect(localCalls).toBe(2);
    expect(out.content).toBe('云端恢复');
    expect(out.model_source).toBe('cloud');
    expect(out.fallback_reason).toBe('local_upstream_error');
  });

  it('200 但上游响应不是合法 JSON 时切换云端', async () => {
    const local = await startStub((_req, res) => sendJson(res, '{broken'));
    const cloud = await startStub((_req, res) => sendJson(res, contentBody('合法结果')));
    configure(local, cloud);

    const out = await callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '生成' }],
      context: createLlmRequestContext(),
    });

    expect(out.content).toBe('合法结果');
    expect(out.fallback_reason).toBe('invalid_response_json');
  });

  it('应调用工具却缺失 tool_calls 时切换云端', async () => {
    const local = await startStub((_req, res) => sendJson(res, contentBody('没有工具')));
    const cloud = await startStub((_req, res) =>
      sendJson(res, toolBody('submit_trip_plan', VALID_SUBMISSION))
    );
    configure(local, cloud);

    const out = await callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '修改行程' }],
      tools: [SUBMIT_TOOL],
      requireToolCalls: true,
      context: createLlmRequestContext(),
    });

    expect(out.toolCalls).toHaveLength(1);
    expect(out.fallback_reason).toBe('missing_tool_calls');
  });

  it('工具参数 JSON 非法时不执行该结果并切换云端', async () => {
    const local = await startStub((_req, res) =>
      sendJson(res, toolBody('submit_trip_plan', '{bad json'))
    );
    const cloud = await startStub((_req, res) =>
      sendJson(res, toolBody('submit_trip_plan', VALID_SUBMISSION))
    );
    configure(local, cloud);

    const out = await callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '修改行程' }],
      tools: [SUBMIT_TOOL],
      requireToolCalls: true,
      validateCompletion: validateAgentToolCompletion,
      context: createLlmRequestContext(),
    });

    expect(JSON.parse(out.toolCalls[0].function.arguments)).toEqual(VALID_SUBMISSION);
    expect(out.fallback_reason).toBe('invalid_tool_arguments');
  });

  it('真实 Agent 路径注入非法 submit_trip_plan 后，由云端同轮产出完整提交', async () => {
    const local = await startStub((_req, res) =>
      sendJson(res, toolBody('submit_trip_plan', { reply: '空行程', days: [] }))
    );
    const cloud = await startStub((_req, res) =>
      sendJson(res, toolBody('submit_trip_plan', VALID_SUBMISSION))
    );
    configure(local, cloud);
    const events: unknown[] = [];
    const llmContext = createLlmRequestContext((meta) => events.push(meta));

    const out = await runAgentLoop({
      messages: [{ role: 'user', content: '修改第 1 天行程' }],
      searchCityScope: '西安',
      registry: new CandidateRegistry(),
      allowedTools: ['submit_trip_plan'],
      requireSubmission: true,
      llmContext,
    });

    expect(out.submission?.days).toHaveLength(1);
    expect(out.submission?.reply).toBe('已生成完整行程');
    expect(llmContext).toMatchObject({
      modelSource: 'cloud',
      fallbackReason: 'invalid_tool_schema',
    });
    expect(events).toContainEqual({
      model_source: 'cloud',
      fallback_reason: 'invalid_tool_schema',
    });
  });

  it('对话改行程首轮缺失 tool_calls 就立即兜底，不展示本地文本或额外追问一轮', async () => {
    let localCalls = 0;
    const local = await startStub((_req, res) => {
      localCalls += 1;
      sendJson(res, contentBody('本地未调用工具'));
    });
    const cloud = await startStub((_req, res) =>
      sendJson(res, toolBody('submit_trip_plan', VALID_SUBMISSION))
    );
    configure(local, cloud);
    const deltas: string[] = [];
    const llmContext = createLlmRequestContext();

    const out = await runAgentLoop({
      messages: [{ role: 'user', content: '修改第 1 天行程' }],
      searchCityScope: '西安',
      registry: new CandidateRegistry(),
      allowedTools: ['submit_trip_plan'],
      requireSubmission: false,
      llmContext,
      hooks: { onTextDelta: (delta) => deltas.push(delta) },
    });

    expect(out.submission?.days).toHaveLength(1);
    expect(localCalls).toBe(1);
    expect(deltas).toEqual([]);
    expect(llmContext.fallbackReason).toBe('missing_tool_calls');
  });

  it('输出被 max_tokens 截断（finish_reason=length）时切换云端并记录 output_truncated', async () => {
    const local = await startStub((_req, res) =>
      sendJson(res, {
        choices: [
          {
            message: { content: 'D1|古城墙\nS|ref_1|attraction||120|30|登城墙' },
            finish_reason: 'length',
          },
        ],
      })
    );
    const cloud = await startStub((_req, res) =>
      sendJson(res, {
        choices: [
          {
            message: {
              content: 'D1|古城经典路线\nS|ref_1|attraction||120|30|登城墙看中轴线',
            },
            finish_reason: 'stop',
          },
        ],
      })
    );
    configure(local, cloud);

    const out = await callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '规划一天' }],
      validateCompletion: validateInitialPlanCompletion,
      context: createLlmRequestContext(),
    });

    expect(out.content).toContain('S|ref_1');
    expect(out.fallback_reason).toBe('output_truncated');
  });

  it('两端都被截断时返回提示截断的 LLM_FALLBACK_FAILED，而不是笼统的内容非法', async () => {
    const truncated = {
      choices: [{ message: { content: 'D1|古城墙' }, finish_reason: 'length' }],
    };
    const local = await startStub((_req, res) => sendJson(res, truncated));
    const cloud = await startStub((_req, res) => sendJson(res, truncated));
    configure(local, cloud);

    const promise = callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '规划一天' }],
      validateCompletion: validateInitialPlanCompletion,
      context: createLlmRequestContext(),
    });

    await expect(promise).rejects.toMatchObject({
      code: 'LLM_FALLBACK_FAILED',
      httpStatus: 502,
    });
    await expect(promise).rejects.toThrow(/截断/);
  });

  it('首次规划紧凑文本无法解析时切换云端', async () => {
    const local = await startStub((_req, res) => sendJson(res, contentBody('无法形成行程')));
    const cloud = await startStub((_req, res) =>
      sendJson(
        res,
        contentBody('D1|古城经典路线\nS|ref_1|attraction||120|30|登城墙看中轴线')
      )
    );
    configure(local, cloud);

    const out = await callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '规划一天' }],
      validateCompletion: validateInitialPlanCompletion,
      context: createLlmRequestContext(),
    });

    expect(validateInitialPlanCompletion(out)).toBeNull();
    expect(out.fallback_reason).toBe('invalid_plan_content');
  });

  it('本地流式文本先缓冲，本地失效时丢弃且只展示云端文本', async () => {
    const local = await startStub((_req, res) => sendJson(res, contentBody('本地错误文本')));
    const cloud = await startStub((_req, res) => sendJson(res, contentBody('云端有效文本')));
    configure(local, cloud);
    const deltas: string[] = [];

    const out = await callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '回答' }],
      onTextDelta: (delta) => deltas.push(delta),
      validateCompletion: (result) =>
        result.content === '本地错误文本' ? 'invalid_plan_content' : null,
      context: createLlmRequestContext(),
    });

    expect(out.content).toBe('云端有效文本');
    expect(deltas).toEqual(['云端有效文本']);
  });

  it('同一请求切换后，后续 Agent 轮次继续使用云端', async () => {
    let localCalls = 0;
    let cloudCalls = 0;
    const local = await startStub((_req, res) => {
      localCalls += 1;
      sendJson(res, contentBody('本地坏结果'));
    });
    const cloud = await startStub((_req, res) => {
      cloudCalls += 1;
      sendJson(res, contentBody(`云端结果${cloudCalls}`));
    });
    configure(local, cloud);
    const context = createLlmRequestContext();
    const validateCompletion = (result: { content: string }) =>
      result.content === '本地坏结果' ? 'invalid_plan_content' : null;

    await callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '第一轮' }],
      validateCompletion,
      context,
    });
    const second = await callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '第二轮' }],
      validateCompletion,
      context,
    });

    expect(localCalls).toBe(1);
    expect(cloudCalls).toBe(2);
    expect(second.content).toBe('云端结果2');
    expect(second.model_source).toBe('cloud');
  });

  it('未配置云端时返回明确的 503 错误码且不虚报云端来源', async () => {
    const local = await startStub((_req, res) => sendJson(res, contentBody('无工具')));
    configure(local);
    const events: unknown[] = [];
    const context = createLlmRequestContext((meta) => events.push(meta));

    const promise = callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '修改行程' }],
      tools: [SUBMIT_TOOL],
      requireToolCalls: true,
      context,
    });

    await expect(promise).rejects.toMatchObject({
      code: 'LLM_FALLBACK_NOT_CONFIGURED',
      httpStatus: 503,
    });
    expect(events).toEqual([{ model_source: 'local', fallback_reason: null }]);
  });

  it('云端失败或输出仍非法时返回 502，不展示本地或云端坏文本', async () => {
    const local = await startStub((_req, res) => sendJson(res, contentBody('本地坏文本')));
    const cloud = await startStub((_req, res) => sendJson(res, contentBody('云端坏文本')));
    configure(local, cloud);
    const deltas: string[] = [];

    const promise = callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '回答' }],
      onTextDelta: (delta) => deltas.push(delta),
      validateCompletion: () => 'invalid_plan_content',
      context: createLlmRequestContext(),
    });

    await expect(promise).rejects.toMatchObject({
      code: 'LLM_FALLBACK_FAILED',
      httpStatus: 502,
    });
    expect(deltas).toEqual([]);
  });

  it('云端 HTTP 失败同样映射为 LLM_FALLBACK_FAILED', async () => {
    const local = await startStub((_req, res) => sendJson(res, '{bad json'));
    const cloud = await startStub((_req, res) => sendJson(res, { error: 'down' }, 500));
    configure(local, cloud);

    const promise = callChatCompletionWithFallback({
      messages: [{ role: 'user', content: '回答' }],
      context: createLlmRequestContext(),
    });

    await expect(promise).rejects.toMatchObject({
      code: 'LLM_FALLBACK_FAILED',
      httpStatus: 502,
    });
  });

  it('SSE 独立发送 model_source，done 数据保留相同来源元信息', async () => {
    const baseUrl = await startStub((_req, res) => {
      const sse = startSseStream(res);
      const meta = {
        model_source: 'cloud' as const,
        fallback_reason: 'invalid_tool_arguments',
      };
      sse.sendModelSource(meta);
      sse.sendDone({ reply: '已恢复', ...meta });
    });

    const response = await fetch(baseUrl);
    const payload = await response.text();

    expect(payload).toContain(
      'event: model_source\ndata: {"model_source":"cloud","fallback_reason":"invalid_tool_arguments"}'
    );
    expect(payload).toContain(
      'event: done\ndata: {"data":{"reply":"已恢复","model_source":"cloud","fallback_reason":"invalid_tool_arguments"}}'
    );
  });
});

describe('业务输出校验器', () => {
  it('拒绝空 days，接受含有效站点的 submit_trip_plan', () => {
    const invalid = {
      content: '',
      toolCalls: [
        {
          id: 'c1',
          type: 'function' as const,
          function: { name: 'submit_trip_plan', arguments: '{"days":[]}' },
        },
      ],
    };
    const valid = {
      content: '',
      toolCalls: [
        {
          id: 'c1',
          type: 'function' as const,
          function: {
            name: 'submit_trip_plan',
            arguments: JSON.stringify(VALID_SUBMISSION),
          },
        },
      ],
    };

    expect(validateAgentToolCompletion(invalid)).toBe('invalid_tool_schema');
    expect(validateAgentToolCompletion(valid)).toBeNull();
  });
});
