# pstack 进口组

来源：[`cursor/plugins`](https://github.com/cursor/plugins) 的 `harness/pstack`，当前 pin 为插件版本 `0.15.51`、commit [`0e62c98`](https://github.com/cursor/plugins/commit/0e62c9820c8b4a4b755e5fd3d7942635298fdd4d)。

逐条适配见下表。升级判据不是上游文件本身，是 [`prompts/sync-pstack-skills.md`](../../prompts/sync-pstack-skills.md) 的「内核清单」：内核必须在本仓有落点，harness 绑定不进口。

## 包含什么

| 目录 | 状态 |
|---|---|
| `principles/` | `SKILL.md` 是中文索引，`references/<id>.md` 是上游叶子全文 |
| `blast-radius/` | 删多模型 `arena`，forge 命令按 remote 选 `gh` / `glab` |
| `correct/` | 规则表落到 `AGENTS.md`，forge 命令按 remote 选 |
| `no-comments/` | 评审合成单文件两遍走（先出表再改），keep list 与抑制判断逐字保留，补 Go / shell 的抑制写法 |
| `no-prose/` | 取上游核心 1/2/4 步：盘点分类、先强制再删、按预登记规则删并把反复失败编码成检查；盲评对照按本地 `arena` C 阶段纪律走，单文件或只剩短护栏直接停 |
| `benchmark-checklist/` | 本地自加 `## A table you choose from`：选型表每行自带走数证据级（`runs=3` / `runs=1` / `未测`），选型句只能引跑过的行 |
| `show-me-your-work/` | transcript 路径走 pi session，跨模型复核用 `subagent` + `.pi/agents/` 里 pin 了 `model` 的 profile（没有该 profile 就同模型再跑一遍并写明），日志默认中文；`scripts/log.sh` 与 TSV 模板一并搬入 |
| `technical-writing/` | 去 adapter，PR/MR 措辞，开头写清与 `unslop`、`writing-for-agents` 的边界 |
| `unslop/` | 正文沿用 pin 版本，未做本地改写，只是搬进本组 |
| `interrogate/` | 一条 finding 要用一次 run 证伪、父会话复现后才留下，fan-out 复用 `arena` 的 A 阶段 3/4 步与 B 阶段，跳过 arena 的 C/D/E；对抗者用 `subagent general` 跑在 `/tmp/interrogate-<slug>/adversary-<n>/`（只读 profile 没有 bash，跑不了 repro），未提交改动只进副本；无 references 子文件 |
| `swarm/` | 去 cloud / worktree，≤4 波次；写任务只落不相交目录 |
| `arena/` | 候选写 `/tmp` 或 patch，去 worktree 与 per-model runners；座位派不出去要补满候选，judge 有别的模型就换、派不出就跳过（不强制跨族，本地模型少） |
| `create-verification-skill/` | 生成物落 `.pi/skills/verify-<app>/`；drive 先找仓库已有 harness，再用 pi 工具；references 一并搬入；生成物不加 `disable-model-invocation`，生成后要求 `/reload` |
| `maintain-verification-skill/` | 源波用 `subagent explore`，4 个一波；PR 按 remote 选 `gh` / `glab` |
| `create-formal-verification-skill/` | 生成物落 `.pi/skills/verify-<area>-formal/`，不加 `disable-model-invocation`，要求 `/reload`；去 adapter 段；`/statechart` 换成「反例讲成代码里的最短路径，画图用 `validate_mermaid` / `render_mermaid`」 |
| `maintain-formal-verification-skill/` | 按「跑模型检查器的项目级 skill」找目标，不看名字；PR 按 remote 选 `gh` / `glab`；去 adapter 段 |
| `ketchup/` | 去 `/bro` 与 `/visualize` 依赖，对话里的图指 `/show-me`，通知与 subagent 结果不算用户消息 |
| `typescript-best-practices/` | 去 `paths: ["**/*.ts"]`（pi 没有按路径自动挂载），原则引用改本地写法；`references/patterns.md` 除首行外逐字进口 |
| `sharpen/` | 正文译成中文；能用实验定夺的选择先做原型、按观察推荐，只有实验无法定夺的产品或偏好选择才留人 |
| `why/` | 去 harness 段与 model slug；来源 playbook 按本机工具重写（`linear`→`jira`、`notion`→`confluence`、`datadog`→`observability`、`sentry`→`error-tracking`、`databricks`→`warehouse`），`local-notes`（qmd CLI）；`slack` 不进口，改成来源表里的一行 gap；保留「探源」步与两种 gap 的措辞纪律；调查者用 `subagent general`（要 bash 取证，MCP 与 `confluence_page` 由父会话查） |
| `how/` | 去 harness 段与 model slug；派探查者用 builtin `explore`；`read`/`grep`/`find`；mermaid 段用 `validate_mermaid` / `render_mermaid` |
| `recall/` | 去 harness 段；transcript 路径用 pi session 公式（与 `show-me-your-work` 一致）；共享记录扫描复用 `/skill:why` 的来源调查者；`session-pickup` playbook 指 `/skill:handoff` |
| `figure-it-out/` | 去 harness 段与上游入口引用；`architect` 指 `/skill:codebase-design` 和它的 `DESIGN-RED-FLAGS.md`；worktree 隔离用 `/tmp` 或 patch；段落分隔符统一 |

入口 `/poteto` 不在这里，是 [`prompts/poteto.md`](../../prompts/poteto.md)。

`architect` 没有独立目录：它的设计候选探索已由 [`codebase-design/DESIGN-IT-TWICE.md`](../../skills/codebase-design/DESIGN-IT-TWICE.md) 覆盖，两份判断清单（红旗 + 「架构错了」的 tell）落在 [`codebase-design/DESIGN-RED-FLAGS.md`](../../skills/codebase-design/DESIGN-RED-FLAGS.md)。

## 升级上游

入口是 `/sync-pstack-skills`（[`prompts/sync-pstack-skills.md`](../../prompts/sync-pstack-skills.md)）：它读上游最新版、逐文件比对本地、分级、跑结构门禁。下面的步骤作为手工兜底。

上游没有直接可用的 git remote 订阅方式，且本组改过 frontmatter 与正文。升级按手工 diff：

1. 按 pin 的 commit 拉上游：

   ```bash
   git clone --filter=blob:none --sparse https://github.com/cursor/plugins /tmp/cursor-plugins
   git -C /tmp/cursor-plugins checkout 0e62c9820c8b4a4b755e5fd3d7942635298fdd4d
   git -C /tmp/cursor-plugins sparse-checkout set harness/pstack/claude-code/skills
   ```

2. 对比 `principles/references/` 的叶子全文。
3. 只把叶子正文变化搬过来，保留本仓的链接改写（`../principle-x/SKILL.md` → `x.md`）。

## 删掉整组

```bash
# 1. 去掉 skills/skills.txt 里本组十八行
# 2. 重建链接，清掉 me-skills 中不再被引用的条目
./skills/migrate.sh import
# 3. 删源码与入口
rm -rf skills/pstack prompts/poteto.md
# 4. 删掉 .pi/skills 下的悬空链接
find .pi/skills -maxdepth 1 -type l ! -exec test -e {} \; -delete
```
