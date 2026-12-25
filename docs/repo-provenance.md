# 仓库归属与远端参数变更记录（repo provenance）

本文件记录 `dsh_webin` 从 GitHub fork 剥离为独立仓库的过程、当前远端参数、备份位置与恢复办法。

## 一、当前状态（2026-12-25 起生效）

| 项目 | 值 |
| --- | --- |
| 独立仓库（origin） | `https://github.com/sh-sotech/dsh-webin.git` |
| 只读上游参考（upstream） | `https://github.com/biezhixiwodainiwanzhangba/dsh-webin.git` |
| 旧 fork 归档 | `https://github.com/sh-sotech/dsh-webin-legacy-fork`（仅改名保留，未删除） |
| 仓库性质 | `fork: false`、`parent: null`、`source: null` |
| 可见性 / 默认分支 | `public` / `main` |
| 本地分支跟踪 | `main` → `origin/main` |
| 迁移时的 main | `0d20920 rebuild: 刷新 v0.3.14 构建戳`（含 3 个此前未推送的本地提交） |

`fork` 远端已删除（与新的 `origin` 完全重复）。`upstream` 保留为只读参考，它是本项目代码的直接来源，**不再作为提交目标**。

## 二、代码血缘

- 最初作者：moChen / `cv-superding/dsh-webin`（Apache-2.0），该仓库现已 404（删除或转私有）。
- 历史维护者：`biezhixiwodainiwanzhangba/dsh-webin`，其本身已是 `fork: false` 的独立仓库（当年因父仓库被删除而自动脱离 fork 网络）。
- 本项目：由用户 `sh-sotech` 独立派生并持续维护，自 2026-12-25 起在 GitHub 上也不再挂在任何 fork 网络下。

## 三、脱离方式与时间

执行时间：2026-12-25 09:20–09:30 (Asia/Shanghai)。

1. **方案 A（原地脱离）失败**：`DELETE /repos/sh-sotech/dsh-webin/forks` 返回 `404 Not Found`。GitHub 公开 REST API 已无该端点，仓库未被改动（复核后仍为 `fork: true`）。
2. **改用方案 B（改名 + 新建）**：
   - 旧 fork 改名为 `sh-sotech/dsh-webin-legacy-fork`（`PATCH /repos/sh-sotech/dsh-webin`，字段名为 `name`；`new_name` 会被 API 静默忽略）。
   - 新建非 fork 同名仓库 `sh-sotech/dsh-webin`（`gh repo create --public --disable-issues`），并推送全部本地分支与 tag。
3. 旧仓库设置已对齐：description 原样保留、topics 为空、homepage 为空、issues 关闭、wiki/projects 开启、visibility=public、default_branch=main。

### 迁移中发现并修复的问题

本地克隆原先是 **shallow clone**（`.git/shallow` 存在，仅 35 个提交，根节点被截断在 `c63e2b2`）。首次推送因此被 GitHub 拒绝：`remote: fatal: did not receive expected object 8daf272…`（v0.3.0 指向的提交不在浅历史内）。

修复方式：从备份镜像执行 `git fetch --unshallow`，把完整历史（188 个提交）补回本地，`main` 的 SHA 保持 `0d20920` 不变；补齐后本地 `main` 共 191 个提交，推送成功。**新仓库拥有完整历史，不是浅仓库。**

另外，本机 `git` 直连 github.com:443 会连接重置，而 `gh` 走系统代理（`127.0.0.1:10809`）正常。推送时通过临时环境变量 `HTTPS_PROXY` / `HTTP_PROXY` 指向该代理完成，**未写入任何 git 配置**。后续如再遇推送失败，可同样临时设置代理环境变量。

## 四、备份位置与恢复办法

备份目录：`F:\AgentWorkspace\_projects\20261223_dsh_webin\.git\_backup\`（在 `.git` 内，不进版本库、不污染工作区）。

| 文件 | 内容 |
| --- | --- |
| `fork-mirror.git/` | 剥离前 `sh-sotech/dsh-webin` 的完整镜像（`main` = `9b17a52`，tag `v0.3.0`） |
| `upstream-mirror.git/` | `biezhixiwodainiwanzhangba/dsh-webin` 的完整镜像（`main` = `c63e2b2`） |
| `local-all.bundle` | 本地全部 refs 的 bundle（含 3 个未推送提交，已 `git bundle verify` 通过） |
| `repo-meta.json` / `repo-topics.json` | 剥离前旧 fork 的仓库元数据与 topics |
| `before-remote-v.txt` / `before-branch-vv.txt` / `before-local-config.txt` | 变更前的远端、分支跟踪、本地 git 配置快照 |

恢复办法（按需，执行前请人工确认）：

```bash
# 从镜像恢复完整历史到任意目录
git clone .git/_backup/fork-mirror.git restore-fork
# 从 bundle 恢复本地全部 refs
git clone .git/_backup/local-all.bundle restore-local
# 仅补回缺失对象 / 完整历史
git fetch --unshallow .git/_backup/fork-mirror.git
```

远端参数回滚（如需退回剥离前状态）：

```bash
git remote set-url origin https://github.com/biezhixiwodainiwanzhangba/dsh-webin.git
git remote add fork https://github.com/sh-sotech/dsh-webin-legacy-fork.git
git config --local branch.main.remote fork
```

## 五、旧 fork 的后续处理

`sh-sotech/dsh-webin-legacy-fork` **保留不删**，作为剥离前的原始快照与回滚兜底（它仍挂在 `biezhixiwodainiwanzhangba/dsh-webin` 的 fork 网络下，`main` 停在 `9b17a52`）。

后续如确认不再需要，可由人工决定是否归档（`PATCH /repos/sh-sotech/dsh-webin-legacy-fork` 带 `archived: true`）或删除。**清理属于破坏性操作，必须人工确认后执行，本次未做。**

## 六、变更记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v0.3.14（仓库治理，未改动代码版本号） | 2026-12-25 | 脱离 GitHub fork 网络：旧 fork 改名为 `dsh-webin-legacy-fork` 归档，新建独立仓库 `sh-sotech/dsh-webin` 并推送完整历史与 tag；重写本地远端参数（origin 指向自有独立仓库、upstream 保留只读上游、删除重复的 fork 远端、main 跟踪 origin/main、开启 push.followTags）；补齐浅克隆历史；新增本文件。 |
