// 重启鬼卡片收口 —— 纯函数，唯一权威
//
// 背景：采集循环（runCamoufoxCollect/runVisualCollect）与投递引擎都活在渲染层：应用退出
// （崩溃/误关/托盘退出/控制桥 reloadRenderer）那一刻循环直接消亡，settleCollectRuns 永远没
// 机会执行，「running/queued」卡片就永久挂在「采集中」（用户亲证：重启后「隐身采集中 3/24」
// 卡死，updatedAt 停在重启前 23 分钟）。
//
// 判据：卡片 updatedAt 早于本渲染层会话起点 → 必属上一会话遗留。活跃卡每次更新都会刷新
// updatedAt（markCollectRun/updateTaskRun 均盖时间戳），恒晚于会话起点，不会被误杀——
// 曾有无条件收口的写法，会误杀本会话正在跑的卡，已弃。
import type { TaskRun } from './types';

export interface GhostRunPatch {
  id: string;
  status: 'skipped';
  stage: 'skipped';
  stageLabel: string;
  updatedAt: number;
}

/** 找出属上一会话遗留的 running/queued 卡片，产出收口补丁（不直接改 store，由调用方落盘）。 */
export function collectGhostRunPatches(
  taskRuns: TaskRun[] | null | undefined,
  sessionStart: number,
  now = Date.now(),
): GhostRunPatch[] {
  const runs = Array.isArray(taskRuns) ? taskRuns : [];
  return runs
    .filter(
      (r) =>
        (r.status === 'running' || r.status === 'queued') &&
        Number(r.updatedAt || 0) < sessionStart,
    )
    .map((r) => ({
      id: r.id,
      status: 'skipped' as const,
      stage: 'skipped' as const,
      stageLabel: '应用重启中断，点「继续」可重新采集',
      updatedAt: now,
    }));
}
