# opencode-workflows

让 OpenCode、DeepSeek Harness、Codex CLI 和 Antigravity CLI 按角色分工，无人值守地完成「完善 plan → 按 plan 实现 → 审查 → 验收 → 提交」的一组命令。装成全局命令后，在任何接入了这套流程的仓库里都能用：命令总是作用于**当前目录所在的 git 仓库**。

| 命令 | 做什么 |
|---|---|
| `refine-plan` | 按角色配置自动评审、修改一份 plan，守住改动范围和轮次，生成修改记录 `refine-report.md`；需要你处理时先交给兜底会话处理，再发邮件 |
| `run-milestones` | 按编号逐个跑 `specs/NN-*/plan.md`：实现 → 独立审查 → 统一执行完整验收 → 提交 |
| `run-milestones-auto` | 包一层 `run-milestones`：跑完发邮件，失败时先让兜底会话无人值守地分析修复 |
| `refine-and-run` | 从初版 plan 到提交的代码：先用 `refine-plan` 评审选中的全部 plan 并提交，全部通过后再 `run-milestones-auto`；有 plan 需要你就不写代码 |
| `auto-milestones` | 一个接一个推进里程碑：没有现成 plan 时让 AI 会话读设计文档起草下一个，检查、提交后跑 `refine-and-run --autopilot`，再做下一个；碰到要等别人或要你决定的就停下发邮件 |
| `run-gated-stages` | 按流水线文件分阶段跑 `run-milestones-auto`，阶段之间做安全评审（Claude Code）和收尾检查 |
| `opencode-workflows-mail` | 发一封测试邮件，确认邮件通知配好了 |
| `opencode-workflows-init` | 让一个仓库接入这套流程：复制 `examples/.opencode`、补 `.gitignore`、在 `AGENTS.md` 里写「里程碑自动推进」区块；默认只预览，加 `--apply` 才写文件，不提交 |

每个命令都有 `--help`；完整的行为说明在 `src/` 下各文件开头的注释里。

失败或需要你决定时交给谁兜底（默认 OpenCode，也可以是 Claude Code 或 Kimi Code）、邮件发到哪里，都是你自己的设置，写在所有仓库之外的一个文件 `~/.opencode-workflows/config.env` 里，见「兜底会话」和「邮件通知」。

## 安装成全局命令

