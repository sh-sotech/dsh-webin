#!/usr/bin/env node
/**
 * verify-float —— 浮窗（QQ 式中间层）的离线回归。
 *
 * ## 验证什么
 *
 * 浮窗的界面部分（拖动 / 缩放 / 会话抽屉 / 头像）要真机点，离线能钉住的是它脚下的三块：
 *
 *   1. 纯函数（`src/shared/float-window.ts`，从 lib/index.js 导入）：模式状态机、
 *      浮窗矩形的默认值 / 收边 / 拖动 / 缩放、三种模式下宿主的盒子、备注校验、
 *      会话文件解析、会话抽屉的四种显示状态、抽屉开关、时间与键的可读形式
 *   2. host 接口：`GET /sessions/<platform>`（空态 / 列表 / 坏文件 / 非法平台名）、
 *      `PUT /sessions/<platform>`（写备注 / 清备注 / 各种非法输入 / 会话不存在），
 *      以及**备注能在发送链路的下一次落盘后存活**（跑真实的一轮对话，不是手写文件）
 *   3. 静态：client 产物里有浮窗的样式类与持久化键（第一版的常驻分栏样式已移除）；源码里 guest 容器仍是
 *      **无条件渲染**的那一行（它是「切模式不重载网页」的前提）；README 有文档
 *
 * ## 怎么做到不碰用户真实的状态
 *
 * 插件状态目录由 `isolate()` 的 `DSH_HOME` 隔离到临时目录，会话文件写在那里。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { isolate } from './lib/isolate.mjs'
import { makeCall, makeCtx, nextSession, prepareState } from './lib/adapter-harness.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const API = '/dsh-webin/api'

let pass = 0
let fail = 0
function check(name, actual, expected) {
  if (arguments.length < 3) expected = true
  const ok = actual === expected
  if (ok) {
    pass += 1
    console.log(`  OK   ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name} — 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const tmp = mkdtempSync(join(tmpdir(), 'webin-float-'))
const cleanupState = await prepareState(isolate, 'webin-float', { userOnly: true })
const sessionsDir = join(process.env.DSH_HOME, 'webin', 'sessions')
mkdirSync(sessionsDir, { recursive: true })
const sessionsFile = (platform) => join(sessionsDir, `${platform}.json`)
const readSessions = (platform) =>
  existsSync(sessionsFile(platform)) ? JSON.parse(readFileSync(sessionsFile(platform), 'utf8')) : undefined

const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
const { apply } = mod
const sharedSrc = readFileSync(join(ROOT, 'src', 'shared', 'float-window.ts'), 'utf8')
/**
 * 纯函数直接从源码转译后加载（与 verify-useronly 测 checkConfig 同一做法）：
 * 这样 client 专用的格式化函数也测得到，不必为了测试把它们从 host 入口再导出一遍。
 */
let pure = {}
try {
  const ts = (await import('typescript')).default
  const js = ts.transpileModule(sharedSrc, { compilerOptions: { target: 99, module: 1 } }).outputText
  const m = { exports: {} }
  runInNewContext(js, { module: m, exports: m.exports, console })
  pure = m.exports
} catch (error) {
  console.log(`  （纯函数源码转译失败：${error?.message ?? error}）`)
}
const {
  parseMode,
  nextCycleMode,
  nextMode,
  defaultFloatRect,
  clampFloatRect,
  moveFloatRect,
  resizeFloatRect,
  parseFloatRect,
  hostBoxFor,
  normalizeNote,
  parseSessionFile,
  sessionListState,
  normalizeSessionRows,
  formatSessionTime,
  displaySessionKey,
  drawerStorageValue,
  shortUrl,
  shouldStartDrag,
  parseDrawerOpen,
  nextDrawerOpen,
  DRAWER_WIDTH,
} = pure
const pureOk = typeof parseMode === 'function'
if (!pureOk) {
  check('纯函数可从源码转译加载（typescript 是 devDependency）', false)
  console.log(`结果：${pass} 通过 / ${fail} 失败`)
  cleanupState()
  rmSync(tmp, { recursive: true, force: true })
  process.exit(1)
}
check('host 入口再导出了纯函数（离线脚本可直接用）', ['hostBoxFor', 'parseSessionFile', 'normalizeNote', 'nextMode'].every((n) => typeof mod[n] === 'function'), true)
const { ctx, routes, adapters } = makeCtx()
await apply(ctx)
const route = [...routes.values()].find((r) => r.path === API)
const adapter = adapters.get('webin-deepseek')

