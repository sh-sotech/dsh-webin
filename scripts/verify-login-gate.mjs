#!/usr/bin/env node
/**
 * **登录门禁 + 输入框 LDW 入口** 测试。
 *
 * ## 用户的两条要求
 *
 * 1. 「每次新建会话的时候，应该在这里加个 LDW，让登录一下」
 *    → 入口在输入框「+」菜单；平台登录可从设置页打开对应浮窗
 * 2. 「如果是已登录才能使用 LDW 那俩模型」
 *    → 未登录的平台**不列出模型**，且**调用时直接报错**
 *
 * ## 为什么判据是「登录快照」而不是「浏览器在线」
 *
 * 用「在线」会导致：重启 DSH 后、用户还没打开浮窗时，模型从选择器里
 * 消失 —— 用户会以为插件坏了。快照是持久化的，记录「上次确实登录过」。
 *
 * ## 为什么不能只看「快照文件存在」
 *
 * DeepSeek 未登录时**也会写 `userToken` 键**，值是 `{"value":null}`。
 * 实测过这个坑：早期版本因此把空快照当成有效快照，覆盖了真快照。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
    console.log(`  OK   ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name}\n       期望 ${e}\n       实际 ${a}`)
  }
}

function makeHttp(method, url, body) {
  const chunks = []
  let resolveDone
  const done = new Promise((r) => {
    resolveDone = r
  })
  const req = {
    method,
    url,
    on(event, cb) {
      if (event === 'data' && body !== undefined) setTimeout(() => cb(Buffer.from(body)), 0)
      if (event === 'end')
        setTimeout(() => {
          cb()
          resolveDone()
        }, 1)
      return this
    },
    destroy() {},
  }
  const res = {
    statusCode: 200,
    headers: {},
    chunks,
    writeHead(code, headers) {
      this.statusCode = code
      Object.assign(this.headers, headers ?? {})
      return this
    },
    end(text) {
      if (text !== undefined) chunks.push(String(text))
      resolveDone()
    },
  }
  return { req, res, done }
}

async function call(handler, method, url, body) {
  const { req, res, done } = makeHttp(method, url, body)
  await handler(req, res)
  await Promise.race([done, new Promise((r) => setTimeout(r, 2000))])
  const text = res.chunks.join('')
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.statusCode, text, json }
}

function makeCtx() {
  const routes = new Map()
  const adapters = new Map()
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect(cb) {
      cb()
      return () => {}
    },
    llm: {
      registerAdapter(providers, adapter) {
        for (const p of providers) adapters.set(p, adapter)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => {}
      },
    },
    slots: { inject() {}, register: (o, c) => ({ o, c }) },
  }
  return { ctx, routes, adapters }
}

/** 写一份登录快照到 state 目录。 */
function writeSnapshot(platform, body) {
  const dir = join(process.env.DSH_HOME, 'webin', 'auth')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${platform}.json`), typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
}

console.log('=== 登录门禁 + 输入框 LDW 入口 测试 ===\n')

const cleanupState = isolate('webin-login-gate')
/** 默认关着模型展示；这里要验证 listModels 的真实清单。 */
enableModelPicker()
const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
const { apply } = mod

console.log('[1] 未登录时：不列出模型')
{
  const A = makeCtx()
  await apply(A.ctx)
  const adapter = A.adapters.get('webin-deepseek')
  const models = await adapter.listModels('webin-webai')
  check('⭐ 开关打开后入口独立于登录快照出现', models.length, 1)
  check('⭐ 单入口 id 是 webai-auto', models[0]?.id, 'webai-auto')
  /** v0.3.13 规则 d：全未登录时真正调用单入口才报错（不瞎挑平台）。 */
  const stream = adapter.stream({
    provider: 'webin-webai',
    model: 'webai-auto',
    sessionId: 'auto-gate-1',
    messages: [{ role: 'user', content: '你好' }],
  })
  const chunks = []
  for await (const c of stream) chunks.push(c)
  const finish = chunks.find((c) => c.type === 'finish')
  check('⭐ 全未登录 ⇒ 单入口调用报 WEBIN_NOT_LOGGED_IN', finish?.reason?.failure?.code, 'WEBIN_NOT_LOGGED_IN')
  check('⭐ 报错说「登录任意一个站点即可」', /任意一个站点/.test(String(finish?.reason?.failure?.message ?? '')), true)
}

console.log('\n[2] ⭐ 登录后：列出模型')
{
  writeSnapshot('deepseek', {
    localStorage: { userToken: '{"value":"tok-abc","__version":"0"}' },
    url: 'https://chat.deepseek.com/',
  })
  const A = makeCtx()
  await apply(A.ctx)
  const adapter = A.adapters.get('webin-deepseek')
  const models = await adapter.listModels('webin-webai')
  check('⭐ 已登录 ⇒ 单入口出现', models.length, 1)
  check('⭐ id 是 webai-auto', models[0]?.id, 'webai-auto')
  check('⭐ name 是「网页版AI对话」', models[0]?.name, '网页版AI对话')
}

console.log('\n[3] ⭐ 未登录快照（userToken=null）：入口仍显示，发送时才拦截')
{
  /**
   * 实测坑：DeepSeek 未登录时也写 `userToken` 键，值是 `{"value":null}`。
   * 只看「键存在」会误判成已登录。
   */
  writeSnapshot('deepseek', {
    localStorage: {
      userToken: '{"value":null,"__version":"0"}',
      __appKit_userInfo: '{"value":{"id":null}}',
    },
    url: 'https://chat.deepseek.com/sign_in',
  })
  const A = makeCtx()
  await apply(A.ctx)
  const adapter = A.adapters.get('webin-deepseek')
  const models = await adapter.listModels('webin-webai')
  check('⭐ null token 仍显示单入口', models.length, 1)
}

console.log('\n[4] 坏快照文件不能让插件挂掉')
{
  writeSnapshot('deepseek', '{ 这不是合法 JSON')
  const A = makeCtx()
  let threw = null
  try {
    await apply(A.ctx)
  } catch (e) {
    threw = String(e)
  }
  check('⭐ 坏文件不影响加载', threw, null)
  const adapter = A.adapters.get('webin-deepseek')
  const models = await adapter.listModels('webin-webai')
  check('坏文件也不隐藏单入口', models.length, 1)
}

console.log('\n[5] ⭐ 畸形 token（像 JSON 但解析失败）不能被当成有效')
{
  writeSnapshot('deepseek', { localStorage: { userToken: '{broken' } })
  const A = makeCtx()
  await apply(A.ctx)
  const adapter = A.adapters.get('webin-deepseek')
  const models = await adapter.listModels('webin-webai')
  check('⭐ 畸形值也不隐藏单入口', models.length, 1)
}

console.log('\n[6] 裸字符串 token（旧版页面写法）算登录')
{
  writeSnapshot('deepseek', { localStorage: { userToken: 'raw-token-without-wrapper' } })
  const A = makeCtx()
  await apply(A.ctx)
  const adapter = A.adapters.get('webin-deepseek')
  const models = await adapter.listModels('webin-webai')
  check('裸 token 算登录', models.length, 1)
}

console.log('\n[7] ⭐ 未登录时调用模型 → 明确报错（不是莫名其妙的输入框错误）')
{
  writeSnapshot('deepseek', { localStorage: { userToken: '{"value":null}' } })
  const A = makeCtx()
  await apply(A.ctx)
  const adapter = A.adapters.get('webin-deepseek')

  const stream = adapter.stream({
    provider: 'webin-deepseek',
    model: 'deepseek:ldw-fast',
    sessionId: 'gate-1',
    messages: [{ role: 'user', content: '你好' }],
  })
  const chunks = []
  for await (const c of stream) chunks.push(c)
  const finish = chunks.find((c) => c.type === 'finish')
  check('⭐ 以 error 结束', finish?.reason?.kind, 'error')
  check('⭐ 错误码 WEBIN_NOT_LOGGED_IN', finish?.reason?.failure?.code, 'WEBIN_NOT_LOGGED_IN')
  check('⭐ 提示里说了怎么登录', /登录/.test(finish?.reason?.failure?.message ?? ''), true)
  check('⭐ 提示里指向「+」菜单里的浮窗入口', /\+.*打开网页版对话浮窗/.test(finish?.reason?.failure?.message ?? ''), true)
  /** 不能真的派发任务（否则页面会跳登录页）。 */
  check('没有派发任务', chunks.some((c) => c.type === 'text-delta'), false)
}

console.log('\n[8] GET /status 暴露 loggedInPlatforms')
{
  writeSnapshot('deepseek', { localStorage: { userToken: '{"value":"tok"}' } })
  const A = makeCtx()
  await apply(A.ctx)
  const route = [...A.routes.values()].find((r) => r.path === '/dsh-webin/api')
  const res = await call(route.handler, 'GET', '/dsh-webin/api/status')
  check('状态 200', res.status, 200)
  check('⭐ 有 loggedInPlatforms', Array.isArray(res.json?.loggedInPlatforms), true)
  check('⭐ deepseek 在里面', (res.json?.loggedInPlatforms ?? []).includes('deepseek'), true)
  check('qwen 不在（没登录过）', (res.json?.loggedInPlatforms ?? []).includes('qwen'), false)
}

console.log('\n[9] GET /providers 也带 loggedInPlatforms（设置页要用）')
{
  const A = makeCtx()
  await apply(A.ctx)
  const route = [...A.routes.values()].find((r) => r.path === '/dsh-webin/api')
  const res = await call(route.handler, 'GET', '/dsh-webin/api/providers')
  check('有 loggedInPlatforms', Array.isArray(res.json?.loggedInPlatforms), true)
}

console.log('\n[10] ⭐ client 侧：「+」菜单入口已整体移除（v0.3.6），入口只剩浮窗头像与设置页')
{
  const client = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
  const source = readFileSync(join(ROOT, 'src', 'client', 'index.ts'), 'utf8')
  /**
   * v0.3.6：用户明确「该插件不再需要从加号入口进入」，commandUi 客户端命令贡献整段撤掉。
   * 功能并入浮窗（工具条平台下拉）与插件设置页（settings.section）。
   */
  /** 旧入口的注册三件套必须全部消失（看产物，不看裸字符串注释）。 */
  check('⭐ 不再 inject conversation.input.left', /inject\("conversation\.input\.left"/.test(client), false)
  check('⭐ 不再 register conversation.input.left', /name:\s*"conversation\.input\.left"/.test(client), false)
  check('⭐ 不再导出 LdwLoginButton', client.includes('LdwLoginButton'), false)
  check('⭐ 不再有「网页版对话未就绪」文案', client.includes('网页版对话未就绪'), false)
  /** 「+」菜单贡献的全部痕迹清零。 */
  check('⭐ 不再作用域注入 commandUi', /commandUi/.test(source), false)
  check('⭐ 不再注册命令 webin', /name:\s*"webin"/.test(client), false)
  check('⭐ 不再用 popupSelect', /popupSelect/.test(source), false)
  check('⭐ 不再有 webinMenuRows / pickWebinMenuRow', /webinMenuRows|pickWebinMenuRow/.test(source), false)
  check('⭐ 不再有 VIEW_NAME 常量', /VIEW_NAME/.test(source), false)
  check('⭐ 不再切模型走 modelDirectories', /modelDirectories|selectWebinModel/.test(source), false)
  /** 设置页入口仍在：settings.section + SETTINGS_NAME。 */
  check('⭐ 设置页注册仍在', /settings\.section/.test(source) && /SETTINGS_NAME/.test(source), true)
  /** 面板动作桥保留（设置页「去登录 / 打开」仍要用），但只剩 open。 */
  check('⭐ 面板动作桥 panelBridge 仍在', client.includes('panelBridge'), true)
  check('⭐ 桥在卸载时摘掉', /panelBridge = null/.test(client), true)
  check('⭐ 桥只剩 open（无 openFloat/toggleFloat/mode）', !/openFloat|toggleFloat|panelBridge\?\.mode|panelBridge\.mode/.test(source), true)
  /**
   * 设置页拿不到组件 state ⇒ 必须靠桥，不能直接 setPlatformId。
   * 桥 open 经组件内的 switchPlatform 改平台；只有 switchPlatform 和面板里的下拉框调用 setPlatformId。
   */
  check(
    '⭐ 桥里才改 platformId',
    /switchPlatform\(platformId\)/.test(client) && /const switchPlatform = \(id\) => \{\s*setPlatformId\(id\)/.test(client),
    true,
  )
}

console.log('\n[10b] ⭐ 设置页登录卡片已移除（v0.3.8，判据不实）')
{
  /**
   * ## 用户决定（2026-12-24）
   *
   * 设置页「登录」卡片显示「已登录」，但切到该平台时仍需几秒才真正登录 ——
   * 判据不实，干脆取消该显示。卡片整段删除，`goToPlatform` 一并删除。
   */
  const client = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
  /** 平台卡片仍在读 loggedInPlatforms（状态点要用）。 */
  check('⭐ 仍读 loggedInPlatforms', client.includes('loggedInPlatforms'), true)
  /** 登录区整段删除（注释里提到旧功能名是正常的，判据只看字符串字面量）。 */
  check('⭐ 不再有「✓ 已登录」标签', /✓ 已登录/.test(client), false)
  check('⭐ 不再有「去登录」按钮', /['"]去登录['"]/.test(client), false)
  check('⭐ 不再有「打开浏览器」', client.includes('打开浏览器'), false)
  check('⭐ 不再有「重启 DSH 后仍有效」说明', /重启 DSH 后仍有效/.test(client), false)
  check('⭐ 登录说明整段删除', client.includes('已登录的平台可以直接用'), false)
  const source = readFileSync(join(ROOT, 'src', 'client', 'index.ts'), 'utf8')
  check('⭐ goToPlatform 已删除', /function goToPlatform/.test(source), false)
  /** 面板动作桥保留（切平台 + 浮窗仍要它）。 */
  check('⭐ 面板动作桥 panelBridge 仍在', client.includes('panelBridge'), true)
  check('⭐ 桥里才改 platformId', /switchPlatform\(platformId\)/.test(source) && /const switchPlatform = \(id: string\): void => \{\s*setPlatformId\(id\)/.test(source), true)
  /** 设置入口改走浮窗工具条「⚙ 设置」。 */
  check('⭐ 工具条有「⚙ 设置」入口', /webin-gear/.test(source), true)
  check('⭐ 设置面板覆盖视口渲染 LdwSettings', /webin-settings-overlay/.test(source) && /createElement\(LdwSettings\)/.test(source), true)
  /** v0.3.12 起归档功能全量下线 —— 归档空态说明也随之移除。 */
  check('⭐ 归档空态说明已随归档功能移除', /只记录\*\*经 DSH 发出\*\*/.test(source), false)
}

console.log('\n[11] client 与 host 用同一套登录判断（不能各写一份）')
{
  const shared = readFileSync(join(ROOT, 'src', 'shared', 'auth-snapshot.ts'), 'utf8')
  check('共用模块存在', shared.includes('snapshotLooksLoggedIn'), true)
  check('有文本入口（host 用）', shared.includes('snapshotTextLooksLoggedIn'), true)
  const client = readFileSync(join(ROOT, 'src', 'client', 'index.ts'), 'utf8')
  check('⭐ client 从 shared 导入（不是本地副本）', /from '\.\.\/shared\/auth-snapshot'/.test(client), true)
  check('⭐ client 没有本地重复定义', /^function snapshotLooksLoggedIn/m.test(client), false)
}

console.log('\n[?] ⭐⭐⭐ 登录页的文字绝不能被当成回复交付')
{
  /**
   * ## 用户实测（真实事故）
   *
   * 会话掉线跳到登录页后，DOM 抓取把登录页内容读成了「最新回复」，交付给 DSH：
   *
   *     +86
   *     注册登录即代表已阅读并同意用户的 用户协议 与 隐私政策...
   *     密码登录使用 Apple 账号登录
   *     微信扫码登录
   *     浙ICP备2023025841号 · 联系我们
   *
   * ## 为什么危险
   *
   * DOM 抓取是**兜底**路径，只认「最后一个像回复的容器」。页面跳到登录页后，
   * 它读到的东西完全不是回复 —— 而这类内容交付后**看起来像正常文本**，
   * 比报错更难察觉。
   */
  const clientSrc = readFileSync(join(ROOT, 'src', 'client', 'index.ts'), 'utf8')

  check('⭐⭐⭐ 有登录页 URL 判据', /sign\[_-\]\?in|sign\[_-\]\?up/.test(clientSrc), true)
  check('⭐⭐ 命中后拒绝交付抓取内容', /拒绝把页面文字当回复交付/.test(clientSrc), true)
  check('⭐⭐ 改为明确报错', /网页版对话已掉线到登录页/.test(clientSrc), true)
}

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
cleanupState()
process.exitCode = fail === 0 ? 0 : 1
/** ⚠️ 显式退出 —— 防 handle 悬挂把 npm run check 卡死（verify-lifecycle 实测踩过）。 */
process.exit(process.exitCode)
