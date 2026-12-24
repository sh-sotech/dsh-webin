#!/usr/bin/env node
/** Regression guard: the old conversation tab and hide-tab feature stay removed. */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const src = readFileSync(join(ROOT, 'src', 'client', 'index.ts'), 'utf8')
const config = readFileSync(join(ROOT, 'src', 'shared', 'config.ts'), 'utf8')
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
let pass = 0
let fail = 0
function check(name, ok) {
  if (ok) {
    pass += 1
    console.log(`  OK   ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name}`)
  }
}

console.log('=== 浮窗两态：标签与隐藏逻辑清理 ===\n')
check('client 不注册 conversation.view', !src.includes("slots.inject('conversation.view'"))
check('client 不再包含占位符和标签切换代码', !/LdwPlaceholder|openWebinTab|switchToLdwView|applyComposerHidden|hideInactiveTab/.test(src))
check('配置中不再声明 hideInactiveTab', !config.includes('hideInactiveTab'))
check('启动默认最小化悬浮头像，模式从存储读取', /useState<WindowMode>\(\(\) => readFloatMode\(\)\)/.test(src) && /localStorage\.getItem\(MODE_STORAGE_KEY\)/.test(src) && /: 'minimized'/.test(readFileSync(join(ROOT, 'src', 'shared', 'float-window.ts'), 'utf8')))
check('README 说明会话派发回退', readme.includes('会话隔离暂时回退为按平台派发'))
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exitCode = fail === 0 ? 0 : 1
