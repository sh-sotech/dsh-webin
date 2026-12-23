/**
 * 登录态判断 —— **host 与 client 共用**。
 *
 * ## 为什么必须共用
 *
 * 两处需要同一个判断：
 *   1. **client**：决定要不要把当前页面存成快照（未登录不覆盖有效快照）
 *   2. **host**：决定要不要把 LDW 模型列给用户（用户要求「已登录才能用 LDW 模型」）
 *
 * 两处判断不一致的后果很具体：
 *   - client 认为已登录存了快照、host 认为没登录 ⇒ 模型一会儿有一会儿没有
 *   - host 认为已登录、client 认为没登录 ⇒ 模型可选但发不出去
 *
 * ## 判据分两层
 *
 * ### 第一层：DeepSeek 的老判据（保留，不能动）
 *
 * DeepSeek 未登录时**也会写 `userToken` 键**，值是 `{"value":null,"__version":"0"}`。
 * 所以不能看键是否存在，必须**解出值**再判断。实测的未登录快照形态：
 *
 *     userToken        = {"value":null,"__version":"0"}
 *     __appKit_userInfo= {"value":{"id":null}}
 *     url              = https://chat.deepseek.com/sign_in
 *
 * 已登录时 `userToken` 是非空字符串（可能被 `{"value":"<token>"}` 包一层），
 * 且 `__appKit_userInfo.value.id` 是 UUID。
 *
 * ### 第二层：其它平台（新增）
 *
 * 原实现只认上面两个键 ⇒ 元宝/豆包/Kimi/千问/清言**永远判未登录**
 * （实测：`~/.dsh/webin/auth/` 里只有 `deepseek.json`，从没写出 `hunyuan.json`）。
 *
 * 每个 provider 可以带一份 `login` 线索（`Provider.login`）：
 *   - `storageKeys`：该平台已知的 localStorage 键
 *   - `cookieNames`：该平台已知的 cookie 名
 *   - `signedInSelectors`：只有登录后页面才有的元素（探针用）
 *   - `authUrlPattern` / `loginFormSelectors`：登录页特征（探针用）
 *
 * 线索缺失时退到**通用启发式**：任何名字像凭据的键/ cookie，只要值是
 * 非空且不像占位符，就认为「有凭据」。宁可宽松（false positive 只是多列一个
 * 模型），**不能太严** —— 太严会让可用平台整个不可选，正是本次要修的缺陷。
 */

/**
 * 单个平台的登录线索。
 *
 * 全部可选；缺项自动退到通用启发式。自定义 provider 也可以写这段
 * （设置页贴 JSON 时带上 `login` 即可）。
 */
export interface LoginHints {
  /** 该平台承载登录态的 localStorage 键（值会按 AppKit 包装解包）。 */
  storageKeys?: string[]
  /** 该平台承载登录态的 cookie 名（大小写不敏感）。 */
  cookieNames?: string[]
  /** 只有已登录页面才渲染的元素选择器。 */
  signedInSelectors?: string[]
  /** 登录页 URL 的正则源。 */
  authUrlPattern?: string
  /** 只有登录页才渲染的元素选择器。 */
  loginFormSelectors?: string[]
  /**
   * 明确**不算**登录凭据的键名 / cookie 名（大小写不敏感）。
   *
   * 用来排除游客态就存在的**匿名设备标识**（元宝的 `hy_user`、`qdid`、
   * `_qimei_fingerprint`，以及游客态就写的 `yb_token` / `yb_user_id`）。
   * 这些名字/值往往长得像凭据，通用启发式会误判成「已登录」，
   * 从而把游客快照存成有效快照、再覆盖真登录态。
   */
  ignoreKeys?: string[]
}

/** 快照的最小形状。 */
export interface AuthSnapshotLike {
  localStorage?: Record<string, string>
  /** `document.cookie` 原文（看不到 httpOnly，但能覆盖一部分站点）。 */
  cookie?: string
  url?: string
  /** 页面探针的结论（新版快照会带；旧的没有）。 */
  probe?: { loggedIn?: boolean }
}