const call = (method, url, body) => makeCall(route.handler, method, url, body)

/**
 * 跑一轮并把 `result` 当作页面交回的结果（时序与测试台的 runRound 一致）。
 */
async function turn(result, opts = {}) {
  const sessionId = opts.sessionId ?? nextSession('float')
  const stream = adapter.stream({
    provider: 'webin-deepseek',
    model: 'ldw-fast',
    messages: opts.messages ?? [{ role: 'user', content: '你好' }],
    sessionId,
  })
  const iter = stream[Symbol.asyncIterator]()
  const first = iter.next()
  await sleep(150)
  const claimed = await call('GET', `${API}/job/next?platform=deepseek&session=${encodeURIComponent(sessionId)}`)
  const job = claimed.json?.job
  if (job === null || job === undefined) {
    await first.catch(() => undefined)
    throw new Error('没领到任务（派发没发生）')
  }
  await call('PUT', `${API}/job/${job.id}/result`, JSON.stringify(result))
  const chunks = []
  let r = await first
  while (r.done !== true) {
    chunks.push(r.value)
    r = await iter.next()
  }
  return { sessionId, chunks }
}

const VP = { width: 1280, height: 800 }
const FLOAT = { left: 300, top: 120, width: 900, height: 600 }

// ── [1] 纯函数 ──────────────────────────────────────────────────────────────
console.log('[1] 模式状态机（parseMode / nextMode）')
check('没有记录 ⇒ tab（老用户默认不变）', parseMode(null), 'tab')
check('记录 float ⇒ float', parseMode('float'), 'float')
check('记录 minimized ⇒ minimized', parseMode('minimized'), 'minimized')
check('大小写不对 ⇒ tab', parseMode('FLOAT'), 'tab')
check('非字符串 ⇒ tab', parseMode(42), 'tab')
check('tab + open-float ⇒ float', nextMode('tab', 'open-float'), 'float')
check('minimized + open-float ⇒ float', nextMode('minimized', 'open-float'), 'float')
check('tab + toggle ⇒ float', nextMode('tab', 'toggle'), 'float')
check('float + toggle ⇒ tab', nextMode('float', 'toggle'), 'tab')
check('minimized + toggle ⇒ float（不回标签）', nextMode('minimized', 'toggle'), 'float')
check('float + minimize ⇒ minimized', nextMode('float', 'minimize'), 'minimized')
check('tab + minimize ⇒ tab（标签模式没有「最小化」）', nextMode('tab', 'minimize'), 'tab')
check('minimized + restore ⇒ float', nextMode('minimized', 'restore'), 'float')
check('float + back-to-tab ⇒ tab', nextMode('float', 'back-to-tab'), 'tab')
check('未知动作 ⇒ 保持原模式', nextMode('minimized', 'no-such-action'), 'minimized')
check('三态循环：最小化 → 浮窗', nextCycleMode('minimized'), 'float')
check('三态循环：浮窗 → 标签页', nextCycleMode('float'), 'tab')
check('三态循环：标签页 → 最小化', nextCycleMode('tab'), 'minimized')

