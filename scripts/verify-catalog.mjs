#!/usr/bin/env node
/**
 * ## v0.3.15：模型目录链路回归（用户报「DSH 的模型里选不到网页版AI对话」）
 *
 * ## 根因（本脚本守住的两条契约）
 *
 * DSH 侧构建选择器目录的真实链路（从 app.asar 提取核对）：
 *
 *   1. `dsh-api-settings-controller/src/models.ts` 的 `buildModelCatalog(ctx)`：
 *      对每个 provider 先 `ctx.llm.listModels(provider.id)`，再对**每条**模型
 *      `ctx.llm.resolveModelInfo(provider.id, model.id)`；**任何一条抛错，
 *      整组进 `failures`，选择器里整组消失**（`groups` 只收成功且非空的组）。
 *   2. `dsh-llm` 的 `normalizeModelInfo(registration, model, resolved)`：
 *      强制 `resolved.provider === 请求的 provider`、`resolved.id === model`、
 *      name 非空 —— 违反就抛 `INVALID_MODEL_INFO`，同样整组消失。
 *
 * v0.3.14 及之前的两处违约：
 *   - 全未登录时 `resolveModel('webin-webai', 'webai-auto')` 直接 reject
 *     （登录门禁放错了层）⇒ 契约 1 失败；
 *   - 有登录平台时回传 `provider = routeFor(平台)`（如 `webin-deepseek`）
 *     ⇒ 契约 2 失败。**所以无论登录与否，聚合入口都到不了选择器。**
 *
 * v0.3.15 修复：`webai-auto` 的 resolveModel / prepareCall 永不抛错、
 * provider 回显 `webin-webai`、name 保持「网页版AI对话」；全未登录给占位解析
 * （不声明 reasoning），登录门禁留在 streamOnce（WEBIN_NOT_LOGGED_IN）。
 *
 * 本脚本按 DSH 的真实顺序走一遍：listModels → 逐条 resolveModelInfo（复刻
 * normalizeModelInfo 的校验）→ buildModelCatalog 式的分组过滤，断言
 * 「网页版AI对话」组在**未登录 / 已登录**两种状态下都存活。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolate, enableModelPicker } from './lib/isolate.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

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

function makeCtx() {
  const adapters = new Map()
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect(cb) {
      const dispose = cb()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    llm: {
      registerAdapter(providers, adapter) {
        for (const p of providers) adapters.set(p, adapter)
        return () => {
          for (const p of providers) adapters.delete(p)
        }
      },
    },
    webServer: { register() { return () => {} } },
    slots: { inject() {}, register: (o, c) => ({ o, c }) },
  }
  return { ctx, adapters }
}

/**
 * 复刻 dsh-llm `normalizeModelInfo` 的硬校验（INVALID_MODEL_INFO /
 * INVALID_MODEL_CONTEXT / INVALID_MODEL_REASONING），一字不差地按契约来。
 */
function normalizeModelInfo(provider, model, resolved) {
  if (
    typeof resolved.provider !== 'string' || resolved.provider !== provider ||
    typeof resolved.id !== 'string' || resolved.id !== model ||
    typeof resolved.name !== 'string' || resolved.name.length === 0 ||
    (resolved.description !== undefined && typeof resolved.description !== 'string')
  ) throw new Error(`INVALID_MODEL_INFO: provider "${provider}" model "${model}"`)
  if (resolved.context !== undefined && (!Number.isInteger(resolved.context.contextWindow) || resolved.context.contextWindow <= 0)) {
    throw new Error('INVALID_MODEL_CONTEXT')
  }
  if (resolved.reasoning !== undefined) {
    if (resolved.reasoning.efforts.length === 0) throw new Error('INVALID_MODEL_REASONING')
  }
  return resolved
}

/**
 * 复刻 `buildModelCatalog`：listModels → 逐条 resolveModelInfo，
 * 任何一条抛错整组进 failures；groups 只收成功且非空的组。
 */
async function buildModelCatalog(adapter, providerIds) {
  const groups = []
  const failures = []
  for (const id of providerIds) {
    try {
      const info = adapter.providerInfo(id)
      const models = await adapter.listModels(id)
      const entries = []
      for (const model of models) {
        const resolved = await adapter.resolveModel(id, model.id)
        normalizeModelInfo(id, model.id, resolved)
        entries.push({ id: model.id, name: model.name })
      }
      if (entries.length > 0) groups.push({ id, name: info.name, models: entries })
    } catch (error) {
      failures.push({ id, message: String(error?.message ?? error) })
    }
  }
  return { groups, failures }
}

function writeSnapshot(platform) {
  const dir = join(process.env.DSH_HOME, 'webin', 'auth')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, platform + '.json'),
    JSON.stringify({ localStorage: { userToken: '{"value":"tok","__version":"0"}' }, url: 'https://chat.deepseek.com/' }),
    'utf8',
  )
}

console.log('=== v0.3.15 模型目录链路（buildModelCatalog + normalizeModelInfo）===\n')

const cleanupState = isolate('webin-catalog')
enableModelPicker()

const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
const { apply } = mod

