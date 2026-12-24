// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestSseStream } from '../http';

function mockSseResponse(frames: string[]) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('requestSseStream 模型来源字段解析', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('旧后端 done 事件无 model_source/fallback_reason 时正常完成且不回调来源', async () => {
    mockSseResponse([
      'event: stage\ndata: {"stage":"正在规划"}\n\n',
      'event: done\ndata: {"data":{"plan_id":"p_legacy"}}\n\n',
    ]);
    const onStage = vi.fn();
    const onModelSource = vi.fn();

    const result = await requestSseStream<{ plan_id: string }>('/api/trip/plan/stream', {
      body: {},
      onStage,
      onModelSource,
    });

    expect(result).toEqual({ plan_id: 'p_legacy' });
    expect(onStage).toHaveBeenCalledWith('正在规划');
    expect(onModelSource).not.toHaveBeenCalled();
  });

  it('done.data 内带云端兜底字段时解析并回调', async () => {
    mockSseResponse([
      'event: done\ndata: {"data":{"plan_id":"p_cloud","model_source":"cloud","fallback_reason":"local_timeout"}}\n\n',
    ]);
    const onModelSource = vi.fn();

    const result = await requestSseStream<{
      plan_id: string;
      model_source?: string;
      fallback_reason?: string;
    }>('/api/trip/plan/stream', { body: {}, onModelSource });

    expect(result.plan_id).toBe('p_cloud');
    expect(onModelSource).toHaveBeenCalledWith({
      model_source: 'cloud',
      fallback_reason: 'local_timeout',
    });
  });

  it('独立 model_source 事件与 done 顶层字段均兼容，且不阻塞 done 返回', async () => {
    mockSseResponse([
      'event: model_source\ndata: {"model_source":"cloud","fallback_reason":"output_invalid"}\n\n',
      'event: done\ndata: {"data":{"reply":"ok","updated":false,"trip_plan":{"plan_id":"p1"}}}\n\n',
    ]);
    const onModelSource = vi.fn();

    const result = await requestSseStream<{ reply: string }>('/api/trip/chat/stream', {
      body: {},
      onModelSource,
    });

    expect(result).toEqual({ reply: 'ok', updated: false, trip_plan: { plan_id: 'p1' } });
    expect(onModelSource).toHaveBeenCalledWith({
      model_source: 'cloud',
      fallback_reason: 'output_invalid',
    });
  });

  it('done 事件顶层字段同样可被识别', async () => {
    mockSseResponse([
      'event: done\ndata: {"data":{"plan_id":"p_top"},"model_source":"cloud","fallback_reason":"top_reason"}\n\n',
    ]);
    const onModelSource = vi.fn();

    const result = await requestSseStream<{ plan_id: string }>('/api/trip/plan/stream', {
      body: {},
      onModelSource,
    });

    expect(result).toEqual({ plan_id: 'p_top' });
    expect(onModelSource).toHaveBeenCalledWith({
      model_source: 'cloud',
      fallback_reason: 'top_reason',
    });
  });
});