需要 Node.js 24 或更高、git 和所选角色对应的 CLI。选择 `opencode` 的角色需要 [OpenCode](https://opencode.ai) v2（2.0.18 或更高）。`refine-plan`、`run-milestones-auto`、`refine-and-run` 的失败兜底默认用你已经在用的 OpenCode 后台服务（通常是 OpenCode 桌面端运行的那个，2.1.4 或更高），也可以改用 Claude Code 或 Kimi Code，见下文「兜底会话」；连不上时照常运行，只是不自动处理。`run-gated-stages` 的安全评审仍然需要 Claude Code（2.1.259 或更高，已登录）。

```bash
git clone git@github.com:Thyiad/opencode-workflows.git
cd opencode-workflows
npm link
```

`npm link` 把上面这些命令链接到 npm 的全局 bin 目录（就是 `npm prefix -g` 下的 `bin`），指向这个目录里的文件。确认装好了：

```bash
refine-plan --help
```

- **更新**：在这个目录里 `git pull` 即可，全局命令是指向这里的链接，不用重新安装；新版本**新增了命令**时（比如 `auto-milestones`）要再执行一次 `npm link`，新命令才会出现。
- **用 nvm 的话**：全局 bin 目录跟着 Node 版本走，切换到另一个 Node 版本后要在这个目录里再执行一次 `npm link`。
- **卸载**：`npm rm -g opencode-workflows`。
- **Windows**：同样执行 `npm link`，npm 会生成 `.cmd` 包装，命令名一样。

这个包没有任何依赖，不需要 `npm install`。

### qwhub 线上沙箱自动更新

团队的 qwhub 每 5 分钟检查一次 **Gitea 上 `qw/opencode-workflows` 的 `master` 分支**。只要有新提交且能从已部署的版本快进，就会尝试更新到分支最新提交，哪怕只改了 README。仅推送到 GitHub、Gitee 或其他分支不会触发更新。

- 有开发任务在排队、执行或发布，或正在上传快照、运行自检或测试模型时，本轮跳过，下一轮再检查。
- 空闲时，qwhub 从该提交离线构建镜像，验证通过后再次确认空闲，短暂停止接单并切换沙箱。
- 切换后检查健康状态并运行 8 项自检。验证失败时，脚本会在不打断任务的前提下尝试回退。

**核对是否生效**时，管理员可在沙箱宿主机上运行以下命令。确认容器里的提交号与 Gitea 的 `master` 最新提交一致，且本次更新日志中有 8 项 `passed` 和 `Updated to`。

```bash
docker exec qwhub-sandbox cat /opt/opencode-workflows.ref
journalctl -u qwhub-sandbox-workflows.service -n 30 --no-pager
```

自动更新只替换沙箱里的工作流包。本机的全局命令仍按上文更新。定时器的安装、暂停和故障处理见 qwhub 仓库的 `docs/deploy.md` 第 10.2.1 节。

## 让一个仓库接入

**推荐：用 `opencode-workflows-init`。** 在目标仓库里执行：

```bash
opencode-workflows-init            # 只预览要做的改动，不写任何文件
opencode-workflows-init --apply    # 确认后真正写入，不会提交
```

它会做下面的手动步骤里能自动完成的部分：

- 复制 `examples/.opencode/`：已存在的文件默认保留，`--force` 才覆盖（`workflows.json` 是仓库自己的设置，`--force` 也不覆盖）；
- 在 `.gitignore` 里补上 `.milestone-logs/` 和 `.plan-refine-logs/`；
- 在 `AGENTS.md` 里写入「里程碑自动推进」区块（内容来自 `examples/AGENTS.workflows.md`），用 `<!-- opencode-workflows:begin -->` 和 `<!-- opencode-workflows:end -->` 包起来：重复执行只替换标记之间的内容，区块外你自己写的内容不动；
- 检查本机有没有 `~/.opencode-workflows/config.env`，没有就提醒。

之后改了包里的区块正文，在各仓库执行 `opencode-workflows-init --apply --update-agents` 就能同步，只改 `AGENTS.md`，不动别的文件。执行完请检查 `git diff` 后自己提交，再按仓库情况填写 `.opencode/workflows.json` 的 `requiredEnv`、`protectedDocs` 和 `machineNotes`。

接入后，在 opencode 里说「继续后面的里程碑」，或使用 `/auto-milestones [起始编号] [--to 结束编号]`，就会按 `AGENTS.md` 区块里的规则自动推进：起草 plan、跑 `refine-and-run --autopilot`、评审不收敛时由兜底会话把卡住的点定成取舍（逐条记入 `refine-report.md`、邮件和最后的汇报）、完成后做下一个；遇到要等仓库外团队、要改或推翻已定的产品决定、要动线上服务器或密钥、真正的安全风险（会让用户看到范围外的数据、放宽权限、泄露密钥、丢数据）的情况会停下来问你；沿用已定的决定、维持现有行为、评审在同一处反复退回这类普通取舍由会话自己定，记下来在汇报里列出。不开 opencode 会话时，在终端里运行 `auto-milestones` 也是同样的流程，见「auto-milestones」。

**手动步骤**（`init` 做的就是这些，想自己控制每一步时用）：

1. **opencode 的命令和 agent**：把 [`examples/.opencode/`](examples/.opencode/) 整个复制到仓库根目录：

   | 文件 | 用途 |
   |---|---|
   | `commands/implement-plan.md`，`agents/implementer.md`、`reviewer.md` | `/implement-plan` 和 `run-milestones`：DeepSeek 实现，reviewer 只读审查 |
   | `commands/refine-plan.md`，`agents/plan-editor.md`、`plan-reviewer.md` | `/refine-plan` 和 `refine-plan`：评审、修改 plan |
   | `agents/plan-arbiter.md`、`code-arbiter.md` | 可选的评审仲裁（配了 `PLAN_ARBITER` / `CODE_ARBITER` 才用）：对评审意见逐条取舍，见「评审仲裁」；仓库里没有这两个文件时自动用包里自带的 |
   | `workflows.json` | 仓库设置，见下一条 |

   所有角色的引擎与模型统一配置在本机的 `~/.opencode-workflows/config.env` 里（见下文「多引擎按角色路由」），仓库内的 agent 文件只负责定义角色职责、权限和必读文档，不再写死模型，也不再需要 `~/.config/opencode/review-model` 等分散文件。
2. **仓库设置** `.opencode/workflows.json`（可选，opencode 会忽略它），示例见 [`examples/.opencode/workflows.json`](examples/.opencode/workflows.json)：

   | 字段 | 含义 | 默认 |
   |---|---|---|
   | `name` | 邮件标题里的标签、发件人名称 | 仓库目录名 |
   | `commitScope` | 里程碑提交使用的 scope，例如 `asset`，生成 `feat(asset): …`；跨仓库提交使用目标仓库自己的配置 | 本仓库用 `MNN`，跨仓库不带 scope |
   | `requiredEnv` | 跑里程碑前必须设置的环境变量：`{ "变量名": "说明" }` | 无 |
   | `protectedDocs` | 无人值守的兜底会话和安全评审不许改的文档（另外总是保护 `specs/**/plan.md`、`specs/00-conventions.md`） | 无 |
   | `machineNotes` | 告诉无人值守的兜底会话的本机情况（已知的环境问题和处理办法） | 无 |
   | `pipelinesDir` | `run-gated-stages` 找流水线文件的目录 | `scripts/pipelines` |
   | `planSize` | `refine-plan` 对 `plan.md` 大小（字节，同 `wc -c`）的两条线：`warnBytes` 提醒线、`maxBytes` 上限，0 不限；见「refine-plan」 | `{ "warnBytes": 35000, "maxBytes": 50000 }` |
   | `autopilot` | 只在带 `--autopilot` 时用：`stopFor`（兜底会话永远交给你的主题）、`externalMilestones`（要等别人先做完的里程碑，如 `M76`，自动模式在它们之前停下）；见「`--autopilot`」 | `{ "stopFor": [], "externalMilestones": [] }` |

   兜底用谁、兜底模型不按仓库配置，写在你自己的 `~/.opencode-workflows/config.env` 里（见「兜底会话」）；`workflows.json` 里还留着旧的 `fallback` 时，命令会报错并说明搬到哪里。

3. **规格目录**：`specs/00-conventions.md` 写所有规格共用的约定；每个规格一个目录 `specs/NN-<名字>/`，`NN` 至少两位、递增（`01`…`99`，之后 `100`…），里面是 `plan.md`。`plan.md` 的第一个 `# ` 标题是名称（`# M12：…`），必须有一节 `## 验收命令`，里面一个 ```` ```bash ```` 代码块，每行一条完整的命令。实现通过后 implementer 写入 `STATUS`（`APPROVED`），`run-milestones` 据此进入最终验收，全部通过才提交；STATUS 本身不代表最终验收成功。
4. **`.gitignore`** 加上运行记录目录：

   ```gitignore
   .milestone-logs/
   .plan-refine-logs/
   ```

5. **需求文档（可选）**：产品经理给出、已经确认的需求放在 `docs/requirements/<需求名>/`，作为 plan 的输入快照，不随代码更新、也不由开发修改；有变化由产品出新修订，替换旧文件。需求里的条目最好带编号（例如 `FR-` 功能、`BR-` 规则、`OOS-` 不包含项），来自需求的 `plan.md` 在开头写明需求来源、覆盖的编号、与需求的差异。模板里的 agent 已经按这个约定写好：plan 引用了需求，plan-reviewer 就按它声称覆盖的条目查漏和冲突，implementer 和 reviewer 也会读它；plan-editor 不能写 `docs/requirements/**`，示例 `workflows.json` 也把它列进了 `protectedDocs`。**不是每个 plan 都要有需求**，不引用需求的 plan 行为不变；不用这个约定的仓库什么都不用改，放在别的目录就同时改 plan-editor 的那条 `deny` 和 `protectedDocs`。OPOC-DSH 的 `docs/requirements/README.md` 是一个写好的实例（修订规则、状态表、从需求到 plan 的步骤）。

## 用法

在仓库里（任意子目录都行）：

```bash
refine-plan specs/35-foo --dry-run           # 看范围、模型和验收命令检查
refine-plan specs/35-foo --max-rounds 3      # 无人值守地完善 plan
refine-plan specs/35-foo --also docs/BUSINESS-API.md   # 这份文档也允许改
refine-plan --only 35,36 --max-rounds 3      # 按编号批量：逐个评审多个 plan
refine-plan --from 35 --to 37 --dry-run      # 批量看范围
refine-plan ../OPOC/specs/01-foo             # 别的仓库里的 plan：在那个仓库里用它自己的 .opencode 跑

refine-and-run specs/35-foo                  # 评审 M35 的 plan，通过就提交并实现
refine-and-run --only 35,36                  # 先评审 M35、M36 的 plan，都通过后再实现
refine-and-run --from 35 --to 37 --dry-run   # 看每个里程碑要做什么

auto-milestones --dry-run                    # 不开 opencode：起草下一个 plan、refine-and-run、再下一个
auto-milestones --to 80 --max 2

run-milestones --dry-run                     # 列出各里程碑的状态
run-milestones-auto --only 35                # 实现 M35，失败时兜底会话修复，结束发邮件
run-milestones-auto --from 35 --to 37
run-gated-stages --pipeline oauth --dry-run
```

在 opencode 的交互界面里，同样的流程是 `/refine-plan specs/35-foo 3` 和 `/implement-plan specs/35-foo`。

### refine-plan

plan-editor 调用只读的 plan-reviewer 评审 plan，按意见修改，循环到通过或达到轮次上限（`--max-rounds`，默认 3：第 1 轮找真问题，第 2 轮复核修改，第 3 轮留余量）。涉及用户设计决定的问题不改，标成「需人工决定」。默认只改 `plan.md`，其他文档用 `--also` 指明（只能是 `specs/` 或 `docs/` 下的）。

**plan 的大小。** `plan.md` 的字节数（中文一个字 3 字节）有两条线，在 `.opencode/workflows.json` 的 `planSize` 里改：

- 超过提醒线 `warnBytes`（默认 35000）：照常评审。`--check` 的输出里写明超过了提醒线，评审员在「非阻塞建议」里点名最值得拆出或删掉的部分，不影响结论；
- 超过上限 `maxBytes`（默认 50000）时，`--dry-run` 和 `--start` 报告超限并返回退出码 1，批量预检继续列出其余规格。无人值守运行在开始前就将超限的规格交给你。启动后的每轮 `--check` 都会重新量大小，包括首轮。超过上限就以退出码 3 停止，报告记录实际完成的评审轮数。

模板里的 plan-editor 用强模型（`gogogo/claude-opus-5-5#xhigh`），和评审员不是同一家：便宜模型改大计划时容易只在原处追加从句，越改越乱。两个 agent 都按「计划从简」的规则工作：plan 可以有一节「设计原则与已定的取舍」，由这些取舍直接导致的问题评审员标成「需人工决定」、不算阻塞；plan 已经写明怎么处理（哪怕是「停下来交给人」）的少见崩溃窗口不算阻塞；同一类问题反复出现时，修改方找共同根因、重写那一节，优先删减机制而不是新增状态字段，并在每轮回复的「本轮规模」里报告文档字节数和新增的持久化状态。

批量：`--only 35,36`（也支持 `35-37,40` 这样的范围）或 `--from 35 --to 37` 会按编号顺序**逐个**评审本仓库 `specs/` 下的规格，每个规格一次独立的 opencode 会话和一个记录目录，共用一个 `--max-rounds` 和一份 `--also`；已实现（有 `STATUS`）的规格跳过。结束时发一封邮件：评审多个规格时是汇总邮件，只评审一个时和普通运行一样（标题直接是那个 plan）。退出码按最坏的结果取（有失败 1，否则有未解决 3，否则有待决定 4，全通过 0）。批量只用于完整运行，不能和 `--start/--check/--finish` 一起用。

收尾检查（无人值守和交互两种入口都做）：改动只限范围内的文档、每轮评审前都用 `--check` 记录了文档版本、通过的正是当前内容、轮次没有超限、验收命令能解析。结果写进规格目录的 `refine-report.md`；过程记录在 `.plan-refine-logs/`。不提交。

需要你处理时——运行失败、达到轮次上限仍有阻塞问题，或评审通过但有「需人工决定」的问题——先交给兜底会话处理一轮（默认 OpenCode，见「兜底会话」；`--fix-rounds`，默认 1；0 不处理）。它只能改范围内的文档（OpenCode 会话的权限只放行这些文档和它的结论文件，Claude、Kimi 靠事后检查）：能从代码、约定和需求文档里找到答案的阻塞问题它直接改，然后**重新评审一遍**（新的 opencode 会话，从第 1 轮开始，所以评审员也会复核兜底会话的修改）；真正要你决定的事它不替你决定，只把每个问题整理成选项和推荐写进邮件。改了范围以外的文件或提交了就停下，不再评审。还需要你时，会话停止自动修改，整理出要你决定的问题、选项和建议，然后发邮件，写明会话标题、会话 ID、项目目录和打开方式：在已配对的手机或电脑上打开同一个会话继续；处理好后按邮件里「处理好后继续」的命令重跑。批量时每个规格各自处理，汇总邮件里列出每个要接管的会话。`--accept-decisions` 让「需人工决定」的问题不再拦住通过（你做完决定、写进 plan 后重跑时用），`--no-handover` 见「兜底会话」。兜底会话处理过时，`refine-report.md` 末尾多一节「无人值守兜底会话的处理」，并列出会话 ID 和之前各次运行的记录目录。

**`--autopilot`（默认关闭，无人值守地连续推进时用）。** 评审不收敛，或通过但有「需人工决定」的问题时，不再直接交给你，而是让兜底会话把卡住的点定成取舍：选保住 plan 目标和验收命令的最简方案，写进 plan，并且每一条必须以 `tradeoffs`（`point`、`choice`、`reason`）回传。refine-plan 把它们写进 `refine-report.md` 的「自动定的取舍」一节和邮件（批量时每个规格各列一份）；没有回传取舍的 `rerun` 不算解决，不再评审，交给你。取舍定下后、重新评审之前自动重置评审历史（等同 `--fresh`），旧记录不会再把它判成不收敛。仍然交给你的：会话选了 `give-up`、要改或推翻设计文档或 plan 里已定的决定、真正的安全风险、命中 `.opencode/workflows.json` 的 `autopilot.stopFor` 里的主题（沿用已定的决定、维持现有行为不算，会话把它当取舍自己定；「安全风险」只指会让用户看到范围外的数据、放宽权限、泄露密钥、丢数据或涉及钱）；`autopilot.externalMilestones` 里的里程碑，`refine-and-run --autopilot` 在评审和写代码之前就停下并发邮件。`refine-and-run` 把 `--autopilot` 同时传给 refine-plan 和 run-milestones-auto，「处理好后继续」的命令里也带着它。`run-milestones-auto --autopilot` 管写代码阶段：实现失败交给兜底会话时，实现和审查里的取舍点（审查在同一处反复退回、要为少见窗口新增机制等）由它自己定下，写进里程碑目录的 `NOTES.md`（随里程碑一起提交），同时以 `tradeoffs` 回传，记入邮件的「自动定的取舍」；`NOTES.md` 和 `tradeoffs` 两边对不上就停下，不重跑驱动脚本。改服务器、线上数据、密钥，plan 与需求或设计文档相悖，要改或推翻已定的决定，真正的安全风险，命中 `autopilot.stopFor` 的，仍然选 `give-up` 交给你；审查反复退回的读与读之间的竞态窗口，只要最坏结果是少算或过于保守的报错、不会越权，会话接受它并记为取舍；兜底轮数仍受 `--fix-rounds` 限制（默认 1），要让会话有机会再定一轮就加大它，例如 `--fix-rounds 2`。

**评审不收敛时不再兜底、不再重跑。**「跑满轮次 → 兜底会话补漏 → 从第 1 轮重新评审」可能一直循环下去：每次补漏都让 plan 更长，新的评审又在新加的机制里找到新问题。所以每次交给兜底会话之前、以及每次开始评审之前，refine-plan 先看这份 plan 的评审历史（`.plan-refine-logs/` 里它自上次评审通过、上次 `--fresh` 以来的记录目录）：

- 累计评审轮数达到 `--max-total-rounds`（默认 10，0 不限；被中断的运行也算上它已经 `--check` 过的那一轮）；
- 最近两次运行的第 1 轮评审，阻塞问题没有减少；
- 范围内的某份文档比这段历史开始时（最早那次运行的 `baseline/`）增长超过 `--max-growth`（百分比，默认 25，0 不限），并且至少多出 1 KB。每份文档单独算，所以没改的大文档不会把 plan 的增长摊薄。

缺了 `meta.json`、`meta.json` 损坏或评审记录不全的记录目录（比如被中断的运行）照样计入历史：用它的 `baseline/` 和已有的各轮文件，不会让整段历史变空。

任一条成立就判定为不收敛：不交给兜底会话、不再评审，直接交给你（已经开过兜底会话的照常整理待决事项），邮件和 `refine-report.md` 里写明原因。兜底会话自己也按同样的思路判断：剩下的阻塞问题和之前某次运行的问题是同一块，或者要靠新增持久化状态、新机制去堵一个少见的窗口时，选 `give-up`，建议你重新设计、简化或拆分，而不是再补一轮。人工核对并提交定稿后，可以用 `refine-and-run --only <编号> --skip-refine` 开始实现，代码审查和验收照常执行。需要再评审时，加 `--fresh` 从新方案开始计数。`--fresh` 只对这一次生效，「处理好后继续」的命令里不带它（`refine-and-run --fresh` 同样只传给这一次的 refine-plan）。`--max-growth` 同样原样传给 refine-plan，也写进「处理好后继续」的命令。

**运行当中也会停下，不等到跑满轮次。** 每轮评审前的 `--check` 自己量范围内每份文档的字节数，记进 `round-<n>-documents.json`；`refine-report.md` 的「文档规模」一行列出大小有变化的文档在评审前、每轮评审时和现在的大小（由 refine-plan 测量，不靠修改方「本轮规模」里的自报）。遇到以下任一情况，`--check` 写下 `stopped.json`、打印原因并以**退出码 3** 结束（「评审不收敛」）：

- 从第 1 轮起，`plan.md` 超过 `planSize.maxBytes`；
- 从第 2 轮起，文档增长超过上面的 `--max-growth`，从这段历史开始时算；
- 上一轮有阻塞问题延续了再上一轮的阻塞问题，也就是同一个问题连续两轮阻塞。评审员在这种问题标题里的编号后面写 `[延续 R<k>-<m>]`，例如 `### R3-1 [延续 R2-1] 幂等重放规则仍不一致`（模板 `plan-reviewer.md` 的输出格式要求这样写），refine-plan 只认这个位置的标记。

修改方收到后不再改文档、不再评审，直接 `--finish`。报告的结论是「评审不收敛，在第 n 轮评审前停止……」，结果算未解决（退出码 3），并且和上面一样不交给兜底会话、不重跑，直接交给你：把反复出问题的那部分围绕一条简单规则重写、简化或拆分，或者自己做决定，再重新评审。`--finish` 会检查停止之后文档没有再改、也没有再评审。

另外，上一轮已经执行过 `--check`、但评审没有保存成 `round-<n>-review.md` 时，`--check` 直接报错（退出码 1），什么也不记录，提示先把评审原样保存。

退出码：0 通过，4 通过但有问题要你决定，3 达到上限仍有阻塞问题或评审不收敛，1 运行失败。

### refine-and-run

写完初版 plan 后一条命令跑到底。和其他命令一样，跑一个（`refine-and-run specs/35-foo` 或 `--only 35`）或多个（`--only 35,36`、`--only 35-37,40`、`--from 35 --to 37`）：

1. **先评审全部 plan**：选中的里程碑里还需要评审的，交给一次 `refine-plan --only …` 按编号逐个评审（全部通过时不发邮件）；
2. 评审通过的 plan 逐个提交：`plan.md`、`--also` 的文档和 `refine-report.md`，提交信息 `docs(M35): 完善 plan：…`，跨仓库占位在目标仓库里提交。只提交评审时的版本：评审之后又改过（比如接管会话时）的不提交，下次重新评审；
3. **全部 plan 就绪后才写代码**：用同样的选择跑一次 `run-milestones-auto`，实现、审查、验收、提交并推送。

有 plan 需要你处理时，refine-plan 照常处理（兜底会话先处理，再整理待决事项、发邮件），其余 plan 照常评审、提交，但**一行代码都不写**，终端里打印接着跑的命令。实现失败时同样由 run-milestones-auto 处理。重跑同一条命令就接着做：已实现的跳过；`refine-report.md` 已提交、结论是通过、评审时记下的文档版本和现在一致的（之后改过的，提交了也算改过），不再评审；`STATUS` 已存在的直接交给 `run-milestones-auto`。`--skip-refine` 不评审直接实现。

开始前检查：本仓库或跨仓库的目标仓库在 master/main 上、又没带 `--allow-main` 时直接拒绝，不会先在那里提交 plan；选中的规格目录和 `--also` 的文档以外有未提交的改动时也拒绝（否则评审完才被 `run-milestones` 拒绝），确认属于本次里程碑时加 `--allow-dirty`。plan 提交只包含评审过的文件（评审删掉的文档也一并提交删除），暂存区里别的内容原样留着。有「需人工决定」问题的通过报告，即使你手动提交了，也不算就绪，除非当时或现在带了 `--accept-decisions`。开始写代码前会再检查一遍所有要实现的 plan：本轮的评审改了共用文档、让之前的通过失效时，不写代码，重跑会重新评审。全部已实现但还有没推送的提交时，交给 `run-milestones-auto` 补推送。参数怎么分给两个命令见 `refine-and-run --help`。

### auto-milestones

不开 opencode 会话，在终端或定时任务里一个接一个推进里程碑（`/auto-milestones` 的命令行版）：

```bash
auto-milestones --dry-run              # 看下一步做什么
auto-milestones                        # 一直做到没有后续里程碑，或者需要你
auto-milestones --from 76 --to 80 --max 2 --fix-rounds 2
```

每一轮：

1. 取 `specs/` 里（`--from`/`--to` 范围内）第一个还没实现的里程碑；都实现了，就让 OpenCode 兜底会话读 `AGENTS.md` 的「里程碑自动推进」和设计文档，起草下一个里程碑的 `specs/NN-*/plan.md`。会话只放行 `specs/` 下的写入，命令行程序事后核对：答 `drafted` 时正好新建了一个里程碑目录、目录外没有改动、HEAD 没动、`plan.md` 不超过 `planSize.maxBytes`、有标题、「## 验收命令」能解析，都满足才提交（`docs(M76): 起草 plan：…`）。起草时定下的取舍写进 plan，并以 `tradeoffs` 回传、记入邮件；
2. 运行 `refine-and-run --only NN --autopilot`（其余参数原样传过去）：评审、提交 plan、实现、审查、验收、提交并推送；
3. 成功就做下一个。

停下并发邮件的情况：会话答 `done`（设计文档里没有后续里程碑）、到了 `--to` 或做满 `--max`，退出码 0；下一个里程碑在 `autopilot.externalMilestones` 里，或会话答 `wait`（要等仓库外的团队），退出码 2，已有的 plan 不运行，刚起草的不提交；会话答 `give-up`（分不清下一个是什么、依赖没实现、设计文档相互矛盾、要定产品范围、服务器、密钥、真正的安全风险或 `autopilot.stopFor` 的事），会话交给你，退出码 1；`refine-and-run` 没完成（它自己已发邮件说明），退出码 1。开始前工作区有已跟踪文件的改动，或在 master/main 上又没带 `--allow-main`，直接拒绝。重跑同一条命令就接着做。

### 分层验证与最终验收

实现和修复轮次按影响范围跑回归测试、类型检查；共享逻辑扩大到相关包测试，依赖或构建改动补相应构建／打包验证。评审先看代码并定向验证，确认阻塞问题后及时返回，不在每轮重复完整 CI。同类缺陷出现两轮时，要求分析共同根因和算法不变量，补系统性回归覆盖。

`run-milestones` 在启动提示中明确写入 `Final acceptance owner: run-milestones.`。这一模式下，独立 review 和定向验证通过后写 STATUS，把完整验收留给驱动统一执行；驱动仍按顺序执行 plan 中的每条验收命令，任何失败都会阻止提交，STATUS 保留，下次运行跳过 agent、只重新验收。`run-milestones-auto` 把这种失败先当作真实缺陷交给兜底会话分析：改了代码就清掉 STATUS、带 `--review` 重新评审。直接使用 `/implement-plan` 没有这条交接标记时，由 implementer 在审查通过后执行全部验收，再写 STATUS。这项优化不删除验收命令，也不会跳过最终门禁。

每份验证证据应标明命令、结果、代码版本或工作区快照（含相关未跟踪文件）和环境。只复用输入未变的结果；修复后重跑受影响检查。未执行的最终检查要标明待执行，不能宣称通过。review 通过后若再修改代码，需复审变更后的版本。

接入已有仓库时，同步 `.opencode/agents/implementer.md`、`reviewer.md` 和 `commands/implement-plan.md` 的相关正文，并调整 `specs/00-conventions.md` 中的验收责任要求；`AGENTS.md` 会被每个编码助手会话加载，只放通用的验证原则，验收责任和 STATUS 规则指向 `implementer.md`，不要再抄一份。保留该仓库的模型、权限和项目约定。正在运行的会话不会可靠地热更新指令，更新供后续运行使用；不要在自动提交中的工作区混入这些改动，应等待运行结束或使用独立 worktree。

### run-milestones 与跨仓库占位

`run-milestones` 只认带编号的目录。一个仓库要按自己的编号顺序去跑另一个仓库里的规格时，放一个占位 `plan.md`：

```markdown
# M25：……
<!-- milestone-repo: ../OPOC -->
<!-- milestone-spec: specs/01-foo -->
```

驱动脚本到 M25 时切到 `../OPOC`，用那边的 `.opencode` 实现那份规格，在那边提交；那个仓库 `workflows.json` 的 `requiredEnv` 也要满足。现在也可以直接在那个仓库里运行 `run-milestones`，不再需要占位。

## 兜底会话

`refine-plan`、`run-milestones-auto`、`auto-milestones`（以及调用它们的 `refine-and-run`、`run-gated-stages` 的各阶段）遇到失败、评审阻塞或需要你决定的事时，把整个失败上下文交给一个**兜底会话**，让它在 `--fix-rounds` 轮、每轮 `--fallback-timeout-minutes`（默认 60 分钟）内分析、修复，并写出经过校验的结论。同一任务的后续轮次继续这一个会话；仍需要你时，它停止自动修改、整理出待决事项，然后通知你，你在电脑或手机上接着这个会话处理。

### 用谁兜底

| 兜底 | 怎么跑 | 前提 | 需要你时怎么接管 |
|---|---|---|---|
| `opencode`（默认） | 你已经在用的 OpenCode 服务上的一个独立会话，见下面各节 | OpenCode 服务 2.1.4 或更高（通常是桌面端运行的那个） | 邮件写明会话标题和 ID，在已配对的手机或电脑上打开同一个会话 |
| `claude` | 无头的 Claude Code：`claude -p`，结论走 JSON schema | Claude Code 2.1.259 或更高并已登录；手机接管（Remote Control）要用 claude.ai 订阅账号登录，API key 不行 | 发完邮件后，在终端里（要是 TTY）用 Remote Control 打开这个会话：电脑上直接接手，或在手机 Claude App → Code 里接手 |
| `kimi` | 无头的 Kimi Code：`kimi -p`，结论写进文件 | Kimi Code CLI 2.6.0 或更高并已登录（`npm install -g @moonshot-ai/kimi-code`，再 `kimi login`，和桌面版共用登录）；手机接管（Remote Control）需要 Kimi 付费会员 | 发邮件前启动 Kimi Remote Control，邮件里附手机链接；发完邮件让会话写好待决事项；电脑上 `kimi -r <会话 ID>` 或 Kimi Code 桌面版 |
| `agy` | 无头的 Antigravity CLI：`agy -p`，结论走 JSON schema | Antigravity CLI（`agy`）已安装并已登录（`agy usage` 正常返回），可直接复用 Google AI Pro 订阅额度 | 发邮件前自动确认/启动 `agy remote-control` 后台守护进程，邮件里附机器实例名和 `https://antigravity.google.com` 入口；发完邮件无头写入中文待决摘要，不依赖终端常开；电脑上也可 `agy -r <会话 ID>` |

按这个顺序取第一个设置了的：`--fallback-provider <名字>`（`refine-and-run`、`auto-milestones` 会传给子命令；旧名 `--fixer` 仍可用）→ 环境变量 `OPENCODE_WORKFLOWS_FALLBACK_PROVIDER`（kimi 分支的旧名 `OPENCODE_WORKFLOWS_FIXER` 仍然认）→ `config.env` 的 `FALLBACK_PROVIDER` → 默认 `opencode`。平时写在 `config.env` 里，所有仓库、所有命令一起生效：

```ini
# ~/.opencode-workflows/config.env（Windows：%USERPROFILE%\.opencode-workflows\config.env），和邮件配置是同一个文件
# 用谁兜底：opencode | claude | kimi | agy
FALLBACK_PROVIDER=opencode
# 以下三项用于 opencode（FALLBACK_MODEL 在 FALLBACK_PROVIDER=agy 时也可填 agy 模型名）
FALLBACK_MODEL=gogogo/claude-opus-5-5
FALLBACK_AGENT=build
OPENCODE_SERVER=http://127.0.0.1:4096
```

## 多引擎按角色路由

在 `~/.opencode-workflows/config.env` 里配置编写、评审和可选的仲裁角色。每个角色可以独立选择 `opencode`、`agy`、`dsh` 或 `codex`。兜底会话和安全评审有各自的引擎列表，不受这些角色设置影响。

```ini
# 用 DeepSeek Harness 编写，用已登录 ChatGPT 的 Codex CLI 评审
PLAN_EDITOR=dsh:deepseek-flash#high
IMPLEMENTER=dsh:deepseek-flash#high
PLAN_REVIEWER=codex:gpt-6.3-astra#high
CODE_REVIEWER=codex:gpt-6.3-astra#high
```

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cli-help.zh.md) 通过 `dsh headless` 运行。上例使用官方 API，优先读取 Harness 已保存的 API Key，也支持 `DEEPSEEK_API_KEY`。模型和推理强度（`off/low/high/max`）通过单次运行的临时配置传入。macOS 在 PATH 中找不到 `dsh` 时会查找 `/Applications/DeepSeek Harness.app` 内置的 CLI。
- [Codex CLI](https://developers.openai.com/codex/noninteractive/) 通过 `codex exec` 运行，沿用 CLI 登录。用 `codex login status` 检查登录方式。模型名直接写 `gpt-6.3-astra`，可选的 `#high` 会作为 `model_reasoning_effort` 传入。
- 可通过环境变量 `DSH_BIN`、`CODEX_BIN` 指定命令路径。只写 `dsh` 或 `codex` 时使用对应 CLI 的默认模型。两者读取仓库 `.opencode/agents/*.md` 的指令正文，编写用 `workspace-write`，评审、仲裁和生成报告用 `read-only`，需要人工批准的操作不会自动放行。
- 在 Windows 上，从 Codex 桌面端启动工作流时，独立的 `codex` 子进程会忽略桌面端的 `CODEX_WINDOWS_REGISTERED_CORE` 标记，避免执行命令时找不到桌面端的运行时服务。
- Windows 版 DeepSeek Harness 的沙箱限制命名管道，可能导致 `node --test` 启动测试进程时出现 `spawn EPERM`。工作流仅为 `dsh` 子进程在 `NODE_OPTIONS` 中默认加上 `--experimental-test-isolation=none`，已有的隔离设置优先。建议每次只测一个文件，避免多个文件共享进程状态。测试本身启动的子进程仍受沙箱限制。`run-milestones` 最终验收仍用原环境执行计划中的全部命令。

也可以继续使用 OpenCode 和 Antigravity CLI，或按角色混用各引擎。

```ini
# agy 角色的默认模型（用 `agy models` 查看可用 ID）；单个角色也可写成 agy:<模型> 覆盖
AGY_MODEL=gemini-4-neon-high
# 可选：覆盖 agy 的 --effort（low | medium | high | xhigh | max）
# AGY_EFFORT=high

# 场景 1：DeepSeek 便宜写代码，Claude Sonnet/Opus 改计划和兜底，Gemini 4 Neon 独立评审
PLAN_EDITOR=agy:claude-sonnet-5-5-medium
PLAN_REVIEWER=agy:gemini-4-neon-high
IMPLEMENTER=opencode:deepseek/deepseek-flash#high
CODE_REVIEWER=agy:gemini-4-neon-high
FALLBACK_PROVIDER=agy:claude-opus-5-5-high
# 可选：评审仲裁（不写或写 off 就不启用），对 CHANGES_REQUESTED 的评审意见逐条取舍
PLAN_ARBITER=agy:gemini-4-neon-high
CODE_ARBITER=agy:gemini-4-neon-high
# 可选：run-gated-stages 安全评审（默认 claude，也可设为 agy:<模型>）
SECURITY_GATE_PROVIDER=agy:gemini-4-neon-xhigh

# 场景 2：随时跨厂商混搭（改对应行即可，仓库内文件一行不动）
# PLAN_REVIEWER=opencode:openai/gpt-6.2-sol#xhigh
# CODE_REVIEWER=opencode:glm/glm-5.4
```

也可以通过环境变量（`OPENCODE_WORKFLOWS_PLAN_EDITOR`、`OPENCODE_WORKFLOWS_PLAN_REVIEWER`、`OPENCODE_WORKFLOWS_PLAN_ARBITER`、`OPENCODE_WORKFLOWS_IMPLEMENTER`、`OPENCODE_WORKFLOWS_CODE_REVIEWER`、`OPENCODE_WORKFLOWS_CODE_ARBITER`、`OPENCODE_WORKFLOWS_SECURITY_GATE_PROVIDER`、`OPENCODE_WORKFLOWS_AGY_MODEL`、`OPENCODE_WORKFLOWS_AGY_EFFORT`）或命令行参数（`--plan-editor`、`--plan-reviewer`、`--plan-arbiter`、`--implementer`、`--code-reviewer`、`--code-arbiter`、`--agy-model`、`--agy-effort`、`--review-rounds`、`--security-gate-provider`）临时覆盖，优先级始终是：命令行参数 > 环境变量 > `config.env` > 默认值。两个仲裁角色写 `off`（或 `none`）即可临时关闭，例如 `--code-arbiter off`。

- **统一外置循环**：`refine-plan` 与 `run-milestones` 统一由驱动脚本控制外层「编写 ↔ 只读独立审查」循环——`refine-plan` 由脚本确定性执行 `--start`/`--check`/`--finish` 并保存评审原文，`run-milestones` 由脚本在独立审查 `APPROVED` 后写入 `STATUS` 再跑完整验收命令并提交。
- **只读审查防篡改**：外置循环会在只读评审员（`plan-reviewer` / `code-reviewer`）和仲裁者（`plan-arbiter` / `code-arbiter`）运行前后核对工作区快照，防止它们意外改动仓库文件。

### 评审仲裁

评审员追求「查全」，容易把臆测的边缘情况、额外加固和个人偏好也当成阻塞问题，「审查 → 修改」就会没完没了。配上 `PLAN_ARBITER` / `CODE_ARBITER` 后，每轮评审给出 `CHANGES_REQUESTED` 时先交给一个只读的仲裁者「查准」，它从架构和合理性角度逐条取舍（建议用与评审员、implementer 都不同家的模型）：

```text
实现/修改 → 评审
             ├─ APPROVED → 照旧（写 STATUS / 评审通过）
             └─ CHANGES_REQUESTED → 仲裁（只读，自己核对代码或文档）
                   ├─ 一条也不采纳 → 视为 APPROVED（最后一轮也一样放行）
                   └─ 有采纳项 → 只把采纳项和「最小改法 / 不要做」交给 implementer / plan-editor
下一轮评审会拿到之前的裁决：已驳回、降级、需人工决定的不许再提，除非拿出新的具体证据
```

| 裁决 | 含义 |
|---|---|
| 采纳 | 违反 plan 明确要求、正常使用或一次现实故障就能触发的 bug、有实际路径的安全或丢数据问题；同时规定最小改法，默认不许为此新增状态、配置项、抽象层或重试/锁机制 |
| 降级 | 有道理但不阻塞，转为非阻塞建议 |
| 驳回 | 臆测的边缘情况、需要两个以上独立故障、plan 没要求的加固、风格偏好、评审员说错了事实、重提已裁定的问题 |
| 需人工决定 | 涉及已定的设计取舍或产品决定，或者 plan 本身有问题；不阻塞，记录下来交给人 |

**硬底线**：plan 明确要求的功能或验收证据（如缺失的必需测试）、越权或泄露密钥、丢数据、验收命令不可用、与仓库或所覆盖需求矛盾——这些只能「采纳」或「需人工决定」，只有仲裁者核实评审说法不成立时才能驳回，并要写明怎么核实的。代码侧的最终验收命令照常由驱动脚本执行。

- **代码侧**（`run-milestones`）：裁决原文在 `.milestone-logs/<里程碑>-round-<n>-arbiter.md`；每轮裁决追加到里程碑目录的 `ARBITRATION.md`，随里程碑一起提交，提交信息和 `run-milestones-auto` 的成功邮件里都会点名它，方便你事后抽查仲裁者有没有放水。
- **plan 侧**（`refine-plan`）：裁决在记录目录的 `round-<n>-arbiter.md`，它代替评审原文决定这一轮的结论、阻塞问题和收敛判定：只有采纳项计入阻塞问题数，`[延续 R<k>-<m>]` 只在被采纳的问题之间算数——评审员反复重提已驳回的问题不会让运行被判不收敛，采纳的问题连续两轮没修好仍然会停。仲裁标为需人工决定的问题和评审员自己的一起进入「需人工决定」；`refine-report.md` 的「各轮评审」表写明「评审结论 → 仲裁结论」，并新增「评审仲裁（各轮裁决）」一节列出每条裁决和理由。
- **失败处理**：仲裁者改动了文件或超时，整次运行按失败处理；调用失败或首行没有结论（重试一次仍然如此），这一轮退回到评审原文，和没配仲裁时一样。
- **仓库里的 agent 文件**：优先用仓库自己的 `.opencode/agents/plan-arbiter.md` / `code-arbiter.md`；没有时用本包 `examples/.opencode/agents/` 里的版本，按提示词内联给引擎（OpenCode 此时用默认 agent，只读靠前后的工作区核对保证），所以老仓库不用重新 init 也能用。
- 仲裁只用于统一外置循环；opencode 交互界面里的 `/implement-plan`、`/refine-plan` 子 agent 路径不变。

注释要单独写一行：值后面的 `#` 不算注释，会被当成值的一部分。

不管谁兜底，规则都一样：只改允许的文件，不提交、不推送，不运行本工具的命令；轮次结束后由脚本检查范围外的改动和 HEAD（有提交就停下），修复后照旧重新评审、验收，由驱动脚本提交推送。区别在于：OpenCode 会话的权限由服务强制执行（改不了范围外的文件，跑不了 `git commit` 等），Claude 和 Kimi 只靠提示词和脚本事后的检查。启动时终端里打印用的是谁、从哪里定的。

下面几节讲 OpenCode 兜底的细节。主流程中选择 `opencode` 的角色在 `opencode run --standalone` 的私有进程里跑，看门狗、超时和进程树清理照旧有效。只有兜底会话放在共享服务上，它拿到的是原任务的上下文（失败信息、日志路径、git 状态），不是把原来的会话搬过去。

### 用哪个服务

兜底会话必须和你配对手机的是同一个服务，按这个顺序选，**从不自己启动服务**：

1. `--opencode-server <url>`；
2. 环境变量 `OPENCODE_WORKFLOWS_SERVER`；
3. `config.env` 的 `OPENCODE_SERVER`；
4. 默认：OpenCode 后台服务的登记文件 `$XDG_STATE_HOME/opencode/service.json`（默认 `~/.local/state/opencode/service.json`）。OpenCode 桌面端运行并登记这个服务，`opencode` 命令行和配对的 App 连的也是它。

认证：登记的服务用登记文件里的密码（HTTP Basic，用户名 `opencode`，和 OpenCode 客户端一样）；明确指定的服务用环境变量 `OPENCODE_PASSWORD`（或 `OPENCODE_SERVER_PASSWORD`，和 `opencode --server` 相同）；指定的地址就是登记的那个时沿用登记的密码。登记里的进程号和正在应答的进程对不上时拒绝使用，不会连到别的服务上。启动时终端里打印实际使用的服务地址、版本和模型，例如：

```text
兜底会话：http://127.0.0.1:49374（OpenCode 2.2.7，桌面端运行的后台服务）；模型 gogogo/claude-opus-5-5（默认值）（OpenCode 兜底会话，默认值）
```

注意命令行和桌面端的版本可以不同（例如命令行 2.1.4、桌面端的服务 2.2.7），兜底只认服务的版本，需要 2.1.4 或更高。

### 用哪个模型

兜底模型独立于主流程，按这个顺序取第一个设置了的：

1. `--fallback-model <provider/model[#variant]>`
2. 环境变量 `OPENCODE_WORKFLOWS_FALLBACK_MODEL`
3. `config.env` 的 `FALLBACK_MODEL`（`FALLBACK_AGENT` 可选，默认用服务的默认 agent）
4. 默认 `gogogo/claude-opus-5-5`

```bash
run-milestones-auto --only 35 --fallback-model gogogo/claude-opus-5-5   # 只这一次
```

开始前会在服务上检查这个模型存在且启用。模型的 provider（中转站地址、API Key）只在 OpenCode 自己的配置和凭据里，这里只用 `provider/model` 这个名字，不读也不写任何凭据。

### 共享服务的环境

共享服务是桌面端启动的，它的环境变量不是你运行命令的这个终端的。兜底会话的命令只额外拿到两样（通过会话环境设置，值不写进日志）：这个终端的 `PATH`（找到同样的 node、pnpm），以及 `workflows.json` 的 `requiredEnv` 里列出的变量。别的环境变量、邮件配置都不会交给它。

### 无人值守时的权限与取消

- 会话权限在 agent 自己的规则之后追加：不许提问（没人回答），不许启动子 agent（它的会话不会被跟踪和取消），不许 `git commit/push/reset/checkout/restore/stash/clean/rebase/merge/switch/cherry-pick/revert/am`，不许运行 `opencode` 和本工具的命令（不会递归兜底），不许改受保护文档；`refine-plan` 的兜底只许改范围内的文档和它自己的结论文件。仍然冒出来的授权请求会被自动拒绝并记进日志，不会让会话一直等着。不会为了无人值守而全局放开任何权限。交给你之后，提问和子 agent 恢复 agent 原有的规则。
- 不信会话的话：轮次结束后脚本照旧检查范围外的改动、工作区指纹（`accept` 有改动就降级为 `review`）、HEAD（这一轮里有提交就停下），修复后照旧重新评审、验收，由驱动脚本提交推送。
- 超时、Ctrl+C、模型反复失败（重试 4 次以上）或连不上服务时，只通过 API 取消这个会话的这次执行，然后确认：服务不再运行它，它启动的命令也都停了（留在后台的命令会被结束）。会话和历史保留，服务和别的会话不受影响。**确认不了就不再推进**：不跑下一轮、不重跑驱动脚本、不做交接摘要，邮件里明确说它可能还在运行，请你先在 OpenCode 里停止它。批量评审（`refine-plan --only …`）时，某个规格的兜底执行或交接摘要确认不了已停止，就中止整个批次：已有结果保留，后面的规格记为「未评审」，本次不算成功，汇总里写明可能还在运行的会话 ID。
- 结论写在每次运行、每个任务、每一轮各自的结论文件里（`.milestone-logs/fallback/<运行>/<里程碑>/round-N.json`、`.plan-refine-logs/fallback/<运行>/<规格>/round-N.json`），带这一轮的随机 nonce；开始前先删掉同名旧文件。文件缺失、格式不对、nonce 不对、会话以失败结束、超时，都算没有结论，不会当成成功。OpenCode 的 `--format json` 是事件流，不是 JSON-schema 结论，所以不用它。

决策语义不变：`refine-plan` 是 `rerun` / `give-up`，`run-milestones-auto` 是 `accept` / `review` / `resume` / `give-up`，字段都是 `rootCause`、`summary`、`actionsTaken`、`userActions`。

### 接管：手机、电脑都行

仍然需要你时：

1. 自动修改已经停止（上一轮正常结束，或取消已确认）；
2. 会话的工具全部禁用（`* * deny`），最后一条消息请它整理：要你决定的问题、各自的选项和后果、它的建议、它已经做了什么、处理好后运行哪条命令；
3. 摘要这一轮确认已停止后，会话才改成人工模式：之前禁止的提交、推送等操作改为先问你；标题加上「· 待你处理」；
4. 发邮件（同时打印在终端）：会话标题、真实的会话 ID、项目目录、服务、整理好的待决事项和打开方式。

不需要终端是 TTY，也不占着终端等你：命令发完通知就退出。打开方式：

- **手机**：已配对的 OpenCode App → 对应项目 → 会话列表里按标题找；
- **电脑**：OpenCode 桌面端打开同一项目找同名会话，或在终端运行 `opencode --session <会话 ID> <项目目录>`（指定了服务时加 `--server <url>`）。

这里不拼会话链接：没有经过验证的会话深链接，`opencode pair` 给出的是一次性配对凭据，不是会话地址。每个创建过的会话都记在 `.milestone-logs/fallback-sessions.jsonl` 或 `.plan-refine-logs/fallback-sessions.jsonl`（会话 ID、标题、项目、服务地址、模型，不含密码），即使那一轮随后失败也留得住。标题形如 `OPOC-DSH · M22 实现失败兜底 · 11-15 09:30`、`OPOC-DSH · M35 plan 评审兜底 · 11-15 09:30`，分得清仓库、里程碑或规格和用途。

`--no-handover`：不做第 2、3 步。会话照样保留、照样在邮件里给出标题、ID 和打开方式，但没有交接摘要（少一次模型调用），权限也保持无人值守时的限制。它不再表示「不在终端里打开会话」——新实现本来就不在终端里打开任何东西。

### 处理好后继续

按邮件里「处理好后继续」的命令重跑（`refine-and-run` 时就是同一条命令）。重跑总是重新评审、验收：在会话里改过的 plan 会重新评审，改过的代码会带 `--review` 重新审查（或按邮件提示加 `--resume`），驱动脚本自己验收通过才提交、推送；不会只凭会话说「修好了」就继续提交。

### 从旧版本迁移

这个仓库原来有三个分支：`opencode`（OpenCode 兜底）、`master`（Claude Code 兜底）、`kimi`（Kimi Code 兜底）。三者只是兜底不同，现在合在一起，用 `FALLBACK_PROVIDER` 选。

- 邮件配置 `~/.opencode-workflows/notify.env` 改名为 `config.env`，内容不变，兜底的设置也写在这里；**不再读 `notify.env`**，把它改名即可。`--notify-config` 改名为 `--config`，旧名仍然有效。
- 仓库 `workflows.json` 里的 `fallback`（`model`、`agent`）不再支持，搬到 `config.env` 的 `FALLBACK_MODEL`、`FALLBACK_AGENT`；留着会报错并提示。
- 原来用 `master` 分支（Claude 兜底）：写 `FALLBACK_PROVIDER=claude`。`--claude-timeout-minutes` 改名为 `--fallback-timeout-minutes`，旧名仍然有效（会提示一次），`refine-and-run` 会把旧名换成新名再转给两个子命令。
- 原来用 `kimi` 分支：写 `FALLBACK_PROVIDER=kimi`。`--fixer` 改名为 `--fallback-provider`，`OPENCODE_WORKFLOWS_FIXER` 仍然认。
- `run-gated-stages` 自己的安全评审始终用 Claude Code（`claude -p`，需要 2.1.259 或更高并已登录），和兜底用谁无关。

### 常见错误

| 提示 | 处理 |
|---|---|
| 找不到 OpenCode 后台服务的登记 | 打开 OpenCode 桌面端（它会启动并登记后台服务），或用 `--opencode-server` 指定 |
| 连不上 OpenCode 服务 … | 桌面端没在运行或刚重启：打开它后重跑 |
| 后台服务登记的进程 … 不是正在应答的进程 | 登记过期：重新打开桌面端，或用 `--opencode-server` 明确指定 |
| 拒绝了认证 | 指定的服务要密码：设置 `OPENCODE_PASSWORD` |
| 版本 … 太旧 | 升级运行服务的 OpenCode（桌面端） |
| 服务上没有模型 … / 被禁用 | 检查 OpenCode 的 provider 配置，或用 `--fallback-model` 换一个 |
| 兜底会话没有写出结论文件 / 结论文件格式不对 | 看日志 `fallback-*.log` 和会话本身；会话已停止，按邮件打开它处理 |
| 没能确认它已停止 | 先在 OpenCode 里打开该会话停止任务、确认没有命令在跑，再处理或重跑 |

这些情况都不会再去兜底「兜底」：有限重试后报告，交给你处理。

## 邮件通知

配置放在所有仓库之外的用户配置 `~/.opencode-workflows/config.env`（Windows：`%USERPROFILE%\.opencode-workflows\config.env`）里，和兜底的设置是同一个文件，各读各的配置项。没有这个文件、或文件里没写 `SMTP_USER` 和 `SMTP_PASS` 时一切照常，只是不发邮件（只写了其中一个算写错，会提示）。一行一个 `KEY=VALUE`：

```ini
SMTP_USER=<QQ 号>@qq.com
SMTP_PASS=<授权码>
# 可选：收件人，默认同 SMTP_USER，多个用逗号分隔
MAIL_TO=<收件地址>
# 可选
SMTP_HOST=smtp.qq.com
SMTP_PORT=465
MAIL_FROM_NAME=opencode-workflows
```

`SMTP_PASS` 是 QQ 邮箱的授权码，不是 QQ 密码：QQ 邮箱网页版 → 设置 → 账户 → POP3/IMAP/SMTP/Exchange/CardDAV 服务 → 开启「POP3/SMTP 服务」→ 按提示生成。配好后：

```bash
opencode-workflows-mail --test
```

配置只交给发信模块，不进环境变量，opencode 和兜底会话都读不到。

## 开发

```bash
npm test
```

测试不访问网络，不发邮件，不需要 opencode 和模型：涉及 opencode 的流程用一个假的 opencode 跑，兜底会话用测试里起在本机随机端口上的假 OpenCode 服务（`test/fake-opencode-server.mjs`），子进程的 `XDG_STATE_HOME` 指向空目录，碰不到你真正的后台服务。以后要发布到 npm，把 `package.json` 里的 `"private": true` 去掉、确认包名，然后 `npm publish`；安装方式变成 `npm install -g opencode-workflows`，用法不变。
