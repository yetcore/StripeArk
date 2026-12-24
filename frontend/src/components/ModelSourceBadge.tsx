import React from 'react';
import { AlertTriangle, Cloud, Cpu } from 'lucide-react';
import type { ModelSource } from '@/types/protocol';
import { getModelSourceLabel, MODEL_FALLBACK_NOTICE } from '@/utils/modelSource';

interface ModelSourceBadgeProps {
  modelSource: ModelSource;
  fallbackReason?: string | null;
  className?: string;
}

/** 当前实际模型来源标签：本地模型 / 云端兜底（纯展示，不提供切换交互） */
export const ModelSourceBadge: React.FC<ModelSourceBadgeProps> = ({
  modelSource,
  fallbackReason,
  className = '',
}) => {
  const isCloud = modelSource === 'cloud';
  const Icon = isCloud ? Cloud : Cpu;
  const title = isCloud
    ? fallbackReason
      ? `${MODEL_FALLBACK_NOTICE}（原因：${fallbackReason}）`
      : MODEL_FALLBACK_NOTICE
    : '当前实际模型来源：本地模型';

  return (
    <span
      data-testid="model-source-badge"
      data-model-source={modelSource}
      title={title}
      aria-label={`当前模型来源：${getModelSourceLabel(modelSource)}`}
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border shrink-0 ${
        isCloud
          ? 'bg-amber-50 text-amber-800 border-amber-300'
          : 'bg-emerald-50 text-emerald-700 border-emerald-200'
      } ${className}`}
    >
      <Icon className="w-3 h-3 shrink-0" />
      <span>{getModelSourceLabel(modelSource)}</span>
    </span>
  );
};

interface ModelFallbackNoticeProps {
  fallbackReason?: string | null;
  className?: string;
  showReason?: boolean;
}

/** 云端兜底时的明确提示条：固定文案不可省略 */
export const ModelFallbackNotice: React.FC<ModelFallbackNoticeProps> = ({
  fallbackReason,
  className = '',
  showReason = false,
}) => (
  <div
    role="status"
    data-testid="model-fallback-notice"
    className={`flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-[11px] sm:text-xs text-amber-900 text-center ${className}`}
  >
    <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600" />
    <span>{MODEL_FALLBACK_NOTICE}</span>
    {showReason && fallbackReason && (
      <span className="text-amber-700">（原因：{fallbackReason}）</span>
    )}
  </div>
);
