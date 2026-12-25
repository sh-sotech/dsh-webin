# v0.3.15 排查报告：DSH 模型选择器里选不到「网页版AI对话」

日期：2026-12-25 ・ 分支 `main` ・ 修复提交 `2c70618` + 构建戳提交 `4b9a80c`

## 1. 根因（file:line）

owner 现象：desktop profile 已装 0.3.14、`exposeModelsInPicker: true`，但 DSH 模型选择器里始终没有「网页版AI对话」（`webin-webai` / `webai-auto`）这一组。

**问题不在配置、也不在旧构建**（三个疑点逐一核实）：

1. **配置路径与开关**：`src/host/index.ts:104` `stateRoot()` = `process.env.DSH_HOME ?? ~/.dsh` + `/webin`；系统与用户环境变量均无 `DSH_HOME`，desktop profile 的 `.dsh` 子目录下也没有 webin 配置。`readConfig()`（`src/host/index.ts:343`）读的就是 `C:\Users\Administrator\.dsh\webin\config.json`，其中 `exposeModelsInPicker: true`（2026-12-24 21:54 写入）。运行时旁证：`~/.dsh/webin/diag.jsonl` 直到 2026-12-25 09:24 仍在持续写心跳快照，说明运行中的插件用的正是这个状态根。
2. **安装副本与仓库一致性**：installed `lib/index.js`（SHA `3002E345…`，builtAt `2026-12-24T13:46:01.201Z`）与 repo（SHA `D2B09C42…`）大小差约 5.7KB，但 installed 的 `listModels` 已含 v0.3.14「单入口不依赖登录快照」逻辑（installed 2915-2941 行），与仓库源码语义一致；差异属于构建批次/注释与 sourcemap 边界，不是缺修复。DSH desktop 日志目录（`AppData\Roaming\@deepseek-ai\dsh-desktop\logs`）只有 12-16 的 crash 日志，`plugin-operations\operations.jsonl` 记录 12-24 21:33 启用 dsh-webin 0.3.13、市场日志无异常；host 的 `已注册 provider 路由` 走 cordis logger，未落盘到可查文件。
3. **DSH 侧目录链路才是根因**（从 `F:\DeepSeek Harness\resources\app.asar` 提取源码核对）：
   - `dsh-api-settings-controller/src/models.ts` 的 `buildModelCatalog(ctx)`：对每个 provider 先 `ctx.llm.listModels(id)`，再对**每条**模型 `ctx.llm.resolveModelInfo(id, model.id)`；**任何一条抛错，整组进 `failures`**，`groups` 只收成功且 `models.length > 0` 的组 ⇒ 选择器整组消失。
   - `dsh-llm/lib/index.js:2181` `normalizeModelInfo`：强制 `resolved.provider === 请求的 provider`、`resolved.id === model`、name 非空，违反抛 `INVALID_MODEL_INFO`。

   插件 v0.3.13/0.3.14 的两处违约（修复前 `src/host/adapter.ts`）：
   - **全未登录**时 `resolveModel('webin-webai','webai-auto')` 直接 `Promise.reject(AUTO_NO_LOGIN_MESSAGE)`（旧 1905 行）⇒ `buildModelCatalog` 把整组丢进 failures。实机所有平台快照均未登录（diag.jsonl 里 hunyuan `loggedIn:false` 等），正踩此路径。v0.3.14 只修了 `listModels`（1850-1880 行），没修 `resolveModel`。
   - **有登录平台**时回传 `provider = routeFor(平台)`（如 `webin-deepseek`，旧 1911/1935 行）⇒ `normalizeModelInfo` 判 `INVALID_MODEL_INFO`，整组照样消失。**所以无论登录与否，聚合入口都到不了选择器。**

离线复现（对 installed 副本，隔离 DSH_HOME、开关打开、无登录快照）：

```
installed listModels(webin-webai): [{"provider":"webin-webai","id":"webai-auto","name":"网页版AI对话",...}]
resolveModel REJECT: 「网页版AI对话」没有可用的平台：所有网页版都还没登录。
prepareCall REJECT: 「网页版AI对话」没有可用的平台：所有网页版都还没登录。
```

## 2. 修复 diff（每个文件为什么改）

| 文件 | 改动 |
|---|---|
| `src/host/adapter.ts` | `resolvedModelInfo` 新增可选 `catalog` 参数（目录元信息覆盖）；`resolveModel`/`prepareCall` 的 `webai-auto` 分支**永不抛错**、provider 恒回显 `AUTO_ROUTE`、name 保持「网页版AI对话」；全未登录给占位解析（默认平台容量、无 reasoning、description 带登录指引）；总路由下老 id `平台:模型` 同样回显 `AUTO_ROUTE`。登录门禁保留在 `streamOnce`（`WEBIN_NOT_LOGGED_IN`）。平台路由自身行为不变。 |
| `scripts/verify-catalog.mjs`（新增） | 复刻 DSH `buildModelCatalog` + `normalizeModelInfo` 真实校验链路：未登录/已登录两种状态下组都存活、provider/id/name 契约成立、真正发送时才报登录错误、开关关闭不回归。 |
| `package.json` / `package-lock.json` | 版本 `0.3.14 → 0.3.15`；新增 `verify:catalog`，接入 `npm run check`（verify-auto-route 之后）。 |
| `lib/index.js` | `npm run build` 产物（含注入版本 0.3.15、修复提交号、构建戳），未手改。 |
| `README.md` / `CHANGELOG.md` | 顶部增量条目 + 版本表 + v0.3.15 变更记录。 |

