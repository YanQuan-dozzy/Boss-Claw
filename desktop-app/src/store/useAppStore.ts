import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createSafePersistStorage } from '@/lib/persistSafe';
import type { ThemeMode } from '../theme';
import type { JobPlatform } from '@/lib/bossclaw/platforms';
import { PLATFORM_IDS } from '@/lib/bossclaw/platforms';
import type { PlatformLogins } from '@/lib/bossLogin';

export type RouteKey =
  | 'home'
  | 'workbench'
  | 'resume'
  | 'directions'
  | 'tasks'
  | 'schedule'
  | 'stats'
  | 'openclaw'
  | 'autochat'
  | 'assistant'
  | 'mockInterview'
  | 'settings';

export interface NavItem {
  key: RouteKey;
  label: string;
}

export type { ThemeMode };

/** 工作台「面试」入口带入的一次性请求：模拟面试页消费后清空（不持久化，避免重开应用又弹一次） */
export interface PendingMockInterview {
  jobId: string | null;
  jobTitle: string;
  company: string;
  jdText: string;
  requestId: number;
}

/**
 * 侧边栏导航（12 模块）唯一权威定义：key = 路由标识，label = 中文展示名。
 * 维护定位：渲染在 components/Sidebar.tsx（图标见其 NAV_ICONS）；
 * 各模块 key(中文) → 页面组件 → 页面文件（App.tsx 中按 key 渲染）：
 *   home(首页)        → Home          → src/pages/Home.tsx
 *   workbench(工作台) → Workbench     → src/pages/Workbench.tsx（常驻宿主，App.tsx 单独挂载）
 *   resume(简历中心)  → Resume        → src/pages/Resume.tsx
 *   directions(投递方向) → Directions → src/pages/Directions.tsx
 *   tasks(任务进度)   → Tasks         → src/pages/Tasks.tsx
 *   schedule(定时任务) → ScheduleTasks → src/pages/ScheduleTasks.tsx
 *   stats(数据统计)   → Stats         → src/pages/Stats.tsx
 *   assistant(定制简历) → JobAssistant → src/pages/JobAssistant.tsx
 *   mockInterview(模拟面试) → MockInterview → src/pages/MockInterview.tsx
 *   openclaw(OpenClaw) → OpenClaw     → src/pages/OpenClaw.tsx
 *   autochat(自动沟通) → AutoChat     → src/pages/AutoChat.tsx
 *   settings(设置)    → Settings      → src/pages/Settings.tsx
 * ⚠️ 顺序即展示顺序；新增模块需同步：RouteKey 类型 + NAV_ITEMS + 图标 + App.tsx 渲染分支。
 */
export const NAV_ITEMS: NavItem[] = [
  { key: 'home', label: '首页' },
  { key: 'workbench', label: '工作台' },
  { key: 'resume', label: '简历中心' },
  { key: 'directions', label: '投递方向' },
  { key: 'tasks', label: '任务进度' },
  { key: 'schedule', label: '定时任务' },
  { key: 'stats', label: '数据统计' },
  { key: 'assistant', label: '定制简历' },
  { key: 'mockInterview', label: '模拟面试' },
  { key: 'openclaw', label: 'OpenClaw' },
  { key: 'autochat', label: '自动沟通' },
  { key: 'settings', label: '设置' },
];

export type EngineStatus = 'running' | 'stopped' | 'disconnected';

/**
 * 侧边栏「当前动作」多源协调优先级：自动沟通(2) > 工作台投递/采集(1)。
 * 低优先级源不覆盖高优先级源（避免两者并存时互相闪烁）；
 * 高优先级源停止后由对方通过订阅自己的信号作为重跑触发来恢复文本。
 */
export const ACTION_SOURCE_PRIORITY: Record<string, number> = {
  autochat: 2,
  workbench: 1,
};

/** 设置页分区 key（与 Settings.tsx 的 Tabs items 一一对应，唯一权威） */
export type SettingsTabKey = 'appearance' | 'platforms' | 'criteria' | 'llm' | 'engine' | 'speech' | 'data';

