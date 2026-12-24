/**
 * 对话归档（MVP-A）—— 把**经 DSH 发出**的每一轮对话写成可读文档。
 *
 * ## 走 host 侧事件，不碰 DOM
 *
 * 网页里的对话是虚拟列表：只渲染视口内的消息、没有消息身份、没有时间戳，
 * 想从页面里「完整抓一轮问答」要逐平台校准选择器，且滚动会移动用户的阅读位置。
 * 而 host 这边**本来就有**每一轮的两个端点：
 *
 *   - `job.prompt`  = 这一轮实际发往网页的提示（默认 `userOnly` 下就是用户原话）
 *   - `job.done`    = 网页模型的回复原文 + 思考过程 + 落地页 URL
 *
 * 所以归档挂在 adapter 的「投递成功、回复已收回」那一刻，纯离线可测。
 *
 * ## 落盘布局（路径稳定、可预期）
 *
 * ```
 * <归档目录>/
 *   _index.json                          ← 会话 → 文件 的索引（丢了会按文件名哈希后缀自动找回）
 *   <平台>/
 *     2026-12-23-<会话slug>-<hash8>.md    ← 一个 DSH 会话一个文件，逐轮追加
 *     2026-12-23-<会话slug>-<hash8>.jsonl  ← 同一份内容的结构化版（每轮一行，带 jobId，用于去重）
 * ```
 *
 * ## 边界
 *
 *   - 只含**经 DSH 发出**的轮次；用户在网页版里手动发的消息不在这里
 *   - 只归档**成功**的轮次（失败 / 取消 / 超时不写）
   - 写入在进程内串行化（模块级 promise 链），索引用 tmp + rename 原子替换
 *   - 归档是旁路：这里抛的错由调用方（adapter）记 warn，**绝不影响本轮回复**
 */
import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

/** 一轮已完成的对话（adapter 在投递成功后交给归档器的全部信息）。 */
export interface TurnRecord {
  /** 派发任务号（同一 job 绝不写两次）。 */
  jobId: string
  /** 平台 id（provider.id，如 `deepseek`）。 */
  platform: string
  /** DSH 侧请求的模型 id（如 `ldw-fast`），没有则省略。 */
  model?: string
  /** DSH 会话 id（DSH 没给时省略）。 */
  sessionId?: string
  /** 会话分组键：有 sessionId 用它，否则是 `<platform>#<system 指纹>`（与游标同键）。 */
  sessionKey: string
  /** 本轮**实际发往网页**的提示原文。 */
  prompt: string
  /** 网页模型的回复原文（工具调用代码块照留，不删）。 */
  reply: string
  /** 思考过程原文（没有则空串）。 */
  think: string
  /** 页面交回的状态（如 `finished`）。 */
  status: string
  /** 这一轮落地后的网页对话 URL。 */
  chatUrl?: string
  /** 任务入队时间（毫秒时间戳）= 提示发出的时刻。 */
  sentAt: number
  /** 回复收齐的时刻（毫秒时间戳）。 */
  receivedAt: number
}

/** `archiveTurn` 的结果。 */
export interface ArchiveResult {
  /** 写入的 Markdown 文件（绝对路径）。 */
  file: string
  /** `true` = 这一轮之前已经归档过（同一 jobId），本次没有写任何文件。 */
  skipped: boolean
}

/** 默认目录名（在用户主目录的 `Documents` 下）。 */
export const DEFAULT_ARCHIVE_DIRNAME = 'dsh-webin-archive'

/** 默认归档目录：`~/Documents/dsh-webin-archive`。 */
export function defaultArchiveDir(home: string = homedir()): string {
  return join(home, 'Documents', DEFAULT_ARCHIVE_DIRNAME)
}

/**
 * 把用户填的目录解析成绝对路径。
 *
 * 空 ⇒ 默认目录；`~` / `~\` / `~/` 开头 ⇒ 用户主目录；绝对路径原样；
 * 相对路径按**用户主目录**解析（不按 cwd —— host 的 cwd 不可预期）。
 */
export function resolveArchiveDir(dir: string, home: string = homedir()): string {
  const raw = dir.trim()
  if (raw === '') return defaultArchiveDir(home)
  if (raw === '~') return resolve(home)
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return resolve(join(home, raw.slice(2)))
  if (isAbsolute(raw)) return resolve(raw)
  return resolve(home, raw)
}

