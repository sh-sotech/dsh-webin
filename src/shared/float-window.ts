/**
 * 浮窗（QQ 式中间层）的纯函数部分：模式状态机、浮窗矩形几何、会话列表解析。
 *
 * 这里**不碰 DOM、不碰 React** —— 离线回归脚本（`scripts/verify-float.mjs`）
 * 从 `lib/index.js` 导入后直接断言。
 *
 * ## 三种模式
 *
 *   - `tab`       默认。宿主贴在「网页版对话」标签的占位符上 —— 原有行为，老用户无感。
 *   - `float`     独立浮窗：宿主按用户拖出来的矩形摆放。**整窗就是那张网页**（工具条 + webview，
 *                 与标签页是同一套布局）；会话列表是从右侧盖出来的抽屉，不挤窄网页。
 *                 不隐藏 DSH 输入框、不加遮罩。
 *   - `minimized` 收成右下角头像：宿主移出视口并 `visibility:hidden`，**webview 不卸载**。
 *
 * ⚠️ 三种模式下 webview 的挂载节点在 DOM 里的位置**完全不变**，只有坐标、尺寸和
 * `display` 在变 —— 这是「切换模式不触发 guest 重载」的前提（见 client 的 LdwHost）。
 */

export type WindowMode = 'tab' | 'float' | 'minimized'

/** 会改模式的动作。 */
export type ModeAction =
  /** 打开浮窗（从任何模式）。 */
  | 'open-float'
  /** 浮窗 ↔ 标签互切：当前是浮窗就回标签，否则打开浮窗。 */
  | 'toggle'
  /** 最小化（只对浮窗有意义；其它模式保持不变）。 */
  | 'minimize'
  /** 从头像还原（只对 minimized 有意义）。 */
  | 'restore'
  /** 回到标签页模式。 */
  | 'back-to-tab'

export const WINDOW_MODES: readonly WindowMode[] = ['tab', 'float', 'minimized']

/**
 * localStorage 键：模式 / 矩形 / 会话抽屉（记不住只是「下次回到默认」，不影响本次会话）。
 *
 * 矩形的键带 `.v2`：第一版浮窗是窄三栏，那时存的矩形是按三栏调的；第二版整窗放网页，
 * 旧矩形读回来只会让窗口比新的默认值小一圈，所以换键让它一次性回到新默认值。
 */
export const MODE_STORAGE_KEY = 'dsh-webin.float.mode'
export const RECT_STORAGE_KEY = 'dsh-webin.float.rect.v2'
/** 会话抽屉是否展开：只存 `'open'`，没有记录 / 其它值都按收起处理。 */
export const DRAWER_STORAGE_KEY = 'dsh-webin.float.drawer'
/** 会话抽屉的宽度（盖在网页右侧，不占布局）。 */
export const DRAWER_WIDTH = 260

export interface FloatRect {
  left: number
  top: number
  width: number
  height: number
}

export interface Viewport {
  width: number
  height: number
}

/** 宿主最终摆放的盒子（CSS 像素，视口坐标）。 */
export interface HostBox {
  left: number
  top: number
  width: number
  height: number
  visible: boolean
}

/** 标签占位符量出来的矩形（`HostRect` 的形状子集）。 */
export interface TabRect {
  left: number
  top: number
  width: number
  height: number
  visible?: boolean
}