interface AppState {
  theme: ThemeMode;
  activeRoute: RouteKey;
  /**
   * 设置页当前分区。Settings 的 Tabs 以此**受控**，
   * 使「首页 → 配置 AI 模型」等跳转能直达指定分区（此前 Tabs 非受控，跳过去只能落在默认分区）。
   */
  settingsTab: SettingsTabKey;
  autoAssist: boolean;
  bridgeStatus: 'connected' | 'disconnected';
  bossLoggedIn: boolean | null;
  /**
   * BOSS 风控快照（三态里 risk_control 时才有值）：风控码 + 服务端原话 + 记录时间。
   * 与 bossLoggedIn 分开：登录失效要重扫码，风控要处理运行环境（关代理 / 等冷却），
   * 把两者混成一个布尔值会让用户一直重扫也解决不了问题。
   */
  bossRisk: { code: string | number; message: string; at: number } | null;
  /** 各平台登录态（boss/猎聘/智联/51job），运行时探测结果，不持久化；null = 检测中 */
  platformLogins: PlatformLogins;
  sidebarCollapsed: boolean;
  /**
   * 首次启动的「请把使用说明读完」弹窗是否已处理过（看过就算，不询问是否真读完）。
   * 持久化：只在第一次启动出现一次，关掉或点「去读文档」后置 true。
   */
  docIntroSeen: boolean;
  markDocIntroSeen: () => void;
  /** 侧边栏底部动态动作状态（与 StatusBar 的 OpenClaw 状态区分开） */
  currentAction: { text: string; source: string | null };
  setTheme: (t: ThemeMode) => void;
  toggleTheme: () => void;
  setRoute: (r: RouteKey) => void;
  /** 切换设置页分区（不会自动跳转设置页；调用方按需再 setRoute('settings')） */
  setSettingsTab: (t: SettingsTabKey) => void;
  /** 一步到位：定位到设置页某分区（首页步骤卡 / 通知点击用） */
  openSettings: (t: SettingsTabKey) => void;
  setAutoAssist: (v: boolean) => void;
  setBridgeStatus: (s: 'connected' | 'disconnected') => void;
  setBossLoggedIn: (v: boolean | null) => void;
  setBossRisk: (v: { code: string | number; message: string; at: number } | null) => void;
  setPlatformLogins: (m: PlatformLogins) => void;
  setSidebarCollapsed: (v: boolean) => void;
  toggleSidebarCollapsed: () => void;
  setCurrentAction: (source: string, text: string) => void;
  clearCurrentAction: (source: string) => void;
  /**
   * 标题栏「投递引擎」指示器状态。
   * 与 bridgeStatus 解耦：用户开关按钮 (autoAssist) 即决定状态——
   * 否则本地桥接未启动时（默认 disconnected）用户点「开始投递」标题栏始终停在「已停止」，
   * 完全无法反馈用户的操作。本工具核心是 webview 通道，桥接只是可选的辅助模块，
   * 即便桥接断开也应允许用户主动启动引擎（实际投递靠 webview + Camoufox 通道执行）。
   * 桥接未连接的状态由 StatusBar / Sidebar / OpenClaw 等独立展示。
   */
  engineStatus: EngineStatus;
  /**
   * 设置页请求在工作台 webview 打开某平台登录页。
   * Settings 设置此状态并切到工作台；Workbench 消费后清空。
   */
  browserLoginRequest: { platform: JobPlatform; loginUrl: string } | null;
  requestBrowserLogin: (platform: JobPlatform, loginUrl: string) => void;
  clearBrowserLogin: () => void;
  /** 工作台岗位卡片「面试」入口：带入岗位信息并跳转模拟面试页（消费后清空） */
  pendingMockInterview: PendingMockInterview | null;
  requestMockInterview: (job: Omit<PendingMockInterview, 'requestId'>) => void;
  clearMockInterview: () => void;
}