/**
 * 解包 AppKit 的 `{"value":<v>,"__version":"0"}` 包装。
 *
 * ⚠️ 解析失败时**不能把原文当 token** —— 那样 `"{broken"` 这种畸形值
 * 会被当成有效 token（非空字符串），于是坏快照又能覆盖好快照。
 * 只有**看起来像 JSON 却解析失败**的才返回 undefined；
 * 真正的裸 token（不以 `{` 开头）才按原文返回。
 */
export function unwrapAppKit(raw: string | undefined): unknown {
  if (typeof raw !== 'string' || raw === '') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  /** JSON 的空值字面量：`"null"` / `"undefined"` 都不是 token。 */
  if (trimmed === 'null' || trimmed === 'undefined') return undefined
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    /** 裸字符串 token（旧版页面可能这样存）。 */
    return trimmed
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed !== null && typeof parsed === 'object' && 'value' in (parsed as object)) {
      return (parsed as { value: unknown }).value
    }
    return parsed
  } catch {
    /** 像 JSON 但解析失败 ⇒ 视为无效，绝不 fallback 成原文。 */
    return undefined
  }
}

/** 名字像凭据的 localStorage 键（通用启发式，大小写不敏感）。 */
const GENERIC_STORAGE_KEY =
  /(token|session|passport|ticket|credential|uid|skey|user_?id|userinfo|(^|[_.-])(auth|user)([_.-]|$))/i

/** 名字像凭据的 cookie（通用启发式）。 */
const GENERIC_COOKIE_NAME = /(session|token|auth|uid|user|passport|ticket|skey|sid|uuid|uin)/i

/** 显式凭据键允许的最短值（用户名/数字 id 也可能很短）。 */
const MIN_EXPLICIT_SECRET = 1
/** 通用启发式要求的长度：避免把 `true` / `guest` 这类占位值当凭据。 */
const MIN_GENERIC_SECRET = 5
/** cookie 值通常更长（session id）。 */
const MIN_GENERIC_COOKIE = 8

/** 明显是「未登录」占位符的值，不能算凭据。 */
const NOT_A_SECRET = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'none',
  'guest',
  'anonymous',
  'unknown',
  '0',
  '-1',
])

/** 匿名设备标识的值形状（如 `a_did_<hex>`）。游客态就存在，不是登录凭据。 */
const DEVICE_ID_VALUE = /^a_did_/i

/** 值是否是匿名设备标识（游客态就存在，不能当登录凭据）。 */
function isAnonymousDeviceId(value: string): boolean {
  return DEVICE_ID_VALUE.test(value.trim())
}

/** 字符串值是否像一份真凭据（非空、不太短、不是占位符）。 */
function secretLike(raw: unknown, min: number): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed.length < min) return false
  if (NOT_A_SECRET.has(trimmed.toLowerCase())) return false
  /** 匿名设备 id 不是凭据：游客态就有，值再长也不算登录。 */
  if (isAnonymousDeviceId(trimmed)) return false
  return true
}

/** 对象里是否带 id 类字段（`userInfo` 这类包装的常见形状）。 */
function hasIdentifyingField(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  for (const key of ['id', 'uid', 'userId', 'user_id', 'uid_str']) {
    const field = record[key]
    if (secretLike(field, MIN_EXPLICIT_SECRET)) return true
    if (typeof field === 'number' && field > 0) return true
  }
  return false
}

/**
 * 解包后的 localStorage 值是否像登录凭据。
 *
 * 认三种形状：裸字符串（token）、`{"value":"..."}` 包装、
 * `{"value":{"id":"..."}}` 或扁平 `{"id":"..."}`（用户信息）。
 */
function storageValueLooksLikeLogin(raw: string | undefined): boolean {
  if (typeof raw !== 'string' || raw.trim() === '') return false
  const value = unwrapAppKit(raw)
  if (typeof value === 'string') return secretLike(value, MIN_GENERIC_SECRET)
  if (typeof value === 'number') return value > 0
  return hasIdentifyingField(value)
}

/**
 * cookie 串里是否有像登录凭据的条目。
 *
 * @param cookie - `document.cookie` 或由 `name=value` 拼出来的片段
 * @param names - 该平台已知的 cookie 名（给了就额外按名匹配；通用启发式仍生效）
 * @param ignore - 明确不算凭据的 cookie 名（游客态的匿名设备标识）
 */
