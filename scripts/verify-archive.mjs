#!/usr/bin/env node
/**
 * verify-archive —— 对话归档（MVP-A）的离线回归。
 *
 * ## 验证什么
 *
 * 归档挂在 host 侧「提示已投递、回复已收齐」的那一刻（`AdapterDeps.archive`），
 * 不读网页 DOM，所以整套都能用 mock HTTP 桩离线跑：
 *
 *   1. 默认关：跑一轮 ⇒ 默认目录不存在；目录已存在（空）也不会被写进任何文件
 *   2. 打开（默认目录）：目录自动创建；Markdown 含提示、回复、时间戳、DSH 会话 id、
 *      网页对话 URL；同名 jsonl 一行且带任务号；`_index.json` 有索引
 *   3. 目录可配：绝对路径（多级、不存在 ⇒ 自动创建）、`~` 开头、相对路径三种写法都生效，
 *      且切走后默认目录不再有新文件
 *   4. 按会话聚合：同一 DSH 会话两轮进同一个文件（第 1 轮 / 第 2 轮），索引 turns = 2；
 *      同一任务号再归档一次 ⇒ skipped，文件不变
 *   5. 失败轮（页面交回 `{ error }`）不归档
 *   6. 设置接口保存非法目录（数字 / 含 NUL）⇒ 回退空串并报告 problems
 *   7. 平台 id 带路径分隔符 / 是 Windows 保留名 ⇒ 文件仍落在归档目录内
 *   8. 回复里有没闭合的代码围栏 ⇒ 补闭合（后面的轮次不会被渲染成代码）
 *   9. 静态：client 产物有归档分组，README 有文档
 *
 * ## 怎么做到不碰用户真实的「文档」目录
 *
 * `os.homedir()` 每次调用都读环境变量 —— 把 `USERPROFILE` / `HOME` 指到临时目录，
 * 默认目录 `~/Documents/dsh-webin-archive` 就落进临时目录里。
 * 插件自己的状态目录另由 `isolate()` 的 `DSH_HOME` 隔离。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolate } from './lib/isolate.mjs'
import { makeCall, makeCtx, nextSession, prepareState, textOut } from './lib/adapter-harness.mjs'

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

/** 轮询等到条件成立（归档是旁路、不 await，所以要等它落盘）。 */
async function waitFor(fn, ms = 3000) {
  const until = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > until) return undefined
    await sleep(25)
  }
}

/** 列出目录下所有文件（递归）。 */
function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

const tmp = mkdtempSync(join(tmpdir(), 'webin-archive-'))
const fakeHome = join(tmp, 'home')
mkdirSync(fakeHome)
process.env.USERPROFILE = fakeHome
process.env.HOME = fakeHome

const cleanupState = await prepareState(isolate, 'webin-archive', { userOnly: true, archiveEnabled: false })
const configPath = join(process.env.DSH_HOME, 'webin', 'config.json')
const setConfig = (patch) => {
  const cur = JSON.parse(readFileSync(configPath, 'utf8'))
  writeFileSync(configPath, JSON.stringify({ ...cur, ...patch }, null, 2), 'utf8')
}

const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
const { apply, archiveTurn, resolveArchiveDir, DEFAULT_ARCHIVE_DIRNAME } = mod
const { ctx, routes, adapters } = makeCtx()
await apply(ctx)
const route = [...routes.values()].find((r) => r.path === API)
const adapter = adapters.get('webin-deepseek')

/**
 * 跑一轮并把 `result` 当作页面交回的结果。
 * 时序与测试台的 `runRound` 一致（先推进入队、等 150ms、带会话身份领活）。
 */
async function turn(result, opts = {}) {
  const sessionId = opts.sessionId ?? nextSession('arch')
  const stream = adapter.stream({
    provider: 'webin-deepseek',
    model: 'ldw-fast',
    messages: opts.messages ?? [{ role: 'user', content: opts.prompt ?? '你好' }],
    sessionId,
  })
  const iter = stream[Symbol.asyncIterator]()
  const first = iter.next()
  await sleep(150)
  const claimed = await makeCall(
    route.handler,
    'GET',
    `${API}/job/next?platform=deepseek&session=${encodeURIComponent(sessionId)}`,
  )
  const job = claimed.json?.job
  if (job === null || job === undefined) {
    await first.catch(() => undefined)
    throw new Error('没领到任务（派发没发生）')
  }
  await makeCall(route.handler, 'PUT', `${API}/job/${job.id}/result`, JSON.stringify(result))
  const chunks = []
  let r = await first
  while (r.done !== true) {
    chunks.push(r.value)
    r = await iter.next()
  }
  return { chunks, job, sessionId, text: textOut(chunks) }
}