/** 浮窗最小尺寸 / 默认尺寸的上限（默认尺寸按视口比例算，再被这里封顶）。 */
export const FLOAT_MIN_WIDTH = 480
export const FLOAT_MIN_HEIGHT = 320
export const FLOAT_DEFAULT_WIDTH = 1280
export const FLOAT_DEFAULT_HEIGHT = 860
/** 默认尺寸占视口的比例：宽 80%、高 82%（第一版是 62% × 72%，网页被挤得看不清）。 */
export const FLOAT_DEFAULT_WIDTH_RATIO = 0.8
export const FLOAT_DEFAULT_HEIGHT_RATIO = 0.82
/** 默认位置离视口右边缘的距离（偏右下，像 QQ）。 */
export const FLOAT_EDGE_MARGIN = 24
/** 拖动时至少留在视口里的宽度 / 高度（保证标题栏还能抓回来）。 */
export const FLOAT_KEEP_VISIBLE_X = 96
export const FLOAT_KEEP_VISIBLE_Y = 36
/** 隐藏时把宿主挪到的 x（不能在视口内）。 */
export const HIDDEN_LEFT = -10000

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/** 从 localStorage 读出来的原始值 → 模式。非法 / 没有 ⇒ `tab`。 */
export function parseMode(value: unknown): WindowMode {
  return typeof value === 'string' && (WINDOW_MODES as readonly string[]).includes(value)
    ? (value as WindowMode)
    : 'tab'
}

/** 模式状态机（纯函数：同样的 (mode, action) 永远得到同样的结果）。 */
export function nextMode(mode: WindowMode, action: ModeAction): WindowMode {
  const current = parseMode(mode)
  switch (action) {
    case 'open-float':
      return 'float'
    case 'toggle':
      return current === 'float' ? 'tab' : 'float'
    case 'minimize':
      return current === 'float' ? 'minimized' : current
    case 'restore':
      return current === 'minimized' ? 'float' : current
    case 'back-to-tab':
      return 'tab'
    default:
      return current
  }
}

/**
 * 浮动按钮专用的三态循环：最小化 → 浮窗 → 标签页 → 最小化。
 * 标题栏的单独按钮继续使用 open-float / back-to-tab / minimize，不受此函数影响。
 */
export function nextCycleMode(mode: WindowMode): WindowMode {
  switch (parseMode(mode)) {
    case 'minimized':
      return 'float'
    case 'float':
      return 'tab'
    case 'tab':
    default:
      return 'minimized'
  }
}

/** 默认矩形：偏右下、占视口约 80% × 82%（封顶 1280 × 860），不小于最小尺寸、不超出视口。 */
export function defaultFloatRect(viewport: Viewport): FloatRect {
  const vw = Math.max(1, finite(viewport?.width) ? viewport.width : 1280)
  const vh = Math.max(1, finite(viewport?.height) ? viewport.height : 800)
  const width = Math.min(
    vw,
    Math.max(FLOAT_MIN_WIDTH, Math.min(FLOAT_DEFAULT_WIDTH, Math.round(vw * FLOAT_DEFAULT_WIDTH_RATIO))),
  )
  const height = Math.min(
    vh,
    Math.max(FLOAT_MIN_HEIGHT, Math.min(FLOAT_DEFAULT_HEIGHT, Math.round(vh * FLOAT_DEFAULT_HEIGHT_RATIO))),
  )
  return {
    left: Math.max(0, Math.round(vw - width - FLOAT_EDGE_MARGIN * 2)),
    top: Math.max(0, Math.round((vh - height) / 2)),
    width,
    height,
  }
}

/**
 * 把矩形收进合法范围：尺寸 ≥ 最小（但 ≤ 视口）、位置保证标题栏还在视口里。
 * 任何一项不是有限数字 ⇒ 默认矩形。
 */
export function clampFloatRect(rect: FloatRect, viewport: Viewport): FloatRect {
  const vw = Math.max(1, finite(viewport?.width) ? viewport.width : 1)
  const vh = Math.max(1, finite(viewport?.height) ? viewport.height : 1)
  if (
    rect === null ||
    typeof rect !== 'object' ||
    !finite(rect.left) ||
    !finite(rect.top) ||
    !finite(rect.width) ||
    !finite(rect.height)
  ) {
    return defaultFloatRect(viewport)
  }
  /** 视口比最小尺寸还小时，以视口为上限（浮窗不能永远比窗口大）。 */
  const width = Math.min(vw, Math.max(Math.min(FLOAT_MIN_WIDTH, vw), rect.width))
  const height = Math.min(vh, Math.max(Math.min(FLOAT_MIN_HEIGHT, vh), rect.height))
  const left = Math.min(Math.max(rect.left, FLOAT_KEEP_VISIBLE_X - width), vw - FLOAT_KEEP_VISIBLE_X)
  const top = Math.min(Math.max(rect.top, 0), Math.max(0, vh - FLOAT_KEEP_VISIBLE_Y))
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    height: Math.round(height),
  }
}