## 3. 验证输出

- `npm run check`：**exit 0 全绿**（build + 全部 verify + preflight；完整输出 `check-v0315.log`）。两处环境性 SKIP（非失败）：`verify-live` 未配置 `DSH_WEBIN_TOKEN` 跳过活体校验；preflight 未找到 Electron 壳 main.js 跳过宿主能力静态判断。
- 定向脚本（修复后）：
  - `verify-catalog.mjs`：`全部通过：25 通过 / 0 失败`
  - `verify-picker-gate.mjs`：`全部通过：19 通过 / 0 失败`
  - `verify-auto-route.mjs`：`全部通过（38 通过 / 0 失败）`
  - `verify-login-gate.mjs`：`56 通过 / 0 失败`
  - `verify-host.mjs`：`86 通过 / 0 失败`
- 同步后对**运行副本**再跑一次隔离复现：`resolveModel` 返回 `{provider:"webin-webai", id:"webai-auto", name:"网页版AI对话"}`，不再 reject。

## 4. 版本与产物

- 版本 **0.3.15**；README 顶部条目 + 版本表、CHANGELOG `## v0.3.15（2026-12-25）` 已更新。
- 提交：`2c70618`（修复）+ `4b9a80c`（rebuild 注入提交号），分支 `main`（基于协调者推进后的 `ff0c95a`，未 push、未动 remotes）。
- tgz：`F:\AgentWorkspace\_projects\20261223_dsh_webin\dsh-webin-0.3.15.tgz`（`npm pack` 产出，288,346 字节；`scripts/build.mjs` 只构建 lib，不产 tgz）。
- 已用 `node scripts/sync-runtime.mjs` 同步 8 项到 `C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-webin`；同步后 installed 与 repo 的 `lib/index.js` SHA 一致（`9FC13EBB…`），installed pkg/bundle 版本均 0.3.15。

## 5. 执行过的写操作清单（逐条）

项目目录内：
1. apply_patch 修改 `src/host/adapter.ts`、`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`；新增 `scripts/verify-catalog.mjs`、本报告。
2. `npm run build` ×3（重写 `lib/index.js`、`lib/client.js` 及 .map，原子发布）。
3. `npm run check`（含 build；测试状态写进 `isolate()` 的 %TEMP% 临时目录并清理）。
4. `npm pack` → `dsh-webin-0.3.15.tgz`（新文件）。
5. `Tee-Object` 写 `check-v0315.log`（*.log 已被 .gitignore 忽略）。
6. `git restore --staged --worktree docs/repo-provenance.md`（协调者指示，撤销另一 worker 文件的误 staged 删除）。
7. `git add`（仅本次 7 个修复文件）+ `git commit` ×2。

`.dsh` 下（仅插件自身安装产物）：
8. `node scripts/sync-runtime.mjs`：覆盖复制 `lib`、`cordis.patch.yml`、`README.md`、`provider.example.json`、`CHANGELOG.md`、`NOTICE`、`LICENSE`、`package.json` 共 8 项到 `profiles\desktop\node_modules\dsh-webin`。**已先读脚本源码确认**：只做上述 ITEMS 的覆盖复制，不写 profile 的 package.json/pnpm-lock，不碰 `.dsh` 下任何配置文件。

只读排查（未写）：`.dsh` 配置/日志/凭据（凭据仅用于一次 401 探测尝试，未成功、未打印）、app.asar 提取到 %TEMP% 的分析副本、运行中 host 的 GET 探测（401）。另按只读复现需要 kill 过一个自己启动的悬挂 node 复现进程（PID 22120，非 DSH 进程）。

## 6. DSH 端下一步与遗留风险（待人工确认）

1. **重启 DSH 桌面端**（host 半无 HMR；本次未替 owner 重启）。重启后模型选择器应出现「网页版AI对话」组（一条 `webai-auto`），未登录也能看到；真正发送前需在浮窗登录任意一个平台。
2. **profile 依赖仍指向 0.3.14 tgz**：`profiles\desktop\package.json` 里 `dsh-webin: file:...dsh-webin-0.3.14.tgz`。sync 已让运行时是 0.3.15，但**若插件管理器/pnpm 重装会回退到 0.3.14**。正式升级命令（会写 profile 的 package.json/pnpm-lock，属配置修改，未执行、待人工确认）：
   ```powershell
   # 在 C:\Users\Administrator\.dsh\profiles\desktop 下，用 DSH 插件管理器安装本地包，或：
   pnpm add file:F:/AgentWorkspace/_projects/20261223_dsh_webin/dsh-webin-0.3.15.tgz
   ```
3. 若重启后仍看不到：检查插件设置页开关是否仍为开（配置在 `~/.dsh/webin/config.json`），并在 DSH 控制台看 `webin-webai` 是否出现在 catalog `failures`（本次修复后不应再出现）。
4. 老会话兼容保留：平台路由与老模型 id 照常解析；总路由下老 id 的 `resolveModel` 回显 provider 从平台路由改为 `webin-webai`（这是 dsh-llm 契约要求，DSH 定位键 provider/model 不变）。