export const useAppStore = create<AppState>()(
  persist(
    (set) => {
      /** 直接由 autoAssist 派生：启动 = running，否则 = stopped */
      const deriveEngineStatus = (aa: boolean): EngineStatus => (aa ? 'running' : 'stopped');

      return {
        theme: 'light',
        activeRoute: 'home',
        settingsTab: 'appearance',
        autoAssist: false,
        bridgeStatus: 'disconnected',
        bossLoggedIn: null,
        bossRisk: null,
        platformLogins: Object.fromEntries(PLATFORM_IDS.map((p) => [p, null])) as PlatformLogins,
        sidebarCollapsed: false,
        docIntroSeen: false,
        markDocIntroSeen: () => set({ docIntroSeen: true }),
        engineStatus: 'stopped',
        currentAction: { text: '等待中', source: null },
        browserLoginRequest: null,
        pendingMockInterview: null,
        requestMockInterview: (job) => set({ pendingMockInterview: { ...job, requestId: Date.now() } }),
        clearMockInterview: () => set({ pendingMockInterview: null }),
        requestBrowserLogin: (platform, loginUrl) => set({ browserLoginRequest: { platform, loginUrl } }),
        clearBrowserLogin: () => set({ browserLoginRequest: null }),
        setTheme: (t) => set({ theme: t }),
        toggleTheme: () => set((s) => ({ theme: s.theme === 'light' ? 'dark' : 'light' })),
        setRoute: (r) => set({ activeRoute: r }),
        setSettingsTab: (t) => set({ settingsTab: t }),
        openSettings: (t) => set({ settingsTab: t, activeRoute: 'settings' }),
        setAutoAssist: (v) => {
          if (import.meta.env.MODE === 'web' && v) return;
          set({ autoAssist: v, engineStatus: deriveEngineStatus(v) });
        },
        setBridgeStatus: (s) =>
          set((state) => ({
            bridgeStatus: s,
            // engineStatus 不再依赖 bridgeStatus，但仍触发 selector 刷新避免遗漏订阅者
            engineStatus: deriveEngineStatus(state.autoAssist),
          })),
        setBossLoggedIn: (v) => set({ bossLoggedIn: v }),
        // 风控快照：同一份内容不重复 set（心跳每 10s 一次，避免订阅方无谓重渲染）
        setBossRisk: (v) =>
          set((state) => {
            const p = state.bossRisk;
            const same = p === v || (!!p && !!v && p.code === v.code && p.message === v.message);
            return same ? state : { bossRisk: v };
          }),
        // App.tsx 每 10s 心跳一次会传**新对象**，而 zustand 的订阅用
        // Object.is 判定 —— 值没变也会让 StatusBar 等订阅方每 10s 重渲染一次。
        // 这里做一次浅比较：内容相同就不 set（心跳照跑，只是不再制造无意义的渲染）。
        setPlatformLogins: (m) =>
          set((state) => {
            const prev = (state.platformLogins || {}) as Record<string, unknown>;
            const next = (m || {}) as Record<string, unknown>;
            const changed = [...new Set([...Object.keys(prev), ...Object.keys(next)])]
              .some((k) => prev[k] !== next[k]);
            // 内容未变 → 返回原 state（zustand 的 Object.is 判定会跳过通知，订阅方不重渲染）
            return changed ? { platformLogins: m } : state;
          }),
        setSidebarCollapsed: (v) => set({ sidebarCollapsed: v }),
        toggleSidebarCollapsed: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
        setCurrentAction: (source, text) =>
          set((state) => {
            const cur = state.currentAction.source;
            const curPri = cur ? ACTION_SOURCE_PRIORITY[cur] ?? 0 : 0;
            const newPri = ACTION_SOURCE_PRIORITY[source] ?? 0;
            // 低优先级源不覆盖正在展示的高优先级源
            if (cur && curPri > newPri) return state;
            return { currentAction: { text, source } };
          }),
        clearCurrentAction: (source) =>
          set((state) =>
            state.currentAction.source === source
              ? { currentAction: { text: '等待中', source: null } }
              : state
          ),
      };
    },
    {
      name: 'bossclaw-app',
      // 安全持久化（防 localStorage 写失败异常冒泡到渲染调用链）
      storage: createSafePersistStorage(),
      // bridgeStatus / bossLoggedIn / platformLogins / currentAction 是运行时探测结果，不能持久化：
      // 否则上次「已连接 / 正在投递」会被带到下次启动，导致未运行时仍显示旧状态
      partialize: (s) => {
        const { bridgeStatus: _bridge, bossLoggedIn: _login, bossRisk: _risk, platformLogins: _pl, currentAction: _action, browserLoginRequest: _blr, pendingMockInterview: _pmi, ...rest } = s;
        return rest;
      },
    }
  )
);
