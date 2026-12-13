// 排障包（诊断包）生成：把排障需要的事实打成一个 JSON 文件，**默认不含简历与密钥**。
//
// 背景：issue 里维护者每次都要问「版本 / 系统 / 完整报错 / 什么设置」，用户只能截图。
// 这里把答案一次收齐，并且在生成阶段就做白名单 + 脱敏，而不是「先全导出再靠用户删」：
//   · 配置只取白名单字段（平台、上限、引擎、执行模式、过滤开关），**不导出 Key / Base URL / 简历 / 画像**；
//   · 日志按行脱敏（sk- 开头的 Key、Bearer、长 token、邮箱），并截断到最近 500 条；
//   · 失败任务只留最近 20 条摘要（岗位标题/公司/错误/阶段耗时），不含招呼语正文与页面 HTML。
//
// 回归：scripts/diag-pack-regression.mjs（断言旧版 API Key / Base URL / 简历正文不会出现在包里）

import type { AppConfig, PendingItem } from './types';
import { diagnosticsSummary } from './diagnostics';

export interface DiagLogLine {
  level: string;
  at?: number;
  message: string;
}

export interface DiagPackInput {
  appVersion?: string;
  engine?: string;
  electron?: string;
  platform?: string;
  osRelease?: string;
  config: Partial<AppConfig> | null | undefined;
  logs: DiagLogLine[];
  pending: PendingItem[];
  /** 导出时刻（默认 now，测试可注入） */
  now?: number;
}

export interface DiagPack {
  json: string;
  /** 包里实际包含的字段清单（导出前给用户看，避免「不知不觉传了隐私」） */
  manifest: string[];
  /** 统计摘要（UI 提示用） */
  summary: { logs: number; failed: number; droppedFields: string[] };
}

/** 允许导出的配置字段（白名单）。**加字段前先想清楚它会不会泄露隐私或密钥。** */
const CONFIG_WHITELIST = [
  'engineMode',
  'executionMode',
  'maxDailySent',
  'minScore',
  'collectSpeedMs',
  'collectPageTimeoutMs',
  'collectWithoutKeyword',
  'chatWatch',
] as const;

const SECRET_PATTERNS: [RegExp, string][] = [
  // OpenAI / DeepSeek / 通义 等常见前缀
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***'],
  [/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, 'Bearer ***'],
  // JWT / 长 base64 token
  [/\beyJ[A-Za-z0-9._-]{20,}\b/g, '***JWT***'],
  // 邮箱（日志里偶见 HR 邮箱）
  [/[\w.+-]+@[\w-]+\.[\w.]{2,}/g, '***@***'],
  // 手机号
  [/\b1[3-9]\d{9}\b/g, '1**********'],
];

const MAX_LOGS = 500;
const MAX_FAILED = 20;
const MAX_LINE = 500;

/** 单行脱敏 + 截断：只处理密钥/联系方式，不改语义。 */
export function redactLine(input: unknown): string {
  let s = String(input ?? '');
  for (const [re, to] of SECRET_PATTERNS) s = s.replace(re, to);
  if (s.length > MAX_LINE) s = `${s.slice(0, MAX_LINE)}…（已截断）`;
  return s;
}

/** 配置摘要：白名单取值 + 平台额度；**不返回 Key / Base URL / 简历**。 */
export function summarizeConfig(config: Partial<AppConfig> | null | undefined): Record<string, unknown> {
  const cfg = (config || {}) as Record<string, any>;
  const out: Record<string, unknown> = {};
  for (const key of CONFIG_WHITELIST) {
    if (cfg[key] === undefined || cfg[key] === null) continue;
    if (key === 'chatWatch' && typeof cfg[key] === 'object') {
      // 跟聊配置只留开关，不留自定义话术
      const cw = cfg[key] as Record<string, any>;
      out.chatWatch = { enabled: Boolean(cw.enabled), replyUnmatched: Boolean(cw.replyUnmatched) };
      continue;
    }
    out[key] = cfg[key];
  }
  const platforms: Record<string, unknown> = {};
  for (const [id, p] of Object.entries((cfg.platforms || {}) as Record<string, any>)) {
    platforms[id] = { enabled: Boolean(p?.enabled), dailyTarget: Number(p?.dailyTarget) || 0 };
  }
  if (Object.keys(platforms).length) out.platforms = platforms;
  return out;
}

/** 失败任务摘要：只留排障需要的字段。 */
function failedTaskDigest(p: PendingItem): Record<string, unknown> {
  return {
    platform: p.job?.platform || 'boss',
    title: redactLine(p.job?.title || ''),
    company: redactLine(p.job?.company || ''),
    status: p.status,
    needsReview: Boolean(p.needsReview),
    reviewReason: p.reviewReason || null,
    retryCount: Number(p.retryCount) || 0,
    error: redactLine(p.error || ''),
    stages: diagnosticsSummary(p.diagnostics) || null,
  };
}

export function buildDiagPack(input: DiagPackInput): DiagPack {
  const now = Number(input.now) || Date.now();
  const logs = (Array.isArray(input.logs) ? input.logs : []).slice(-MAX_LOGS).map((l) => ({
    at: Number(l.at) || 0,
    level: String(l.level || 'info'),
    message: redactLine(l.message),
  }));
  const pending = Array.isArray(input.pending) ? input.pending : [];
  const failed = pending
    .filter((p) => p.status === 'failed' || p.needsReview)
    .slice(-MAX_FAILED)
    .map(failedTaskDigest);
  const counts = {
    total: pending.length,
    pending: pending.filter((p) => p.status === 'pending').length,
    queued: pending.filter((p) => p.status === 'approved_queue').length,
    sent: pending.filter((p) => p.status === 'sent').length,
    failed: pending.filter((p) => p.status === 'failed').length,
  };

  const manifest = [
    '版本 / 引擎 / 系统（不含用户名与完整路径）',
    `最近 ${logs.length} 条日志（已脱敏：Key / Token / 邮箱 / 手机号）`,
    `最近 ${failed.length} 条失败或待核实任务（不含招呼语正文与页面 HTML）`,
    '配置摘要（白名单：平台开关与额度、引擎与执行模式、分数与采集节奏，**不含 API Key / Base URL**）',
    '队列计数（总数 / 待确认 / 队列中 / 已投递 / 失败）',
  ];

  const pack = {
    kind: 'bossclaw-diagnostics',
    version: 1,
    generatedAt: new Date(now).toISOString(),
    app: {
      version: String(input.appVersion || ''),
      engine: String(input.engine || ''),
      electron: String(input.electron || ''),
      platform: String(input.platform || ''),
      os: String(input.osRelease || ''),
    },
    counts,
    config: summarizeConfig(input.config),
    logs,
    failedTasks: failed,
    note: '本文件由 BossClaw 生成，用于排障；已排除简历正文、API Key 与模型 Base URL。分享前请自行确认日志里没有你不想公开的内容。',
  };

  return {
    json: JSON.stringify(pack, null, 2),
    manifest,
    summary: { logs: logs.length, failed: failed.length, droppedFields: ['resumeText', 'profile', 'apiKey', 'baseUrl', 'deliveryGreeting'] },
  };
}