/** 拖动：平移后再收进视口。 */
export function moveFloatRect(
  rect: FloatRect,
  delta: { dx: number; dy: number },
  viewport: Viewport,
): FloatRect {
  return clampFloatRect(
    {
      ...rect,
      left: rect.left + (finite(delta?.dx) ? delta.dx : 0),
      top: rect.top + (finite(delta?.dy) ? delta.dy : 0),
    },
    viewport,
  )
}

/** 从右下角缩放：只改宽高（左上角不动），再收进视口。 */
export function resizeFloatRect(
  rect: FloatRect,
  delta: { dx: number; dy: number },
  viewport: Viewport,
): FloatRect {
  const vw = Math.max(1, finite(viewport?.width) ? viewport.width : 1)
  const vh = Math.max(1, finite(viewport?.height) ? viewport.height : 1)
  const width = Math.min(vw, Math.max(Math.min(FLOAT_MIN_WIDTH, vw), rect.width + (finite(delta?.dx) ? delta.dx : 0)))
  const height = Math.min(vh, Math.max(Math.min(FLOAT_MIN_HEIGHT, vh), rect.height + (finite(delta?.dy) ? delta.dy : 0)))
  /**
   * 右 / 下边缘被拖出视口时往回收一点：缩放柄在右下角，跑到视口外面就抓不回来了
   * （左边仍允许露在外面 —— 那是拖动的自由，不影响缩放柄）。
   */
  const left = rect.left + width > vw ? Math.max(FLOAT_KEEP_VISIBLE_X - width, vw - width) : rect.left
  const top = rect.top + height > vh ? Math.max(0, vh - height) : rect.top
  return clampFloatRect({ left, top, width, height }, viewport)
}

/** localStorage 里的 JSON → 矩形（顺带按当前视口收一遍）。 */
export function parseFloatRect(value: unknown, viewport: Viewport): FloatRect {
  if (typeof value !== 'string' || value === '') return defaultFloatRect(viewport)
  try {
    return clampFloatRect(JSON.parse(value) as FloatRect, viewport)
  } catch {
    return defaultFloatRect(viewport)
  }
}

/**
 * 按下点落在这些元素（或它们里面）时不开始拖动 —— 点击要原样交给它们。
 *
 * 用户真机反馈：「回到标签」「最小化」点了没反应。原因是标题栏整体挂了拖动：
 * 按钮上的 pointerdown 冒泡到标题栏后被 `setPointerCapture` 抓走，
 * pointerup 也改派给标题栏，于是 click 的目标变成标题栏，按钮的 onClick 永远不触发。
 */
export const DRAG_INTERACTIVE_SELECTOR =
  'button,input,select,textarea,a,summary,label,video,audio,iframe,webview,' +
  '[contenteditable]:not([contenteditable="false"]),[role="button"],[role="link"],[role="textbox"],[role="menuitem"],[draggable="true"]'

const DRAG_INTERACTIVE_TAG_NAMES: ReadonlySet<string> = new Set([
  'BUTTON',
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'A',
  'SUMMARY',
  'LABEL',
  'VIDEO',
  'AUDIO',
  'IFRAME',
  'WEBVIEW',
])

/** 事件 target 的最小结构：真实 DOM 的 Element 自带 tagName / isContentEditable / closest。 */
export interface DragTargetLike {
  tagName?: unknown
  isContentEditable?: unknown
  closest?: (selector: string) => unknown
}

/** 这次 pointerdown 要不要开始拖动：落在交互元素上 ⇒ false（让点击照常发生）。 */
export function shouldStartDrag(target: DragTargetLike | null | undefined): boolean {
  if (target === null || target === undefined || typeof target !== 'object') return true
  if (target.isContentEditable === true) return false
  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : ''
  if (DRAG_INTERACTIVE_TAG_NAMES.has(tag)) return false
  if (typeof target.closest === 'function') {
    try {
      if (target.closest(DRAG_INTERACTIVE_SELECTOR) !== null) return false
    } catch {
      /* 宿主不认这个选择器：按「可以拖动」处理，功能不因此失效 */
    }
  }
  return true
}