console.log('[2] 浮窗矩形（默认值 / 收边 / 拖动 / 缩放 / 持久化解析）')
const def = defaultFloatRect(VP)
check('默认宽 = 80% 视口（1280 ⇒ 1024）', def.width, 1024)
check('默认高 = 82% 视口（800 ⇒ 656）', def.height, 656)
check('默认靠右（离右边缘 2×24）', def.left, 1280 - 1024 - 48)
check('默认垂直居中', def.top, Math.round((800 - 656) / 2))
const big = defaultFloatRect({ width: 1920, height: 1080 })
check('大视口：宽封顶 1280', big.width, 1280)
check('大视口：高封顶 860', big.height, 860)
const tiny = defaultFloatRect({ width: 400, height: 300 })
check('视口比最小尺寸还小 ⇒ 宽不超出视口', tiny.width, 400)
check('视口比最小尺寸还小 ⇒ 高不超出视口', tiny.height, 300)
check('非有限数字 ⇒ 默认矩形', clampFloatRect({ left: NaN, top: 1, width: 100, height: 100 }, VP).width, def.width)
const far = clampFloatRect({ left: 5000, top: -900, width: 5000, height: 5000 }, { width: 1000, height: 700 })
check('超大的矩形 ⇒ 宽夹到视口宽', far.width, 1000)
check('拖太靠右 ⇒ 至少留 96px 在视口里', far.left, 1000 - 96)
check('拖太靠上 ⇒ top 不小于 0', far.top, 0)
const moved = moveFloatRect({ left: 100, top: 100, width: 600, height: 400 }, { dx: -5000, dy: 5000 }, VP)
check('拖到左边外面 ⇒ 左边缘停在 96 - 宽', moved.left, 96 - 600)
check('拖到下边外面 ⇒ 顶边停在 视口高 - 36', moved.top, 800 - 36)
check('拖动不改尺寸', moved.width, 600)
const resized = resizeFloatRect({ left: 100, top: 100, width: 600, height: 400 }, { dx: -5000, dy: 5000 }, VP)
check('缩小到极限 ⇒ 最小宽 480', resized.width, 480)
check('放大到极限 ⇒ 高不超过视口', resized.height, 800)
check('下边缘被拖出视口 ⇒ 顶边收到 0（缩放柄留在视口里）', resized.top, 0)
const wide = resizeFloatRect({ left: 800, top: 100, width: 400, height: 400 }, { dx: 5000, dy: 0 }, VP)
check('右边缘被拖出视口 ⇒ 左边收到 视口宽 - 宽', wide.left, 1280 - wide.width)
const small = resizeFloatRect({ left: 100, top: 100, width: 600, height: 400 }, { dx: -50, dy: 50 }, VP)
check('没出视口时缩放不动左上角', `${small.left},${small.top},${small.width},${small.height}`, '100,100,550,450')
check('空串 ⇒ 默认矩形', parseFloatRect('', VP).width, def.width)
check('不是 JSON ⇒ 默认矩形', parseFloatRect('not json', VP).top, def.top)
const stored = parseFloatRect(JSON.stringify({ left: 10, top: 20, width: 500, height: 400 }), VP)
check('合法记录 ⇒ 原样读回', `${stored.left},${stored.top},${stored.width},${stored.height}`, '10,20,500,400')
check('记录超出视口 ⇒ 读回时收边', parseFloatRect(JSON.stringify({ left: 99999, top: 0, width: 500, height: 400 }), VP).left, 1280 - 96)

console.log('[3] 三种模式下宿主的盒子（hostBoxFor）')
const TAB = { left: 5, top: 66, width: 700, height: 500, visible: true }
const boxFloat = hostBoxFor('float', null, FLOAT)
check('float：不依赖标签占位符，按浮窗矩形显示', `${boxFloat.left},${boxFloat.top},${boxFloat.visible}`, '300,120,true')
const boxMin = hostBoxFor('minimized', TAB, FLOAT)
check('minimized：挪出视口', boxMin.left < -9999, true)
check('minimized：不可见', boxMin.visible, false)
check('minimized：保持浮窗尺寸（还原不用重排）', `${boxMin.width},${boxMin.height}`, '900,600')
const boxNoTab = hostBoxFor('tab', null, FLOAT)
check('tab：占位符不在 ⇒ 800×600 隐藏（与改动前一致）', `${boxNoTab.left},${boxNoTab.width},${boxNoTab.height},${boxNoTab.visible}`, '-10000,800,600,false')
check('tab：占位符不可见 ⇒ 隐藏', hostBoxFor('tab', { ...TAB, visible: false }, FLOAT).visible, false)
const boxTab = hostBoxFor('tab', TAB, FLOAT)
check('tab：跟随占位符', `${boxTab.left},${boxTab.top},${boxTab.width},${boxTab.height},${boxTab.visible}`, '5,66,700,500,true')

console.log('[4] 备注校验（normalizeNote）')
check('null ⇒ 清除', normalizeNote(null).note, '')
check('首尾空白去掉', normalizeNote('  甲  ').note, '甲')
check('换行 / 制表符压成空格（单行输入）', normalizeNote('甲\n乙\t丙').note, '甲 乙 丙')
check('非字符串 ⇒ problem', normalizeNote(42).problem, '备注应为字符串')
check('含 NUL ⇒ problem', normalizeNote('a\u0000b').problem, '备注不能包含 NUL 字符')
check('201 字 ⇒ problem', normalizeNote('x'.repeat(201)).problem, '备注最多 200 个字符')
check('200 字 ⇒ 合法', normalizeNote('x'.repeat(200)).problem, '')