/** sha256 前 8 位十六进制（文件名后缀用）。 */
function hash8(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8)
}

/** Windows 保留设备名（当目录名会让写入失败）。 */
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/**
 * 把任意字符串变成**安全的单层目录 / 文件名片段**。
 *
 * 只保留字母、数字、`._-`，并去掉首尾的 `.` 和 `_`（Windows 目录名不能以点结尾，
 * 也不让 `..` 开头的名字看起来像上级目录）；有改动（或原名是保留名）时追加原名的 6 位哈希，
 * 保证不同原名不会撞成同一个名字（`a/b` 与 `a_b`）。
 */
export function safeSegment(name: string): string {
  const cleaned = name
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .slice(0, 48)
    .replace(/^[._]+|[._]+$/g, '')
  const usable = cleaned !== '' && cleaned !== '.' && cleaned !== '..' && !RESERVED.test(cleaned)
  if (usable && cleaned === name) return name
  return `${usable ? cleaned : 'x'}-${hash8(name)}`
}

/** 会话键 → 文件名里的可读片段（slug）。 */
function slugOf(sessionKey: string): string {
  const cleaned = sessionKey
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return cleaned === '' ? 'session' : cleaned
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地时区 `yyyy-MM-dd HH:mm:ss`。 */
function fmtLocal(ms: number): string {
  const d = new Date(ms)
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    ` ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  )
}

/** 本地日期 `yyyy-MM-dd`（文件名用）。 */
function localDate(ms: number): string {
  return fmtLocal(ms).slice(0, 10)
}

/** 带时区偏移的 ISO 时间（frontmatter 用）。 */
function isoOffset(ms: number): string {
  const d = new Date(ms)
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  )
}

/**
 * 给一段原文选围栏：比原文里最长的反引号串至少长 1，
 * 这样原文里的任何 ``` 都不会提前结束围栏。
 */
function fenceFor(...texts: string[]): string {
  let longest = 2
  for (const text of texts) {
    for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length)
  }
  return '`'.repeat(longest + 1)
}

/**
 * 若 Markdown 原文里有**没闭合**的代码围栏，补一条能闭合它的行。
 *
 * 助手回复是原样写入的（它自己的 ``` 代码块要能正常渲染）。但模型输出被截断时
 * 可能留下一个开着的围栏 —— 不补的话，文件里**后面的轮次**全被渲染成代码。
 */
function closeOpenFence(text: string): string {
  let open: { char: string; len: number } | null = null
  for (const line of text.split('\n')) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (m === null) continue
    const marker = m[1]
    const info = m[2].trim()
    if (open === null) {
      open = { char: marker[0], len: marker.length }
      continue
    }
    if (marker[0] === open.char && marker.length >= open.len && info === '') open = null
  }
  return open === null ? '' : `\n${open.char.repeat(open.len)}\n`
}

/** 文件头（新建会话文件时写一次）。 */
function renderHeader(turn: TurnRecord): string {
  const lines = [
    '---',
    'webin-archive: 1',
    `platform: ${JSON.stringify(turn.platform)}`,
    `session: ${JSON.stringify(turn.sessionId ?? turn.sessionKey)}`,
    `created: ${isoOffset(turn.sentAt)}`,
    '---',
    '',
    `# 网页版AI对话归档 · ${turn.platform}`,
    '',
    '[← 返回总览](_总览.md)',
    '',
    '> 由 dsh-webin 自动归档。只含**经 DSH 发出**的轮次 —— 你在网页版里手动发的消息不在这里。',
    '> 每轮 = 本轮发往网页的提示 + 网页模型的回复（原文，未做提炼）。',
    '',
  ]
  return lines.join('\n')
}

