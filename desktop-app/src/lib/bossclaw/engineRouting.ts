// engineRouting.ts —— 「投递走哪条引擎通道」的唯一判据
//
// 背景：引擎判据此前散落多处且口径不一——
//   · 采集分派（Workbench startCollect）看 `camoufox.enabled`（设置页切 engineMode 时联动翻转）；
//   · 投递分派（Workbench runNext / deliverCamoufox）却看 `camoufox.enabled && camoufox.prefer`，
//     而 prefer 是 Camoufox 设置卡里的独立小开关、不随 engineMode 翻转——
//     用户切到隐身引擎后采集走隐身、投递仍回落 webview，表现为「切换引擎没生效」。
// 这里把判据收口成一处：
//   enabled = 引擎功能开关（内核装没装/开没开）；prefer = 遗留的「优先隐身通道」开关；
//   engineMode === 'camoufox' = 用户显式把整机引擎切到 Camoufox。
//   三者任一「显式要求隐身」成立（prefer 或 engineMode=camoufox）且 enabled 才走隐身投递。
//   engineMode='cloak' 不算：CloakBrowser 已声明支持采集、不支持投递。
import type { AppConfig } from './types';

/** 投递是否优先走 Camoufox 隐身通道 */
export function shouldPreferStealthChannel(
  config: Pick<AppConfig, 'engineMode' | 'camoufox'> | null | undefined,
): boolean {
  const cfx = config?.camoufox;
  if (!cfx?.enabled) return false;
  return Boolean(cfx.prefer) || config?.engineMode === 'camoufox';
}