const finish = (chunks) => chunks.find((c) => c.type === 'finish')?.reason?.kind

const defaultDir = join(fakeHome, 'Documents', DEFAULT_ARCHIVE_DIRNAME)
const mdFiles = (dir) => walk(dir).filter((p) => p.endsWith('.md') && !p.endsWith('_总览.md'))

console.log('[0] 归档目录解析（纯函数）')
check('默认目录名', DEFAULT_ARCHIVE_DIRNAME, 'dsh-webin-archive')
check('空串 ⇒ ~/Documents/dsh-webin-archive', resolveArchiveDir(''), defaultDir)
check('~/x ⇒ <主目录>/x', resolveArchiveDir('~/x'), resolve(join(fakeHome, 'x')))
check('相对路径按主目录解析', resolveArchiveDir('rel-dir'), resolve(join(fakeHome, 'rel-dir')))
check('绝对路径原样', resolveArchiveDir(join(tmp, 'abs')), resolve(join(tmp, 'abs')))
check('首尾空白被忽略', resolveArchiveDir('  ~/y  '), resolve(join(fakeHome, 'y')))

console.log('\n[1] ⭐ 默认关：不建目录、不写文件')
/** 预先建好默认目录（空）—— 证明「关着时即使目录在也不会被写」。 */
mkdirSync(defaultDir, { recursive: true })
const t1 = await turn({ text: '关着时的回复', think: '', status: 'finished', chatUrl: 'https://example.com/chat/off' })
await sleep(300)
check('关着时默认目录里没有任何文件', walk(defaultDir).length, 0)
check(
  '关着时主目录下没有归档产物',
  walk(fakeHome).filter((p) => /\.(md|jsonl)$/.test(p) || p.endsWith('_index.json')).length,
  0,
)
check('关着时回复照常交给 DSH', t1.text, '关着时的回复')

