#!/usr/bin/env node
/**
 * ## 仓库里不许出现「看起来像令牌」的字面量（防回归断言）
 *
 * 背景：`scripts/verify-live.mjs` 与 `scripts/e2e-echo.mjs` 曾把一串真实的 DSH
 * 接口令牌写死在源码里并提交（2026-11-23 起，上游仓库同样有）。令牌一旦进了
 * git 历史，删掉当前版本那一行并不够 —— 要靠轮换让它失效，再用这道断言防止
 * 它被写回来。
 *
 * 用法：
 *   node scripts/verify-secrets.mjs           扫描仓库（已挂进 npm run check）
 *   node scripts/verify-secrets.mjs --stdin   扫描标准输入（给 pre-commit 用）
 *
 * ## 扫描范围
 *   scripts/、src/、lib/ 下的全部文本文件 + package.json + cordis.patch.yml
 *
 * ## 判定规则（宁可漏报，不误伤正常常量）
 *   R1 命名赋值：变量名/键名带 token、secret、password、apiKey、auth、bearer、
 *      credential、session、cookie、key、sig 之类的词，后面 `=` / `:` 跟着一个
 *      「不透明」的引号字符串（≥ 20 字符，只含字母数字和 +/=._-）。
 *   R2 已知形态（不看上下文，直接命中）：
 *      `Bearer <≥20 位不透明串>`、JWT、`gh?_` / `github_pat_`、`sk-…`、
 *      `xox?-…`、`AKIA…`、`-----BEGIN … PRIVATE KEY-----`。
 *   R3 无上下文的长串：整个字符串字面量就是一串 ≥ 40 位、大小写和数字都有的
      不透明字符（base64 型令牌的典型形状 —— 哪怕不赋值、只当实参也拦）。
 *   R4 配置文件（yml / env / ini / toml）里：键名像令牌、值不带引号且 ≥ 20 位。
 *
 * ## 不算命中的正常常量（白名单，逐条有理由）
 *   - 纯十六进制（commit hash、sha256、MD5）—— 与十六进制令牌无法区分，接受这个盲区；
 *   - 含 UUID；纯数字；
 *   - 路径 / URL / 以文件扩展名结尾；
 *   - 全小写的连字符/下划线短语（kebab / snake）；
 *   - 全小写、只用点或连字符分隔的标识符（`dsh-webin.float.drawer` 这类本机存储键）；
 *   - 纯字母的驼峰词（`exposeModelsInPicker` 这类设置项键名）；
 *   - 含占位词（test、dummy、example、synthetic、redacted…）；
 *   - 配置文件里不带引号的点分标识符（`process.env.X` 这类引用）。
 *
 * ## 自检
 *   用运行时随机数现场拼出「像令牌」的样本，验证 R1–R4 确实会拦，再验证白名单
 *   不会误伤 commit hash / UUID / 测试夹具。样本不落源码 —— 否则这个脚本
 *   自己就会先被自己拦下。
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { join, dirname, relative, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, createHash } from 'node:crypto'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCAN_DIRS = ['scripts', 'src', 'lib']
const SCAN_FILES = ['package.json', 'cordis.patch.yml']
const MAX_BYTES = 4 * 1024 * 1024
/** 只有配置类文件才查 R4 —— JS/TS 里等号后面不带引号的是标识符，不是字面量。 */
const CONFIG_EXT = new Set(['.yml', '.yaml', '.env', '.ini', '.toml', '.cfg', '.properties'])
/** R1：赋值给「名字像凭据」的变量/键的最短长度。R3：没有任何上下文时的最短长度。 */
const MIN_NAMED = 20
const MIN_BARE = 40

let pass = 0
let fail = 0
const check = (name, actual, expected) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) {
    pass += 1
    console.log(`  OK   ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name}\n       期望 ${e}\n       实际 ${a}`)
  }
}