/** 一轮的 Markdown 片段。 */
function renderTurn(turn: TurnRecord, index: number): string {
  const promptFence = fenceFor(turn.prompt)
  const thinkFence = fenceFor(turn.think)
  const seconds = Math.max(0, Math.round((turn.receivedAt - turn.sentAt) / 1000))
  const lines: string[] = []
  lines.push(`## 第 ${index} 轮 · ${fmtLocal(turn.sentAt)}`, '')
  lines.push(
    `- 平台：${turn.platform}${turn.model === undefined ? '' : ` ｜ 模型：${turn.model}`} ｜ 状态：${turn.status}`,
  )
  lines.push(`- 发出：${fmtLocal(turn.sentAt)} ｜ 收到回复：${fmtLocal(turn.receivedAt)}（用时 ${seconds} 秒）`)
  if (turn.chatUrl !== undefined && turn.chatUrl !== '') lines.push(`- 网页对话：${turn.chatUrl}`)
  if (turn.sessionId !== undefined && turn.sessionId !== '') lines.push(`- DSH 会话：${turn.sessionId}`)
  lines.push('')
  lines.push('### 用户（本轮发往网页的提示）', '', promptFence + 'text', turn.prompt, promptFence, '')
  lines.push('### 助手回复', '', turn.reply === '' ? '（空回复）' : turn.reply + closeOpenFence(turn.reply), '')
  if (turn.think.trim() !== '') lines.push('### 思考过程', '', thinkFence + 'text', turn.think, thinkFence, '')
  lines.push(`<!-- webin:turn job=${JSON.stringify(turn.jobId)} -->`, '')
  return lines.join('\n')
}

/** 索引文件 `_index.json` 的形状。 */
interface ArchiveIndex {
  v: 1
  sessions: Record<string, { file: string; turns: number; firstAt: number; lastAt: number; chat?: string }>
}

async function readIndex(root: string): Promise<ArchiveIndex> {
  try {
    const parsed = JSON.parse(await readFile(join(root, '_index.json'), 'utf8')) as Partial<ArchiveIndex>
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.sessions !== 'object' || parsed.sessions === null) {
      return { v: 1, sessions: {} }
    }
    return { v: 1, sessions: parsed.sessions }
  } catch {
    /* 没有索引 / 坏了 = 从空的开始（文件名后缀还能把文件找回来） */
    return { v: 1, sessions: {} }
  }
}

