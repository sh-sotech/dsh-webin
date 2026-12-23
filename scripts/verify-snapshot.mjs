#!/usr/bin/env node
/**
 * `snapshotLooksLoggedIn()` 的单元测试。
 *
 * 背景：这个函数是为了修一个**实测踩到的 bug** ——
 * DeepSeek 未登录时也会写 `userToken` / `__appKit_userInfo` 这些键，
 * 值是 `null`。早期版本只检查键是否存在，于是重启后的登录页
 * **把上一次的有效快照覆盖成空快照**，下次启动回写的就是一个空 token。
 *
 * 真实污染样本（实测自 ~/.dsh/webin/auth/default.json）：
 *   url: https://chat.deepseek.com/sign_in
 *   userToken: {"value":null,"__version":"0"}
 *   __appKit_userInfo: {"value":{"id":null},"__version":"0"}
 *
 * 用法：node scripts/verify-snapshot.mjs
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = dirname(dirname(fileURLToPath(import.meta.url)))

const bundle = readFileSync(join(SRC, 'lib', 'client.js'), 'utf8')
const m = bundle.match(/function snapshotLooksLoggedIn\(([^)]*)\)\s*\{/)
if (m === null) throw new Error('产物里找不到 snapshotLooksLoggedIn —— 先跑 npm run build')
const start = m.index
const openBrace = bundle.indexOf('{', start)

let depth = 0
let braceEnd = -1
for (let i = openBrace; i < bundle.length; i += 1) {
  if (bundle[i] === '{') depth += 1
  else if (bundle[i] === '}') {
    depth -= 1
    if (depth === 0) {
      braceEnd = i + 1
      break
    }
  }
}
const rest = bundle.slice(openBrace)
const nextDecl = rest.search(/\n\t\t(?:function |const |exports\.)/)
const declEnd = nextDecl < 0 ? bundle.length : openBrace + nextDecl
const end = braceEnd > 0 && braceEnd <= declEnd ? braceEnd : declEnd

/**
 * ⚠️ `snapshotLooksLoggedIn` 依赖 `unwrapAppKit`（两者同来自
 * `src/shared/auth-snapshot.ts`，client 与 host 共用）。只抠前者会
 * `ReferenceError: unwrapAppKit is not defined`（踩过）。
 */
const helperMatch = bundle.match(/function unwrapAppKit\(([^)]*)\)\s*\{/)
if (helperMatch === null) throw new Error('产物里找不到 unwrapAppKit —— 先跑 npm run build')

const rest2 = bundle.slice(openBrace)
const nextDecl2 = rest2.search(/\n\t\t(?:function |const |exports\.)/)
const declEnd2 = nextDecl2 < 0 ? bundle.length : openBrace + nextDecl2
const end2 = braceEnd > 0 && braceEnd <= declEnd2 ? braceEnd : declEnd2

// eslint-disable-next-line no-new-func
const snapshotLooksLoggedIn = new Function(
  `${bundle.slice(helperMatch.index, end2)}\n; return snapshotLooksLoggedIn;`,
)()

let pass = 0
let fail = 0
const check = (name, actual, expected) => {
  const ok = actual === expected
  if (ok) {
    pass += 1
    console.log(`  OK   ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name} — 期望 ${expected}，实际 ${actual}`)
  }
}

const wrap = (v) => JSON.stringify({ value: v, __version: '0' })

console.log('=== snapshotLooksLoggedIn 单元测试 ===\n')

console.log('[1] 真实污染样本（必须判为未登录）')
check(
  'userToken={"value":null} + userInfo.id=null（实测样本）',
  snapshotLooksLoggedIn({
    localStorage: {
      userToken: '{"value":null,"__version":"0"}',
      __appKit_userInfo: '{"value":{"id":null},"__version":"0"}',
    },
    url: 'https://chat.deepseek.com/sign_in',
  }),
  false,
)

