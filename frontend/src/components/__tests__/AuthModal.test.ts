// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthModal } from '../AuthModal';

const authMocks = vi.hoisted(() => ({
  login: vi.fn(),
  register: vi.fn(),
  sendCode: vi.fn(),
}));

vi.mock('@/services/auth', () => authMocks);

function renderAuthModal() {
  return render(
    React.createElement(AuthModal, {
      open: true,
      onClose: vi.fn(),
      onSuccess: vi.fn(),
    })
  );
}

describe('AuthModal 登录与注册表单', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('登录直接显示 QQ 邮箱和密码，不显示验证码', () => {
    const { container } = renderAuthModal();

    expect(container.querySelector('input[type="email"]')).not.toBeNull();
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
    expect(container.querySelector('input[autocomplete="one-time-code"]')).toBeNull();
  });

  it('注册直接显示 QQ 邮箱、密码和验证码三行', () => {
    const { container } = renderAuthModal();
    fireEvent.click(screen.getByRole('button', { name: '立即注册' }));

    expect(container.querySelector('input[type="email"]')).not.toBeNull();
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
    expect(container.querySelector('input[autocomplete="one-time-code"]')).not.toBeNull();
  });

  it('验证码有效期和重发冷却逐秒刷新，冷却结束后可重新发送', async () => {
    authMocks.sendCode.mockResolvedValue({ expires_in: 600, resend_after: 60 });
    const { container } = renderAuthModal();
    fireEvent.click(screen.getByRole('button', { name: '立即注册' }));
    fireEvent.change(container.querySelector('input[type="email"]')!, {
      target: { value: 'user@qq.com' },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /获取验证码/ }));
    });
    expect(screen.getByText('剩余 60s')).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText('剩余 59s')).not.toBeNull();
    expect(screen.getByText('验证码 599 秒内有效，如未收到请检查垃圾邮件箱。')).not.toBeNull();
    expect((screen.getByRole('button', { name: '重新发送验证码' }) as HTMLButtonElement).disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(59_000);
    });
    expect(screen.queryByText(/剩余 \d+s/)).toBeNull();
    expect((screen.getByRole('button', { name: '重新发送验证码' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
