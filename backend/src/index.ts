import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import { closeCacheDb } from './cache/sqliteCache.ts';
import { closeUserDb } from './services/userStore.ts';
import { getConfig, isAmapReady, isLlmFallbackReady, isLlmReady } from './config.ts';
import { dispatchApiRequest } from './routes/apiRoutes.ts';
import { applyCorsHeaders, sendApiError, setRequestId } from './utils/httpServer.ts';

const cfg = getConfig();

const server = http.createServer(async (req, res) => {
  // 每个请求分配关联 ID（响应头 X-Request-Id，错误日志同 ID）
  setRequestId(res, crypto.randomUUID());

  // 边界 #16：处理浏览器 CORS 预检请求
  if ((req.method || '').toUpperCase() === 'OPTIONS') {
    applyCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    await dispatchApiRequest(req, res);
  } catch (err) {
    sendApiError(res, err);
  }
});

function getLanIpv4List(): string[] {
  const ips: string[] = [];
  const nets = os.networkInterfaces();
  for (const [name, list] of Object.entries(nets)) {
    if (!list || name.startsWith('utun')) continue;
    for (const info of list) {
      if (info.family === 'IPv4' && !info.internal) {
        ips.push(info.address);
      }
    }
  }
  return ips;
}

server.listen(cfg.port, cfg.host, () => {
  const lanHint =
    cfg.host === '0.0.0.0' || cfg.host === '::'
      ? getLanIpv4List()
          .map((ip) => `http://${ip}:${cfg.port}`)
          .join(', ')
      : '';
  console.log(
    `[trip-planner-backend] 已启动 -> 本机 http://localhost:${cfg.port}${
      lanHint ? ` | 局域网 ${lanHint}` : ''
    } (AMAP_WEB_SERVICE_KEY: ${
      isAmapReady(cfg) ? '已就绪' : '待配置'
    }, LLM_API_KEY: ${isLlmReady(cfg) ? `已就绪 [${cfg.llmModel}]` : '待配置'}, 云端兜底: ${
      isLlmFallbackReady(cfg)
        ? `${cfg.llmFallbackBaseUrl === cfg.llmBaseUrl && cfg.llmFallbackModel === cfg.llmModel ? '⚠️ 与主模型完全相同（兜底无效，建议换模型）' : `已就绪 [${cfg.llmFallbackModel}]`}`
        : '待配置'
    })`
  );
});

// 边界 #18：进程退出优雅回收端口与 SQLite WAL 连接
function gracefulShutdown(sig: string) {
  console.log(`\n[trip-planner-backend] 收到 ${sig}，正在优雅关闭服务与 SQLite 缓存...`);
  server.close(() => {
    closeCacheDb();
    closeUserDb();
    process.exit(0);
  });
  setTimeout(() => {
    closeCacheDb();
    closeUserDb();
    process.exit(0);
  }, 3000).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
