#!/usr/bin/env node
/**
 * verify-auto-route —— 守住「网页版AI对话」单入口
 *
 * ## 用户要什么
 *
 * > 把这个插件的几个模型聚合到一个模型入口
 *
 * 模型选择器里应当**只有一个**「网页版AI对话」条目，而不是一组里挂 N 条
 * （`deepseek:ldw-fast`、`hunyuan:hunyuan-fast` …）。
 *
 * 具体用哪个平台由插件决定，规则必须**可预期、可解释**：
 * 当前平台 → 最近用过 → 默认平台 → 第一个已登录 → 都没登录就报错。
 *
 * ## 本脚本守什么
 *
 * 1. `pickPlatformForAuto` 的**真实实现**（transpile `src/host/auto-route.ts` 后真跑）
 *    —— 平台选择规则的每一条分支。
 * 2. adapter 的结构约束：
 *    - `listModels('webin-webai')` 只返回 1 条、name 是「网页版AI对话」
 *    - 模型 id 不含冒号（否则会被 `parseModel` 误拆成某个平台）
 *    - 老 id `deepseek:ldw-fast` 仍能解析（`resolveModel` / `prepareCall` 都不报错）
 *    - 旧路由 `webin-deepseek` 不受影响
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const autoRouteSrc = readFileSync(join(ROOT, 'src', 'host', 'auto-route.ts'), 'utf8')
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

console.log('=== 「网页版AI对话」单入口（自动路由）===\n')

console.log('[0] 加载真实实现（transpile 后真跑 auto-route.ts）')
let pickPlatformForAuto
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
    const js = ts.transpileModule(autoRouteSrc, {
      compilerOptions: { target: 99, module: 1 },
    }).outputText
    const mod = { exports: {} }
    /**
     * auto-route.ts import 了 `../shared/providers`（为了 DEFAULT_PROVIDER_ID）。
     * 这里给一个**真实的** providers 模块（同样 transpile 后加载），
     * 这样 DEFAULT_PROVIDER_ID 的值是货真价实的，不是手抄的。
     */
    const providersSrc = readFileSync(join(ROOT, 'src', 'shared', 'providers.ts'), 'utf8')
    const providersJs = ts.transpileModule(providersSrc, {
      compilerOptions: { target: 99, module: 1 },
    }).outputText
    const providersMod = { exports: {} }
    vm.runInNewContext(providersJs, {
      module: providersMod,
      exports: providersMod.exports,
      console,
    })
    const requireShim = (spec) => {
      if (spec === '../shared/providers') return providersMod.exports
      throw new Error('unexpected import: ' + spec)
    }
    vm.runInNewContext(js, {
      module: mod,
      exports: mod.exports,
      console,
      require: requireShim,
    })
    pickPlatformForAuto = mod.exports.pickPlatformForAuto
    check('auto-route.ts 导出了 pickPlatformForAuto', typeof pickPlatformForAuto, 'function')
  }
}

if (typeof pickPlatformForAuto === 'function') {
  const P = (id, loggedIn) => ({ id, loggedIn })

  console.log('\n[1] 规则 a：当前平台优先（且已登录）')
  {
    const r = pickPlatformForAuto({
      platforms: [P('deepseek', true), P('hunyuan', true), P('kimi', true)],
      currentPlatformId: 'hunyuan',
      lastUsed: { platformId: 'deepseek', at: 100 },
    })
    check('选中当前平台 hunyuan', r.platformId, 'hunyuan')
    check('理由 = current-platform', r.reason, 'current-platform')
  }

  console.log('\n[2] 规则 a 变体：当前平台未登录 ⇒ 不能选它')
  {
    const r = pickPlatformForAuto({
      platforms: [P('deepseek', true), P('hunyuan', false)],
      currentPlatformId: 'hunyuan',
      lastUsed: { platformId: 'deepseek', at: 100 },
    })
    check('跳过未登录的当前平台', r.platformId, 'deepseek')
    check('理由 = last-used', r.reason, 'last-used')
  }

  console.log('\n[3] 规则 b：读不到当前平台 ⇒ 用最近用过的平台')
  {
    const r = pickPlatformForAuto({
      platforms: [P('deepseek', true), P('hunyuan', true)],
      lastUsed: { platformId: 'hunyuan', at: 100 },
    })
    check('选中最近用过的平台', r.platformId, 'hunyuan')
    check('理由 = last-used', r.reason, 'last-used')
  }

  console.log('\n[4] 规则 b 变体：最近用过的也未登录 ⇒ 不能选它')
  {
    const r = pickPlatformForAuto({
      platforms: [P('deepseek', true), P('hunyuan', false)],
      lastUsed: { platformId: 'hunyuan', at: 100 },
    })
    check('跳过未登录的最近平台', r.platformId, 'deepseek')
    check('理由 = default', r.reason, 'default')
  }

  console.log('\n[5] 规则 c：默认平台（deepseek）已登录 ⇒ 直接用')
  {
    const r = pickPlatformForAuto({
      platforms: [P('deepseek', true), P('hunyuan', true)],
    })
    check('选中默认平台', r.platformId, 'deepseek')
    check('理由 = default', r.reason, 'default')
  }

  console.log('\n[6] 规则 c 变体：默认平台未登录 ⇒ 已登录平台里的第一个')
  {
    const r = pickPlatformForAuto({
      platforms: [P('deepseek', false), P('kimi', true), P('hunyuan', true)],
    })
    check('退到第一个已登录平台', r.platformId, 'kimi')
    check('理由 = first-logged-in', r.reason, 'first-logged-in')
  }

  console.log('\n[7] 规则 d：所有平台都没登录 ⇒ 明确报错（不选任何一个）')
  {
    const r = pickPlatformForAuto({
      platforms: [P('deepseek', false), P('hunyuan', false)],
      currentPlatformId: 'hunyuan',
    })
    check('不选平台', r.platformId, undefined)
    check('理由 = none-logged-in', r.reason, 'none-logged-in')
  }

  console.log('\n[8] 边界：平台列表为空')
  {
    const r = pickPlatformForAuto({ platforms: [] })
    check('不选平台', r.platformId, undefined)
    check('理由 = none-logged-in', r.reason, 'none-logged-in')
  }

  console.log('\n[9] 边界：currentPlatformId 为空串 ⇒ 视为未知')
  {
    const r = pickPlatformForAuto({
      platforms: [P('deepseek', true)],
      currentPlatformId: '',
    })
    check('落到默认平台', r.platformId, 'deepseek')
  }
}