console.log('[5] 会话文件解析与右栏状态')
check('文件不是对象 ⇒ 空列表 + 说明', JSON.stringify(parseSessionFile(null)), JSON.stringify({ rows: [], problems: ['会话文件不是 JSON 对象'] }))
const parsed = parseSessionFile({
  sessions: {
    a: { sentCount: 2, at: 2000, chatUrl: 'https://x.test/a', note: '旧' },
    b: { sentCount: 1, at: 3000 },
    c: '坏记录',
  },
})
check('按最后活动时间倒序', parsed.rows.map((r) => r.key).join(','), 'b,a')
check('坏记录跳过并记 problem', parsed.problems.join(';'), 'c：记录不是对象')
check('字段原样带出', `${parsed.rows[1].note}|${parsed.rows[1].chatUrl}|${parsed.rows[1].sentCount}`, '旧|https://x.test/a|2')
check('sessions 是数组 ⇒ problem', parseSessionFile({ sessions: [] }).problems.join(';'), 'sessions 不是对象')
check('host 返回的坏条目被丢弃（client 侧归一化）', normalizeSessionRows([{ key: 'k', at: 1 }, null, { note: 'x' }]).length, 1)
check('状态：读取中优先', sessionListState({ loading: true, error: 'e', rows: [] }), 'loading')
check('状态：读失败', sessionListState({ loading: false, error: 'e', rows: [] }), 'error')
check('状态：空态', sessionListState({ loading: false, error: '', rows: [] }), 'empty')
check('状态：列表', sessionListState({ loading: false, error: '', rows: [{ key: 'k' }] }), 'list')
const now = Date.now()
check('时间：0 ⇒ 时间未知', formatSessionTime(0, now), '时间未知')
check('时间：不到 1 分钟 ⇒ 刚刚', formatSessionTime(now - 10_000, now), '刚刚')
check('时间：2 分钟前', formatSessionTime(now - 120_000, now), '2 分钟前')
check('时间：2 小时前', formatSessionTime(now - 7_200_000, now), '2 小时前')
check('时间：更早 ⇒ MM-DD HH:mm', formatSessionTime(new Date(2026, 0, 5, 8, 9).getTime(), new Date(2026, 0, 7, 8, 9).getTime()), '01-05 08:09')
check('会话键：默认会话显示指纹前 8 位', displaySessionKey('deepseek#abcdef123456'), '默认会话 · abcdef12')
check('会话键：长 id 首 8 … 末 4', displaySessionKey('sess-1234567890abcdef'), 'sess-123…cdef')
check('会话键：短的原样显示', displaySessionKey('abc'), 'abc')
check('地址：去掉协议头', shortUrl('https://chat.deepseek.com/a/chat/s/x'), 'chat.deepseek.com/a/chat/s/x')
check('地址：空 ⇒ 空', shortUrl(''), '')
check('地址：太长 ⇒ 截断加省略号', shortUrl('https://x.test/' + 'a'.repeat(60)), `x.test/${'a'.repeat(26)}…`)

// ── [2] host 接口 ───────────────────────────────────────────────────────────
console.log('[6] GET /sessions/<platform>：空态 / 列表 / 非法平台名 / 坏文件')
const empty = await call('GET', `${API}/sessions/deepseek`)
check('还没有会话文件 ⇒ 200 + 空数组（不是错误）', `${empty.status}|${empty.json?.ok}|${JSON.stringify(empty.json?.sessions)}`, '200|true|[]')
const bad = await call('GET', `${API}/sessions/a%20b`)
check('平台名带空格 ⇒ 400 invalid platform', `${bad.status}|${bad.json?.reason}`, '400|invalid platform')
writeFileSync(
  sessionsFile('deepseek'),
  JSON.stringify({
    sessions: {
      'deepseek#abc': { sentCount: 3, at: 1700000000000, chatUrl: 'https://chat.deepseek.com/a/chat/s/x', note: '旧备注' },
      'sess-2': { sentCount: 1, at: 1700001000000 },
    },
  }),
  'utf8',
)
const list = await call('GET', `${API}/sessions/deepseek`)
check('列表按最后活动倒序', list.json?.sessions?.map((r) => r.key).join(','), 'sess-2,deepseek#abc')
check('条目带备注 / 网页对话地址 / 已发条数', JSON.stringify(list.json?.sessions?.[1]), JSON.stringify({ key: 'deepseek#abc', note: '旧备注', chatUrl: 'https://chat.deepseek.com/a/chat/s/x', lastAt: 1700000000000, sentCount: 3 }))
check('没有问题时不带 problems 字段', 'problems' in (list.json ?? {}), false)
writeFileSync(sessionsFile('qwen'), 'not json', 'utf8')
const broken = await call('GET', `${API}/sessions/qwen`)
check('坏文件 ⇒ 200 + 空列表 + problems（不抛异常）', `${broken.status}|${broken.json?.sessions?.length}|${String(broken.json?.problems?.[0]).startsWith('读取失败')}`, '200|0|true')