async function writeIndex(root: string, index: ArchiveIndex): Promise<void> {
  const tmp = `${join(root, '_index.json')}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(index, null, 2), 'utf8')
  await rename(tmp, join(root, '_index.json'))
}

/** jsonl 里是否已有这个 job。 */
function hasJob(jsonl: string, jobId: string): boolean {
  for (const line of jsonl.split('\n')) {
    if (line.trim() === '') continue
    try {
      const rec = JSON.parse(line) as { jobId?: string }
      if (rec.jobId === jobId) return true
    } catch {
      /* 坏行跳过 */
    }
  }
  return false
}

/** 下一轮的序号：jsonl 行数 + 1；jsonl 丢了就从 Markdown 里数。 */
function nextTurnNumber(jsonl: string, markdown: string): number {
  const lines = jsonl.split('\n').filter((l) => l.trim() !== '').length
  if (lines > 0) return lines + 1
  let last = 0
  for (const m of markdown.matchAll(/^## 第 (\d+) 轮/gm)) last = Number(m[1])
  return last + 1
}

/** 某一轮的结构化记录（jsonl 一行）。 */
function jsonLine(turn: TurnRecord): string {
  return (
    JSON.stringify({
      v: 1,
      jobId: turn.jobId,
      platform: turn.platform,
      model: turn.model,
      sessionId: turn.sessionId,
      sessionKey: turn.sessionKey,
      status: turn.status,
      chatUrl: turn.chatUrl,
      sentAt: turn.sentAt,
      receivedAt: turn.receivedAt,
      prompt: turn.prompt,
      reply: turn.reply,
      think: turn.think,
    }) + '\n'
  )
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function writeTurn(root: string, turn: TurnRecord): Promise<ArchiveResult> {
  const platformDir = safeSegment(turn.platform)
  const dir = join(root, platformDir)
  await mkdir(dir, { recursive: true })

  const key = `${turn.platform}/${turn.sessionKey}`
  /** 文件名后缀 = 会话键的哈希：索引丢了也能按它在目录里把文件找回来。 */
  const suffix = `-${hash8(key)}`
  const index = await readIndex(root)

  let base: string | undefined
  const hit = index.sessions[key]
  if (hit !== undefined && typeof hit.file === 'string') {
    const name = hit.file.split('/').pop() ?? ''
    if (name.endsWith('.md') && (await fileExists(join(root, hit.file)))) base = name.slice(0, -3)
  }
  if (base === undefined) {
    const names = await readdir(dir).catch(() => [] as string[])
    const found = names.find((n) => n.endsWith(`${suffix}.md`))
    if (found !== undefined) base = found.slice(0, -3)
  }
  if (base === undefined) base = `${localDate(turn.sentAt)}-${slugOf(turn.sessionKey)}${suffix}`

  const mdPath = join(dir, `${base}.md`)
  const jsonlPath = join(dir, `${base}.jsonl`)

  /** 去重：同一 job 只写一次（client 重试 / 结果重交都不会写重）。 */
  const jsonl = (await readFile(jsonlPath, 'utf8').catch(() => '')) ?? ''
  if (hasJob(jsonl, turn.jobId)) return { file: mdPath, skipped: true }

  let markdown = ''
  if (!(await fileExists(mdPath))) {
    markdown = renderHeader(turn)
    await writeFile(mdPath, markdown, { encoding: 'utf8', flag: 'wx' })
  } else {
    markdown = await readFile(mdPath, 'utf8').catch(() => '')
  }

  const n = nextTurnNumber(jsonl, markdown)
  await appendFile(mdPath, renderTurn(turn, n), 'utf8')
  await appendFile(jsonlPath, jsonLine(turn), 'utf8')

  index.sessions[key] = {
    file: `${platformDir}/${base}.md`,
    turns: n,
    firstAt: hit?.firstAt ?? turn.sentAt,
    lastAt: turn.receivedAt,
    ...(turn.chatUrl === undefined || turn.chatUrl === '' ? {} : { chat: turn.chatUrl }),
  }
  await writeIndex(root, index)
  return { file: mdPath, skipped: false }
}

/** 模块级串行链：同一进程里的归档逐个写，避免两个轮次同时改索引。 */
let chain: Promise<unknown> = Promise.resolve()

/**
 * 归档一轮（**调用前由调用方确认开关已开** —— 这里不看配置，纯落盘）。
 *
 * 失败会 reject（目录不可写等），由调用方决定怎么记日志。
 */
export function archiveTurn(root: string, turn: TurnRecord): Promise<ArchiveResult> {
  const run = chain.then(() => writeTurn(root, turn))
  chain = run.catch(() => undefined)
  return run.then((result) => {
    /**
     * 可观察日志：每轮成功落盘打一行（host 子进程 stdout）。
     * 用户报「归档文件还是空的」时，这一行能直接区分
     * 「链路没走到归档」与「走到了但写失败/写到了别的目录」。
     */
    console.log(`[dsh-webin] 归档写入 ${result.file}（job ${turn.jobId}，平台 ${turn.platform}）`)
    // 每轮落盘后重写总览
    void writeOverview(root).catch((e) => console.error(`[dsh-webin] 总览写入失败: ${e}`))
    return result
  })
}

/**
 * 打开归档文件夹（调用 explorer.exe）。
 */
export function openArchiveFolder(root: string): Promise<void> {
  return new Promise((resolve, reject) => {
    mkdir(root, { recursive: true })
      .then(() => {
        const proc = spawn('explorer.exe', [root], { detached: true, stdio: 'ignore' })
        proc.on('error', reject)
        proc.on('exit', () => resolve())
      })
      .catch(reject)
  })
}

/**
 * 从第一条用户消息派生标题（≤30 字符）。
 */
function deriveTitleFromPrompt(prompt: string): string {
  const text = prompt.replace(/\s+/g, ' ').trim()
  if (text.length <= 30) return text || '未命名对话'
  return text.slice(0, 30) + '…'
}

/**
 * 重写总览文件 _总览.md（每次 writeTurn 后调用）。
 */
async function writeOverview(root: string): Promise<void> {
  const index = await readIndex(root)
  const lines: string[] = []
  lines.push('# 网页版AI对话归档总览', '')
  lines.push('> 由 dsh-webin 自动生成。每次归档后重写。', '')
  lines.push('## 会话列表', '')
  const entries = Object.entries(index.sessions).sort((a, b) => b[1].lastAt - a[1].lastAt)
  for (const [key, val] of entries) {
    const platform = key.split('/')[0]
    const date = fmtLocal(val.firstAt)
    const turns = val.turns
    const relPath = val.file
    lines.push(`### ${date} · ${platform}（${turns} 轮）`, '')
    lines.push(`- 文件：[${relPath}](${relPath})`)
    if (val.chat !== undefined && val.chat !== '') lines.push(`- 网页对话：${val.chat}`)
    lines.push('')
  }
  const overviewPath = join(root, '_总览.md')
  const tmp = `${overviewPath}.${process.pid}.tmp`
  await writeFile(tmp, lines.join('\n'), 'utf8')
  await rename(tmp, overviewPath)
}