/** 从 localStorage 读出来的原始值 → 会话抽屉是否展开。只有 `'open'` 算展开（默认收起）。 */
export function parseDrawerOpen(value: unknown): boolean {
  return value === 'open'
}

/** 会话抽屉的开关（纯函数）：`toggle` 取反，`open` / `close` 直接定值。 */
export function nextDrawerOpen(open: boolean, action: 'toggle' | 'open' | 'close'): boolean {
  switch (action) {
    case 'open':
      return true
    case 'close':
      return false
    case 'toggle':
      return !open
    default:
      return open
  }
}

/** 写回 localStorage 的值：展开存 `'open'`，收起不存（默认状态不留键）。 */
export function drawerStorageValue(open: boolean): string | null {
  return open ? 'open' : null
}

/**
 * 三种模式下宿主的盒子。
 *
 *   - `tab`：跟随占位符；占位符不在（标签切走）⇒ 挪出视口 + 不可见。
 *   - `float`：用户矩形，可见。
 *   - `minimized`：挪出视口 + 不可见，但**尺寸保持浮窗大小** —— 还原时网页不用重新布局。
 */
export function hostBoxFor(mode: WindowMode, tab: TabRect | null, float: FloatRect): HostBox {
  if (mode === 'float') {
    return { left: float.left, top: float.top, width: float.width, height: float.height, visible: true }
  }
  if (mode === 'minimized') {
    return { left: HIDDEN_LEFT, top: 0, width: float.width, height: float.height, visible: false }
  }
  if (tab === null || tab.visible === false) {
    return { left: HIDDEN_LEFT, top: 0, width: 800, height: 600, visible: false }
  }
  return { left: tab.left, top: tab.top, width: tab.width, height: tab.height, visible: true }
}

// ---------------------------------------------------------------------------
// 会话列表（浮窗的会话抽屉）
// ---------------------------------------------------------------------------

/** 备注长度上限（字符）。 */
export const NOTE_MAX_LENGTH = 200

/** 一条会话的可展示字段（全部来自 `~/.dsh/webin/sessions/<platform>.json` 的现有字段）。 */
export interface SessionRow {
  /** 会话键：DSH 会话 id，或 `<platform>#<system 指纹>`（默认会话）。 */
  key: string
  /** 可选备注；'' = 没有备注。 */
  note: string
  /** 绑定的网页对话 URL；'' = 还没绑定。 */
  chatUrl: string
  /** 最后活动时间（毫秒时间戳）；0 = 未知。 */
  lastAt: number
  /** 已经发过几条消息。 */
  sentCount: number
}

export interface SessionList {
  rows: SessionRow[]
  problems: string[]
}

/**
 * 备注校验：空 / null ⇒ 清除备注；非字符串、含 NUL、超长 ⇒ problem。
 * 单行输入，所以换行统一压成空格。
 */
export function normalizeNote(value: unknown): { note: string; problem: string } {
  if (value === undefined || value === null) return { note: '', problem: '' }
  if (typeof value !== 'string') return { note: '', problem: '备注应为字符串' }
  if (value.includes('\u0000')) return { note: '', problem: '备注不能包含 NUL 字符' }
  const note = value.replace(/[\r\n\t]+/g, ' ').trim()
  if (note.length > NOTE_MAX_LENGTH) return { note: '', problem: `备注最多 ${NOTE_MAX_LENGTH} 个字符` }
  return { note, problem: '' }
}

