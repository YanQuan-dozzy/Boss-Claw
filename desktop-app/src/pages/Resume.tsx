/**
 * 【主模块：简历中心】导航 key = 'resume'
 * 子模块：
 * - 解析提示（resume-warn-alert：导入/解析告警，可关闭）
 * - 顶部双栏（等高对齐）：简历原文（resume-card：导入/拖拽/粘贴、保存原文、脱敏转图片）｜职业画像（可编辑草稿，AI 生成、失败回退本地规则）
 * - 底部整宽区块：AI 打招呼语提示词（工作台定制：提示词正文 + 打招呼语预览）
 */
import { useRef, useState, useEffect } from 'react';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Input,
  Modal,
  Row,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import {
  UploadOutlined,
  ThunderboltOutlined,
  SaveOutlined,
  FileTextOutlined,
  CopyOutlined,
  InboxOutlined,
  CommentOutlined,
  PictureOutlined,
  DownloadOutlined,
  UserOutlined,
  CloseOutlined,
  PlusOutlined,
  InfoCircleOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';
import { useDataStore } from '@/store/useDataStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { isReadableResumeText } from '@/lib/bossclaw/pdfExtractor';
import { parseResumeFile, resumeFileKind } from '@/lib/bossclaw/resumeParser';
import { buildProfile, profileFromDraft, profileToDraft, profileHasCore } from '@/lib/bossclaw/profile';
import { mergeTargetLocations, normalizeTargetLocations, sameTargetLocations } from '@/lib/bossclaw/targetLocations';
import { getTargetLocations, writeTargetLocations } from '@/lib/bossclaw/targetLocationSync';
import { analyzeJob, fallbackApplicantGreeting } from '@/lib/bossclaw/matching';
import { DEFAULT_ANALYZE_GREETING_INSTRUCTIONS } from '@/lib/bossclaw/prompts';
import { normalizeStringList } from '@/lib/bossclaw/helpers';
import { desensitizeResumeText } from '@/lib/bossclaw/resumeDesensitize';
import { drawResumeImage } from '@/lib/bossclaw/resumeToImage';
import { polishResumeWithAI } from '@/lib/bossclaw/resumeAI';
// 简历独立体检：纯本地规则，零 Token；关键词层复用 resumeMatch 的同一套口径
import { runResumeCheckup, type ResumeCheckup, type IssueLevel } from '@/lib/bossclaw/resumeCheckup';
// 个人故事库：STAR 素材沉淀，来源必须逐字可追溯
import StoryBankPanel from '@/components/StoryBankPanel';
// 面试补强方向（回流一）：把跨场次重复出现的漏答点翻成「简历该补哪一类事实」
import InterviewFeedbackPanel from '@/components/InterviewFeedbackPanel';
import { bridgeParseResume } from '@/lib/bridgeClient';
import type { JobMeta, ProfileDraft } from '@/lib/bossclaw/types';
import { EmptyState } from '@/components/feedback';
import { STATUS_COLORS } from '@/theme';

const { TextArea } = Input;
const { Text } = Typography;

/** 体检问题等级 → 颜色（语义色统一取自 theme.ts，禁止在页面里写字面色值） */
const ISSUE_LEVEL_COLOR: Record<IssueLevel, string> = {
  high: STATUS_COLORS.dangerStrong,
  medium: STATUS_COLORS.warningStrong,
  low: 'var(--fg-subtle)',
};

// ===== 职业画像多选字段：下拉面板对齐「投递方向」的候选词面板 =====
// 口径（与 Directions.tsx 的 .direction-suggest 面板一致）：
//   · 无 antd 多选的青绿选中底 / 无 ✓（menuItemSelectedIcon=null）；
//   · 每行 = 左文案 + 右侧小方按钮：已加入 = ×（点击移除）/ 未加入 = ＋（点击新增）；
//   · 点整行即切换该关键词，与投递方向「点行=切换」一致。
const KW_SELECT_CLASS_NAMES = { popup: { root: 'profile-kw-dropdown' } };
const KW_NOT_FOUND = <div className="direction-suggest__empty">没有匹配的候选词，直接输入后回车即可新增</div>;

const kwOptionRender = (values: string[]) => (opt: any) => {
  const value = String(opt?.value ?? '');
  const label = String(opt?.label ?? value);
  const added = values.includes(value);
  return (
    <>
      <span className={`profile-kw-opt__label${added ? ' is-added' : ''}`}>{label}</span>
      <span
        className={`direction-option__act ${added ? 'direction-option__remove' : 'direction-option__add'}`}
        title={added ? '点击删除该关键词' : '点击添加该关键词'}
      >
        {added ? <CloseOutlined /> : <PlusOutlined />}
      </span>
    </>
  );
};

// 打招呼语预览的测试岗位 JD（可修改，预填一份真实岗位描述便于直接体验工作台提示词的效果）
const TEST_JOB_DESC = `职位描述
岗位职责
参与CSGHub平台模块全栈开发(Golang+Vue.js)
协助后端API、前端页面、配套工具功能开发调试协助进行容器环境下程序部署、问题排查(Docker/K8s)配合研发、产品团队完成需求开发、自测
编写基础开发文档，参与代码优化
任职要求
·本科及以上学历，计算机、软件工程等相关专业，27届应届生优先
了解Golang基础语法，能够独立编写简单接口
掌握Vue基础，能够实现常规前端页面开发知道Docker基础概念，接触过容器更佳
了解基础HTTP、RESTful接口相关知识
有课程项目、个人Demo、小型开发项目优先
主动好学，沟通良好，能长期稳定实习，表现优异可转正
加分项:
接触过大模型、AI应用开发
了解K8s、CI/CD、消息队列基础概念有开源项目、云原生相关实践经验`;

// DOCX / PDF 本地解析失败时的桥接兜底（mammoth / pdftotext / OCR）
const bridgeFallback = async (file: File, name: string) => {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
  const r = await bridgeParseResume(dataUrl, name);
  if (!r.ok || !r.text) throw new Error(r.error || '桥接解析失败');
  return { text: r.text, method: r.method || 'bridge' };
};

export default function Resume() {
  const resumeText = useDataStore((s) => s.resumeText);
  const resumeFileName = useDataStore((s) => s.resumeFileName);
  const profile = useDataStore((s) => s.profile);
  const profileDraft = useDataStore((s) => s.profileDraft);
  const setResumeText = useDataStore((s) => s.setResumeText);
  const setProfile = useDataStore((s) => s.setProfile);
  const setProfileDraft = useDataStore((s) => s.setProfileDraft);
  const storeGreetingPrompt = useDataStore((s) => s.greetingPrompt);
  const setGreetingPromptStore = useDataStore((s) => s.setGreetingPrompt);
  const config = useSettingsStore((s) => s.config);
  const [busy, setBusy] = useState(false);
  const [busyMsg, setBusyMsg] = useState('');
  const [text, setText] = useState(resumeText);
  const [draft, setDraft] = useState<ProfileDraft | null>(profileDraft);
  const lastWebDraft = useRef(profileDraft);
  useEffect(() => {
    const previous = lastWebDraft.current;
    lastWebDraft.current = profileDraft;
    if (import.meta.env.MODE === 'web') setDraft(current => current === previous ? profileDraft : current);
  }, [profileDraft]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [method, setMethod] = useState('');
  const [previewGreeting, setPreviewGreeting] = useState('');
  const [previewMeta, setPreviewMeta] = useState<{ method: string; warning?: string } | null>(null);
  const [greetingBusy, setGreetingBusy] = useState(false);
  const [customPrompt, setCustomPrompt] = useState(storeGreetingPrompt || DEFAULT_ANALYZE_GREETING_INSTRUCTIONS);
  // 简历独立体检：JD 可空（空 → 只做结构与 ATS 体检）
  const [checkupJd, setCheckupJd] = useState('');
  const [checkup, setCheckup] = useState<ResumeCheckup | null>(null);
  const [testJobTitle, setTestJobTitle] = useState('全栈开发实习生');
  const [testJobDesc, setTestJobDesc] = useState(TEST_JOB_DESC);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // 原简历「提取文字 → 模板排布 → 转图片」弹窗状态
  const [desenOpen, setDesenOpen] = useState(false);
  const [desenBusy, setDesenBusy] = useState(false);
  const [desenHideName, setDesenHideName] = useState(false);
  const [desenImg, setDesenImg] = useState<{ png: string; jpeg: string } | null>(null);
  // AI 智能整理后的简历正文（null=用解析原文）
  const [desenAiText, setDesenAiText] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState(false);

  const desenBaseName = () => (resumeFileName || '原简历').replace(/\.(pdf|docx?|txt|md)$/i, '');

  const openDesen = async () => {
    if (!text.trim()) {
      message.warning('请先导入或粘贴简历原文');
      return;
    }
    setDesenOpen(true);
    setDesenImg(null);
    await renderDesen();
  };

  const renderDesen = async (sourceOverride?: string, hideNameOverride?: boolean) => {
    setDesenBusy(true);
    try {
      // 渲染层 Canvas 直接成图，不依赖 Electron 截屏（稳定，规避「页面捕获结果为空」）
      const src = sourceOverride ?? desenAiText ?? text;
      const hideName = hideNameOverride ?? desenHideName;
      const masked = desensitizeResumeText(src, { hideName });
      const res = drawResumeImage(masked);
      setDesenImg({ png: res.pngDataUrl, jpeg: res.jpegDataUrl });
    } catch (e: any) {
      message.error('生成失败：' + (e?.message || String(e)));
    } finally {
      setDesenBusy(false);
    }
  };

  const onHideNameChange = (checked: boolean) => {
    // 直接把本次值传给渲染，避免 setState 异步导致 renderDesen 读到旧状态（背景反）
    setDesenHideName(checked);
    void renderDesen(undefined, checked);
  };

  const onAiPolish = async () => {
    if (!config.model?.apiKey) {
      message.warning('请先在「设置」页填写 AI API Key 后使用 AI 整理');
      return;
    }
    setAiBusy(true);
    try {
      const out = await polishResumeWithAI(desenAiText ?? text, config.model);
      setDesenAiText(out);
      await renderDesen(out);
      message.success('已用 AI 整理简历内容（可点「用原文」切回）');
    } catch (e: any) {
      message.warning(`AI 整理失败：${e?.message || String(e)}，已用原文生成`);
    } finally {
      setAiBusy(false);
    }
  };

  const onClearAi = () => {
    setDesenAiText(null);
    void renderDesen();
    message.info('已切回未整理的原文');
  };

  const onDesenSave = () => {
    if (!desenImg?.png) {
      message.warning('请先生成图片');
      return;
    }
    const a = document.createElement('a');
    a.href = desenImg.png;
    a.download = `${desenBaseName()}-脱敏投递.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    message.success('已下载脱敏投递图片到「下载」目录');
  };

  const onDesenAttach = () => {
    if (!desenImg?.jpeg) {
      message.warning('请先生成图片');
      return;
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    const d = new Date();
    useDataStore.getState().addImageResume({
      id: `desen_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: `${desenBaseName()}-脱敏-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.jpeg`,
      data: desenImg.jpeg,
      createdAt: Date.now(),
    });
    message.success('已存入「图片简历（投递附件）」，可在自动沟通中随打招呼语一并发送');
  };

  // 页面加载时回填全局 store 中已保存的自定义打招呼语提示词（刷新后仍可见）
  useEffect(() => {
    if (storeGreetingPrompt) {
      setCustomPrompt(storeGreetingPrompt);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 外部（如 agent 经 MCP dataSetResume 写过简历）更新 store 后，同步到本地输入框 state，
  // 否则输入框仍显示旧原文。用户手动输入时 store 不变，不会打断编辑。
  //
  // 原实现无条件 `setText(resumeText)` —— 只要 store 侧发生变化（外部写入、导入简历、
  // 清空数据后重建），**用户正在编辑、尚未保存的文本会被静默覆盖**。现只在「本地无未保存编辑」时
  // 才用外部值刷新输入框；有未保存编辑时保留用户输入（保存时以本页内容为准），避免丢字。
  const lastSyncedTextRef = useRef(resumeText);
  const textRef = useRef(text);
  textRef.current = text;
  useEffect(() => {
    if (resumeText === lastSyncedTextRef.current) return; // 值未变（含本页自己回写）：不动输入框
    const dirty = textRef.current !== lastSyncedTextRef.current; // 本地有未保存编辑
    lastSyncedTextRef.current = resumeText;
    if (dirty) return; // 不覆盖用户正在编辑的文本
    setText(resumeText);
  }, [resumeText]);

  // 目标城市与设置页同源：设置页改了「目标城市」后，把本页草稿的城市字段对齐（只动该字段，
  // 不影响其它未保存编辑）。否则本页保存时会把草稿里的旧城市覆盖回设置页。
  useEffect(() => {
    const storeLocations = normalizeTargetLocations(config.targetLocations);
    setDraft((d) => (d && !sameTargetLocations(d.locations, storeLocations) ? { ...d, locations: storeLocations } : d));
  }, [config.targetLocations]);

  const handleFile = async (file: File) => {
    const kind = resumeFileKind(file.name);
    if (kind === 'unsupported') {
      message.error('仅支持 PDF / DOCX / DOC / MD / TXT 文件');
      return;
    }
    try {
      setBusy(true);
      setBusyMsg(`正在解析 ${file.name} …`);
      setWarnings([]);
      const result = await parseResumeFile(file, bridgeFallback);
      setText(result.text);
      setResumeText(result.text, file.name);
      setMethod(result.method);
      setWarnings(result.warnings || []);
      if (!isReadableResumeText(result.text)) {
        message.warning(`已解析（${result.method}），但文本可读度偏低，建议改用 DOCX/TXT 或粘贴正文。`);
      } else {
        message.success(`已解析简历文本（${result.method}），可点击「生成职业画像」。`);
      }
      // 新简历导入后清空旧打招呼语预览
      setPreviewGreeting('');
      setPreviewMeta(null);
    } catch (err: any) {
      setWarnings((w) => [...w, err?.message || '解析失败']);
      message.error(err?.message || '解析失败');
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const onPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) await handleFile(file);
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void handleFile(file);
  };

  const onGenerate = async () => {
    if (!text.trim()) {
      message.warning('请先导入或粘贴简历文本');
      return;
    }
    try {
      setBusy(true);
      setBusyMsg('AI 正在生成职业画像（失败将自动回退本地规则）…');
      if (import.meta.env.MODE === 'web' && window.analyzeWeb) {
        if (text !== resumeText) setResumeText(text, resumeFileName);
        const result = await window.analyzeWeb('profile');
        setProfile(result.profile);
        setProfileDraft(result.profileDraft);
        setDraft(result.profileDraft);
        message.success('画像已保存 · ' + result.profile.generation?.label);
        return;
      }
      const p = await buildProfile(text, config.model);
      if (import.meta.env.MODE === 'web' && p.generation?.mode === 'local-fallback' && useDataStore.getState().profile) {
        message.warning('AI 未返回可用画像，已保留原画像。请稍后重试。');
        return;
      }
      // 目标城市与设置页同源：简历/画像新推断出的城市**补进**设置页（只补不删，
      // 用户在设置页或本页的「城市」里自行删除不要的城市）。
      const mergedLocations = mergeTargetLocations(getTargetLocations(), p.hardConstraints?.locations);
      p.hardConstraints = { ...p.hardConstraints, locations: mergedLocations };
      setProfile(p);
      const d = profileToDraft(p);
      setDraft(d);
      setProfileDraft(d);
      writeTargetLocations(mergedLocations);
      const mode = p.generation?.label || (p.generation?.aiStatus === 'success' ? 'AI' : '本地规则');
      message.success(`职业画像已生成（${mode}）。请检查并编辑后保存。`);
    } catch (err: any) {
      message.error(err?.message || '生成失败');
    } finally {
      setBusy(false);
    }
  };

  const onGeneratePreview = async () => {
    if (!text.trim()) {
      message.warning('请先导入或粘贴简历文本');
      return;
    }
    if (!testJobTitle.trim() && !testJobDesc.trim()) {
      message.warning('请填写测试岗位名称与岗位 JD');
      return;
    }
    setGreetingBusy(true);
    try {
      // 保存用户编辑的提示词到 store（工作台岗位分析 / 定制简历求职信共用）
      const trimmed = customPrompt.trim();
      setGreetingPromptStore(trimmed && trimmed !== DEFAULT_ANALYZE_GREETING_INSTRUCTIONS ? trimmed : '');
      const p = useDataStore.getState().profile;
      const job: JobMeta = { title: testJobTitle.trim() || '测试岗位', description: testJobDesc.trim(), company: '' };
      // 复用工作台同一分析链路（同提示词、同校验），保证预览与工作台真实生成一致；
      // 但预览只验证「提示词 → 招呼语」，测试岗位命中学历/求职类型等本地硬条件时不早退，
      // 否则恒回退本地规则、看不到提示词效果。
      const analysis = await analyzeJob(job, p, text, config, config.model, trimmed || undefined, {
        skipHardBlockShortCircuit: true,
      });
      const isLocal = analysis.scoreSource === 'local';
      setPreviewGreeting(analysis.greeting);
      setPreviewMeta(
        isLocal
          ? {
              method: 'local',
              warning: analysis.hardBlocks?.length
                ? `AI 未配置或生成失败；且测试岗位命中本地硬条件（${analysis.hardBlocks.slice(0, 2).join('；')}），已使用本地规则打招呼语。`
                : 'AI 未配置或生成失败，已使用本地规则打招呼语。',
            }
          : { method: 'ai', warning: undefined }
      );
      message.success(isLocal ? 'AI 不可用，已按本地规则生成打招呼语' : '已按工作台提示词生成 1 条针对该岗位 JD 的打招呼语');
    } catch (err: any) {
      const job: JobMeta = { title: testJobTitle.trim() || '测试岗位', description: testJobDesc.trim(), company: '' };
      const local = fallbackApplicantGreeting(job, useDataStore.getState().profile);
      const reason = String(err?.message || '未知原因');
      setPreviewGreeting(local);
      setPreviewMeta({ method: 'local', warning: `${reason.includes('职业画像') ? reason : `AI 生成失败（${reason}）`}，已回退本地规则打招呼语。` });
      message.warning(reason.includes('职业画像') ? '请先生成并保存职业画像，再预览招呼语' : '未生成 AI 招呼语，已回退本地规则');
    } finally {
      setGreetingBusy(false);
    }
  };

  const onCopyGreeting = (g: string) => {
    navigator.clipboard?.writeText(g).then(
      () => message.success('已复制打招呼语'),
      () => message.warning('复制失败，请手动选择复制')
    );
  };

  const onSavePrompt = () => {
    const trimmed = customPrompt.trim();
    setGreetingPromptStore(trimmed && trimmed !== DEFAULT_ANALYZE_GREETING_INSTRUCTIONS ? trimmed : '');
    message.success('打招呼语提示词已保存（工作台岗位分析 / 简历中心预览 / 定制简历求职信共用）');
  };

  const onResetPrompt = () => {
    setCustomPrompt(DEFAULT_ANALYZE_GREETING_INSTRUCTIONS);
    setGreetingPromptStore('');
    message.info('已恢复为系统默认提示词');
  };

  const onSave = () => {
    if (!draft || !profileHasCore(draft)) {
      message.warning('画像至少需要一个主方向和至少一个搜索词');
      return;
    }
    const p = profileFromDraft(draft, useDataStore.getState().profile);
    setProfile(p);
    setProfileDraft(draft);
    // 目标城市同源：本页对城市的改动（含删除）直接覆盖设置页的「目标城市」
    writeTargetLocations(draft.locations);
    message.success('职业画像已保存');
  };

  const patch = (k: keyof ProfileDraft, v: any) => setDraft((d) => (d ? { ...d, [k]: v, updatedAt: Date.now() } : d));

  /* ===== 简历独立体检（P1-3）===== */
  // 用编辑框里的**当前内容**而不是已保存的 store 值：用户往往边改边想看看效果。
  const onRunCheckup = () => {
    if (!String(text || '').trim()) {
      message.warning('请先导入或填写简历原文，再做体检');
      return;
    }
    const result = runResumeCheckup(text, checkupJd, profile);
    setCheckup(result);
    message.success(`体检完成：${result.score} 分${result.hasJd ? '' : '（未提供 JD，仅结构体检）'}`);
  };

  const methodLabel: Record<string, string> = {
    'text': 'TXT/MD 直接读取',
    'pdf-unicode-map': 'PDF 文本层（含字体映射）',
    'pdf-content-stream': 'PDF 内容流',
    'docx-local': 'DOCX 本地解析',
    'mammoth': 'DOCX（桥接 mammoth）',
    'doc-local': 'DOC 本地解析（Word 97-2003）',
    'doc-rtf': 'DOC 本地解析（RTF 载体）',
    'doc-html': 'DOC 本地解析（HTML 载体）',
    'doc-word-com': 'DOC（桥接 Word 转换为 DOCX）',
    'doc-soffice': 'DOC（桥接 LibreOffice 转换为 DOCX）',
    'pdftotext': 'PDF（桥接 pdftotext）',
    'none': '未知',
  };

  return (
    <div className="page resume-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">
            <FileTextOutlined className="page-title-icon" />简历中心
          </h1>
          <p className="page-sub">
            导入 PDF / DOCX / DOC / MD / TXT，本地解析提取文本（无需联网）；AI 生成可编辑的职业画像与打招呼语提示词（未配置或失败时自动回退本地规则）。
          </p>
        </div>
      </div>

      {warnings.length > 0 && (
        <Alert
          type="warning"
          showIcon
          closable
          className="resume-warn-alert"
          message="解析提示"
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {/* 审查 §四表 24：解析提示是纯文本、内容即身份 → 用文本作 key（比下标稳定） */}
              {warnings.map((w) => <li key={w}>{w}</li>)}
            </ul>
          }
        />
      )}

      {/* 顶部双栏：简历原文 | 职业画像 —— 两卡等高、底边对齐 */}
      <Row gutter={[16, 16]} className="resume-row">
        <Col xs={24} lg={12}>
          <Card size="small" className="resume-card"
            title={
              <Space size={6} wrap>
                <FileTextOutlined style={{ color: 'var(--brand)', marginRight: 6 }} />简历原文
                {method && <Tag color="blue">{methodLabel[method] || method}</Tag>}
                {resumeFileName && <Tag>{resumeFileName}</Tag>}
              </Space>
            }
            extra={
              <Space size={8} wrap>
                <Button icon={<PictureOutlined />} loading={desenBusy} onClick={openDesen}
                  disabled={!text.trim()}>脱敏转图片</Button>
                <Button onClick={async () => {
                  setResumeText(text, resumeFileName);
                  if (window.saveWebState && !(await window.saveWebState())) {
                    message.warning('服务器尚未确认保存，请保留当前页面');
                    return;
                  }
                  message.success('原文已保存');
                }}>保存原文</Button>
                <Button icon={<UploadOutlined />} onClick={() => fileRef.current?.click()}>
                  {text.trim() ? '重新导入' : '导入文件'}
                </Button>
                <input ref={fileRef} type="file" accept=".pdf,.docx,.doc,.txt,.md,.text" hidden onChange={onPick} />
              </Space>
            }
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            {!text.trim() ? (
              <div
                className={'modern-dropzone' + (dragging ? ' is-dragging' : '')}
                role="button"
                tabIndex={0}
                aria-label="点击或拖拽导入简历文件"
                onClick={() => fileRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileRef.current?.click();
                  }
                }}
              >
                <InboxOutlined className="dz-icon" />
                <div className="dz-title">点击或拖拽简历文件到此处</div>
                <div className="dz-sub">100% 本地安全解析 · 单个文件 ≤ 10MB</div>
                <div className="file-type-chips">
                  <span className="file-type-chip">PDF</span>
                  <span className="file-type-chip">DOCX</span>
                  <span className="file-type-chip">DOC</span>
                  <span className="file-type-chip">TXT</span>
                </div>
              </div>
            ) : null}
            <TextArea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={text.trim() ? 18 : 6}
              className={'resume-src-input' + (text.trim() ? '' : ' resume-src-input--empty')}
              placeholder="在此粘贴简历正文，或点击右上角「重新导入」导入 PDF / DOCX / DOC / MD / TXT"
            />
          </Card>

        </Col>

        <Col xs={24} lg={12}>
          <Card
            title={<><UserOutlined style={{ color: 'var(--brand)', marginRight: 6 }} />职业画像（可编辑草稿）</>}
            size="small"
            className="resume-card"
            extra={
              <Space size={8} wrap>
                <Button type="primary" icon={<ThunderboltOutlined />} loading={busy} onClick={onGenerate}>
                  生成职业画像
                </Button>
                <Button icon={<SaveOutlined />} onClick={onSave}>保存</Button>
              </Space>
            }
          >
            {!draft ? (
              <EmptyState
                title="尚未生成职业画像"
                description="导入简历后点击「生成职业画像」，或先在工作台开启一次自动辅助。"
              />
            ) : (
              <Space direction="vertical" style={{ width: '100%' }} size="small">
                <div>
                  <span className="field-label">个人定位摘要</span>
                  <TextArea rows={3} value={draft.summary} onChange={(e) => patch('summary', e.target.value)} />
                </div>
                <div>
                  <span className="field-label">主方向（最多 3）</span>
                  <Select
                    mode="tags"
                    style={{ width: '100%' }}
                    classNames={KW_SELECT_CLASS_NAMES}
                    menuItemSelectedIcon={null}
                    optionRender={kwOptionRender(draft.primaryDirections)}
                    notFoundContent={KW_NOT_FOUND}
                    value={draft.primaryDirections}
                    onChange={(v) => patch('primaryDirections', normalizeStringList(v, 3))}
                    placeholder="如：前端开发工程师"
                  />
                </div>
                <div>
                  <span className="field-label">搜索关键词（真实岗位名）</span>
                  <Select
                    mode="tags"
                    style={{ width: '100%' }}
                    classNames={KW_SELECT_CLASS_NAMES}
                    menuItemSelectedIcon={null}
                    optionRender={kwOptionRender(draft.searchKeywords)}
                    notFoundContent={KW_NOT_FOUND}
                    value={draft.searchKeywords}
                    onChange={(v) => patch('searchKeywords', normalizeStringList(v, 12))}
                    placeholder="如：前端开发、React 开发"
                  />
                </div>
                <Row gutter={8}>
                  <Col span={12}>
                    <span className="field-label">技能</span>
                    <Select
                      mode="tags"
                      style={{ width: '100%' }}
                      classNames={KW_SELECT_CLASS_NAMES}
                      menuItemSelectedIcon={null}
                      optionRender={kwOptionRender(draft.skills)}
                      notFoundContent={KW_NOT_FOUND}
                      value={draft.skills}
                      onChange={(v) => patch('skills', normalizeStringList(v, 40))}
                    />
                  </Col>
                  <Col span={12}>
                    <span className="field-label">
                      城市
                      <Tooltip title="与设置页「求职偏好 → 基础求职条件」的目标城市同源：两处共享同一份内容、相互补充，任一处增删都会同步。可输入多个城市，用回车或逗号（, ，）／顿号（、）分隔。">
                        <InfoCircleOutlined className="field-label__hint" />
                      </Tooltip>
                    </span>
                    <Select
                      mode="tags"
                      style={{ width: '100%' }}
                      classNames={KW_SELECT_CLASS_NAMES}
                      menuItemSelectedIcon={null}
                      optionRender={kwOptionRender(draft.locations)}
                      notFoundContent={KW_NOT_FOUND}
                      value={draft.locations}
                      onChange={(v) => patch('locations', normalizeTargetLocations(v))}
                      tokenSeparators={[',', '，', '、']}
                    />
                  </Col>
                </Row>
                <Row gutter={8}>
                  <Col span={12}>
                    <span className="field-label">求职类型</span>
                    <Select
                      mode="tags"
                      style={{ width: '100%' }}
                      classNames={KW_SELECT_CLASS_NAMES}
                      menuItemSelectedIcon={null}
                      optionRender={kwOptionRender(draft.employmentTypes)}
                      notFoundContent={KW_NOT_FOUND}
                      value={draft.employmentTypes}
                      onChange={(v) => patch('employmentTypes', normalizeStringList(v, 10))}
                    />
                  </Col>
                  <Col span={12}>
                    <span className="field-label">学历</span>
                    <Input value={draft.degree} onChange={(e) => patch('degree', e.target.value)} />
                  </Col>
                </Row>
                <Row gutter={8}>
                  <Col span={12}>
                    <span className="field-label">经验</span>
                    <Input value={draft.experience} onChange={(e) => patch('experience', e.target.value)} />
                  </Col>
                  <Col span={12}>
                    <span className="field-label">薪资</span>
                    <Input value={draft.salary} onChange={(e) => patch('salary', e.target.value)} />
                  </Col>
                </Row>
                <div>
                  <span className="field-label">排除方向</span>
                  <Select
                    mode="tags"
                    style={{ width: '100%' }}
                    classNames={KW_SELECT_CLASS_NAMES}
                    menuItemSelectedIcon={null}
                    optionRender={kwOptionRender(draft.excludeDirections)}
                    notFoundContent={KW_NOT_FOUND}
                    value={draft.excludeDirections}
                    onChange={(v) => patch('excludeDirections', normalizeStringList(v, 20))}
                  />
                </div>
                {profile?.generation && (
                  <Tag color={profile.generation.aiStatus === 'success' || profile.generation.aiStatus === 'success-after-retry' ? 'green' : 'orange'}>
                    {profile.generation.label}
                  </Tag>
                )}
              </Space>
            )}
          </Card>
        </Col>
      </Row>

      {/* 简历独立体检（P1-3）：对任意一份简历给可量化反馈，纯本地零 Token，不改动简历内容 */}
      <Card
        size="small"
        className="resume-card"
        title={<><SafetyCertificateOutlined style={{ color: 'var(--brand)', marginRight: 6 }} />简历体检</>}
        extra={<Text type="secondary" style={{ fontSize: 12 }}>纯本地规则 · 不消耗 Token · 不改动简历</Text>}
      >
        <Row gutter={[16, 16]}>
          <Col xs={24} lg={10}>
            <div className="resume-block">
              <div className="resume-block__head">
                <span className="resume-block__title">目标岗位 JD（可选）</span>
              </div>
              <TextArea
                rows={6}
                value={checkupJd}
                onChange={(e) => setCheckupJd(e.target.value)}
                placeholder="粘贴 JD 可做关键词覆盖体检；留空则只做结构与 ATS 体检"
              />
              <Space size={8} style={{ marginTop: 8 }}>
                <Button type="primary" size="small" icon={<SafetyCertificateOutlined />} onClick={onRunCheckup}>
                  开始体检
                </Button>
                {checkup && <Button size="small" onClick={() => setCheckup(null)}>清空结果</Button>}
              </Space>
            </div>
          </Col>
          <Col xs={24} lg={14}>
            {!checkup ? (
              <Text type="secondary" style={{ fontSize: 12 }}>
                体检结果会显示在这里：综合分、关键词覆盖（命中 / 画像有但简历没写 / 真实缺口）、结构与 ATS 风险。
              </Text>
            ) : (
              <div>
                <Space size={8} wrap style={{ marginBottom: 8 }}>
                  <Tag color={checkup.score >= 80 ? 'green' : checkup.score >= 60 ? 'orange' : 'red'}>
                    综合 {checkup.score} 分
                  </Tag>
                  {checkup.keyword && (
                    <Tag color="blue">
                      关键词覆盖 {checkup.keyword.coverageRatio}%（{checkup.keyword.matched}/{checkup.keyword.total}）
                    </Tag>
                  )}
                  <Tag>{checkup.structure.wordCount} 字</Tag>
                  {!checkup.hasJd && <Tag>未做关键词体检</Tag>}
                </Space>
                {checkup.issues.length === 0 ? (
                  <Text type="secondary" style={{ fontSize: 12 }}>没有发现明显问题。</Text>
                ) : (
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
                    {checkup.issues.map((it) => (
                      <li key={it.title} style={{ marginBottom: 4 }}>
                        <span style={{ color: ISSUE_LEVEL_COLOR[it.level], fontWeight: 600 }}>{it.title}</span>
                        <span style={{ color: 'var(--fg-subtle)' }}>{` —— ${it.detail}`}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {checkup.keyword && checkup.keyword.completelyMissing.length > 0 && (
                  <div style={{ marginTop: 8 }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>简历与画像都未出现：</Text>
                    <div style={{ marginTop: 4 }}>
                      {checkup.keyword.completelyMissing.slice(0, 10).map((k) => <Tag key={k}>{k}</Tag>)}
                    </div>
                  </div>
                )}
                <p style={{ fontSize: 12, color: 'var(--fg-subtle)', margin: '8px 0 0', textWrap: 'initial' }}>
                  {checkup.notes[0]}
                </p>
              </div>
            )}
          </Col>
        </Row>
      </Card>

      {/* 个人故事库（P1-5）：把简历里「带动作 / 带结果」的经历沉淀成 STAR 素材，不生成任何新事实 */}
      <StoryBankPanel />

      {/* 面试补强方向（P1-5 回流一）：模拟面试的长期弱项 → 简历该补哪一类事实；只读，零 Token */}
      <InterviewFeedbackPanel />

      {/* 底部整宽区块：AI 打招呼语提示词（工作台定制）
          独立成行 —— 窄屏（xs 单列堆叠）时必然落在「职业画像」之后，即页面最下方 */}
      <Card
        size="small"
        className="resume-card resume-prompt-card"
        title={<><CommentOutlined style={{ color: 'var(--brand)', marginRight: 6 }} />AI 打招呼语提示词（工作台定制）</>}
      >
        <Row gutter={[16, 16]}>
          <Col xs={24} lg={12}>
            <div className="resume-block">
              <div className="resume-block__head">
                <span className="resume-block__title">提示词正文</span>
                <Space size={8} wrap>
                  <Button icon={<SaveOutlined />} size="small" onClick={onSavePrompt}>保存提示词</Button>
                  <Button size="small" onClick={onResetPrompt} disabled={customPrompt === DEFAULT_ANALYZE_GREETING_INSTRUCTIONS}>恢复默认</Button>
                </Space>
              </div>
              <TextArea
                className="resume-prompt-ta"
                value={customPrompt}
                onChange={(e) => setCustomPrompt(e.target.value)}
                rows={10}
                placeholder="在此编辑 AI 打招呼语提示词，控制生成口吻、开头格式、长度、安全红线等..."
              />
              <p className="resume-block__hint resume-hint-row">
                <span>留空或默认值用系统内置；同步工作台 / 简历预览 / 求职信</span>
                <Tooltip
                  title={
                    '留空或与默认一致（=「恢复默认」后的文本）时，生成走系统内置提示词；点「保存提示词」后同步到「工作台岗位分析」「简历中心预览」与「定制简历求职信」。'
                    + '注意：「设置 → AI / LLM 配置 → AI 技能（Skills 层）」里的「打招呼语（工作台定制）」技能默认启用且优先生效——'
                    + '需先关闭该技能，此处的自定义提示词才会生效。'
                  }
                >
                  <span className="resume-hint-row__skill">
                    <InfoCircleOutlined />
                    设置里关闭该技能后生效
                  </span>
                </Tooltip>
              </p>
            </div>
          </Col>

          <Col xs={24} lg={12}>
            <div className="resume-block">
              <div className="resume-block__head">
                <span className="resume-block__title">打招呼语预览（测试岗位 JD）</span>
              </div>
              <p className="resume-block__hint" style={{ marginTop: 0 }}>
                按上面的提示词为指定岗位生成 1 条招呼语（与工作台同一 AI 链路；测试岗位命中本地硬条件时也不会跳过 AI）。
              </p>
              <div className="resume-preview-form">
                <Input
                  value={testJobTitle}
                  onChange={(e) => setTestJobTitle(e.target.value)}
                  placeholder="岗位名称，如：全栈开发实习生"
                  maxLength={60}
                />
                <TextArea
                  value={testJobDesc}
                  onChange={(e) => setTestJobDesc(e.target.value)}
                  rows={7}
                  placeholder="粘贴测试岗位 JD（职位描述 / 任职要求）…"
                  style={{ fontSize: 12, lineHeight: 1.6 }}
                />
              </div>
              <div className="resume-preview-actions">
                <Button type="primary" icon={<ThunderboltOutlined />} loading={greetingBusy} onClick={onGeneratePreview}>生成打招呼语</Button>
                {previewGreeting && (
                  <>
                    <Tag color={previewMeta?.method === 'ai' ? 'green' : 'orange'}>
                      {previewMeta?.method === 'ai' ? 'AI 生成' : '本地兜底'}
                    </Tag>
                    <Button size="small" type="text" icon={<CopyOutlined />} onClick={() => onCopyGreeting(previewGreeting)}>复制</Button>
                    <Button size="small" type="text" onClick={() => { setPreviewGreeting(''); setPreviewMeta(null); }}>清空</Button>
                  </>
                )}
              </div>
              {previewMeta?.warning && (
                <Text type="warning" className="resume-preview-warn">{previewMeta.warning}</Text>
              )}
              <div className="resume-preview-result">
                {previewGreeting ? (
                  <div className="greeting-item">
                    <span className="greeting-index">1</span>
                    <Text style={{ flex: 1, minWidth: 0 }}>{previewGreeting}</Text>
                  </div>
                ) : (
                  <EmptyState
                    icon={
                      <div className="resume-preview-empty-icon">
                        <CommentOutlined />
                      </div>
                    }
                    title="尚未生成打招呼语预览"
                    description="填写测试岗位 JD 后点击「生成打招呼语」，按工作台提示词生成针对该岗位的 1 条招呼语。请勿替用户承诺薪资、到岗或面试时间。"
                  />
                )}
              </div>
            </div>
          </Col>
        </Row>
      </Card>

      <Spin spinning={busy} tip={busyMsg}>
        <div style={{ height: 1 }} />
      </Spin>

      <Modal
        title="原简历转图片（去除敏感信息）"
        open={desenOpen}
        onCancel={() => setDesenOpen(false)}
        width={860}
        footer={
          <Space>
            <Button icon={<DownloadOutlined />} disabled={!desenImg?.png} onClick={onDesenSave}>保存到本机</Button>
            <Button type="primary" loading={desenBusy} onClick={onDesenAttach} disabled={!desenImg?.jpeg}>加入投递图片简历</Button>
          </Space>
        }
      >
        <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
          <Space wrap>
            <Checkbox checked={desenHideName} onChange={(e) => onHideNameChange(e.target.checked)}>
              同时隐藏姓名
            </Checkbox>
            <Button type="primary" size="small" icon={<ThunderboltOutlined />} loading={aiBusy} onClick={onAiPolish}>
              AI 智能整理
            </Button>
            {desenAiText ? (
              <Button size="small" type="text" onClick={onClearAi}>用原文</Button>
            ) : null}
            {desenAiText ? <Tag color="purple">AI 整理</Tag> : <Tag>解析原文</Tag>}
          </Space>
          <Text type="secondary" style={{ fontSize: 12 }}>
            电话 / 邮箱 / 身份证 / 微信QQ / 地址等整行剔除，其余号码转为 *，不含说明文字；仅本地生成，未上传。
          </Text>
        </div>
        {desenImg?.png ? (
          <div style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'auto', maxHeight: 560 }}>
            <img src={desenImg.png} alt="脱敏简历预览" style={{ display: 'block', width: '100%' }} />
          </div>
        ) : (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-3)' }}>
            <Spin spinning={desenBusy} tip="正在用内置模板排布并去除敏感信息…"> </Spin>
          </div>
        )}
      </Modal>
    </div>
  );
}
