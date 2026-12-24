import { create } from 'zustand';
import type { ChatMessage } from '@/types/protocol';
import { chatTripPlanStream } from '@/services/api';
import { ApiRequestError } from '@/services/http';
import { useTripStore } from './tripStore';
import { useAuthStore } from './authStore';
import {
  appendAutoPrefsLog,
  extractPrefsFromChat,
  loadPrefsMemory,
  mergeCustomPrefs,
  savePrefsSnapshot,
} from '@/utils/prefsMemory';

export interface UiChatMessage extends ChatMessage {
  id: string;
  createdAt: string;
  updatedPlan?: boolean;
  streaming?: boolean;
}

export interface ChatStoreState {
  messages: UiChatMessage[];
  isSending: boolean;
  streamingStage: string;
  chatError: string | null;

  sendMessage: (content: string) => Promise<void>;
  cancelSending: () => void;
  clearChat: () => void;
}

let chatAbortController: AbortController | null = null;

function finalizeOrRemoveStreamingMessage(
  messages: UiChatMessage[],
  targetId?: string
): UiChatMessage[] {
  const out: UiChatMessage[] = [];
  for (const m of messages) {
    const isTarget = targetId ? m.id === targetId : Boolean(m.streaming);
    if (!isTarget) {
      out.push(m);
      continue;
    }
    if (m.content.trim()) {
      out.push({ ...m, streaming: false });
    }
  }
  return out;
}

const TRANSPORT_LABEL: Record<string, string> = {
  driving: '打车/自驾',
  subway: '地铁优先',
  bus: '纯公交',
  walking: '步行漫游',
  transit: '公共交通综合',
};

/**
 * 从用户一句对话中自动收集偏好并沉淀：
 * 登录 → 合并进云端档案（profile）；未登录 → 合并进本地偏好记忆；同时写自动沉淀日志 + toast 提示
 */
export function absorbPrefsFromMessage(text: string): string | null {
  const ex = extractPrefsFromChat(text);
  const summaryParts: string[] = [...ex.tags];
  if (ex.accommodation) summaryParts.push(ex.accommodation);
  if (ex.transportation) summaryParts.push(TRANSPORT_LABEL[ex.transportation] ?? ex.transportation);
  if (ex.remark) summaryParts.push(ex.remark);
  for (const c of ex.custom ?? []) summaryParts.push(`${c.label}：${c.value}`);
  if (summaryParts.length === 0) return null;

  try {
    const auth = useAuthStore.getState();
    if (auth.user && auth.profile) {
      const cur = auth.profile;
      const mergedTags = Array.from(new Set([...(cur.preferences ?? []), ...ex.tags]));
      const noteParts = [cur.companion_note, ex.remark]
        .filter((x): x is string => Boolean(x && x.trim()))
        .join('；')
        .split('；')
        .map((s) => s.trim())
        .filter(Boolean);
      const note = Array.from(new Set(noteParts)).join('；');
      void auth
        .updateProfile({
          preferences: mergedTags,
          accommodation: ex.accommodation || cur.accommodation,
          transportation: ex.transportation || cur.transportation,
          favorite_cities: cur.favorite_cities ?? [],
          companion_note: note,
          custom_prefs: mergeCustomPrefs(cur.custom_prefs, ex.custom),
        })
        .catch(() => {});
    } else {
      const mem = loadPrefsMemory();
      savePrefsSnapshot({
        preferences: Array.from(new Set([...(mem?.preferences ?? []), ...ex.tags])),
        accommodation: ex.accommodation || mem?.accommodation || '舒适型酒店',
        transportation: ex.transportation || mem?.transportation || 'driving',
        city: mem?.city,
        customPrefs: mergeCustomPrefs(mem?.customPrefs, ex.custom),
      });
    }
    const summary = summaryParts.join('、');
    appendAutoPrefsLog({ ts: new Date().toISOString(), text, summary });
    useTripStore.getState().setToastNotice(`已从对话记住：${summary}（可在「我的偏好」查看）`);
    return summary;
  } catch {
    return null;
  }
}

