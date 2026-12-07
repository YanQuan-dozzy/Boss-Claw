// 面试补强方向面板（P1-5 回流一）
//
// 职责边界：
//   · 只做「读已完成的面试报告 → 聚合成补强方向」的展示；
//   · 不写任何存储、不改简历、不调模型（零 Token）；
//   · 结论全部来自 `interviewFeedback.ts` 的纯函数，面板只负责取数与排版。
//
// 为什么按钮触发而不是进页面就自动跑：一次分析要逐份读最近 12 场报告（跨进程读文件），
// 只为看一眼简历就付这个 IO 不值得；用户点一下的成本远低于每次进页面白等。
import { useState } from 'react';
import { Button, Card, Empty, Space, Tag, Typography, message } from 'antd';
import { AimOutlined, ReloadOutlined } from '@ant-design/icons';
import { listMockSessions, readMockSession } from '@/lib/bossclaw/mockInterviewRepo';
import {
  buildInterviewFeedback,
  FEEDBACK_MAX_SESSIONS,
  type InterviewFeedback,
  type WeakDirection,
} from '@/lib/bossclaw/interviewFeedback';
import type { InsightReport } from '@/lib/bossclaw/mockInterviewInsights';
import { useRuntimeLogsStore } from '@/store/useRuntimeLogsStore';

const { Text } = Typography;

function DirectionRow({ dir }: { dir: WeakDirection }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <Tag color="red" style={{ margin: 0, flex: '0 0 auto' }}>{`${dir.sessions} 场`}</Tag>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>{dir.direction}</span>
        <div style={{ fontSize: 12, color: 'var(--fg-subtle)', textWrap: 'initial' }}>{dir.advice}</div>
        {dir.evidences.length > 0 && (
          <div style={{ fontSize: 12, color: 'var(--fg-subtle)', opacity: 0.8, marginTop: 2 }}>
            {`依据：${dir.evidences.join(' / ')}`}
          </div>
        )}
      </span>
    </div>
  );
}

export default function InterviewFeedbackPanel() {
  const addLog = useRuntimeLogsStore((s) => s.addLog);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState<InterviewFeedback | null>(null);

  const onAnalyze = async () => {
    setLoading(true);
    try {
      const listed = await listMockSessions();
      if (!listed.ok) {
        message.error(listed.error || '读取面试记录失败');
        return;
      }
      // 只取已结束的：未结束的会话没有报告，弱项无从谈起
      const list = (listed.sessions || [])
        .filter((e) => e.status === 'finished')
        .sort((a, b) => Number(b.finishedAt || 0) - Number(a.finishedAt || 0))
        .slice(0, FEEDBACK_MAX_SESSIONS);

      const reports: InsightReport[] = [];
      for (const e of list) {
        const r = await readMockSession(e.id);
        if (r.ok && r.session?.report) {
          reports.push({
            id: e.id,
            finishedAt: Number(r.session.finishedAt || r.session.updatedAt || 0),
            report: r.session.report,
          });
        }
      }
      const result = buildInterviewFeedback(reports);
      setFeedback(result);
      if (result.status === 'ok') {
        addLog('info', `面试补强方向：${result.sessionCount} 场报告，${result.weakTotal} 个重复漏答点`);
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '分析面试记录失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Card
      size="small"
      className="resume-card"
      title={<><AimOutlined style={{ color: 'var(--brand)', marginRight: 6 }} />面试补强方向</>}
      extra={<Text type="secondary" style={{ fontSize: 12 }}>读最近 {FEEDBACK_MAX_SESSIONS} 场报告 · 纯本地 · 不改简历</Text>}
    >
      <Space size={8} style={{ marginBottom: 8 }} wrap>
        <Button
          size="small"
          type="primary"
          loading={loading}
          icon={feedback ? <ReloadOutlined /> : <AimOutlined />}
          onClick={onAnalyze}
        >
          {feedback ? '重新分析' : '分析面试记录'}
        </Button>
        <Text type="secondary" style={{ fontSize: 12 }}>
          把跨场次重复出现的漏答点，翻成「简历该补哪一类事实」；只给方向，不替你写句子。
        </Text>
      </Space>

      {!feedback ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<Text type="secondary" style={{ fontSize: 12 }}>点击「分析面试记录」查看结论（不会读取未结束的面试）。</Text>}
        />
      ) : feedback.status !== 'ok' ? (
        <Text type="secondary" style={{ fontSize: 12 }}>{feedback.summary}</Text>
      ) : (
        <div>
          <Text style={{ fontSize: 13 }}>{feedback.summary}</Text>

          {feedback.resumeDirs.length > 0 && (
            <Space direction="vertical" size={8} style={{ width: '100%', marginTop: 10 }}>
              {feedback.resumeDirs.map((d) => <DirectionRow key={d.key} dir={d} />)}
            </Space>
          )}

          {feedback.interviewDirs.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                面试表达（改简历无效，去模拟面试里练）：
              </Text>
              <Space direction="vertical" size={6} style={{ width: '100%', marginTop: 6 }}>
                {feedback.interviewDirs.map((d) => (
                  <div key={d.key} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                    <Tag style={{ margin: 0, flex: '0 0 auto' }}>{`${d.sessions} 场`}</Tag>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ fontSize: 13 }}>{d.direction}</span>
                      <div style={{ fontSize: 12, color: 'var(--fg-subtle)', textWrap: 'initial' }}>{d.advice}</div>
                    </span>
                  </div>
                ))}
              </Space>
            </div>
          )}

          {feedback.unsortedDirs.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <Text type="secondary" style={{ fontSize: 12 }}>其他弱项（映射不到简历条目，按原文自行判断）：</Text>
              <Space direction="vertical" size={4} style={{ width: '100%', marginTop: 6 }}>
                {feedback.unsortedDirs.map((d) => (
                  <div key={d.key} style={{ fontSize: 12, color: 'var(--fg-subtle)', textWrap: 'initial' }}>
                    {`· ${d.evidences[0] || d.direction}（${d.sessions} 场）`}
                  </div>
                ))}
              </Space>
            </div>
          )}

          <p style={{ fontSize: 12, color: 'var(--fg-subtle)', margin: '10px 0 0', textWrap: 'initial' }}>
            {feedback.notes[1]}
          </p>
        </div>
      )}
    </Card>
  );
}
