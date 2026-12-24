/**
 * ## 「网页版AI对话」单入口 —— 平台自动路由
 *
 * ## 为什么要有这一层
 *
 * v0.3.11 起模型选择器里有一组「网页版AI对话」，但组内**每个平台模型各占一条**
 * （`deepseek:ldw-fast`、`hunyuan:hunyuan-fast` …）。用户要的是**一个入口**：
 * 选它 = 用网页版 AI 对话，具体用哪个平台由插件决定。
 *
 * 平台归属不能瞎猜 —— 选错平台的后果是「发不出去」（未登录）或
 * 「发到别的会话里」（网页版对话串台），比多列几条模型糟得多。
 * 所以规则必须**可预期、可解释**，并抽成纯函数便于单测。
 *
 * ## 选平台规则（优先级从高到低）
 *
 *   a. **当前平台** —— 浮窗此刻停在哪个平台就用哪个（用户刚打开的就是他要用的）。
 *   b. **最近用过** —— 最近一次成功派发的平台（会话游标里有 `at` 时间戳）。
 *   c. **默认平台** —— `DEFAULT_PROVIDER_ID`；它未登录则退到已登录平台里的第一个。
 *   d. **都没登录** —— 返回 `undefined`，由调用方给出明确错误
 *      （「所有网页版都没登录」比「随手挑一个然后失败」有用得多）。
 *
 * ⚠️ **任何时候都不许选到未登录平台** —— 未登录会直接失败（页面跳登录页、
 * 找不到输入框），报一个含糊的错比不列模型更糟。
 */

import { DEFAULT_PROVIDER_ID, type Provider } from '../shared/providers'

/** 自动路由用的平台信息（只要 id 与登录态，够用即可）。 */
export interface AutoPlatform {
  id: string
  /** 该平台是否已登录。 */
  loggedIn: boolean
}

/** 选平台时的上下文。 */
export interface AutoRouteInput {
  /** 候选平台（通常 = 注册表全部平台）。 */
  platforms: readonly AutoPlatform[]
  /** 当前平台 id（浮窗正在用的那个；未知则 undefined）。 */
  currentPlatformId?: string
  /** 最近一次成功派发的平台 id 及其时间戳（游标里的 `at`）。 */
  lastUsed?: { platformId: string; at: number }
  /** 默认平台 id（缺省用 `DEFAULT_PROVIDER_ID`）。 */
  defaultPlatformId?: string
}

/** 选平台的结果。 */
export interface AutoRouteResult {
  /** 选中的平台 id；`undefined` = 没有任何已登录平台。 */
  platformId?: string
  /** 选中理由（写进日志，便于排查「为什么用了这个平台」）。 */
  reason: 'current-platform' | 'last-used' | 'default' | 'first-logged-in' | 'none-logged-in'
}

/**
 * 挑一个「当前能用」的平台。
 *
 * 纯函数 —— 不读配置、不碰 IO，只按规则算。便于单测。
 */
export function pickPlatformForAuto(input: AutoRouteInput): AutoRouteResult {
  const platforms = input.platforms
  const loggedIn = platforms.filter((p) => p.loggedIn)
  const defaultId = input.defaultPlatformId ?? DEFAULT_PROVIDER_ID

  // a. 当前平台（且已登录）
  if (input.currentPlatformId !== undefined && input.currentPlatformId !== '') {
    const cur = loggedIn.find((p) => p.id === input.currentPlatformId)
    if (cur !== undefined) return { platformId: cur.id, reason: 'current-platform' }
  }

  // b. 最近用过的平台（且已登录）
  if (input.lastUsed !== undefined && input.lastUsed.platformId !== '') {
    const last = loggedIn.find((p) => p.id === input.lastUsed!.platformId)
    if (last !== undefined) return { platformId: last.id, reason: 'last-used' }
  }

  // c. 默认平台（已登录时直接用）
  const def = loggedIn.find((p) => p.id === defaultId)
  if (def !== undefined) return { platformId: def.id, reason: 'default' }

  // c'. 默认平台未登录 ⇒ 已登录平台里的第一个
  if (loggedIn.length > 0) return { platformId: loggedIn[0]!.id, reason: 'first-logged-in' }

  // d. 一个都没登录
  return { reason: 'none-logged-in' }
}