export function cookieHasCredential(
  cookie: string | undefined,
  names?: readonly string[],
  ignore?: readonly string[],
): boolean {
  if (typeof cookie !== 'string' || cookie.trim() === '') return false
  const wanted = new Set((names ?? []).map((n) => n.toLowerCase()))
  const ignored = new Set((ignore ?? []).map((n) => n.toLowerCase()))
  for (const piece of cookie.split(';')) {
    const eq = piece.indexOf('=')
    if (eq <= 0) continue
    const name = piece.slice(0, eq).trim().toLowerCase()
    const value = piece.slice(eq + 1).trim()
    if (name === '' || value === '') continue
    /** 明确排除的匿名设备标识，两个判据都跳过。 */
    if (ignored.has(name)) continue
    if (wanted.has(name) && secretLike(value, MIN_EXPLICIT_SECRET)) return true
    if (GENERIC_COOKIE_NAME.test(name) && secretLike(value, MIN_GENERIC_COOKIE)) return true
  }
  return false
}

/**
 * 这份快照看起来「确实登录了」吗？
 *
 * 判据（任一成立即算已登录）：
 *   1. DeepSeek 老判据：`userToken` 解包后是非空字符串，或
 *      `__appKit_userInfo` 解包后 `.id` 是非空字符串
 *   2. provider 显式列出的 `storageKeys` 里有一个像凭据
 *   3. provider 显式列出的 `cookieNames` 命中
 *   4. 通用启发式：任何名字像凭据的 localStorage 键 / cookie 有像凭据的值
 *      （`ignoreKeys` 里列出的键/ cookie 名——游客态的匿名设备标识——一律跳过）
 *   5. 页面探针自己判定 `loggedIn === true`（探针已经过负面证据过滤）
 *
 * ⚠️ 只认**正面**证据：`probe.loggedIn === false` **不会**否决上面的凭据判据 ——
 * 探针是启发式的，误报未登录正是本次要修的缺陷（否则快照永远写不出来）。
 */
export function snapshotLooksLoggedIn(snapshot: AuthSnapshotLike, hints?: LoginHints): boolean {
  const ls = snapshot.localStorage ?? {}
  /** 明确不算凭据的键名 / cookie 名（大小写不敏感）。 */
  const ignored = new Set((hints?.ignoreKeys ?? []).map((k) => k.toLowerCase()))

  // ---- 1) DeepSeek 老判据（保留兼容，同时复用匿名设备/占位符过滤） ----
  const token = unwrapAppKit(ls.userToken)
  if (typeof token === 'string' && secretLike(token, MIN_EXPLICIT_SECRET)) return true

  const info = unwrapAppKit(ls['__appKit_userInfo'])
  if (info !== null && typeof info === 'object') {
    const id = (info as { id?: unknown }).id
    if (typeof id === 'string' && id.trim() !== '') return true
  }

  // ---- 2) provider 显式 localStorage 键 ----
  for (const key of hints?.storageKeys ?? []) {
    if (ignored.has(key.toLowerCase())) continue
    if (storageValueLooksLikeLogin(ls[key])) return true
  }

  // ---- 3) 平台 cookie ----
  if (cookieHasCredential(snapshot.cookie, hints?.cookieNames, hints?.ignoreKeys)) return true

  // ---- 4) 通用启发式 ----
  for (const key of Object.keys(ls)) {
    if (!GENERIC_STORAGE_KEY.test(key)) continue
    if (ignored.has(key.toLowerCase())) continue
    if (storageValueLooksLikeLogin(ls[key])) return true
  }
  if (cookieHasCredential(snapshot.cookie, undefined, hints?.ignoreKeys)) return true

  // ---- 5) 探针结论（只认 true） ----
  if (snapshot.probe?.loggedIn === true) return true

  return false
}

/**
 * 从原始快照文本判断登录态（**不抛错**）。
 *
 * 坏 JSON 一律视为「未登录」而不是崩溃 —— 配置文件坏了不能让插件挂掉。
 */
export function snapshotTextLooksLoggedIn(text: string | undefined, hints?: LoginHints): boolean {
  if (typeof text !== 'string' || text.trim() === '') return false
  try {
    const parsed = JSON.parse(text) as AuthSnapshotLike
    if (parsed === null || typeof parsed !== 'object') return false
    return snapshotLooksLoggedIn(parsed, hints)
  } catch {
    return false
  }
}