console.log('\n[2] 有效登录态（必须判为已登录）')
check(
  'userToken 非空',
  snapshotLooksLoggedIn({
    localStorage: { userToken: wrap('sample-token-abcdefgh') },
  }),
  true,
)
check(
  'userInfo.id 非空（token 缺失也能认）',
  snapshotLooksLoggedIn({
    localStorage: { __appKit_userInfo: '{"value":{"id":"b3a51eb9-c8b5-4688-be25-1d96d4ab6ccf"},"__version":"0"}' },
  }),
  true,
)

console.log('\n[3] 各种空/畸形值（必须判为未登录）')
check('空对象', snapshotLooksLoggedIn({}), false)
check('localStorage 缺失', snapshotLooksLoggedIn({ url: 'x' }), false)
check('localStorage 为空对象', snapshotLooksLoggedIn({ localStorage: {} }), false)
check('userToken 空串', snapshotLooksLoggedIn({ localStorage: { userToken: '' } }), false)
check('userToken = {"value":""}', snapshotLooksLoggedIn({ localStorage: { userToken: wrap('') } }), false)
check('userToken = {"value":"   "}', snapshotLooksLoggedIn({ localStorage: { userToken: wrap('   ') } }), false)
check('userToken = null', snapshotLooksLoggedIn({ localStorage: { userToken: wrap(null) } }), false)
check('userToken = {}', snapshotLooksLoggedIn({ localStorage: { userToken: '{}' } }), false)
check('userToken 非法 JSON', snapshotLooksLoggedIn({ localStorage: { userToken: '{broken' } }), false)
check('userToken = "null"', snapshotLooksLoggedIn({ localStorage: { userToken: 'null' } }), false)
check('userInfo.id 空串', snapshotLooksLoggedIn({ localStorage: { __appKit_userInfo: '{"value":{"id":""}}' } }), false)
check('userInfo.id = 0（非字符串）', snapshotLooksLoggedIn({ localStorage: { __appKit_userInfo: '{"value":{"id":0}}' } }), false)
check('userInfo = {"value":null}', snapshotLooksLoggedIn({ localStorage: { __appKit_userInfo: wrap(null) } }), false)

console.log('\n[4] 兼容扁平形状（没有 value 包装）')
check('userToken 裸字符串', snapshotLooksLoggedIn({ localStorage: { userToken: '@@TOKEN@@' } }), true)
check('userInfo 扁平 {id:"x"}', snapshotLooksLoggedIn({ localStorage: { __appKit_userInfo: '{"id":"abc"}' } }), true)

/**
 * 元宝游客态的判据回归（对应 issue：元宝扫码后登录态被游客快照覆盖）。
 *
 * 真实污染样本（实测 `auth/hunyuan.json`）：
 *   - cookie：匿名设备标识、`qdid`、游客态就有的 `hy_user`
 *   - localStorage：`yb_token`（640 字符）、`yb_user_id`（16 字符）
 *
 * 这些名字/值都长得像凭据，通用启发式会误判成「已登录」，
 * 于是游客快照被当成有效快照存盘、再在恢复时覆盖刚扫码拿到的真登录态。
 *
 * 修复方式：`LoginHints.ignoreKeys` 把这些键从登录凭据里排除，
 * 再加一条通用规则「值形如 `a_did_` 开头的设备 id 不算凭据」。
 * 断言里的 cookie 一律写成 `name=value`，否则 `cookieHasCredential` 根本不会触发。
 */
const YB_HINTS = {
  storageKeys: ['userInfo', 'user_info'],
  cookieNames: ['hy_token', 'yuanbao_token'],
  ignoreKeys: ['hy_user', 'qdid', 'yuanbao_user', 'yb_token', 'yb_user_id'],
}
/** 匿名设备标识的值：够长、也够像凭据，但游客态就有。 */
const ANON_VALUE = 'anon_device_id_12345678'
/** 真登录凭据的值。 */
const TOKEN_VALUE = 'A'.repeat(64)
/** 匿名设备 id 的通用形状（`a_did_` 前缀）。 */
const DEVICE_ID = 'a_did_' + '1'.repeat(32)

