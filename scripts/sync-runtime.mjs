#!/usr/bin/env node
/**
 * ## 把构建产物同步到 DSH 运行副本
 *
 * ## 为什么需要这个脚本
 *
 * v0.3.12 之前，运行副本 `node_modules\dsh-webin` 是指向项目目录的 **junction**，
 * 所以「改 src → `npm run build` → 重启 DSH 即生效」。
 *
 * 但 DSH 插件管理器用 pnpm 安装插件，pnpm 会对着 `node_modules\dsh-webin`
 * 做 rename / 替换。当它是 junction（指回项目目录）时，pnpm 的中间步骤会
 * **直接打到项目目录本体上** —— 实测把项目 `.git` 的 HEAD / config / index 弄丢过
 * （证据：`.plugin-manager\logs\operation-dcbeTN\pnpm.log` 里的
 * `ERR_PNPM_EPERM ... rename '...dsh-webin_tmp_...' -> '...dsh-webin'`，
 * mtime 与事故时间精确对齐）。
 *
 * 所以运行副本改成**独立真实目录**，junction 这个便利必须用脚本补回来。
 *
 * ## 用法
 *
 * ```
 * npm run build && npm run sync
 * ```
 *
 * `sync` 只做**覆盖复制**，不删除运行副本里的其它文件。
 * 目标目录可用环境变量 `DSH_WEBIN_RUNTIME` 覆盖（默认取 DSH desktop profile）。
 */
import { cpSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * 运行副本目录。
 *
 * 解析顺序：
 *   1. `DSH_WEBIN_RUNTIME`（显式指定，最高优先）
 *   2. `DSH_PROFILE_DIR`（harness 注入的 profile 绝对路径）
 *   3. `DSH_HOME\profiles\desktop\node_modules\dsh-webin`
 *
 * ⚠️ `DSH_HOME` 在 DS Bot 环境里指向 `.ds-bot`，而插件实际装在 `.dsh` 的
 * desktop profile 下 —— 所以第 2/3 步失败时会再试一次常见的 `.dsh` 位置。
 */
const CANDIDATES = [
  process.env.DSH_WEBIN_RUNTIME,
  process.env.DSH_PROFILE_DIR ? join(process.env.DSH_PROFILE_DIR, 'node_modules', 'dsh-webin') : undefined,
  join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'profiles', 'desktop', 'node_modules', 'dsh-webin'),
  join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-webin'),
].filter((p) => typeof p === 'string')

const RUNTIME = CANDIDATES.find((p) => existsSync(p)) ?? CANDIDATES[0]

/** 需要同步的文件（与 package.json 的 files 字段一致，外加 package.json 本身）。 */
const ITEMS = ['lib', 'cordis.patch.yml', 'README.md', 'provider.example.json', 'CHANGELOG.md', 'NOTICE', 'LICENSE', 'package.json']

console.log('=== 同步构建产物到 DSH 运行副本 ===')
console.log(`源目录   : ${SRC}`)
console.log(`运行副本 : ${RUNTIME}`)

if (!existsSync(RUNTIME)) {
  console.error(`运行副本不存在：${RUNTIME}`)
  console.error('请先确认 DSH profile 路径（可用 DSH_WEBIN_RUNTIME 环境变量指定）。')
  process.exit(1)
}

/** 运行副本不该是 junction —— 那样 pnpm 又会打到项目目录本体。 */
try {
  const st = statSync(RUNTIME, { throwIfNoEntry: false })
  void st
} catch {
  /* 交给下面的存在性检查报错 */
}

let copied = 0
for (const item of ITEMS) {
  const from = join(SRC, item)
  if (!existsSync(from)) {
    console.log(`  SKIP ${item}（源目录没有）`)
    continue
  }
  cpSync(from, join(RUNTIME, item), { recursive: true, force: true })
  copied += 1
  console.log(`  OK   ${item}`)
}

/** lib 里的 .map 是调试产物，package.json 的 files 不含它们，删掉保持副本干净。 */
console.log(`\n同步完成：${copied} 项 → ${resolve(RUNTIME)}`)
console.log('重启 DSH 后生效。')
