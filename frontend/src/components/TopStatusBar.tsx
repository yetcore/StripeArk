import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ClipboardCheck,
  Compass,
  Download,
  FilePlus2,
  History,
  Info,
  Lock,
  LogIn,
  LogOut,
  MoreHorizontal,
  RefreshCw,
  Share2,
  Sparkles,
  Undo2,
  WifiOff,
  X,
} from 'lucide-react';
import { useTripStore } from '@/stores/tripStore';
import { useAuthStore } from '@/stores/authStore';
import { useChatStore } from '@/stores/chatStore';
import { ExportModal } from './ExportModal';
import { ChecklistModal } from './ChecklistModal';
import { ModelFallbackNotice, ModelSourceBadge } from './ModelSourceBadge';
import { PrefsPanel } from './PrefsPanel';
import { ShareModal } from './ShareModal';
import { UsagePolicyModal } from './UsagePolicyModal';

export const TopStatusBar: React.FC = () => {
  const tripPlan = useTripStore((s) => s.tripPlan);
  const savedPlans = useTripStore((s) => s.savedPlans);
  const guestTrialUsed = useTripStore((s) => s.guestTrialUsed);
  const healthStatus = useTripStore((s) => s.healthStatus);
  const healthChecking = useTripStore((s) => s.healthChecking);
  const healthError = useTripStore((s) => s.healthError);
  const undoStack = useTripStore((s) => s.undoStack);
  const isGeneratingPlan = useTripStore((s) => s.isGeneratingPlan);
  const modelSource = useTripStore((s) => s.modelSource);
  const fallbackReason = useTripStore((s) => s.fallbackReason);

  const refreshHealth = useTripStore((s) => s.refreshHealth);
  const user = useAuthStore((s) => s.user);
  const setAuthModalOpen = useAuthStore((s) => s.setAuthModalOpen);
  const logout = useAuthStore((s) => s.logout);
  const setFormModalOpen = useTripStore((s) => s.setFormModalOpen);
  const setSavedDrawerOpen = useTripStore((s) => s.setSavedDrawerOpen);
  const undoLastChange = useTripStore((s) => s.undoLastChange);
  const setToastNotice = useTripStore((s) => s.setToastNotice);

  const [prefsOpen, setPrefsOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [checklistOpen, setChecklistOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    void refreshHealth();
  }, [refreshHealth]);

  const isBackendHealthy = Boolean(
    healthStatus?.ok && healthStatus.llm_ready && healthStatus.amap_ready
  );

  const handleOpenNewPlan = () => {
    setMobileMenuOpen(false);
    if (!user && (guestTrialUsed || tripPlan !== null)) {
      setToastNotice('未登录游客默认仅支持免费生成 1 次路线，请先登录或注册解锁专属行程库');
      setAuthModalOpen(true);
      return;
    }
    setFormModalOpen(true);
  };

  const handleLogout = () => {
    setMobileMenuOpen(false);
    useChatStore.getState().cancelSending();
    useChatStore.getState().clearChat();
    logout();
    setToastNotice('已退出登录，当前账号行程与偏好已安全隔离清场');
  };

  return (
    <>
      <header className="h-[52px] sm:h-14 bg-white border-b border-slate-200 px-3 sm:px-4 flex items-center justify-between gap-2 sm:gap-3 shrink-0 z-30 no-print">
        {/* 左侧品牌与当前城市摘要（移动端同样直观可见当前目的地与天数） */}
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-blue-600 text-white flex items-center justify-center shadow-sm shrink-0">
            <Compass className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="hidden md:inline font-bold text-sm text-slate-900 tracking-tight truncate">
                行迹 · 国内旅行智能路线台
              </span>
              {tripPlan ? (
                <button
                  type="button"
                  onClick={() => {
                    if (user) setSavedDrawerOpen(true);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs sm:text-[11px] font-bold sm:font-semibold bg-blue-50 text-blue-700 border border-blue-200/70 truncate max-w-[120px] sm:max-w-[165px]"
                  title={user ? '点击切换历史行程' : `${tripPlan.city} · ${tripPlan.travel_days}天`}
                >
                  <span className="truncate">
                    {tripPlan.city} · {tripPlan.travel_days}天
                  </span>
                  <span className="hidden sm:inline">({tripPlan.start_date})</span>
                  {!user && <span className="hidden xs:inline">· 试用</span>}
                </button>
              ) : (
                <span className="md:hidden font-bold text-sm text-slate-900 truncate">
                  行迹 · 智能路线台
                </span>
              )}
            </div>
          </div>
          {/* 模型来源标签：桌面端与移动端顶栏始终可见 */}
          <ModelSourceBadge
            modelSource={modelSource}
            fallbackReason={fallbackReason}
          />
        </div>

        {/* 中部 /api/health 状态与账号隔离功能入口（桌面端完整展示，移动端收纳进更多面板防拥挤） */}
        <div className="hidden lg:flex items-center gap-2">
          <button
            type="button"
            onClick={() => void refreshHealth()}
            title={healthError || '点击重新检测 GET /api/health'}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border transition ${
              isBackendHealthy
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-amber-50 text-amber-700 border-amber-200'
            }`}
          >
            {healthChecking ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : isBackendHealthy ? (
              <CheckCircle2 className="w-3.5 h-3.5" />
            ) : (
              <WifiOff className="w-3.5 h-3.5" />
            )}
            <span>{isBackendHealthy ? '后端 /api/health 正常' : '后端未连接'}</span>
          </button>

          <button
            type="button"
            onClick={() => setUsageOpen(true)}
            title="使用额度、超时与限流说明"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium border border-slate-200 text-slate-600 hover:bg-slate-100 transition"
          >
            <Info className="w-3.5 h-3.5" />
            <span className="hidden 2xl:inline">使用须知</span>
          </button>

          {user && (
            <button
              type="button"
              onClick={() => setPrefsOpen(true)}
              title="查看/编辑当前账号专属的旅行偏好"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold border border-slate-200 text-slate-700 hover:bg-slate-100 transition"
            >
              <Sparkles className="w-3.5 h-3.5 text-blue-600" />
              <span>我的偏好</span>
            </button>
          )}

          {user ? (
            <div className="flex items-center gap-1.5">
              <span
                className="text-xs font-medium text-slate-700 max-w-[140px] truncate"
                title={user.email}
              >
                {user.email}
              </span>
              <button
                type="button"
                onClick={handleLogout}
                className="px-2.5 py-1 rounded-full text-xs border border-slate-200 text-slate-600 hover:bg-slate-100"
              >
                退出
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-800 border border-amber-200">
                {guestTrialUsed ? '游客 1 次免费已用' : '游客免费 1 次'}
              </span>
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className="px-3 py-1 rounded-full text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700 shadow-sm"
              >
                登录 / 注册
              </button>
            </div>
          )}
        </div>

        {/* 右侧操作按钮区 */}
        <div className="flex items-center gap-1.5 shrink-0">
          {undoStack.length > 0 && (
            <button
              type="button"
              disabled={isGeneratingPlan}
              onClick={undoLastChange}
              className="inline-flex items-center gap-1 px-2 sm:px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200/80 disabled:opacity-50 transition"
              title="撤销上一次修改"
            >
              <Undo2 className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">撤销 ({undoStack.length})</span>
              <span className="sm:hidden text-[11px] font-bold">{undoStack.length}</span>
            </button>
          )}

          {tripPlan && (
            <>
              <button
                type="button"
                onClick={() => setShareOpen(true)}
                className="hidden lg:inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-700 hover:bg-slate-100 border border-slate-200 transition"
                title="生成只读分享链接"
              >
                <Share2 className="w-3.5 h-3.5" />
                <span className="hidden xl:inline">分享</span>
              </button>
              <button
                type="button"
                onClick={() => setExportOpen(true)}
                className="hidden lg:inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-700 hover:bg-slate-100 border border-slate-200 transition"
                title="导出行程：PDF / 长图 / 日历 .ics / Markdown"
              >
                <Download className="w-3.5 h-3.5" />
                <span className="hidden xl:inline">导出</span>
              </button>
              <button
                type="button"
                onClick={() => setChecklistOpen(true)}
                className="hidden lg:inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-700 hover:bg-slate-100 border border-slate-200 transition"
                title="行前清单"
              >
                <ClipboardCheck className="w-3.5 h-3.5" />
                <span className="hidden xl:inline">行前清单</span>
              </button>
            </>
          )}

          {user ? (
            <button
              type="button"
              onClick={() => setSavedDrawerOpen(true)}
              className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-700 hover:bg-slate-100 border border-slate-200 transition"
              title="查看、切换或管理当前账号保存的历史规划"
            >
              <History className="w-3.5 h-3.5 text-blue-600" />
              <span className="hidden md:inline">历史规划</span>
              <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-blue-50 text-blue-700">
                {savedPlans.length}
              </span>
            </button>
          ) : (
            !tripPlan ? (
              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className="lg:hidden inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200"
              >
                登录
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setToastNotice('登录或注册后即可永久保存当前路线并开启个人历史行程库');
                  setAuthModalOpen(true);
                }}
                className="hidden sm:inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 transition"
                title="登录后自动保存当前试用路线并开启历史行程库"
              >
                <Lock className="w-3.5 h-3.5 text-amber-600" />
                <span>登录保存此路线</span>
              </button>
            )
          )}

          <button
            type="button"
            onClick={handleOpenNewPlan}
            className="inline-flex items-center gap-1 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white shadow-sm transition"
          >
            <FilePlus2 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">
              {!user && guestTrialUsed ? '登录继续规划' : '新建规划'}
            </span>
            <span className="sm:hidden">{!user && guestTrialUsed ? '继续' : '新建'}</span>
          </button>

          {/* 移动端 / 平板竖屏「更多」聚合菜单按钮（找回分享、导出、历史、偏好与账号入口） */}
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            aria-label="更多功能菜单"
            className="lg:hidden relative inline-flex items-center justify-center w-8 h-8 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-100 active:bg-slate-200/70 transition"
          >
            <MoreHorizontal className="w-4 h-4" />
            {!isBackendHealthy && (
              <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-amber-500" />
            )}
          </button>
        </div>
      </header>

      {/* 云端兜底提示条：桌面端与移动端均固定显示在顶栏下方 */}
      {modelSource === 'cloud' && (
        <ModelFallbackNotice
          fallbackReason={fallbackReason}
          showReason
          className="bg-amber-50 border-b border-amber-200 px-3 sm:px-4 py-1.5 shrink-0 no-print"
        />
      )}

      {/* 移动端底部滑出「更多功能与账号」Action Sheet */}
      {mobileMenuOpen && (
        <div
          className="lg:hidden fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-sm flex items-end no-print"
          onClick={() => setMobileMenuOpen(false)}
        >
          <div
            className="w-full bg-white rounded-t-2xl shadow-2xl border-t border-slate-200 p-4 pb-safe space-y-3.5 max-h-[85dvh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-bold text-slate-900">功能与账号中心</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* 账号与后端连接状态条 */}
            <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3 flex items-center justify-between gap-2">
              {user ? (
                <div className="min-w-0">
                  <div className="text-xs font-bold text-slate-900 truncate">{user.email}</div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    已开启云端行程同步与独立工作区
                  </div>
                </div>
              ) : (
                <div className="min-w-0">
                  <div className="text-xs font-bold text-slate-900">
                    当前为未登录游客（{guestTrialUsed ? '1次免费已用' : '可免费体验1次'}）
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    登录后可永久保存路线并解锁 AI 微调
                  </div>
                </div>
              )}

              {user ? (
                <button
                  type="button"
                  onClick={handleLogout}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 shrink-0"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  退出
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    setAuthModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold shrink-0"
                >
                  <LogIn className="w-3.5 h-3.5" />
                  登录 / 注册
                </button>
              )}
            </div>

            {/* 高频工具宫格 */}
            <div className="grid grid-cols-2 gap-2.5 text-xs">
              {tripPlan && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setShareOpen(true);
                    }}
                    className="flex items-center gap-2.5 p-3 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-800 text-left"
                  >
                    <Share2 className="w-4 h-4 text-blue-600 shrink-0" />
                    <span>分享只读链接</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setExportOpen(true);
                    }}
                    className="flex items-center gap-2.5 p-3 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-800 text-left"
                  >
                    <Download className="w-4 h-4 text-blue-600 shrink-0" />
                    <span>导出长图 / PDF / 日历</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setChecklistOpen(true);
                    }}
                    className="flex items-center gap-2.5 p-3 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-800 text-left"
                  >
                    <ClipboardCheck className="w-4 h-4 text-blue-600 shrink-0" />
                    <span>行前准备清单</span>
                  </button>
                </>
              )}

              {user ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setSavedDrawerOpen(true);
                    }}
                    className="flex items-center gap-2.5 p-3 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-800 text-left"
                  >
                    <History className="w-4 h-4 text-blue-600 shrink-0" />
                    <span>历史规划 ({savedPlans.length})</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setPrefsOpen(true);
                    }}
                    className="flex items-center gap-2.5 p-3 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-800 text-left"
                  >
                    <Sparkles className="w-4 h-4 text-blue-600 shrink-0" />
                    <span>我的旅行偏好</span>
                  </button>
                </>
              ) : (
                tripPlan && (
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setAuthModalOpen(true);
                    }}
                    className="flex items-center gap-2.5 p-3 rounded-xl border border-amber-200 bg-amber-50 font-semibold text-amber-900 text-left"
                  >
                    <Lock className="w-4 h-4 text-amber-600 shrink-0" />
                    <span>登录永久保存此路线</span>
                  </button>
                )
              )}

              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setUsageOpen(true);
                }}
                className="flex items-center gap-2.5 p-3 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-800 text-left"
              >
                <Info className="w-4 h-4 text-slate-500 shrink-0" />
                <span>AI 额度与使用须知</span>
              </button>

              <button
                type="button"
                onClick={() => void refreshHealth()}
                className="flex items-center gap-2.5 p-3 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-800 text-left"
              >
                {healthChecking ? (
                  <RefreshCw className="w-4 h-4 text-blue-600 animate-spin shrink-0" />
                ) : isBackendHealthy ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                ) : (
                  <WifiOff className="w-4 h-4 text-amber-600 shrink-0" />
                )}
                <span>{isBackendHealthy ? '后端连接正常' : '重检后端连接'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {user && <PrefsPanel open={prefsOpen} onClose={() => setPrefsOpen(false)} />}
      <ShareModal open={shareOpen} plan={tripPlan} onClose={() => setShareOpen(false)} />
      <ExportModal open={exportOpen} plan={tripPlan} onClose={() => setExportOpen(false)} />
      <ChecklistModal
        open={checklistOpen}
        plan={tripPlan}
        onClose={() => setChecklistOpen(false)}
      />
      <UsagePolicyModal open={usageOpen} onClose={() => setUsageOpen(false)} />
    </>
  );
};
