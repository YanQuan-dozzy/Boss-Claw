import { memo, useState, useEffect } from 'react';
import {
  HomeOutlined,
  ThunderboltOutlined,
  FileTextOutlined,
  AimOutlined,
  ProfileOutlined,
  BarChartOutlined,
  ApiOutlined,
  MessageOutlined,
  RobotOutlined,
  SettingOutlined,
  ScheduleOutlined,
  SolutionOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
} from '@ant-design/icons';
import { Tooltip } from 'antd';
import { NAV_ITEMS, useAppStore, RouteKey } from '../store/useAppStore';

/**
 * 导航图标表：与 NAV_ITEMS 的 key 一一对应（store/useAppStore.ts，图标→模块的权威映射）
 * 中文名速查：home(首页)/workbench(工作台)/resume(简历中心)/directions(投递方向)/
 *   tasks(任务进度)/schedule(定时任务)/stats(数据统计)/assistant(定制简历)/
 *   mockInterview(模拟面试)/openclaw(OpenClaw)/autochat(自动沟通)/settings(设置)
 * 维护定位：新增 / 增删导航模块时同步此表 + NAV_ITEMS + App.tsx 渲染分支。
 */
const NAV_ICONS: Record<RouteKey, React.ReactNode> = {
  home: <HomeOutlined />,
  workbench: <ThunderboltOutlined />,
  resume: <FileTextOutlined />,
  directions: <AimOutlined />,
  tasks: <ProfileOutlined />,
  schedule: <ScheduleOutlined />,
  stats: <BarChartOutlined />,
  openclaw: <ApiOutlined />,
  autochat: <MessageOutlined />,
  assistant: <RobotOutlined />,
  mockInterview: <SolutionOutlined />,
  settings: <SettingOutlined />,
};

export default memo(function Sidebar() {
  const active = useAppStore((s) => s.activeRoute);
  const setRoute = useAppStore((s) => s.setRoute);
  const currentAction = useAppStore((s) => s.currentAction);
  const collapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleCollapsed = useAppStore((s) => s.toggleSidebarCollapsed);

  const actionText = currentAction.text || '等待中';
  const isActive = currentAction.source != null;

  const [collapseTooltipOpen, setCollapseTooltipOpen] = useState(false);

  // 侧边栏展开/收起状态改变时，强制关闭提示标签，防止位置变动导致 Tooltip 卡在页面上
  useEffect(() => {
    setCollapseTooltipOpen(false);
  }, [collapsed]);

  const handleToggle = (e: React.MouseEvent<HTMLButtonElement>) => {
    setCollapseTooltipOpen(false);
    e.currentTarget.blur();
    toggleCollapsed();
  };

  return (
    <nav aria-label="主导航" className={'side-rail' + (collapsed ? ' is-collapsed' : '')}>
      <div className="rail-header">
        {!collapsed && <span className="rail-label">导航</span>}
        <Tooltip
          title={collapsed ? '展开侧边栏' : '收起侧边栏'}
          placement="right"
          open={collapseTooltipOpen}
          onOpenChange={setCollapseTooltipOpen}
          destroyTooltipOnHide
        >
          <button
            className="rail-collapse-btn"
            onClick={handleToggle}
            aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
          >
            {collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
          </button>
        </Tooltip>
      </div>

      {NAV_ITEMS.map((it) => {
        const btn = (
          <button
            key={it.key}
            aria-label={it.label}
            aria-current={active === it.key ? 'page' : undefined}
            className={'nav-btn' + (active === it.key ? ' is-active' : '')}
            onClick={(e) => {
              e.currentTarget.blur();
              setRoute(it.key);
            }}
          >
            <span className="nav-icon">{NAV_ICONS[it.key]}</span>
            {!collapsed && <span className="nav-label">{it.label}</span>}
          </button>
        );

        return collapsed ? (
          <Tooltip key={it.key} title={it.label} placement="right" destroyTooltipOnHide>
            {btn}
          </Tooltip>
        ) : (
          btn
        );
      })}

      <div className="rail-spacer" />

      {collapsed ? (
        <Tooltip title={actionText} placement="right" destroyTooltipOnHide>
          <div className={'action-status' + (isActive ? ' online' : '') + ' is-collapsed'}>
            <i className="dot" />
          </div>
        </Tooltip>
      ) : (
        <div className={'action-status' + (isActive ? ' online' : '')}>
          <i className="dot" />
          <span title={actionText}>{actionText}</span>
        </div>
      )}
    </nav>
  );
});
