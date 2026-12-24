import { describe, expect, it } from 'vitest';
import {
  extractModelSourceMeta,
  getModelSourceLabel,
  mergeModelSourceMeta,
  MODEL_FALLBACK_NOTICE,
  resolveModelSourceMeta,
} from '../modelSource';

describe('模型来源协议字段兼容处理', () => {
  it('字段缺省或非法时默认显示本地模型且无兜底提示', () => {
    expect(resolveModelSourceMeta()).toEqual({
      modelSource: 'local',
      fallbackReason: null,
    });
    expect(resolveModelSourceMeta(null)).toEqual({
      modelSource: 'local',
      fallbackReason: null,
    });
    expect(
      resolveModelSourceMeta({ model_source: 'legacy' as never, fallback_reason: 'x' })
    ).toEqual({ modelSource: 'local', fallbackReason: null });
    expect(getModelSourceLabel('local')).toBe('本地模型');
  });

  it('云端兜底返回 cloud 与去除首尾空白的 fallback_reason', () => {
    expect(
      resolveModelSourceMeta({
        model_source: 'cloud',
        fallback_reason: '  本地模型输出超时  ',
      })
    ).toEqual({ modelSource: 'cloud', fallbackReason: '本地模型输出超时' });
    expect(getModelSourceLabel('cloud')).toBe('云端兜底');
    expect(MODEL_FALLBACK_NOTICE).toBe('本地模型输出异常，已自动切换云端继续生成');
  });

  it('extractModelSourceMeta 只识别显式字段，merge 时后者覆盖前者', () => {
    expect(extractModelSourceMeta({ plan_id: 'p1' })).toBeNull();
    expect(
      extractModelSourceMeta({ model_source: 'cloud', fallback_reason: 'timeout' })
    ).toEqual({ model_source: 'cloud', fallback_reason: 'timeout' });

    expect(
      mergeModelSourceMeta(
        extractModelSourceMeta({ model_source: 'cloud', fallback_reason: 'old' }),
        extractModelSourceMeta({ fallback_reason: 'new' })
      )
    ).toEqual({ model_source: 'cloud', fallback_reason: 'new' });
  });
});