console.log('\n[5] 元宝游客快照（必须判为未登录）')
check(
  'yb_token(640) + yb_user_id + 匿名设备 cookie 不算登录证据',
  snapshotLooksLoggedIn(
    {
      localStorage: {
        yb_token: 'A'.repeat(640),
        yb_user_id: 'u_1234567890ab',
      },
      cookie: 'hy_user=' + ANON_VALUE + '; qdid=' + DEVICE_ID
    },
    YB_HINTS,
  ),
  false,
)
check(
  '只凭 hy_user 也算未登录',
  snapshotLooksLoggedIn({ cookie: 'hy_user=' + ANON_VALUE }, YB_HINTS),
  false,
)
check(
  '只凭 qdid / 匿名设备 cookie 也算未登录',
  snapshotLooksLoggedIn(
    { cookie: 'hy_user=' + ANON_VALUE + '; qdid=' + DEVICE_ID },
    YB_HINTS,
  ),
  false,
)

console.log('\n[6] 匿名设备 id（值形如 a_did_）不算凭据')
check(
  'generic token 键里放 a_did_ 值',
  snapshotLooksLoggedIn({ localStorage: { token: DEVICE_ID } }),
  false,
)
check(
  'userToken 里放 a_did_ 值（老判据也不认）',
  snapshotLooksLoggedIn({ localStorage: { userToken: DEVICE_ID } }),
  false,
)
check(
  'cookie session 里放 a_did_ 值',
  snapshotLooksLoggedIn({ cookie: 'session=' + DEVICE_ID }),
  false,
)

console.log('\n[7] 元宝真登录证据（必须能被识别）')
check(
  'hy_token cookie 是有效凭据',
  snapshotLooksLoggedIn({ cookie: 'hy_token=' + TOKEN_VALUE }, YB_HINTS),
  true,
)
check(
  'userInfo 带真用户 id',
  snapshotLooksLoggedIn(
    { localStorage: { userInfo: '{"id":"real-user-id-12345"}' } },
    YB_HINTS,
  ),
  true,
)
check(
  'hy_token + 游客键混合（应为已登录）',
  snapshotLooksLoggedIn(
    {
      localStorage: { yb_token: 'A'.repeat(640) },
      cookie: 'hy_user=' + ANON_VALUE + '; hy_token=' + TOKEN_VALUE
    },
    YB_HINTS,
  ),
  true,
)

console.log('\n[8] ignoreKeys 是「判未登录」的关键（对照）')
check(
  '不忽略 yb_token 时被通用启发式误判为已登录（旧缺陷复现）',
  snapshotLooksLoggedIn({ localStorage: { yb_token: 'A'.repeat(640) } }),
  true,
)
check(
  '同一份 yb_token 放进 ignoreKeys 后判未登录',
  snapshotLooksLoggedIn(
    { localStorage: { yb_token: 'A'.repeat(640) } },
    { ignoreKeys: ['hy_user', 'qdid', 'yuanbao_user', 'yb_token', 'yb_user_id'] },
  ),
  false,
)
check(
  '不忽略 hy_user 时被通用启发式误判为已登录（旧缺陷复现）',
  snapshotLooksLoggedIn({ cookie: 'hy_user=' + ANON_VALUE }),
  true,
)
check(
  '同一份 hy_user 放进 ignoreKeys 后判未登录',
  snapshotLooksLoggedIn(
    { cookie: 'hy_user=' + ANON_VALUE },
    { ignoreKeys: ['hy_user'] },
  ),
  false,
)

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exitCode = fail === 0 ? 0 : 1
/** ⚠️ 显式退出 —— 防 handle 悬挂把 npm run check 卡死（verify-lifecycle 实测踩过）。 */
process.exit(process.exitCode)