/** 键名 / 变量名里「这八成是个凭据」的用词。 */
const SECRET_NAME =
  /(token|secret|passw|pwd|api[_-]?key|auth|bearer|credential|session|access[_-]?key|private[_-]?key|signing|salt|cookie|jwt|(^|[_$])sid($|[_$])|(^|[_$])sig($|[_$])|key)/i
/** 「不透明」= 只由字母数字和 base84/路径用的符号组成，没有空格和标点。 */
const OPAQUE = /^[A-Za-z0-9+/=_.\-]+$/
const HEX_ONLY = /^[0-9a-fA-F]+$/
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const DIGITS_ONLY = /^[0-9]+$/
const PATH_LIKE = /:\/\/|\\\\|^[A-Za-z]:[\\/]|^[.~]?\/|\.[A-Za-z0-9]{1,5}$/
const KEBAB_SNAKE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
/** 驼峰词：每个大写字母后面都跟着小写 —— 随机混合大小写的令牌几乎不会长这样（而且令牌通常带数字）。 */
const CAMEL_WORDS = /^(?:[a-z]+|[A-Z][a-z]+)+$/
/**
 * 小写的点分 / 连字符标识符：`dsh-webin.float.drawer` 这种命名空间式的键名。
 * 没有大写、没有数字 —— 令牌不会长这样（带点的值不算 kebab，所以要单列一条）。
 */
const DOTTED_LOWER = /^[a-z]+(?:[.-][a-z]+)*$/
const MARKER =
  /(test|dummy|fake|sample|example|placeholder|your[_-]|xxxx|todo|redacted|synthetic|not[_-]?real|revoked|expired|replace[_-]?me|change[_-]?me)/i
const DOTTED_IDENT = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/