/** 单条记录 → `SessionRow`（缺的字段给安全默认值）。 */
function toSessionRow(key: string, raw: unknown, problems: string[]): SessionRow | null {
  if (raw === null || typeof raw !== 'object') {
    problems.push(`${key}：记录不是对象`)
    return null
  }
  const c = raw as { sentCount?: unknown; chatUrl?: unknown; at?: unknown; note?: unknown }
  const note = normalizeNote(c.note)
  if (note.problem !== '') problems.push(`${key}：${note.problem}`)
  return {
    key,
    note: note.note,
    chatUrl: typeof c.chatUrl === 'string' ? c.chatUrl : '',
    lastAt: finite(c.at) && c.at > 0 ? c.at : 0,
    sentCount: finite(c.sentCount) && c.sentCount > 0 ? c.sentCount : 0,
  }
}

/**
 * 解析会话映射文件（`{ "sessions": { "<key>": { sentCount, at, chatUrl?, note? } } }`）。
 *
 * - 文件不是对象 / `sessions` 不是对象 ⇒ 空列表 + problems（**不抛异常**：抽屉要能显示空态）
 * - 坏掉的条目跳过并记 problem，好的照常列出
 * - 按最后活动时间倒序（最近的在最上面）
 */
export function parseSessionFile(value: unknown): SessionList {
  const rows: SessionRow[] = []
  const problems: string[] = []
  if (value === null || typeof value !== 'object') return { rows, problems: ['会话文件不是 JSON 对象'] }
  const sessions = (value as { sessions?: unknown }).sessions
  if (sessions === undefined) return { rows, problems }
  if (sessions === null || typeof sessions !== 'object' || Array.isArray(sessions)) {
    return { rows, problems: ['sessions 不是对象'] }
  }
  for (const [key, raw] of Object.entries(sessions as Record<string, unknown>)) {
    if (key === '') {
      problems.push('存在空的会话键')
      continue
    }
    const row = toSessionRow(key, raw, problems)
    if (row !== null) rows.push(row)
  }
  rows.sort((a, b) => b.lastAt - a.lastAt)
  return { rows, problems }
}

/** host 接口返回的 `sessions` 数组 → `SessionRow[]`（client 侧防御性归一化，坏条目丢弃）。 */
export function normalizeSessionRows(value: unknown): SessionRow[] {
  if (!Array.isArray(value)) return []
  const out: SessionRow[] = []
  for (const raw of value) {
    if (raw === null || typeof raw !== 'object') continue
    const key = (raw as { key?: unknown }).key
    if (typeof key !== 'string' || key === '') continue
    const row = toSessionRow(key, raw, [])
    if (row !== null) out.push(row)
  }
  return out
}

/** 会话抽屉该显示什么：读取中 / 读失败 / 空态 / 列表。 */
export type SessionListState = 'loading' | 'error' | 'empty' | 'list'

export function sessionListState(state: {
  loading?: boolean
  error?: string
  rows?: unknown[]
}): SessionListState {
  if (state.loading === true) return 'loading'
  if (typeof state.error === 'string' && state.error !== '') return 'error'
  if (!Array.isArray(state.rows) || state.rows.length === 0) return 'empty'
  return 'list'
}

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n))

function formatClock(d: Date): string {
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** 「最后活动」的人话：刚刚 / N 分钟前 / N 小时前 / MM-DD HH:mm（本地时间）。 */
export function formatSessionTime(at: number, now: number = Date.now()): string {
  if (!finite(at) || at <= 0) return '时间未知'
  const diff = now - at
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return formatClock(new Date(at))
}

/** 会话键的可读形式：`<platform>#<fingerprint>` 是「默认会话」，其余是 DSH 会话 id。 */
export function displaySessionKey(key: string): string {
  const hash = key.indexOf('#')
  if (hash > 0 && hash < key.length - 1) return `默认会话 · ${key.slice(hash + 1, hash + 9)}`
  return key.length > 14 ? `${key.slice(0, 8)}…${key.slice(-4)}` : key
}

/** 网页对话 URL 的短显示（完整地址放 `title`）。 */
export function shortUrl(url: string, max = 34): string {
  if (typeof url !== 'string' || url === '') return ''
  const bare = url.replace(/^https?:\/\//, '').replace(/\/$/, '')
  return bare.length > max ? `${bare.slice(0, max - 1)}…` : bare
}