console.log('\n[2] ⭐ 打开（默认目录）：自动建目录，内容齐全')
rmSync(defaultDir, { recursive: true, force: true })
setConfig({ archiveEnabled: true, archiveDir: '' })
const chatUrl = 'https://chat.deepseek.com/a/chat/s/arch-0001'
const t2 = await turn({ text: '这是网页回复\n\n```js\nconsole.log(1)\n```', think: '先想一想', status: 'finished', chatUrl })
check('回复照常交给 DSH（归档不抢主链路）', t2.text.includes('这是网页回复'), true)
const md2 = await waitFor(() => mdFiles(defaultDir)[0])
check('默认目录被自动创建', existsSync(join(defaultDir, 'deepseek')), true)
check('生成 Markdown 文件', typeof md2, 'string')
if (typeof md2 === 'string') {
  const md = readFileSync(md2, 'utf8')
  check('文件在平台目录 deepseek/ 下', relative(defaultDir, md2).startsWith(`deepseek${sep}`), true)
  check('文件名 = 日期-会话-哈希.md', /^\d{4}-\d{2}-\d{2}-.+-[0-9a-f]{8}\.md$/.test(relative(join(defaultDir, 'deepseek'), md2)), true)
  check('frontmatter 记平台', md.includes('platform: "deepseek"'), true)
  check('有「第 1 轮」标题与时间戳', /## 第 1 轮 · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(md), true)
  check('含 DSH 会话 id', md.includes(t2.sessionId), true)
  check('含网页对话 URL', md.includes(chatUrl), true)
  check('含用户提示原文', md.includes('### 用户（本轮发往网页的提示）') && md.includes('你好'), true)
  check('含助手回复原文（代码块照留）', md.includes('### 助手回复') && md.includes('console.log(1)'), true)
  check('含思考过程', md.includes('### 思考过程') && md.includes('先想一想'), true)
  const jsonlPath = md2.slice(0, -3) + '.jsonl'
  check('同名 jsonl 存在', existsSync(jsonlPath), true)
  const lines = readFileSync(jsonlPath, 'utf8').split('\n').filter((l) => l.trim() !== '')
  check('jsonl 恰好一行', lines.length, 1)
  const rec = JSON.parse(lines[0])
  check('jsonl 带任务号', rec.jobId, t2.job.id)
  check('jsonl 的提示 = 用户原话', rec.prompt, '你好')
  check('jsonl 的时间戳是数字且先后有序', Number.isFinite(rec.sentAt) && rec.receivedAt >= rec.sentAt, true)
  const index = JSON.parse(readFileSync(join(defaultDir, '_index.json'), 'utf8'))
  check('_index.json 有该会话的索引（turns=1）', index.sessions[`deepseek/${t2.sessionId}`]?.turns, 1)
}

console.log('\n[3] ⭐ 目录可配：绝对路径 / ~ / 相对路径')
const before3 = walk(defaultDir).length
const custom = join(tmp, 'custom', 'nested', 'archives')
setConfig({ archiveDir: custom })
await turn({ text: '自定义目录的回复', think: '', status: 'finished' })
check('不存在的多级目录被自动创建并有文件', typeof (await waitFor(() => mdFiles(custom)[0])), 'string')
setConfig({ archiveDir: '~/tilde-dir' })
await turn({ text: '波浪线路径的回复', think: '', status: 'finished' })
check('~ 展开到主目录', typeof (await waitFor(() => mdFiles(join(fakeHome, 'tilde-dir'))[0])), 'string')
setConfig({ archiveDir: 'rel-dir' })
await turn({ text: '相对路径的回复', think: '', status: 'finished' })
check('相对路径按主目录解析', typeof (await waitFor(() => mdFiles(join(fakeHome, 'rel-dir'))[0])), 'string')
await sleep(200)
check('切走后默认目录没有新文件', walk(defaultDir).length, before3)

console.log('\n[4] ⭐ 按会话聚合 + 去重')
const aggDir = join(tmp, 'agg')
setConfig({ archiveDir: aggDir })
const sid = 'sess-aggregate'
const t4a = await turn({ text: '第一轮回复', think: '', status: 'finished' }, { sessionId: sid })
await waitFor(() => (mdFiles(aggDir)[0] !== undefined && readFileSync(mdFiles(aggDir)[0], 'utf8').includes('第 1 轮')))
await turn(
  { text: '第二轮回复', think: '', status: 'finished' },
  { sessionId: sid, messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '第一轮回复' }, { role: 'user', content: '第二问' }] },
)
await waitFor(() => mdFiles(aggDir)[0] !== undefined && readFileSync(mdFiles(aggDir)[0], 'utf8').includes('第 2 轮'))
check('同一会话两轮只生成一个文件', mdFiles(aggDir).length, 1)
const aggMd = mdFiles(aggDir)[0]
const aggText = readFileSync(aggMd, 'utf8')
check('文件里有第 1 轮与第 2 轮', aggText.includes('## 第 1 轮') && aggText.includes('## 第 2 轮'), true)
check('两轮的回复都在', aggText.includes('第一轮回复') && aggText.includes('第二轮回复'), true)
check('第二轮的提示是新的那句', aggText.includes('第二问'), true)
const aggJsonl = readFileSync(aggMd.slice(0, -3) + '.jsonl', 'utf8').split('\n').filter((l) => l.trim() !== '')
check('jsonl 两行', aggJsonl.length, 2)
const aggIndex = JSON.parse(readFileSync(join(aggDir, '_index.json'), 'utf8'))
check('索引 turns = 2', aggIndex.sessions[`deepseek/${sid}`]?.turns, 2)
const dup = await archiveTurn(aggDir, { ...JSON.parse(aggJsonl[1]), sessionKey: sid })
check('同一任务号再归档 ⇒ skipped', dup.skipped, true)
check('skipped 时不改文件', readFileSync(aggMd, 'utf8') === aggText, true)
check('skipped 时 jsonl 仍是两行', readFileSync(aggMd.slice(0, -3) + '.jsonl', 'utf8').split('\n').filter((l) => l.trim() !== '').length, 2)
check('第一轮的任务号与第二轮不同（去重不是碰巧）', t4a.job.id !== JSON.parse(aggJsonl[1]).jobId, true)