/** R2：已知形态。不看上下文，命中即算。 */
const KNOWN = [
  ['Bearer 字面量', /\bBearer\s+([A-Za-z0-9_+/=.\-]{20,})/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ['GitHub 令牌', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
  ['sk- 型密钥', /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}\b/g],
  ['Slack 令牌', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ['AWS AccessKey', /\bAKIA[0-9A-Z]{16}\b/g],
  ['私钥块', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
]

/** 引号字符串（含没有插值的模板字符串）。一次匹配一个完整字面量。 */
const LITERAL = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\$\n]|\\.|\$(?!\{))*)`/g
/** 字面量前面的「名字 + 等号/冒号」：`const TOKEN = `、`"token": `、`'x-api-key': `。 */
const ASSIGN = /([A-Za-z_$][\w$.-]*)['"]?\s*[:=]\s*$/
/** R4：配置文件的一行 —— 键名 + 冒号 + 不带引号的值。 */
const CONFIG_LINE = /^\s*(?:-\s+)?["']?([A-Za-z_$][\w$.-]*)["']?\s*[:=]\s*([A-Za-z0-9+/=_.\-]{20,})\s*(?:#.*)?$/

const isKebabSnake = (v) => KEBAB_SNAKE.test(v) && /[-_]/.test(v) && v.split(/[-_]/).every((s) => s.length <= 12)

/** 为什么这个值不算令牌；空串表示「算」。 */
function benign(v) {
  if (HEX_ONLY.test(v)) return '纯十六进制'
  if (UUID.test(v)) return '含 UUID'
  if (DIGITS_ONLY.test(v)) return '纯数字'
  if (PATH_LIKE.test(v)) return '路径 / URL'
  if (isKebabSnake(v)) return '小写短语'
  if (DOTTED_LOWER.test(v)) return '小写点分标识符'
  if (CAMEL_WORDS.test(v)) return '驼峰词'
  if (MARKER.test(v)) return '含占位词'
  return ''
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length

/**
 * 扫一段文本，返回命中列表 `[{ line, rule, value }]`。
 * `config` 为 true 时启用 R4（该文本来自配置文件）。
 */
function scanText(text, { config = false } = {}) {
  const found = []
  /** R2：已知形态。 */
  for (const [label, re] of KNOWN) {
    re.lastIndex = 0
    for (const m of text.matchAll(re)) {
      found.push({ line: lineOf(text, m.index), rule: `R2 ${label}`, value: m[1] ?? m[0] })
    }
  }
  /** R1 / R3：逐个引号字符串看。 */
  LITERAL.lastIndex = 0
  for (const m of text.matchAll(LITERAL)) {
    const v = m[1] ?? m[2] ?? m[3]
    if (typeof v !== 'string' || !OPAQUE.test(v)) continue
    const lineStart = text.lastIndexOf('\n', m.index - 1) + 1
    const name = ASSIGN.exec(text.slice(lineStart, m.index))?.[1] ?? ''
    if (name !== '' && SECRET_NAME.test(name) && v.length >= MIN_NAMED && benign(v) === '') {
      found.push({ line: lineOf(text, m.index), rule: `R1 命名赋值（${name}）`, value: v })
    } else if (
      v.length >= MIN_BARE &&
      /[A-Z]/.test(v) &&
      /[a-z]/.test(v) &&
      /[0-9]/.test(v) &&
      benign(v) === ''
    ) {
      found.push({ line: lineOf(text, m.index), rule: 'R3 无上下文长串', value: v })
    }
  }
  /** R4：配置文件里不带引号的值。 */
  if (config) {
    text.split('\n').forEach((ln, i) => {
      const m = CONFIG_LINE.exec(ln)
      if (m === null || !SECRET_NAME.test(m[1])) return
      const v = m[2]
      if (DIGITS_ONLY.test(v) || DOTTED_IDENT.test(v) || /^(true|false|null|~)$/.test(v) || isKebabSnake(v) || MARKER.test(v)) return
      found.push({ line: i + 1, rule: `R4 配置项未加引号（${m[1]}）`, value: v })
    })
  }
  return found.sort((a, b) => a.line - b.line)
}

/** 只露前 4 位 —— 报告要能定位，但不能把令牌再抄一遍。 */
const mask = (v) => `${v.slice(0, 4)}…（${v.length} 字符）`

function listFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) {
      if (ent.name !== 'node_modules') listFiles(p, out)
    } else if (ent.isFile()) {
      out.push(p)
    }
  }
  return out
}

/* ── --stdin：扫描标准输入，给 pre-commit 用 ─────────────────────────── */
if (process.argv.includes('--stdin')) {
  const text = readFileSync(0, 'utf8')
  const found = scanText(text)
  for (const f of found) console.log(`FAIL 第 ${f.line} 行  ${f.rule}  ${mask(f.value)}`)
  console.log(found.length === 0 ? 'OK 没有令牌样字面量' : `FAIL 发现 ${found.length} 处令牌样字面量`)
  process.exit(found.length === 0 ? 0 : 1)
}

console.log('=== 令牌字面量扫描 ===\n')

console.log('[1] 自检：规则确实会拦（样本运行时随机生成，不落源码）')
{
  /** 64 位 base64，开头补齐大小写和数字，保证形状稳定。 */
  const tok = 'A1b2' + randomBytes(45).toString('base64')
  const sha = createHash('sha256').update('x').digest('hex')
  const uuid = '2604fdd2-8f06-49ea-af7f-7e6174327d1b'
  const rules = (text, opts) => scanText(text, opts).map((f) => f.rule.replace(/（.*$/, ''))

  check('R1 拦 `const TOKEN = <令牌>`', rules(`const TOKEN = '${tok}'`), ['R1 命名赋值'])
  check('R1 拦 JSON 的 `"token": "<令牌>"`', rules(`{"token": "${tok}"}`), ['R1 命名赋值'])
  check('R1 拦 `"x-api-key": "<令牌>"`', rules(`fetch(u, { headers: { 'x-api-key': '${tok}' } })`), ['R1 命名赋值'])
  check('R2 拦 `Bearer <令牌>`（模板插值 `${…}` 不拦）', rules(`a: 'Bearer ${tok}', b: \`Bearer \${TOKEN}\``), ['R2 Bearer 字面量'])
  check('R3 拦不赋值、只当实参的 64 位串', rules(`wrap('${tok}')`), ['R3 无上下文长串'])
  check('R4 拦配置里不带引号的值', rules(`dsh-webin:\n  token: ${tok}\n`, { config: true }), ['R4 配置项未加引号'])
  /** 样本拼出来 —— 写成完整字面量的话，这个脚本自己就会先被自己拦下。 */
  check('R2 拦私钥块', rules(`x = "${'-----BEGIN ' + 'RSA PRIV' + 'ATE KEY-----'}"`), ['R2 私钥块'])

  console.log('\n[2] 自检：白名单不误伤正常常量')
  check('commit hash / sha256', rules(`const COMMIT = '${sha}'; const SHORT = '9ebfdca'`), [])
  check('UUID（带前缀也算）', rules(`const ID = '${uuid}'; sessionId: 'session-${uuid}'`), [])
  check('测试夹具 {"value":"test-token"}', rules(`userToken: '{"value":"test-token"}'`), [])
  check('路径 / 文件名', rules(`token: 'scripts/verify-live.mjs'; p = './lib/index.js'`), [])
  check('驼峰设置的键名', rules(`key: 'exposeModelsInPicker'`), [])
  check('小写点分的本机存储键', rules(`const DRAWER_STORAGE_KEY = 'dsh-webin.float.drawer'`), [])
  check('带点但混了大小写和数字的仍拦', rules(`const API_KEY = 'webin.${tok.slice(0, 30)}'`), ['R1 命名赋值'])
  check('合成样本（含 synthetic / test）', rules(`wrap('synthetic-user-token-for-unit-test-0123456789')`), [])
  check('配置里引用环境变量', rules(`token: process.env.DSH_WEBIN_TOKEN`, { config: true }), [])
  check('比较语句 `token === <值>` 不当赋值', rules(`if (token === '${tok}') noop()`), ['R3 无上下文长串'])
}