console.log('[7] PUT /sessions/<platform>：写备注 / 清备注 / 非法输入 / 会话不存在')
const put = (platform, body) => call('PUT', `${API}/sessions/${platform}`, typeof body === 'string' ? body : JSON.stringify(body))
const okPut = await put('deepseek', { key: 'sess-2', note: '  新备注\n第二行 ' })
check('写备注 ⇒ 200，压成单行并去空白', `${okPut.status}|${okPut.json?.note}`, '200|新备注 第二行')
const afterPut = readSessions('deepseek').sessions['sess-2']
check('文件里写进了备注', afterPut.note, '新备注 第二行')
check('其它字段不动（时间 / 已发条数）', `${afterPut.at}|${afterPut.sentCount}`, '1700001000000|1')
const clear = await put('deepseek', { key: 'sess-2', note: '' })
check('空串 ⇒ 清除备注', `${clear.status}|${clear.json?.note}`, '200|')
check('清除后条目上没有 note 字段', 'note' in readSessions('deepseek').sessions['sess-2'], false)
check('不是 JSON ⇒ 400 invalid-json', (await put('deepseek', 'not json')).json?.reason, 'invalid-json')
check('JSON 是 null ⇒ 400（不当成 500）', (await put('deepseek', 'null')).status, 400)
check('缺 key ⇒ 400', (await put('deepseek', { note: 'x' })).json?.reason, 'missing platform/key')
check('备注是数字 ⇒ 400', (await put('deepseek', { key: 'sess-2', note: 42 })).json?.reason, '备注应为字符串')
check('备注含 NUL ⇒ 400', (await put('deepseek', { key: 'sess-2', note: 'a\u0000b' })).status, 400)
check('备注超长 ⇒ 400', (await put('deepseek', { key: 'sess-2', note: 'x'.repeat(201) })).status, 400)
check('会话不存在 ⇒ 404（不凭空造会话）', (await put('deepseek', { key: 'no-such-session', note: 'x' })).status, 404)
check('平台还没有会话文件 ⇒ 404', (await put('kimi', { key: 'k', note: 'x' })).status, 404)
check('非法平台名 ⇒ 400', (await put('a%2Fb', { key: 'k', note: 'x' })).status, 400)

console.log('[8] 备注在发送链路的下一次落盘后仍存活（跑真实的一轮）')
const sid = 'float-note-session'
await turn({ text: '第一轮回复', think: '', status: 'finished' }, { sessionId: sid })
const firstRow = (await call('GET', `${API}/sessions/deepseek`)).json.sessions.find((r) => r.key === sid)
check('一轮之后出现该会话', firstRow !== undefined, true)
check('已发 1 条', firstRow?.sentCount, 1)
await put('deepseek', { key: sid, note: 'keep me' })
await turn(
  { text: '第二轮回复', think: '', status: 'finished' },
  { sessionId: sid, messages: [{ role: 'user', content: '你好' }, { role: 'user', content: '第二问' }] },
)
const secondRow = (await call('GET', `${API}/sessions/deepseek`)).json.sessions.find((r) => r.key === sid)
check('第二轮之后已发 2 条', secondRow?.sentCount, 2)
check('第二轮落盘后备注还在', secondRow?.note, 'keep me')
check('列表里最近的会话排在最前', (await call('GET', `${API}/sessions/deepseek`)).json.sessions[0].key, sid)