console.log('\n[5] 失败轮不归档')
const failed = await turn({ error: '页面发送失败：输入框没找到' }, { sessionId: sid })
check('失败轮以 error 结束', finish(failed.chunks), 'error')
await sleep(300)
check('失败后文件数不变', mdFiles(aggDir).length, 1)
check('失败后 jsonl 仍是两行', readFileSync(aggMd.slice(0, -3) + '.jsonl', 'utf8').split('\n').filter((l) => l.trim() !== '').length, 2)

console.log('\n[6] 设置接口：非法目录回退并报告')
const bad = await makeCall(route.handler, 'PUT', `${API}/config`, JSON.stringify({ archiveEnabled: true, archiveDir: 123 }))
check('HTTP 200（回退而非拒绝）', bad.status, 200)
check('problems 指出 archiveDir', (bad.json?.problems ?? []).some((p) => p.field === 'archiveDir'), true)
check('数字被回退成空串', bad.json?.config?.archiveDir, '')
const nul = await makeCall(route.handler, 'PUT', `${API}/config`, JSON.stringify({ archiveDir: 'a\u0000b' }))
check('含 NUL 的目录被回退', (nul.json?.problems ?? []).some((p) => p.field === 'archiveDir') && nul.json?.config?.archiveDir === '', true)
const spaced = await makeCall(route.handler, 'PUT', `${API}/config`, JSON.stringify({ archiveEnabled: true, archiveDir: '  ' }))
check('纯空白 ⇒ 空串（= 默认目录）', spaced.json?.config?.archiveDir, '')
const restored = await makeCall(route.handler, 'PUT', `${API}/config`, JSON.stringify({ archiveEnabled: true, archiveDir: `  ${aggDir}  ` }))
check('合法目录去首尾空白后保存', restored.json?.config?.archiveDir, aggDir)
check(
  '保存后仍在归档（每轮读配置）',
  finish((await turn({ text: '改配置后的回复', think: '', status: 'finished' }, { sessionId: sid })).chunks),
  'stop',
)
await waitFor(() => readFileSync(aggMd, 'utf8').includes('改配置后的回复'))
check('改配置后的那一轮写进了同一会话文件', readFileSync(aggMd, 'utf8').includes('改配置后的回复'), true)

console.log('\n[7] 平台 id 不可信时文件仍落在目录内')
const safeRoot = join(tmp, 'safe')
const base = {
  sessionId: 's7',
  sessionKey: 's7',
  prompt: 'p',
  reply: 'r',
  think: '',
  status: 'finished',
  sentAt: Date.now(),
  receivedAt: Date.now(),
}
const evil = await archiveTurn(safeRoot, { ...base, jobId: 'j-evil', platform: '..\\..\\evil/../x' })
const rel7 = relative(safeRoot, evil.file)
check('路径在归档目录内', rel7 !== '' && !rel7.startsWith('..') && !rel7.includes(`..${sep}`), true)
check('越界位置没有被创建', existsSync(join(tmp, 'evil')), false)
const reserved = await archiveTurn(safeRoot, { ...base, jobId: 'j-con', platform: 'con' })
check('保留名 con 被改名', reserved.file.includes(`${sep}con${sep}`), false)
check('两个平台互不覆盖', evil.file !== reserved.file, true)

console.log('\n[8] 回复里的代码围栏没闭合 ⇒ 补闭合')
const fenceRoot = join(tmp, 'fence')
const f = await archiveTurn(fenceRoot, {
  ...base,
  jobId: 'j-fence',
  platform: 'deepseek',
  reply: '开头\n```js\nconsole.log(1)',
})
const fText = readFileSync(f.file, 'utf8')
check('截断的围栏后面有闭合行', fText.includes('console.log(1)\n```\n'), true)
const f2 = await archiveTurn(fenceRoot, {
  ...base,
  jobId: 'j-fence-2',
  platform: 'deepseek',
  reply: '第二个回复',
})
check('后续轮次的标题在围栏之外', f2.file === f.file && fText.split('\n').length < readFileSync(f.file, 'utf8').split('\n').length, true)

console.log('\n[9] 静态检查')
const client = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
check('client 产物含归档开关', client.includes('archiveEnabled'), true)
check('client 产物含归档目录输入框', client.includes('archiveDir') && client.includes('ldw-text'), true)
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
check('README 有「对话归档」小节', readme.includes('## 对话归档') && readme.includes('archiveEnabled'), true)

cleanupState()
rmSync(tmp, { recursive: true, force: true })

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exitCode = fail === 0 ? 0 : 1
process.exit(process.exitCode)