console.log('\n[3] 扫描仓库')
{
  const files = []
  const missing = []
  for (const d of SCAN_DIRS) {
    if (!existsSync(join(ROOT, d))) missing.push(d)
    else files.push(...listFiles(join(ROOT, d)))
  }
  for (const f of SCAN_FILES) {
    if (!existsSync(join(ROOT, f))) missing.push(f)
    else files.push(join(ROOT, f))
  }
  check('扫描范围都在（scripts/ src/ lib/ + 两个配置文件）', missing, [])
  check('确实读到了文件（不是空扫）', files.length >= 40, true)

  let scanned = 0
  let skippedBinary = 0
  let skippedHuge = 0
  const findings = []
  for (const abs of files) {
    const rel = relative(ROOT, abs).split('\\').join('/')
    if (statSync(abs).size > MAX_BYTES) {
      skippedHuge += 1
      console.log(`  SKIP 过大（> 4 MB）: ${rel}`)
      continue
    }
    const buf = readFileSync(abs)
    if (buf.includes(0)) {
      skippedBinary += 1
      continue
    }
    scanned += 1
    for (const f of scanText(buf.toString('utf8'), { config: CONFIG_EXT.has(extname(abs)) })) {
      findings.push(`${rel}:${f.line}  [${f.rule}]  ${mask(f.value)}`)
    }
  }
  console.log(`  扫描 ${scanned} 个文本文件（跳过二进制 ${skippedBinary}、过大 ${skippedHuge}）`)
  for (const line of findings) console.log(`  FAIL ${line}`)
  check('仓库里没有令牌样字面量', findings, [])
}

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exitCode = fail === 0 ? 0 : 1
