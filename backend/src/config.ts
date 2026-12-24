import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '..');

function loadDotEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf-8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

// 优先加载 backend/.env.local，其次加载 backend/.env
loadDotEnvFile(path.join(BACKEND_ROOT, '.env.local'));
loadDotEnvFile(path.join(BACKEND_ROOT, '.env'));

const PLACEHOLDERS = new Set([
  '',
  'your_amap_web_service_key_here',
  'your_llm_api_key_here',
  'your-api-key-here',
]);

export interface AppConfig {
  host: string;
  port: number;
  amapKey: string;
  amapSigSecret: string;
  llmApiKey: string;
  llmBaseUrl: string;
  llmModel: string;
  /** 本地主模型失效时使用的云端 OpenAI 兼容兜底接口 */
  llmFallbackApiKey: string;
  llmFallbackBaseUrl: string;
  llmFallbackModel: string;
  sqliteCachePath: string;
  jwtSecret: string;
  /** 单次大模型调用超时（毫秒） */
  llmTimeoutMs: number;
  /** 大模型调用失败后的最大重试次数（不含首次） */
  llmMaxRetries: number;
  /** 退避基数（毫秒），第 n 次重试等待 base * 2^(n-1) */
  llmRetryBaseDelayMs: number;
  /** 登录/注册接口每 IP 每分钟上限 */
  authRateLimitPerMin: number;
  /** 地图接口每 IP 每分钟上限 */
  mapRateLimitPerMin: number;
  /** 未登录游客每 IP 免费体验生成行程次数上限（默认 1 次） */
  guestPlanLimit: number;
  /** 已登录用户每账号每 24 小时 AI 生成行程次数上限 */
  llmPlanDailyLimit: number;
  /** 已登录用户每账号每 24 小时 AI 对话改行程次数上限 */
  llmChatDailyLimit: number;
  /** 同时执行的大模型请求上限 */
  llmMaxConcurrency: number;
  /** 是否采信 X-Forwarded-For（部署在可信反向代理后时开启） */
  trustProxy: boolean;
  /** QQ 邮箱 SMTP 配置（真实发信；凭据只通过环境变量读取，禁止硬编码/打印） */
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpPass: string;
  smtpFrom: string;
  /** 邮箱验证码策略 */
  emailCodeTtlMinutes: number;
  emailCodeResendCooldownSeconds: number;
  emailCodeMaxAttempts: number;
  emailCodeHourlyLimit: number;
  emailCodeDailyLimit: number;
  emailCodeIpRateLimitPerMin: number;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  return fallback;
}

export function getConfig(): AppConfig {
  const rawPort = Number(process.env.PORT || 8000);
  const cacheRel = (process.env.SQLITE_CACHE_PATH || './data/amap_cache.sqlite').trim();
  const smtpUser = (process.env.SMTP_USER || '').trim();
  const smtpFrom = (process.env.SMTP_FROM || '').trim() || smtpUser;
  return {
    host: (process.env.HOST || '0.0.0.0').trim(),
    port: Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 8000,
    amapKey: (process.env.AMAP_WEB_SERVICE_KEY || '').trim(),
    amapSigSecret: (process.env.AMAP_SIG_SECRET || '').trim(),
    llmApiKey: (process.env.LLM_API_KEY || '').trim(),
    llmBaseUrl: (process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1')
      .trim()
      .replace(/\/$/, ''),
    llmModel: (process.env.LLM_MODEL || 'deepseek-chat').trim(),
    llmFallbackApiKey: (process.env.LLM_FALLBACK_API_KEY || '').trim(),
    llmFallbackBaseUrl: (process.env.LLM_FALLBACK_BASE_URL || '').trim().replace(/\/$/, ''),
    llmFallbackModel: (process.env.LLM_FALLBACK_MODEL || '').trim(),
    sqliteCachePath: path.isAbsolute(cacheRel)
      ? cacheRel
      : path.resolve(BACKEND_ROOT, cacheRel),
    jwtSecret: (process.env.JWT_SECRET || '').trim(),
    llmTimeoutMs: envInt('LLM_TIMEOUT_MS', 360_000, 100, 900_000),
    llmMaxRetries: envInt('LLM_MAX_RETRIES', 1, 0, 5),
    llmRetryBaseDelayMs: envInt('LLM_RETRY_BASE_DELAY_MS', 800, 0, 30_000),
    authRateLimitPerMin: envInt('AUTH_RATE_LIMIT_PER_MIN', 20, 1, 10_000),
    mapRateLimitPerMin: envInt('MAP_RATE_LIMIT_PER_MIN', 180, 1, 100_000),
    guestPlanLimit: envInt('GUEST_PLAN_LIMIT', 1, 0, 100),
    llmPlanDailyLimit: envInt('LLM_DAILY_PLAN_LIMIT', 20, 1, 10_000),
    llmChatDailyLimit: envInt('LLM_DAILY_CHAT_LIMIT', 100, 1, 100_000),
    llmMaxConcurrency: envInt('LLM_MAX_CONCURRENCY', 4, 1, 1000),
    trustProxy: ['1', 'true', 'yes'].includes((process.env.TRUST_PROXY || '').trim().toLowerCase()),
    smtpHost: (process.env.SMTP_HOST || 'smtp.qq.com').trim() || 'smtp.qq.com',
    smtpPort: envInt('SMTP_PORT', 465, 1, 65535),
    smtpSecure: envBool('SMTP_SECURE', true),
    smtpUser,
    // 不 trim 授权码，避免复制粘贴带入空格被误判；空串视为未配置
    smtpPass: (process.env.SMTP_PASS || '').trim(),
    smtpFrom,
    emailCodeTtlMinutes: envInt('EMAIL_CODE_TTL_MINUTES', 10, 1, 1440),
    emailCodeResendCooldownSeconds: envInt('EMAIL_CODE_RESEND_COOLDOWN_SECONDS', 60, 0, 86_400),
    emailCodeMaxAttempts: envInt('EMAIL_CODE_MAX_ATTEMPTS', 5, 1, 20),
    emailCodeHourlyLimit: envInt('EMAIL_CODE_HOURLY_LIMIT', 5, 1, 10_000),
    emailCodeDailyLimit: envInt('EMAIL_CODE_DAILY_LIMIT', 10, 1, 10_000),
    emailCodeIpRateLimitPerMin: envInt('EMAIL_CODE_IP_RATE_LIMIT_PER_MIN', 10, 1, 10_000),
  };
}

export function isAmapReady(cfg = getConfig()): boolean {
  return Boolean(cfg.amapKey && !PLACEHOLDERS.has(cfg.amapKey));
}

export function isLlmReady(cfg = getConfig()): boolean {
  return Boolean(cfg.llmApiKey && !PLACEHOLDERS.has(cfg.llmApiKey));
}

export function isLlmFallbackReady(cfg = getConfig()): boolean {
  return Boolean(
    cfg.llmFallbackApiKey &&
      !PLACEHOLDERS.has(cfg.llmFallbackApiKey) &&
      cfg.llmFallbackBaseUrl &&
      cfg.llmFallbackModel
  );
}

export function isSmtpReady(cfg = getConfig()): boolean {
  return Boolean(
    cfg.smtpHost &&
      cfg.smtpPort > 0 &&
      cfg.smtpUser &&
      cfg.smtpPass &&
      cfg.smtpFrom &&
      !PLACEHOLDERS.has(cfg.smtpUser) &&
      !PLACEHOLDERS.has(cfg.smtpPass)
  );
}
