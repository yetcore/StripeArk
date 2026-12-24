import type { ModelSource, ModelSourceMeta } from '@/types/protocol';

export const MODEL_SOURCE_LABEL: Record<ModelSource, string> = {
  local: '本地模型',
  cloud: '云端兜底',
};

/** 兜底时必须明确展示给用户的提示文案 */
export const MODEL_FALLBACK_NOTICE = '本地模型输出异常，已自动切换云端继续生成';

export interface ResolvedModelSourceMeta {
  modelSource: ModelSource;
  fallbackReason: string | null;
}

export function isModelSource(value: unknown): value is ModelSource {
  return value === 'local' || value === 'cloud';
}

function normalizeReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** 字段缺省或值非法时一律回退为本地模型，保证旧后端页面无报错 */
export function resolveModelSourceMeta(
  meta?: ModelSourceMeta | null
): ResolvedModelSourceMeta {
  const modelSource: ModelSource = meta?.model_source === 'cloud' ? 'cloud' : 'local';
  return {
    modelSource,
    fallbackReason:
      modelSource === 'cloud' ? normalizeReason(meta?.fallback_reason) : null,
  };
}

export function getModelSourceLabel(source: ModelSource): string {
  return MODEL_SOURCE_LABEL[isModelSource(source) ? source : 'local'];
}

/** 从任意 SSE 事件对象中提取可识别的 model_source / fallback_reason 字段；无字段返回 null */
export function extractModelSourceMeta(value: unknown): ModelSourceMeta | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const hasSource = Object.prototype.hasOwnProperty.call(rec, 'model_source');
  const hasReason = Object.prototype.hasOwnProperty.call(rec, 'fallback_reason');
  if (!hasSource && !hasReason) return null;

  const meta: ModelSourceMeta = {};
  if (hasSource && isModelSource(rec.model_source)) {
    meta.model_source = rec.model_source;
  }
  if (hasReason) {
    if (typeof rec.fallback_reason === 'string') {
      meta.fallback_reason = rec.fallback_reason.trim() || null;
    } else if (rec.fallback_reason === null) {
      meta.fallback_reason = null;
    }
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

/** 合并多段来源字段，后者覆盖前者（用于 done 事件 data 与顶层字段） */
export function mergeModelSourceMeta(
  ...metas: Array<ModelSourceMeta | null | undefined>
): ModelSourceMeta | null {
  const merged: ModelSourceMeta = {};
  let hasAny = false;
  for (const meta of metas) {
    if (!meta) continue;
    if (meta.model_source !== undefined) {
      merged.model_source = meta.model_source;
      hasAny = true;
    }
    if (meta.fallback_reason !== undefined) {
      merged.fallback_reason = meta.fallback_reason;
      hasAny = true;
    }
  }
  return hasAny ? merged : null;
}