// ── [3] 静态 ────────────────────────────────────────────────────────────────
console.log('[9] 静态：client 产物与源码')
const clientLib = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
const clientSrc = readFileSync(join(ROOT, 'src', 'client', 'index.ts'), 'utf8')
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
for (const cls of ['.webin-title', '.webin-body', '.webin-center', '.webin-drawer', '.webin-drawer-h', '.webin-sess', '.webin-resize', '.webin-avatar']) {
  check(`产物有样式 ${cls}`, clientLib.includes(cls + '{') || clientLib.includes(cls + ','), true)
}
for (const gone of ['.webin-side', '.webin-plat']) {
  check(`第一版的常驻分栏样式已移除：产物里没有 ${gone}`, clientLib.includes(gone), false)
}
check('产物有浮窗模式的样式钩子', clientLib.includes('.webin-host.webin-float'), true)
check('产物有模式 / 矩形 / 抽屉的持久化键', ['dsh-webin.float.mode', 'dsh-webin.float.rect', 'dsh-webin.float.drawer'].every((k) => clientLib.includes(k)), true)
check('矩形的键升到 v2（第一版按三栏存的矩形不再读回）', clientLib.includes('dsh-webin.float.' + 'rect.v2'), true)
check('产物有「+」菜单的浮窗开关', clientLib.includes('toggleFloat'), true)
const guestLine = "createElement('div', { className: 'webin-guest', key: 'guest', ref: guestRef })"
check('guest 容器仍是源码里无条件渲染的同一行（切模式不重载网页的前提）', clientSrc.split(guestLine).length, 2)
check('浮窗模式不隐藏输入框', clientSrc.includes("applyComposerHidden(composerHidden && visible && mode === 'tab')"), true)
check('宿主盒子只由 hostBoxFor 计算', clientSrc.includes('const box = hostBoxFor(mode, rect, floatRect)'), true)
check('README 有浮窗文档', /浮窗/.test(readme), true)

// ── [10] 拖动不劫持按钮 + 最小化头像 ──────────────────────────────────────────
console.log('[10] 拖动不劫持按钮（用户真机反馈：「回到标签」「最小化」点了没反应）')
check('按在按钮上 ⇒ 不拖动', shouldStartDrag({ tagName: 'BUTTON', closest: () => ({}) }), false)
check('按在按钮里的文字容器上 ⇒ 不拖动', shouldStartDrag({ tagName: 'SPAN', closest: () => ({}) }), false)
check('按在输入框 / 下拉 / 文本域 / 链接上 ⇒ 不拖动', ['INPUT', 'SELECT', 'TEXTAREA', 'A'].every((t) => shouldStartDrag({ tagName: t }) === false), true)
check('按在可编辑区域 ⇒ 不拖动', shouldStartDrag({ tagName: 'DIV', isContentEditable: true }), false)
check('按在标题文字上 ⇒ 拖动', shouldStartDrag({ tagName: 'SPAN', closest: () => null }), true)
check('按在标题栏空白处 ⇒ 拖动', shouldStartDrag({ tagName: 'DIV', closest: () => null }), true)
check('按在缩放柄上 ⇒ 拖动', shouldStartDrag({ tagName: 'DIV', closest: () => null }), true)
check('closest 抛错（宿主不认选择器）⇒ 仍可拖动', shouldStartDrag({ tagName: 'DIV', closest: () => { throw new Error('bad selector') } }), true)
check('target 缺失 / 非对象 ⇒ 拖动', [null, undefined, 'x', 3].every((t) => shouldStartDrag(t) === true), true)
check('小写标签名也认', shouldStartDrag({ tagName: 'button', closest: () => null }), false)
check(
  'startDrag 先判断该不该拖，再 preventDefault / 抓指针',
  /if \(!shouldStartDrag\(e\.target[^)]*\)\) return\s*\n\s*e\.preventDefault\(\)/.test(clientSrc),
  true,
)
check(
  '「回到标签」⇒ setMode(\'tab\') 并切回网页版对话标签',
  /key: 'tab',[\s\S]{0,260}?setMode\('tab'\)[\s\S]{0,160}?openWebinTab\(\)/.test(clientSrc),
  true,
)
check('「最小化」⇒ setMode(\'minimized\')', /key: 'min',[\s\S]{0,260}?setMode\('minimized'\)/.test(clientSrc), true)
check(
  '三态头像在三种模式都显示，并按循环切换',
  /key: 'avatar',[\s\S]{0,220}?style: \{ display: 'block' \}[\s\S]{0,500}?nextCycleMode\(modeRef\.current\)/.test(clientSrc),
  true,
)
check(
  '头像是相对视口的 fixed，并自己声明可见（宿主隐藏时仍露出）',
  /\.webin-avatar\{[^}]*position:fixed[^}]*\}/.test(clientSrc) && /\.webin-avatar\{[^}]*visibility:visible[^}]*\}/.test(clientSrc),
  true,
)
/**
 * 固定定位的头像只有在「宿主不是它的包含块」时才相对视口定位。
 * 宿主一旦带 transform / filter / contain / perspective，头像就会跟着宿主挪到屏幕外（最小化时宿主在 -10000px）。
 */