export const useChatStore = create<ChatStoreState>((set, get) => ({
  messages: [
    {
      id: 'welcome_msg',
      role: 'assistant',
      content:
        '你好！生成行程后，你可以随时对我说“把第1天下午换成室内博物馆”、“把选中的这站删掉”或“第2天改成全程打车”，我会实时流式回复并同步重绘路线与预算。',
      createdAt: new Date().toISOString(),
    },
  ],
  isSending: false,
  streamingStage: '',
  chatError: null,

  sendMessage: async (content) => {
    const trimmed = content.trim();
    if (!trimmed || get().isSending) return;

    const authState = useAuthStore.getState();
    if (!authState.user) {
      set({ chatError: 'AI 对话微调为登录用户专属功能，请先登录或注册解锁' });
      authState.setAuthModalOpen(true);
      return;
    }

    const tripState = useTripStore.getState();
    if (!tripState.tripPlan) {
      set({ chatError: '请先生成一份初始行程，再进行对话微调' });
      return;
    }
    // 新一轮对话开始时先回到默认本地模型，等待服务端事件或 done 负载确认实际来源
    useTripStore.getState().resetModelSource();

    const nowIso = new Date().toISOString();
    const userMsg: UiChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: trimmed,
      createdAt: nowIso,
    };

    const assistantMsgId = `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const streamingPlaceholder: UiChatMessage = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      createdAt: nowIso,
      streaming: true,
    };

    const historyForApi: ChatMessage[] = get()
      .messages.filter((m) => m.id !== 'welcome_msg' && !m.streaming && m.content.trim())
      .slice(-10)
      .map(({ role, content: c }) => ({ role, content: c }));

    const controller = new AbortController();
    chatAbortController = controller;

    set((s) => ({
      messages: [...s.messages, userMsg, streamingPlaceholder],
      isSending: true,
      streamingStage: '🧠 AI 正在连接并分析当前行程上下文...',
      chatError: null,
    }));

    // 从用户这句对话里自动收集偏好线索（不阻塞、不影响对话主流程）
    absorbPrefsFromMessage(trimmed);

    try {
      const activeDay =
        typeof tripState.activeDayIndex === 'number'
          ? tripState.activeDayIndex
          : undefined;

      const res = await chatTripPlanStream(
        {
          message: trimmed,
          trip_plan: tripState.tripPlan,
          history: historyForApi,
          active_day_index: activeDay,
          selected_stop_id: tripState.selectedStopId ?? undefined,
        },
        {
          signal: controller.signal,
          onStage: (stage) => {
            set({ streamingStage: stage });
          },
          onDelta: (delta) => {
            set((s) => ({
              messages: s.messages.map((m) =>
                m.id === assistantMsgId
                  ? { ...m, content: m.content + delta }
                  : m
              ),
            }));
          },
          onModelSource: (meta) => {
            useTripStore.getState().setModelSourceMeta(meta);
          },
        }
      );

      if (res.model_source !== undefined || res.fallback_reason !== undefined) {
        useTripStore.getState().setModelSourceMeta(res);
      }

      if (res.updated && res.trip_plan) {
        useTripStore.getState().applyAiUpdatedPlan(res.trip_plan, activeDay);
      }

      set((s) => ({
        messages: s.messages.map((m) =>
          m.id === assistantMsgId
            ? {
                ...m,
                content:
                  res.reply ||
                  m.content.trim() ||
                  (res.updated ? '已为你更新行程与地图路线。' : '已收到。'),
                streaming: false,
                updatedPlan: res.updated,
              }
            : m
        ),
        isSending: false,
        streamingStage: '',
      }));
    } catch (err) {
      if (err instanceof ApiRequestError && err.isCancelled) {
        set((s) => ({
          messages: finalizeOrRemoveStreamingMessage(s.messages, assistantMsgId),
          isSending: false,
          streamingStage: '',
        }));
        return;
      }
      if (err instanceof ApiRequestError && err.code === 'AUTH_REQUIRED') {
        useAuthStore.getState().setAuthModalOpen(true);
      }
      const msg = err instanceof Error ? err.message : '对话请求失败';
      set((s) => ({
        messages: finalizeOrRemoveStreamingMessage(s.messages, assistantMsgId),
        isSending: false,
        streamingStage: '',
        chatError: msg,
      }));
    } finally {
      if (chatAbortController === controller) {
        chatAbortController = null;
      }
    }
  },

  cancelSending: () => {
    if (chatAbortController) {
      chatAbortController.abort();
      chatAbortController = null;
    }
    set((s) => ({
      messages: finalizeOrRemoveStreamingMessage(s.messages),
      isSending: false,
      streamingStage: '',
    }));
  },

  clearChat: () =>
    set({
      chatError: null,
      streamingStage: '',
      messages: [
        {
          id: 'welcome_msg',
          role: 'assistant',
          content: '对话记录已清空，你可以继续用自然语言微调当前行程。',
          createdAt: new Date().toISOString(),
        },
      ],
    }),
}));
