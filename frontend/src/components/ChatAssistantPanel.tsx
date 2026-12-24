import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Bot,
  ChevronDown,
  ChevronUp,
  Loader2,
  Lock,
  MapPin,
  Send,
  Sparkles,
  StopCircle,
  Undo2,
  X,
} from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import { useChatStore } from '@/stores/chatStore';
import { useTripStore } from '@/stores/tripStore';
import { RichChatContent } from './RichTravelText';
import { UsagePolicyModal } from './UsagePolicyModal';
import { ModelFallbackNotice, ModelSourceBadge } from './ModelSourceBadge';

interface ChatAssistantPanelProps {
  /** 移动端悬浮抽屉或全高模式：填满容器高度，键盘弹起不挤压行程列表 */
  mobileFullScreen?: boolean;
  /** 移动端半屏抽屉关闭回调 */
  onCloseDrawer?: () => void;
}

export const ChatAssistantPanel: React.FC<ChatAssistantPanelProps> = ({
  mobileFullScreen = false,
  onCloseDrawer,
}) => {
  const messages = useChatStore((s) => s.messages);
  const isSending = useChatStore((s) => s.isSending);
  const streamingStage = useChatStore((s) => s.streamingStage);
  const chatError = useChatStore((s) => s.chatError);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const cancelSending = useChatStore((s) => s.cancelSending);

  const user = useAuthStore((s) => s.user);
  const setAuthModalOpen = useAuthStore((s) => s.setAuthModalOpen);

  const tripPlan = useTripStore((s) => s.tripPlan);
  const activeDayIndex = useTripStore((s) => s.activeDayIndex);
  const selectedStopId = useTripStore((s) => s.selectedStopId);
  const undoCount = useTripStore((s) => s.undoStack.length);
  const modelSource = useTripStore((s) => s.modelSource);
  const fallbackReason = useTripStore((s) => s.fallbackReason);
  const setSelectedStopId = useTripStore((s) => s.setSelectedStopId);
  const setMobileChatOpen = useTripStore((s) => s.setMobileChatOpen);
  const undoLastChange = useTripStore((s) => s.undoLastChange);

  const [input, setInput] = useState('');
  const [expanded, setExpanded] = useState(true);
  const [usageOpen, setUsageOpen] = useState(false);
  const chatLimit = useTripStore(
    (s) => s.healthStatus?.usage_policy?.llm_daily_chat_limit ?? 100
  );
  const listEndRef = useRef<HTMLDivElement | null>(null);

  const lastMsgContentLen = messages[messages.length - 1]?.content.length ?? 0;

  // 流式吐字与阶段切换时平滑跟随到底部
  useEffect(() => {
    if (!isSending) return;
    listEndRef.current?.scrollIntoView({ block: 'end' });
  }, [isSending, lastMsgContentLen, streamingStage]);

  if (!tripPlan) return null;

  const selectedStop = tripPlan.days
    .flatMap((d) => d.stops)
    .find((s) => s.id === selectedStopId);

  const targetDayText =
    typeof activeDayIndex === 'number' ? `Day ${activeDayIndex}` : 'Day 1';

  const quickPrompts = selectedStop
    ? [
        `把「${selectedStop.name}」换成顺路的室内博物馆`,
        `在「${selectedStop.name}」附近顺路加一家地道小吃`,
        `把「${selectedStop.name}」从行程中删掉`,
      ]
    : [
        `给 ${targetDayText} 顺路加一家本地老字号美食`,
        `把 ${targetDayText} 下午换成轻松的室内景点`,
        `${tripPlan.city}高铁站/机场到核心区怎么走最方便？`,
        `帮我对比一下这条路线住哪个片区最省时`,
      ];

  const handleSend = async (text?: string) => {
    if (!user) {
      setAuthModalOpen(true);
      return;
    }
    const msg = (text ?? input).trim();
    if (!msg || isSending) return;
    if (!text) setInput('');
    setExpanded(true);
    await sendMessage(msg);
    window.setTimeout(() => {
      listEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, 80);
  };

  const handleCloseDrawer = () => {
    if (onCloseDrawer) onCloseDrawer();
    else setMobileChatOpen(false);
  };

  const isBodyOpen = mobileFullScreen || expanded;
  const hasStreamingBubble = messages.some((m) => m.streaming);

  return (
    <div
      className={
        mobileFullScreen
          ? 'h-full flex flex-col bg-white min-h-0 no-print'
          : 'bg-white border-t border-slate-200 shrink-0 no-print'
      }
    >
      {/* 标题栏与当前空间锚点提示 */}
      <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200/70 flex items-center justify-between gap-2 shrink-0">
        {mobileFullScreen ? (
          <div className="flex items-center gap-2 text-xs font-bold text-slate-800 min-w-0">
            <Bot className="w-4 h-4 text-blue-600 shrink-0" />
            <span className="truncate">AI 行程助手</span>
            {user && (
              <span className="px-2 py-0.5 rounded-full text-[10px] bg-blue-100 text-blue-700 font-semibold shrink-0">
                {typeof activeDayIndex === 'number'
                  ? `聚焦 Day ${activeDayIndex}`
                  : `${tripPlan.city} · ${tripPlan.travel_days}天`}
              </span>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="flex items-center gap-2 text-xs font-bold text-slate-800 hover:text-blue-600"
          >
            <Bot className="w-4 h-4 text-blue-600" />
            <span>AI 路线微调助手</span>
            {!user && (
              <span className="px-2 py-0.5 rounded-full text-[10px] bg-amber-100 text-amber-800 font-semibold">
                登录解锁
              </span>
            )}
            {user && typeof activeDayIndex === 'number' && (
              <span className="px-2 py-0.5 rounded-full text-[10px] bg-blue-100 text-blue-700 font-semibold">
                聚焦 Day {activeDayIndex}
              </span>
            )}
            {expanded ? (
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
            ) : (
              <ChevronUp className="w-3.5 h-3.5 text-slate-400" />
            )}
          </button>
        )}

        <div className="flex items-center gap-1.5 shrink-0">
          {selectedStop && (
            <div className="flex items-center gap-1 bg-blue-50 border border-blue-200 text-blue-700 px-2 py-0.5 rounded-full text-[11px] max-w-[155px]">
              <MapPin className="w-3 h-3 shrink-0" />
              <span className="truncate">{selectedStop.name}</span>
              <button
                type="button"
                onClick={() => setSelectedStopId(null)}
                className="hover:text-blue-900 shrink-0"
                title="取消选中站点锚点"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          {mobileFullScreen && (
            <button
              type="button"
              onClick={handleCloseDrawer}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/60"
              title="收起对话面板"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {modelSource === 'cloud' && (
        <ModelFallbackNotice
          fallbackReason={fallbackReason}
          showReason
          className="justify-start text-left px-4 py-1.5 bg-amber-50 border-b border-amber-200 shrink-0"
        />
      )}

      {!user ? (
        isBodyOpen && (
          <div
            className={
              mobileFullScreen
                ? 'flex-1 flex flex-col items-center justify-center p-6 text-center bg-amber-50/30'
                : 'p-4 flex items-center justify-between gap-3 bg-amber-50/60'
            }
          >
            <div
              className={
                mobileFullScreen
                  ? 'max-w-xs space-y-2'
                  : 'flex items-start gap-2.5 min-w-0'
              }
            >
              <Lock
                className={
                  mobileFullScreen
                    ? 'w-8 h-8 text-amber-600 mx-auto mb-2'
                    : 'w-4 h-4 text-amber-600 shrink-0 mt-0.5'
                }
              />
              <div className="text-xs text-slate-700 leading-relaxed">
                <strong className="text-slate-900 text-sm sm:text-xs">
                  登录解锁 AI 对话改行程与永久保存
                </strong>
                <div className="text-xs sm:text-[11px] text-slate-500 mt-1">
                  未登录游客默认仅支持免费生成 1 次路线；登录后自动保存当前试用行程并开启多轮智能微调。
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setAuthModalOpen(true)}
              className={`${
                mobileFullScreen ? 'mt-4 px-5 py-2.5' : 'px-3 py-1.5'
              } rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shrink-0 shadow-sm transition`}
            >
              登录 / 注册
            </button>
          </div>
        )
      ) : (
        <>
          {/* 展开消息流与快捷指令 */}
          {isBodyOpen && (
            <div
              className={
                mobileFullScreen
                  ? 'flex-1 flex flex-col min-h-0 px-4 pt-3 pb-1'
                  : 'px-4 pt-2.5 pb-1'
              }
            >
              <div
                className={
                  mobileFullScreen
                    ? 'flex-1 overflow-y-auto space-y-3 pr-1 min-h-0'
                    : 'max-h-52 overflow-y-auto space-y-2.5 pr-1'
                }
              >
                {messages.length === 0 && !chatError && (
                  <div className="rounded-2xl bg-gradient-to-br from-blue-50/80 to-slate-50 border border-blue-100 p-3.5 text-xs text-slate-600 space-y-1 leading-relaxed">
                    <div className="font-bold text-slate-900 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-blue-600" />
                      随时问攻略，或用一句话调整「{tripPlan.city}」线路
                    </div>
                    <p className="text-[11px] text-slate-500">
                      支持增删替换站点、询问高铁站/机场进城路线、对比住宿商圈，回复提及的景点可一键点击看图与定位。
                    </p>
                  </div>
                )}

                {messages.map((m) => (
                  <div
                    key={m.id}
                    className={`flex ${
                      m.role === 'user' ? 'justify-end' : 'justify-start'
                    }`}
                  >
                    <div
                      className={`${
                        m.role === 'user'
                          ? 'max-w-[85%] bg-blue-600 text-white rounded-2xl rounded-tr-sm px-3.5 py-2 text-xs leading-relaxed'
                          : 'max-w-[94%] bg-slate-50 border border-slate-200/80 text-slate-800 rounded-2xl rounded-tl-sm px-3.5 py-2.5 shadow-sm'
                      }`}
                    >
                      {m.role === 'user' ? (
                        <div className="whitespace-pre-wrap break-words">
                          {m.content}
                        </div>
                      ) : (
                        <>
                          {m.content ? (
                            <RichChatContent
                              content={m.content}
                              plan={tripPlan}
                              onAfterSelectEntity={
                                mobileFullScreen ? handleCloseDrawer : undefined
                              }
                            />
                          ) : null}

                          {m.streaming && (
                            <div
                              className={`flex flex-wrap items-center gap-2 text-xs ${
                                m.content
                                  ? 'mt-2 pt-1.5 border-t border-blue-100/80 text-[11px] text-blue-700'
                                  : 'text-slate-600'
                              }`}
                            >
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
                              <span className="leading-snug">
                                {streamingStage ||
                                  (m.content
                                    ? '✍️ AI 正在实时输出...'
                                    : '🧠 AI 正在结合高德点位推理...')}
                              </span>
                              <ModelSourceBadge
                                modelSource={modelSource}
                                fallbackReason={fallbackReason}
                              />
                            </div>
                          )}
                        </>
                      )}

                      {m.updatedPlan && !m.streaming && (
                        <div className="mt-2.5 pt-2 border-t border-slate-200/70 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">
                              ✓ 线路与预算已同步更新
                            </span>
                            {undoCount > 0 && (
                              <button
                                type="button"
                                onClick={undoLastChange}
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500 hover:text-blue-600"
                              >
                                <Undo2 className="w-3 h-3" />
                                撤销
                              </button>
                            )}
                          </div>

                          {mobileFullScreen && (
                            <button
                              type="button"
                              onClick={handleCloseDrawer}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-600 text-white text-[11px] font-semibold shadow-sm"
                            >
                              <span>查看最新线路</span>
                              <ArrowRight className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                ))}

                {isSending && !hasStreamingBubble && (
                  <div className="flex justify-start">
                    <div className="inline-flex flex-wrap items-center gap-2 rounded-2xl px-3.5 py-2.5 bg-slate-50 border border-slate-200/80 text-xs text-slate-600">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                      <span>{streamingStage || '正在结合高德点位推理并重算路线...'}</span>
                      <ModelSourceBadge
                        modelSource={modelSource}
                        fallbackReason={fallbackReason}
                      />
                    </div>
                  </div>
                )}

                {chatError && (
                  <div className="text-[11px] text-red-600 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                    {chatError}
                  </div>
                )}
                <div ref={listEndRef} />
              </div>

              {/* 快捷追问与微调胶囊 */}
              <div className="flex gap-1.5 overflow-x-auto no-scrollbar py-2 shrink-0">
                {quickPrompts.map((p) => (
                  <button
                    key={p}
                    type="button"
                    disabled={isSending}
                    onClick={() => void handleSend(p)}
                    className="px-3 py-1.5 sm:px-2.5 sm:py-1 rounded-full bg-slate-100 hover:bg-blue-50 hover:text-blue-700 border border-slate-200/60 text-slate-700 text-xs sm:text-[11px] whitespace-nowrap shrink-0 transition disabled:opacity-40"
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 底部输入框 */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSend();
            }}
            className="px-3 sm:px-4 py-2.5 flex items-center gap-2 border-t border-slate-100 shrink-0"
          >
            <input
              type="text"
              disabled={isSending}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={
                selectedStop
                  ? `针对「${selectedStop.name}」提问或修改...`
                  : '问交通/住宿攻略，或输入修改指令...'
              }
              className="flex-1 rounded-xl border border-slate-300 px-3 py-2 text-sm sm:text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100"
            />
            {isSending ? (
              <button
                type="button"
                onClick={cancelSending}
                className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-red-50 border border-red-200 text-red-600 text-xs font-semibold shrink-0"
              >
                <StopCircle className="w-3.5 h-3.5" />
                停止
              </button>
            ) : (
              <button
                type="submit"
                disabled={!input.trim()}
                className="inline-flex items-center gap-1 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 text-white text-xs font-semibold shrink-0 transition"
              >
                <Send className="w-3.5 h-3.5" />
                发送
              </button>
            )}
          </form>
          <div className="px-4 pb-2.5 -mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-relaxed text-slate-400 shrink-0 pb-safe">
            <span>
              AI 调行程额度：每 24 小时 {chatLimit} 次；支持 SSE 实时流式输出。
            </span>
            <button
              type="button"
              onClick={() => setUsageOpen(true)}
              className="font-medium text-blue-600 hover:underline shrink-0"
            >
              查看须知
            </button>
          </div>
          <UsagePolicyModal open={usageOpen} onClose={() => setUsageOpen(false)} />
        </>
      )}
    </div>
  );
};