for (const rule of ['\\.webin-host\\{', '\\.webin-host\\.webin-float\\{']) {
  const block = (clientSrc.match(new RegExp(rule + '[^}]*\\}')) ?? [''])[0]
  check(`宿主样式 ${rule.replace(/\\/g, '')}…} 不含 transform / filter / contain / perspective`, /transform|filter|contain|perspective/.test(block), false)
}
check('空态文案说明了会话从哪来、为什么现在没有', clientSrc.includes('这里只记录「经 DSH 发出」的对话') && clientSrc.includes('直接在网页里聊的对话不会记进来'), true)

// ── [11] 会话抽屉（第二版：整窗放网页，会话列表从右侧盖出来） ──────────────────
console.log('[11] 会话抽屉：默认收起 / 开关 / 记忆（用户反馈第一版「字体大、UI 挤在一起」）')
check('没有记录 ⇒ 收起', parseDrawerOpen(null), false)
check("记录 'open' ⇒ 展开", parseDrawerOpen('open'), true)
check('其它值（大小写 / 数字 / true / 空串）⇒ 收起', ['OPEN', '1', 1, true, ''].every((v) => parseDrawerOpen(v) === false), true)
check('收起 + toggle ⇒ 展开', nextDrawerOpen(false, 'toggle'), true)
check('展开 + toggle ⇒ 收起', nextDrawerOpen(true, 'toggle'), false)
check('open / close 直接定值', `${nextDrawerOpen(false, 'open')},${nextDrawerOpen(true, 'close')}`, 'true,false')
check('未知动作 ⇒ 保持', nextDrawerOpen(true, 'no-such-action'), true)
check('展开才写存储值；收起返回 null（不留键）', `${drawerStorageValue(true)},${drawerStorageValue(false)}`, 'open,null')
check('抽屉宽度常量是 260', DRAWER_WIDTH, 260)
check(
  '标题栏「会话」按钮用 nextDrawerOpen 取反',
  /key: 'drawer',[\s\S]{0,320}?onClick: \(\) => setDrawerOpen\(\(prev\) => nextDrawerOpen\(prev, 'toggle'\)\)/.test(clientSrc),
  true,
)
check('抽屉只在「浮窗模式且已展开」时显示', clientSrc.includes("display: floatShown && drawerOpen ? 'flex' : 'none'"), true)
check('抽屉是盖在网页上的 absolute 覆盖层（不挤压网页）', /\.webin-drawer\{[^}]*position:absolute[^}]*\}/.test(clientSrc), true)
check('抽屉宽度取自 DRAWER_WIDTH', clientSrc.includes('width: DRAWER_WIDTH'), true)
const zOf = (cls) => Number((clientSrc.match(new RegExp('\\' + cls + '\\{[^}]*z-index:(\\d+)')) ?? [])[1])
check('缩放柄的层级高于抽屉（抽屉展开时右下角仍可拖）', zOf('.webin-resize') > zOf('.webin-drawer'), true)
check('抽屉里有「收起」按钮', /key: 'close',[\s\S]{0,200}?onClick: \(\) => setDrawerOpen\(false\)/.test(clientSrc), true)
check('展开状态写回本机存储', /writeDrawerOpen\(drawerOpen\)/.test(clientSrc) && clientSrc.includes('readDrawerOpen()'), true)
check('第一版左平台栏的 /providers 轮询已随左栏移除', clientSrc.includes('setPlatformState'), false)
check('源码里不再有常驻分栏', /webin-side/.test(clientSrc), false)
check('README 写了会话抽屉与默认尺寸', /抽屉/.test(readme) && /1280/.test(readme), true)

console.log(`结果：${pass} 通过 / ${fail} 失败`)
cleanupState()
rmSync(tmp, { recursive: true, force: true })
process.exitCode = fail === 0 ? 0 : 1
process.exit(process.exitCode)