console.log('\n[10] adapter：单入口的结构约束')
{
  check('总路由常量 AUTO_ROUTE = webin-webai', /const AUTO_ROUTE = 'webin-webai'/.test(adapterSrc), true)
  check('模型 id 常量不含冒号', /const AUTO_MODEL_ID = 'webai-auto'/.test(adapterSrc), true)
  check('listModels 对总路由只返回一条', /if \(provider === AUTO_ROUTE\) \{[\s\S]{0,900}?return Promise\.resolve\(\[\s*\{/.test(adapterSrc), true)
  check('那条的 name 是「网页版AI对话」', /name: '网页版AI对话'/.test(adapterSrc), true)
  check('providerInfo 对总路由返回「网页版AI对话」', /if \(provider === AUTO_ROUTE\) \{\s*\n\s*return \{ id: provider, name: '网页版AI对话' \}/.test(adapterSrc), true)
  check('resolveModel 认得 AUTO_MODEL_ID', /if \(String\(model \?\? ''\) === AUTO_MODEL_ID\)/.test(adapterSrc), true)
  check('prepareCall 认得 AUTO_MODEL_ID', /prepareCall[\s\S]{0,600}?String\(model \?\? ''\) === AUTO_MODEL_ID/.test(adapterSrc), true)
  check('streamOnce 里也会重新选平台', /options\.provider === AUTO_ROUTE && String\(options\.model \?\? ''\) === AUTO_MODEL_ID/.test(adapterSrc), true)
  check('全未登录时给出明确错误', /AUTO_NO_LOGIN_MESSAGE/.test(adapterSrc), true)
  check('老 id 仍走 parseModel 分支（没被删掉）', /const parsed = parseModel\(model\)/.test(adapterSrc), true)
  check('平台路由不再列模型（v0.3.13 单入口设计）', /平台路由 \$\{provider\} 不列模型[\s\S]{0,120}?return Promise\.resolve\(\[\]\)/.test(adapterSrc), true)
  check('modelInfoFor 死代码已删（平台不列模型后无人调用）', /function modelInfoFor/.test(adapterSrc), false)
  check('选了平台就一定调 pickAutoPlatform', /pickAutoPlatform\(\)/.test(adapterSrc), true)
  check('pickAutoPlatform 走纯函数规则', /pickPlatformForAuto\(/.test(adapterSrc), true)
  check('adapter 注入了 pickPlatformForAuto', /import \{ pickPlatformForAuto \} from '\.\/auto-route'/.test(adapterSrc), true)
}

console.log('\n[11] host：当前平台 / 最近平台都接上了')
{
  const hostSrc = readFileSync(join(ROOT, 'src', 'host', 'index.ts'), 'utf8')
  check('注入了 currentPlatform', /currentPlatform: \(\) => \{/.test(hostSrc), true)
  check('注入了 lastUsedPlatform', /lastUsedPlatform: \(\) => \{/.test(hostSrc), true)
  check('currentPlatform 来自客户端心跳', /liveClients\(\)/.test(hostSrc), true)
  check('lastUsedPlatform 来自会话游标', /sessionsPath\(p\.id\)/.test(hostSrc), true)
  check('总路由在注册路由表里', /const routes = \['webin-webai'/.test(hostSrc), true)
}

console.log('\n' + (fail === 0 ? '全部通过' : fail + ' 项失败') + '（' + pass + ' 通过 / ' + fail + ' 失败）')
process.exit(fail === 0 ? 0 : 1)
