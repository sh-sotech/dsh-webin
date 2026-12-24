#!/usr/bin/env node
/**
 * verify-useronly-reminder —— 守住「DSH 注入的 `<system-reminder>` 不许吞掉用户原话」
 *
 * ## 病根
 *
 * DSH 会把 `AGENTS.md`、每轮时间戳/时区等元数据以 **user 消息**注入，
 * 内容包裹在 `<system-reminder>…</system-reminder>` 里，而且**排在用户原话之后**。
 *
 * 插件的 userOnly 短路原本「取最后一条 user 消息」，于是拿到的是 reminder，
 * 用户真正的问题被整个丢掉 —— 网页端只收到一坨 harness 元数据。
 *
 * ## 本脚本守什么
 *
 * 直接跑 `src/host/serialize.ts` 里 `stripSystemReminders` 的**真实实现**
 * （transpile 后用 node vm 执行，不是复制一份逻辑重测）。
 *
 * 用例：
 *   1. 单个 reminder + 用户原话 ⇒ 只剩用户原话
 *   2. 多个 reminder 块 + 用户原话 ⇒ 只剩用户原话
 *   3. reminder 内容跨多行 ⇒ 正确剥离
 *   4. 只有 reminder、没有用户原话 ⇒ 剥后为空
 *   5. 用户正文里含 `<system-reminder>` 字样但**未闭合** ⇒ 原样保留（不误伤）
 *   6. 纯用户原话（无 reminder）⇒ 原样保留（回归底线）
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const serializeSrc = readFileSync(join(ROOT, 'src', 'host', 'serialize.ts'), 'utf8')
const adapterSrc = readFileSync(join(ROOT, 'src', 'host', 'adapter.ts'), 'utf8')

let pass = 0
let fail = 0
const check = function (name, actual, expected) {
  if (arguments.length < 3) expected = true
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) {
    pass += 1
    console.log('  OK   ' + name)
  } else {
    fail += 1
    console.log('  FAIL ' + name + '\n       期望 ' + e + '\n       实际 ' + a)
  }
}

console.log('=== 剥掉 DSH 注入的 <system-reminder> ===\n')

console.log('[0] 加载真实实现（transpile 后真跑 serialize.ts）')
let stripSystemReminders
{
  let ts
  try {
    ts = (await import('typescript')).default
  } catch {
    ts = undefined
  }
  if (ts === undefined) {
    check('typescript 可加载（否则本脚本无法验证真实行为）', false)
  } else {
    const js = ts.transpileModule(serializeSrc, { compilerOptions: { target: 99, module: 1 } }).outputText
    const mod = { exports: {} }
    vm.runInNewContext(js, { module: mod, exports: mod.exports, console })
    stripSystemReminders = mod.exports.stripSystemReminders
    check('serialize.ts 导出了 stripSystemReminders', typeof stripSystemReminders, 'function')
  }
}

if (typeof stripSystemReminders === 'function') {
  console.log('\n[1] 单个 reminder + 用户原话')
  {
    const text = [
      '<system-reminder>',
      'Time sampled while preparing turn 1, step 1: 2026-12-24T18:33:28+08:00[Asia/Shanghai]',
      'Browser time zone for this request: Asia/Shanghai.',
      'Elapsed since the preceding model-visible message: unavailable.',
      '</system-reminder>',
      '',
      '今天想让我帮你做点什么呢？',
    ].join('\n')
    check('只剩用户原话', stripSystemReminders(text), '今天想让我帮你做点什么呢？')
  }

  console.log('\n[2] 用户原话在前、reminder 在后（DSH 的真实顺序）')
  {
    const text = [
      '回顾上次聊天内容',
      '',
      '<system-reminder>',
      'Some harness metadata',
      '</system-reminder>',
    ].join('\n')
    check('只剩用户原话', stripSystemReminders(text), '回顾上次聊天内容')
  }

  console.log('\n[3] 多个 reminder 块 + 用户原话')
  {
    const text = [
      '<system-reminder>',
      'first block',
      '</system-reminder>',
      '用户真正的问题',
      '<system-reminder>',
      'second block',
      '</system-reminder>',
    ].join('\n')
    check('只剩用户原话', stripSystemReminders(text), '用户真正的问题')
  }

  console.log('\n[4] reminder 内容跨多行')
  {
    const text = [
      '<system-reminder>',
      'line one',
      'line two',
      '',
      'line four',
      '</system-reminder>',
      '问题在这里',
    ].join('\n')
    check('多行块被完整剥离', stripSystemReminders(text), '问题在这里')
  }

  console.log('\n[5] 只有 reminder、没有用户原话 ⇒ 剥后为空')
  {
    const text = ['<system-reminder>', 'only metadata', '</system-reminder>'].join('\n')
    check('剥后为空串', stripSystemReminders(text), '')
  }

  console.log('\n[6] 用户正文含 <system-reminder> 字样但未闭合 ⇒ 原样保留')
  {
    const text = '我刚才写了一个 <system-reminder> 标签但是没闭合'
    check('原样保留（不误伤）', stripSystemReminders(text), text)
  }

  console.log('\n[7] 纯用户原话（无 reminder）⇒ 原样保留（回归底线）')
  {
    check('普通文本原样返回', stripSystemReminders('帮我写一首诗'), '帮我写一首诗')
    check('空串仍是空串', stripSystemReminders(''), '')
    check('带空白的普通文本保留内容', stripSystemReminders('  hello  '), 'hello')
  }
}

console.log('\n[8] adapter 的 userOnly 分支确实用了这个函数')
{
  check('adapter 导入了 stripSystemReminders', /import \{[^}]*stripSystemReminders[^}]*\} from '\.\/serialize'/.test(adapterSrc), true)
  check('userOnly 分支调用了它', /stripSystemReminders\(normalizeNewlines\(contentToText\(m\.content\)\)\)/.test(adapterSrc), true)
  check('剥空时继续往前找（不是 break）', /if \(candidate !== ''\) \{[\s\S]{0,200}?break/.test(adapterSrc), true)
}

console.log('\n' + (fail === 0 ? '全部通过' : fail + ' 项失败') + '（' + pass + ' 通过 / ' + fail + ' 失败）')
process.exit(fail === 0 ? 0 : 1)
