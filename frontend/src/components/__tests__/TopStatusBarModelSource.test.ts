// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TopStatusBar } from '../TopStatusBar';
import { useTripStore } from '@/stores/tripStore';
import { useAuthStore } from '@/stores/authStore';

vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>();
  return {
    ...actual,
    checkHealth: vi.fn().mockResolvedValue({
      ok: true,
      llm_ready: true,
      amap_ready: true,
    }),
  };
});

describe('TopStatusBar 模型来源标签与兜底提示', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: null });
    useTripStore.setState({
      tripPlan: null,
      savedPlans: [],
      undoStack: [],
      isGeneratingPlan: false,
      healthStatus: { ok: true, llm_ready: true, amap_ready: true },
      healthChecking: false,
      healthError: null,
      modelSource: 'local',
      fallbackReason: null,
      isSavedDrawerOpen: false,
      isFormModalOpen: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('字段缺省时顶栏默认显示本地模型且页面正常渲染', async () => {
    await act(async () => {
      render(React.createElement(TopStatusBar));
      await Promise.resolve();
    });

    const badge = screen.getByTestId('model-source-badge');
    expect(badge.textContent).toContain('本地模型');
    expect(badge.getAttribute('data-model-source')).toBe('local');
    expect(screen.queryByTestId('model-fallback-notice')).toBeNull();
    expect(screen.getByRole('button', { name: '更多功能菜单' })).not.toBeNull();
  });

  it('云端兜底时显示云端兜底标签与固定提示文案', async () => {
    await act(async () => {
      render(React.createElement(TopStatusBar));
      await Promise.resolve();
    });

    act(() => {
      useTripStore.getState().setModelSourceMeta({
        model_source: 'cloud',
        fallback_reason: '本地模型超时',
      });
    });

    const badge = screen.getByTestId('model-source-badge');
    expect(badge.textContent).toContain('云端兜底');
    expect(badge.getAttribute('data-model-source')).toBe('cloud');
    const notice = screen.getByTestId('model-fallback-notice');
    expect(notice.textContent).toContain('本地模型输出异常，已自动切换云端继续生成');
    expect(notice.textContent).toContain('本地模型超时');
  });
});
