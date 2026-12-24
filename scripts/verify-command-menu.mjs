#!/usr/bin/env node
/**
 * verify-command-menu.mjs —— 「+」菜单入口已整体移除（v0.3.6）
 *
 * 背景：用户明确「该插件不再需要从加号入口进入」。v0.3.6 把宿主 commandUi
 * 客户端命令贡献（webinMenuRows / pickWebinMenuRow / selectWebinModel /
 * openPanelFromMenu / toggleFloatFromMenu / ScopeLike / CommandUiLike /
 * VIEW_NAME / ctx.inject 注册段）整段删除，功能并入浮窗工具条与设置页。
 *
 * 本脚本改为断言「不再注册」：源码与产物里这些符号必须全部消失，
 * 同时设置页入口（settings.section + panelBridge.open）必须还在。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const src = fs.readFileSync(path.join(root, 'src/client/index.ts'), 'utf8');
const bundle = fs.readFileSync(path.join(root, 'lib/client.js'), 'utf8');

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (same) { pass++; console.log('  OK   ' + name); }
  else { fail++; console.log('  FAIL ' + name + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want)); }
};

console.log('=== 「+」菜单入口移除（v0.3.6）===');

console.log('\n[1] 源码：commandUi 贡献整段清零');
for (const gone of [
  'commandUi', 'webinMenuRows', 'pickWebinMenuRow', 'selectWebinModel',
  'openPanelFromMenu', 'toggleFloatFromMenu', 'WebinMenuRow',
  'ScopeLike', 'CommandUiLike', 'VIEW_NAME', 'popupSelect',
  'modelDirectories', 'composer menu entry', 'ctx.inject',
]) {
  check('源码不含 ' + gone, src.includes(gone), false);
}
check('apply 的 ctx 不再声明 inject', /inject\?\(names/.test(src), false);
check('不再有 name: \'webin\' 命令注册', /name: 'webin'/.test(src), false);

console.log('\n[2] 源码：设置页与浮窗入口仍在');
check('settings.section 注册仍在', /slots\.inject\('settings\.section'/.test(src), true);
check('SETTINGS_NAME 常量仍在', /const SETTINGS_NAME = '网页版对话设置'/.test(src), true);
check('panelBridge 仍在（设置页去登录/打开用）', /interface PanelBridge/.test(src) && /let panelBridge/.test(src), true);
check('panelBridge 只剩 open', /open\(platformId\?: string\): string/.test(src) && !/openFloat|toggleFloat|mode\(\)/.test(src.match(/interface PanelBridge \{[\s\S]*?\}/)?.[0] ?? ''), true);
check('LdwHost 挂载时赋桥、卸载摘桥', /panelBridge = \{/.test(src) && /panelBridge = null/.test(src), true);
check('shell.overlay 常驻宿主仍在', /slots\.inject\('shell\.overlay'/.test(src), true);
check('平台下拉仍在（浮窗工具条）', /platformId/.test(src) && /registryRef/.test(src), true);

console.log('\n[3] 产物：lib/client.js 同步清零');
for (const gone of ['commandUi', 'webinMenuRows', 'pickWebinMenuRow', 'popupSelect', 'VIEW_NAME']) {
  check('产物不含 ' + gone, bundle.includes(gone), false);
}
check('产物含 panelBridge', bundle.includes('panelBridge'), true);
check('产物含 settings.section', bundle.includes('settings.section'), true);

console.log('');
console.log(fail === 0 ? 'ALL CLEAN (' + pass + ' checks)' : pass + ' passed, ' + fail + ' FAILED');
process.exit(fail === 0 ? 0 : 1);
