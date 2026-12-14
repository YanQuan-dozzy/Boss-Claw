// This entry is bundled for Node only. It must never be served as a static asset.
import { parentPort, workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { modelAction } from './model.mjs';
import { electronApi } from '../src/lib/electronApi';
import { DEFAULT_CONFIG } from '../src/lib/bossclaw/defaults';
import { buildProfile, profileToDraft } from '../src/lib/bossclaw/profile';
import { analyzeJob, resolveQueueMinScore } from '../src/lib/bossclaw/matching';
import { isJdKeywordExcluded } from '../src/lib/bossclaw/jdKeywordFilter';
import { checkJobNature } from '../src/lib/bossclaw/jobNatureFilter';
import { meetsHrActivityFilter } from '../src/lib/bossclaw/hrActivity';
import { makePendingItem, jobUrlKey, sameJobSoft } from '../src/store/useDataStore';

// Use the same prompt builders and validators as the desktop client. The isolated
// worker has no DOM or Electron and accepts only the fixed server gateway.
electronApi.llmProxy = async (_url, payload) => {
  const result = await modelAction(payload);
  return { ok: !result.error, status: result.error?.status || 200, text: JSON.stringify(result) };
};
const { data, settings, job, kind, retryId } = workerData;
const model = { ...DEFAULT_CONFIG.model, provider: 'custom', baseUrl: 'https://web.bossclaw.invalid/v1',
  apiKey: process.env.BOSSCLAW_LLM_API_KEY ? 'server' : '', model: process.env.BOSSCLAW_LLM_MODEL || '',
  contextWindow: Number(process.env.BOSSCLAW_LLM_CONTEXT) || 128000 };
const config = { ...DEFAULT_CONFIG, ...settings, model, executionMode: 'review', hrAutoReply: false };
async function analyze() {
  if (kind === 'profile') {
    const profile = await buildProfile(data.resumeText, model);
    if (profile.generation?.mode === 'local-fallback' && data.profile) return { error: 'preserved' };
    return { patch: { profile, profileDraft: profileToDraft(profile) } };
  }
  if (kind !== 'match' || !data.profile) return { error: 'invalid' };
  const previous = retryId ? data.pending?.find(p => p.id === retryId) : null;
  if (retryId && (previous?.status !== 'skipped' || previous.riskBlocked || previous.closedDetectedAt)) return {error:'invalid'};
  const pending = (data.pending || []).filter(p => p !== previous);
  if (pending.some(item => jobUrlKey(item.job) === jobUrlKey(job) ||
    (job.jobId && job.jobId === item.job?.jobId) || sameJobSoft(item.job, job))) return { error: 'duplicate' };
  const id = previous?.id || 'web_' + randomUUID();
  function save(item) {
    if (previous) {
      item = { ...previous, webReview:false, error:'', analysis:undefined, ...item,
        createdAt:previous.createdAt, runId:previous.runId, retryCount:(previous.retryCount || 0) + 1 };
    }
    return { patch:{ pending:[item, ...pending] } };
  }
  const filtered = (reason, analysis) => {
    const item = { id, runId:id, job, status:'skipped', deliveryGreeting:'', createdAt:Date.now(),
      retryCount:0, error:reason, ...(analysis ? { analysis:{...analysis, greeting:''} } : {}) };
    return save(item);
  };
  const jd = isJdKeywordExcluded(job, config);
  if (jd.excluded) return filtered(jd.reason);
  const nature = checkJobNature(job, config);
  if (nature.excluded) return filtered(nature.reason);
  if (!meetsHrActivityFilter(job.hrActive, config.hrActivityFilter)) return filtered('HR 活跃度未达到设置要求');
  // The shared matcher checks company/recruiter, location, salary, interview
  // mode and expiry before contacting the model. Do not duplicate those rules.
  const analysis = await analyzeJob(job, data.profile, data.resumeText, config, model, data.greetingPrompt,
    { requireValidScore: true });
  if (analysis.hardBlocks?.length) return filtered(analysis.hardBlocks.join('；'), analysis);
  // If a configured gateway fails, local scoring must never masquerade as a pass.
  const unverified = Boolean(model.apiKey) && (analysis.scoreSource !== 'ai' || !Number.isFinite(analysis.score));
  const min = resolveQueueMinScore(config);
  if (!unverified && (analysis.decision === 'reject' || analysis.score < min)) {
    return filtered(analysis.decision === 'reject' ? '不推荐：' + (analysis.reason || '不匹配') :
      '评分 ' + analysis.score + ' 未达入队门槛 ' + min, analysis);
  }
  const item = makePendingItem(job, analysis, analysis.greeting, id);
  if (unverified) {
    item.status = 'skipped';
    item.webReview = true;
    item.error = '待复核：AI 未返回有效评分，仅有本地估分。请稍后重新分析。';
    item.deliveryGreeting = '';
    item.analysis = {...analysis, greeting:''};
  }
  return save(item);
}
analyze().then(result => parentPort.postMessage(result), () => parentPort.postMessage({ error: 'analysis' }));
