#!/usr/bin/env node
/**
 * verify-scope —— 「找不到名字」这类错误的守门员（TypeScript TS2304 / TS2552）。
 *
 * ## 为什么需要它
 *
 * 项目没有 tsconfig，check 链里也没有 tsc（没装 @types/node，全量类型检查噪声太大）。
 * 但「引用了作用域里不存在的变量」这种错**运行到才炸** —— 构建只做转译，发现不了。
 * `src/host/adapter.ts` 的对话绑定块就曾引用 `messages` / `fp` 这两个只存在于
 * `diffPrompt()` 里的局部变量，正常路径靠 `??` 短路才没触发。
 *
 * ## 怎么做
 *
 * 用 TypeScript 编译器 API **进程内**检查 host 入口及其引入的源码
 * （不开子进程 —— 受限环境里子进程不可用，见 verify-scripts-parse 的 SKIP）。
 * 只有 TS2304（Cannot find name）/ TS2552（Cannot find name, did you mean）判失败；
 * 其余诊断（缺 node 类型、既有的类型债）不在本脚本范围，只计数不判。
 *
 * 没装 @types/node，所以 `setTimeout` / `URL` / `fetch` 这些**运行时确实存在**的全局名
 * 靠带上 `lib.dom.d.ts` 来声明（只是给检查器认名字，不改变产物）；个别 Node 独有的
 * 全局函数（`setImmediate` 等）写在 `KNOWN_GLOBALS` 里放行。
 *
 * ⚠️ 只查 host 入口：client 入口还有 3 处既有的 TS2304 没查清原因，
 * 纳入之前要先处理，否则这条检查一上来就是红的。
 */
import { relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ENTRY = fileURLToPath(new URL('../src/host/index.ts', import.meta.url))
/** 判失败的两个错误码。 */
const FATAL = new Set([2304, 2552])
/** Node 独有、不在 lib.dom 里的全局函数：出现这些名字不算错。 */
const KNOWN_GLOBALS = new Set(['setImmediate', 'clearImmediate'])

const started = Date.now()
const program = ts.createProgram([ENTRY], {
  noEmit: true,
  strict: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  skipLibCheck: true,
  allowImportingTsExtensions: true,
  resolveJsonModule: true,
  types: [],
  lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
})

const sources = program
  .getSourceFiles()
  .filter((s) => s.isDeclarationFile === false)
  .map((s) => s.fileName)
  .sort()
const rel = (file) => relative(ROOT, file).split(sep).join('/')

const diagnostics = ts.getPreEmitDiagnostics(program)
let known = 0
const fatal = diagnostics.filter((d) => {
  if (FATAL.has(d.code) === false) return false
  if (d.file !== undefined && d.start !== undefined && KNOWN_GLOBALS.has(d.file.text.slice(d.start, d.start + d.length))) {
    known += 1
    return false
  }
  return true
})
const byFile = new Map(sources.map((f) => [f, 0]))
for (const d of fatal) if (typeof d.file?.fileName === 'string') byFile.set(d.file.fileName, (byFile.get(d.file.fileName) ?? 0) + 1)

let pass = 0
let fail = 0
console.log(`检查 ${sources.length} 个源文件（host 入口），用时 ${Date.now() - started} ms`)
for (const file of sources) {
  const n = byFile.get(file) ?? 0
  if (n === 0) {
    pass += 1
    console.log(`  OK   ${rel(file)}`)
  } else {
    fail += 1
    console.log(`  FAIL ${rel(file)} —— ${n} 处「找不到名字」`)
  }
}
for (const d of fatal) {
  if (d.file === undefined || d.start === undefined) {
    console.log(`    · ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
    continue
  }
  const { line, character } = d.file.getLineAndCharacterOfPosition(d.start)
  console.log(`    · ${rel(d.file.fileName)}:${line + 1}:${character + 1} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
}
const other = diagnostics.length - fatal.length - known
if (other > 0) console.log(`（另有 ${other} 条其它诊断不在本脚本范围：缺 node 类型、既有类型债等，只计数不判）`)

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exitCode = fail === 0 && sources.length > 0 ? 0 : 1
process.exit(process.exitCode)