console.log('[1] ⭐ 全未登录：聚合入口仍进目录（v0.3.14 在这里整组消失）')
{
  const A = makeCtx()
  await apply(A.ctx)
  const adapter = A.adapters.get('webin-webai')
  const routes = [...A.adapters.keys()]
  const catalog = await buildModelCatalog(adapter, routes)
  const group = catalog.groups.find((g) => g.id === 'webin-webai')
  check('⭐ webin-webai 组存活（不在 failures）', group !== undefined, true)
  check('⭐ 组名是「网页版AI对话」', group?.name, '网页版AI对话')
  check('⭐ 组里只有一条 webai-auto', group?.models, [{ id: 'webai-auto', name: '网页版AI对话' }])
  check('webin-webai 不在 failures', catalog.failures.some((f) => f.id === 'webin-webai'), false)

  const resolved = await adapter.resolveModel('webin-webai', 'webai-auto')
  check('⭐ 占位解析 provider 回显 webin-webai', resolved.provider, 'webin-webai')
  check('⭐ 占位解析 id 回显 webai-auto', resolved.id, 'webai-auto')
  check('⭐ 占位解析 name 保持「网页版AI对话」', resolved.name, '网页版AI对话')
  check('⭐ 占位解析不声明 reasoning（避免 DSH 塞默认 effort）', resolved.reasoning, undefined)
  check('占位解析 description 给出登录指引', /任意一个站点/.test(String(resolved.description ?? '')), true)
  check('占位解析仍带 contextWindow（压缩阈值可用）', typeof resolved.context?.contextWindow, 'number')

  const call = await adapter.prepareCall('webin-webai', 'webai-auto')
  check('⭐ prepareCall 不抛错且 provider 一致', call.model.provider, 'webin-webai')
  const chunks = []
  for await (const c of call.stream({
    provider: 'webin-webai',
    model: 'webai-auto',
    sessionId: 'catalog-gate-1',
    messages: [{ role: 'user', content: '你好' }],
  })) chunks.push(c)
  const finish = chunks.find((c) => c.type === 'finish')
  check('⭐ 真正发送时才报 WEBIN_NOT_LOGGED_IN', finish?.reason?.failure?.code, 'WEBIN_NOT_LOGGED_IN')
}

console.log('\n[2] ⭐ 已登录：目录同样存活，且 provider 不再回平台路由')
{
  writeSnapshot('deepseek')
  const A = makeCtx()
  await apply(A.ctx)
  const adapter = A.adapters.get('webin-webai')
  const catalog = await buildModelCatalog(adapter, [...A.adapters.keys()])
  const group = catalog.groups.find((g) => g.id === 'webin-webai')
  check('⭐ webin-webai 组存活', group !== undefined, true)
  check('⭐ 仍只有一条 webai-auto', group?.models?.length, 1)

  const resolved = await adapter.resolveModel('webin-webai', 'webai-auto')
  check('⭐ provider 回显 webin-webai（不是 webin-deepseek）', resolved.provider, 'webin-webai')
  check('⭐ id 回显 webai-auto', resolved.id, 'webai-auto')
  check('⭐ name 保持「网页版AI对话」（不被平台模型名顶掉）', resolved.name, '网页版AI对话')
  check('已登录时带平台 contextWindow', resolved.context?.contextWindow, 1_048_576)

  const call = await adapter.prepareCall('webin-webai', 'webai-auto')
  check('⭐ prepareCall provider 一致', call.model.provider, 'webin-webai')
  check('⭐ prepareCall name 保持「网页版AI对话」', call.model.name, '网页版AI对话')
}

console.log('\n[3] 总路由下的老 id（平台:模型）也回显 AUTO_ROUTE')
{
  const A = makeCtx()
  await apply(A.ctx)
  const adapter = A.adapters.get('webin-webai')
  const resolved = await adapter.resolveModel('webin-webai', 'deepseek:ldw-fast')
  check('⭐ 老 id provider 回显 webin-webai', resolved.provider, 'webin-webai')
  check('老 id 原样回显', resolved.id, 'deepseek:ldw-fast')
  const call = await adapter.prepareCall('webin-webai', 'deepseek:ldw-fast')
  check('⭐ 老 id prepareCall provider 一致', call.model.provider, 'webin-webai')

  /** 平台路由自身的回显不受影响（老会话走 webin-deepseek 路由）。 */
  const direct = await adapter.resolveModel('webin-deepseek', 'deepseek:ldw-fast')
  check('平台路由回显仍是平台路由', direct.provider, 'webin-deepseek')
}

console.log('\n[4] 开关关闭：目录里不出现（既有行为不回归）')
{
  const { writeFileSync: write, readFileSync: read } = await import('node:fs')
  const path = join(process.env.DSH_HOME, 'webin', 'config.json')
  write(path, JSON.stringify({ ...JSON.parse(read(path, 'utf8')), exposeModelsInPicker: false }), 'utf8')
  const A = makeCtx()
  await apply(A.ctx)
  const adapter = A.adapters.get('webin-webai')
  const catalog = await buildModelCatalog(adapter, [...A.adapters.keys()])
  check('⭐ 关掉后没有 webin-webai 组', catalog.groups.some((g) => g.id === 'webin-webai'), false)
}

cleanupState()

console.log('\n' + (fail === 0 ? '全部通过' : '有失败') + '：' + pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail === 0 ? 0 : 1)
