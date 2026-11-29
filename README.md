# opencode-workflows

让 opencode 无人值守地完成「完善 plan → 按 plan 实现 → 审查 → 验收 → 提交」的一组命令。装成全局命令后，在任何接入了这套流程的仓库里都能用：命令总是作用于**当前目录所在的 git 仓库**。

| 命令 | 做什么 |
|---|---|
| `refine-plan` | 让 opencode 的 `/refine-plan` 自动评审、修改一份 plan，守住改动范围和轮次，生成修改记录 `refine-report.md`；需要你处理时先让兜底 agent（默认 Kimi Code）处理，再发邮件 |
| `run-milestones` | 按编号逐个跑 `specs/NN-*/plan.md`：opencode 实现 → 独立审查 → 统一执行完整验收 → 提交 |
| `run-milestones-auto` | 包一层 `run-milestones`：跑完发邮件，失败时先让兜底 agent（默认 Kimi Code）无人值守地分析修复 |
| `refine-and-run` | 从初版 plan 到提交的代码：先用 `refine-plan` 评审选中的全部 plan 并提交，全部通过后再 `run-milestones-auto`；有 plan 需要你就不写代码 |
| `auto-milestones` | 一个接一个推进里程碑：没有现成 plan 时让 AI 会话读设计文档起草下一个，检查、提交后跑 `refine-and-run --autopilot`，再做下一个；碰到要等别人或要你决定的就停下发邮件 |
| `run-gated-stages` | 按流水线文件分阶段跑 `run-milestones-auto`，阶段之间做安全评审和收尾检查 |
| `opencode-workflows-mail` | 发一封测试邮件，确认邮件通知配好了 |
| `opencode-workflows-init` | 让一个仓库接入这套流程：复制 `examples/.opencode`、补 `.gitignore`、在 `AGENTS.md` 里写「里程碑自动推进」区块；默认只预览，加 `--apply` 才写文件，不提交 |

每个命令都有 `--help`；完整的行为说明在 `src/` 下各文件开头的注释里。

## 安装成全局命令

需要 Node.js 24 或更高，以及 git、[opencode](https://opencode.ai) v2（2.0.18 或更高）。`refine-plan`、`run-milestones-auto`、`refine-and-run` 的自动处理需要一个兜底 agent：默认 Kimi Code CLI（2.6.0 或更高，已登录），也可以换回 Claude Code（见下面「兜底 agent」）；没有时照常运行，只是不自动处理。`run-gated-stages` 的安全评审仍然用 Claude Code（2.1.259 或更高，已登录）。

```bash
git clone git@gitee.com:Thyiad/opencode-workflows.git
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

## 兜底 agent：Kimi Code 或 Claude Code

无人值守的命令出问题时，先交给一个兜底 agent 无头跑一轮（分析、能修的修掉、给出结构化结论），还需要你时发邮件并把它的会话交给你，在电脑或手机上接着指挥。默认用 Kimi Code，`--fixer claude`（或环境变量 `OPENCODE_WORKFLOWS_FIXER=claude`）换回 Claude Code。`refine-and-run` 的 `--fixer` 同时给评审和实现两边。

**Kimi Code**（默认）：

```bash
curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash   # 或 npm install -g @moonshot-ai/kimi-code（Node 22.19 或更高）
kimi login                                                      # 和 Kimi Code 桌面版共用登录，桌面版登过就不用再登
```

- 每一轮是 `kimi -p`：提示词写在日志目录的 `kimi-*.prompt.md`，结论由 Kimi 写进旁边的 `kimi-*.decision.json`，输出在 `kimi-*.log`。后续轮次用 `--session` 续接同一个会话。
- 需要你时：先确保这台电脑上有 Kimi Remote Control 在运行（Kimi Code 桌面版开着 Remote Control 时直接用它，否则在后台启动 `kimi rc`），邮件里附上手机链接；再让会话自己整理一条「需要你决定的事」，最后在终端打印接管方式。手机浏览器打开链接、登录同一个 Kimi 账号、选这台电脑，在会话列表里找到这个会话接着聊；电脑上用 `kimi -r <会话 ID>` 或桌面版的会话列表。同一个会话一次只在一处打开。
- Remote Control 需要 Kimi 付费会员；电脑关机、休眠或断网时手机连不上。后台启动的 `kimi rc` 在命令结束后继续运行（这样你随时能接手），不需要了就结束它：`kill $(node -p "require(require('os').homedir() + '/.kimi-code/server/rc.json').pid")`。
- `KIMI_BIN` 指定 kimi 的路径，`KIMI_CODE_HOME` 指定它的数据目录（默认 `~/.kimi-code`）。

**Claude Code**（`--fixer claude`）：需要 2.1.259 或更高并已登录；每一轮是带 `--json-schema` 的 `claude -p`。需要你时在终端里用 Remote Control 打开那个会话，电脑上直接接手，或在手机 Claude App → Code 里接手（需要 claude.ai 订阅账号登录，不能用 API key）。

`--claude-timeout-minutes`（一轮的时间上限）、`--fix-rounds`、`--no-handover` 对两者都适用。

## 让一个仓库接入

**推荐：用 `opencode-workflows-init`。** 在目标仓库里执行：

```bash
opencode-workflows-init            # 只预览要做的改动，不写任何文件
opencode-workflows-init --apply    # 确认后真正写入，不会提交
```

它会做下面的手动步骤里能自动完成的部分：

- 复制 `examples/.opencode/`：已存在的文件默认保留，`--force` 才覆盖（`workflows.json` 是仓库自己的设置，`--force` 也不覆盖）；`opencode.jsonc` 已存在时只补上缺的 `agents` 项，不整体替换；
- 在 `.gitignore` 里补上 `.milestone-logs/` 和 `.plan-refine-logs/`；
- 在 `AGENTS.md` 里写入「里程碑自动推进」区块（内容来自 `examples/AGENTS.workflows.md`），用 `<!-- opencode-workflows:begin -->` 和 `<!-- opencode-workflows:end -->` 包起来：重复执行只替换标记之间的内容，区块外你自己写的内容不动；
- 检查本机有没有 `~/.config/opencode/review-model`，没有就提醒。

之后改了包里的区块正文，在各仓库执行 `opencode-workflows-init --apply --update-agents` 就能同步，只改 `AGENTS.md`，不动别的文件。执行完请检查 `git diff` 后自己提交，再按仓库情况填写 `.opencode/workflows.json` 的 `requiredEnv`、`protectedDocs` 和 `machineNotes`。

接入后，在 opencode 里说「继续后面的里程碑」，或使用 `/auto-milestones [起始编号] [--to 结束编号]`，就会按 `AGENTS.md` 区块里的规则自动推进：起草 plan、跑 `refine-and-run --autopilot`、评审不收敛时由兜底会话把卡住的点定成取舍（逐条记入 `refine-report.md`、邮件和最后的汇报）、完成后做下一个；遇到要等仓库外团队、要改已定的产品决定、要动线上服务器或密钥、安全上拿不准的情况会停下来问你。不开 opencode 会话时，在终端里运行 `auto-milestones` 也是同样的流程，见「auto-milestones」。

**手动步骤**（`init` 做的就是这些，想自己控制每一步时用）：

1. **opencode 的命令和 agent**：把 [`examples/.opencode/`](examples/.opencode/) 整个复制到仓库根目录：

   | 文件 | 用途 |
   |---|---|
   | `commands/implement-plan.md`，`agents/implementer.md`、`reviewer.md` | `/implement-plan` 和 `run-milestones`：DeepSeek 实现，reviewer 只读审查 |
   | `commands/refine-plan.md`，`agents/plan-editor.md`、`plan-reviewer.md` | `/refine-plan` 和 `refine-plan`：评审、修改 plan |
   | `workflows.json` | 仓库设置，见下一条 |

   在本机创建 `~/.config/opencode/review-model`，只写一行模型名，例如 `openai/gpt-6.2-sol#xhigh`。模板的 `.opencode/opencode.jsonc` 让 `reviewer` 和 `plan-reviewer` 都引用这个文件。以后改这一行，新开的评审会话就使用新模型。可在项目目录用 `opencode debug agents --standalone` 核对生效值。

   实现和修改计划的模型仍在 `implementer.md` 和 `plan-editor.md` 里设置。按项目调整各 agent 的权限和必读文档。
2. **仓库设置** `.opencode/workflows.json`（可选，opencode 会忽略它），示例见 [`examples/.opencode/workflows.json`](examples/.opencode/workflows.json)：

   | 字段 | 含义 | 默认 |
   |---|---|---|
   | `name` | 邮件标题里的标签、发件人名称 | 仓库目录名 |
   | `commitScope` | 里程碑提交使用的 scope，例如 `asset`，生成 `feat(asset): …`；跨仓库提交使用目标仓库自己的配置 | 本仓库用 `MNN`，跨仓库不带 scope |
   | `requiredEnv` | 跑里程碑前必须设置的环境变量：`{ "变量名": "说明" }` | 无 |
   | `protectedDocs` | 无人值守的兜底修复和安全评审不许改的文档（另外总是保护 `specs/**/plan.md`、`specs/00-conventions.md`） | 无 |
   | `machineNotes` | 告诉无人值守的兜底 agent 的本机情况（已知的环境问题和处理办法） | 无 |
   | `pipelinesDir` | `run-gated-stages` 找流水线文件的目录 | `scripts/pipelines` |
   | `planSize` | `refine-plan` 对 `plan.md` 大小（字节，同 `wc -c`）的两条线：`warnBytes` 提醒线、`maxBytes` 上限，0 不限；见「refine-plan」 | `{ "warnBytes": 35000, "maxBytes": 50000 }` |
   | `autopilot` | 只在带 `--autopilot` 时用：`stopFor`（兜底 agent永远交给你的主题）、`externalMilestones`（要等别人先做完的里程碑，如 `M76`，自动模式在它们之前停下）；见「`--autopilot`」 | `{ "stopFor": [], "externalMilestones": [] }` |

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
run-milestones-auto --only 35                # 实现 M35，失败时 Kimi 修复，结束发邮件
run-milestones-auto --only 35 --fixer claude # 同上，改用 Claude 兜底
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

需要你处理时——运行失败、达到轮次上限仍有阻塞问题，或评审通过但有「需人工决定」的问题——先交给兜底 agent（默认 Kimi Code 的 `kimi -p`，`--fixer claude` 用 `claude -p`，见上面「兜底 agent」）处理一轮（`--fix-rounds`，默认 1；0 不处理）。它只能改范围内的文档：能从代码、约定和需求文档里找到答案的阻塞问题它直接改，然后**重新评审一遍**（新的 opencode 会话，从第 1 轮开始，所以评审员也会复核它的修改）；真正要你决定的事它不替你决定，只把每个问题整理成选项和推荐写进邮件。改了范围以外的文件就停下，不再评审。还需要你时发邮件并把会话交给你：Kimi 在邮件里附 Remote Control 的手机链接，Claude 在终端里用 Remote Control 打开会话；两者都会先让会话简短交代要你决定的问题、选项和建议，不用往上翻调查过程；处理好后按邮件里「处理好后继续」的命令重跑。批量时每个规格各自处理，汇总邮件里列出每个要接管的会话，终端里打开第一个。`--accept-decisions` 让「需人工决定」的问题不再拦住通过（你做完决定、写进 plan 后重跑时用），`--no-handover` 不打开会话。兜底 agent 处理过时，`refine-report.md` 末尾多一节「无人值守 Kimi 的处理」（或 Claude），并列出之前各次运行的记录目录。

**`--autopilot`（默认关闭，无人值守地连续推进时用）。** 评审不收敛，或通过但有「需人工决定」的问题时，不再直接交给你，而是让兜底 agent 把卡住的点定成取舍：选保住 plan 目标和验收命令的最简方案，写进 plan，并且每一条必须以 `tradeoffs`（`point`、`choice`、`reason`）回传。refine-plan 把它们写进 `refine-report.md` 的「自动定的取舍」一节和邮件（批量时每个规格各列一份）；没有回传取舍的 `rerun` 不算解决，不再评审，交给你。取舍定下后、重新评审之前自动重置评审历史（等同 `--fresh`），旧记录不会再把它判成不收敛。仍然交给你的：会话选了 `give-up`、涉及设计文档或 plan 里已定的决定、安全上拿不准、命中 `.opencode/workflows.json` 的 `autopilot.stopFor` 里的主题；`autopilot.externalMilestones` 里的里程碑，`refine-and-run --autopilot` 在评审和写代码之前就停下并发邮件。`refine-and-run` 把 `--autopilot` 同时传给 refine-plan 和 run-milestones-auto，「处理好后继续」的命令里也带着它。`run-milestones-auto --autopilot` 管写代码阶段：实现失败交给兜底 agent 时，实现和审查里的取舍点（审查在同一处反复退回、要为少见窗口新增机制等）由它自己定下，写进里程碑目录的 `NOTES.md`（随里程碑一起提交），同时以 `tradeoffs` 回传，记入邮件的「自动定的取舍」；`NOTES.md` 和 `tradeoffs` 两边对不上就停下，不重跑驱动脚本。改服务器、线上数据、密钥，plan 与需求或设计文档相悖，安全上拿不准，命中 `autopilot.stopFor` 的，仍然选 `give-up` 交给你；兜底 agent 的处理轮数仍受 `--fix-rounds` 限制（默认 1），要让会话有机会再定一轮就加大它，例如 `--fix-rounds 2`。

**评审不收敛时不再兜底、不再重跑。**「跑满轮次 → 兜底 agent 补漏 → 从第 1 轮重新评审」可能一直循环下去：每次补漏都让 plan 更长，新的评审又在新加的机制里找到新问题。所以每次交给兜底 agent 之前、以及每次开始评审之前，refine-plan 先看这份 plan 的评审历史（`.plan-refine-logs/` 里它自上次评审通过、上次 `--fresh` 以来的记录目录）：

- 累计评审轮数达到 `--max-total-rounds`（默认 10，0 不限；被中断的运行也算上它已经 `--check` 过的那一轮）；
- 最近两次运行的第 1 轮评审，阻塞问题没有减少；
- 范围内的某份文档比这段历史开始时（最早那次运行的 `baseline/`）增长超过 `--max-growth`（百分比，默认 25，0 不限），并且至少多出 1 KB。每份文档单独算，所以没改的大文档不会把 plan 的增长摊薄。

缺了 `meta.json`、`meta.json` 损坏或评审记录不全的记录目录（比如被中断的运行）照样计入历史：用它的 `baseline/` 和已有的各轮文件，不会让整段历史变空。

任一条成立就判定为不收敛：不交给兜底 agent、不再评审，直接交给你（兜底 agent 已经处理过的，照常把它的会话交给你接手），邮件和 `refine-report.md` 里写明原因。兜底 agent 自己也按同样的思路判断：剩下的阻塞问题和之前某次运行的问题是同一块，或者要靠新增持久化状态、新机制去堵一个少见的窗口时，选 `give-up`，建议你重新设计、简化或拆分，而不是再补一轮。人工核对并提交定稿后，可以用 `refine-and-run --only <编号> --skip-refine` 开始实现，代码审查和验收照常执行。需要再评审时，加 `--fresh` 从新方案开始计数。`--fresh` 只对这一次生效，「处理好后继续」的命令里不带它（`refine-and-run --fresh` 同样只传给这一次的 refine-plan）。`--max-growth` 同样原样传给 refine-plan，也写进「处理好后继续」的命令。

**运行当中也会停下，不等到跑满轮次。** 每轮评审前的 `--check` 自己量范围内每份文档的字节数，记进 `round-<n>-documents.json`；`refine-report.md` 的「文档规模」一行列出大小有变化的文档在评审前、每轮评审时和现在的大小（由 refine-plan 测量，不靠修改方「本轮规模」里的自报）。遇到以下任一情况，`--check` 写下 `stopped.json`、打印原因并以**退出码 3** 结束（「评审不收敛」）：

- 从第 1 轮起，`plan.md` 超过 `planSize.maxBytes`；
- 从第 2 轮起，文档增长超过上面的 `--max-growth`，从这段历史开始时算；
- 上一轮有阻塞问题延续了再上一轮的阻塞问题，也就是同一个问题连续两轮阻塞。评审员在这种问题标题里的编号后面写 `[延续 R<k>-<m>]`，例如 `### R3-1 [延续 R2-1] 幂等重放规则仍不一致`（模板 `plan-reviewer.md` 的输出格式要求这样写），refine-plan 只认这个位置的标记。

修改方收到后不再改文档、不再评审，直接 `--finish`。报告的结论是「评审不收敛，在第 n 轮评审前停止……」，结果算未解决（退出码 3），并且和上面一样不交给兜底 agent、不重跑，直接交给你：把反复出问题的那部分围绕一条简单规则重写、简化或拆分，或者自己做决定，再重新评审。`--finish` 会检查停止之后文档没有再改、也没有再评审。

另外，上一轮已经执行过 `--check`、但评审没有保存成 `round-<n>-review.md` 时，`--check` 直接报错（退出码 1），什么也不记录，提示先把评审原样保存。

退出码：0 通过，4 通过但有问题要你决定，3 达到上限仍有阻塞问题或评审不收敛，1 运行失败。

### refine-and-run

写完初版 plan 后一条命令跑到底。和其他命令一样，跑一个（`refine-and-run specs/35-foo` 或 `--only 35`）或多个（`--only 35,36`、`--only 35-37,40`、`--from 35 --to 37`）：

1. **先评审全部 plan**：选中的里程碑里还需要评审的，交给一次 `refine-plan --only …` 按编号逐个评审（全部通过时不发邮件）；
2. 评审通过的 plan 逐个提交：`plan.md`、`--also` 的文档和 `refine-report.md`，提交信息 `docs(M35): 完善 plan：…`，跨仓库占位在目标仓库里提交。只提交评审时的版本：评审之后又改过（比如接管会话时）的不提交，下次重新评审；
3. **全部 plan 就绪后才写代码**：用同样的选择跑一次 `run-milestones-auto`，实现、审查、验收、提交并推送。

有 plan 需要你处理时，refine-plan 照常处理（兜底 agent 先处理，再发邮件、交出会话），其余 plan 照常评审、提交，但**一行代码都不写**，终端里打印接着跑的命令。实现失败时同样由 run-milestones-auto 处理。重跑同一条命令就接着做：已实现的跳过；`refine-report.md` 已提交、结论是通过、评审时记下的文档版本和现在一致的（之后改过的，提交了也算改过），不再评审；`STATUS` 已存在的直接交给 `run-milestones-auto`。`--skip-refine` 不评审直接实现。

开始前检查：本仓库或跨仓库的目标仓库在 master/main 上、又没带 `--allow-main` 时直接拒绝，不会先在那里提交 plan；选中的规格目录和 `--also` 的文档以外有未提交的改动时也拒绝（否则评审完才被 `run-milestones` 拒绝），确认属于本次里程碑时加 `--allow-dirty`。plan 提交只包含评审过的文件（评审删掉的文档也一并提交删除），暂存区里别的内容原样留着。有「需人工决定」问题的通过报告，即使你手动提交了，也不算就绪，除非当时或现在带了 `--accept-decisions`。开始写代码前会再检查一遍所有要实现的 plan：本轮的评审改了共用文档、让之前的通过失效时，不写代码，重跑会重新评审。全部已实现但还有没推送的提交时，交给 `run-milestones-auto` 补推送。参数怎么分给两个命令见 `refine-and-run --help`。

### auto-milestones

不开 opencode 会话，在终端或定时任务里一个接一个推进里程碑（`/auto-milestones` 的命令行版）：

```bash
auto-milestones --dry-run              # 看下一步做什么
auto-milestones                        # 一直做到没有后续里程碑，或者需要你
auto-milestones --from 76 --to 80 --max 2 --fix-rounds 2
```

每一轮：

1. 取 `specs/` 里（`--from`/`--to` 范围内）第一个还没实现的里程碑；都实现了，就让兜底 agent（默认 Kimi Code，`--fixer claude` 用 Claude Code）读 `AGENTS.md` 的「里程碑自动推进」和设计文档，起草下一个里程碑的 `specs/NN-*/plan.md`。命令行程序事后核对：答 `drafted` 时正好新建了一个里程碑目录、目录外没有改动、HEAD 没动、`plan.md` 不超过 `planSize.maxBytes`、有标题、「## 验收命令」能解析，都满足才提交（`docs(M76): 起草 plan：…`）。起草时定下的取舍写进 plan，并以 `tradeoffs` 回传、记入邮件；
2. 运行 `refine-and-run --only NN --autopilot`（其余参数原样传过去）：评审、提交 plan、实现、审查、验收、提交并推送；
3. 成功就做下一个。

停下并发邮件的情况：会话答 `done`（设计文档里没有后续里程碑）、到了 `--to` 或做满 `--max`，退出码 0；下一个里程碑在 `autopilot.externalMilestones` 里，或会话答 `wait`（要等仓库外的团队），退出码 2，已有的 plan 不运行，刚起草的不提交；会话答 `give-up`（分不清下一个是什么、依赖没实现、设计文档相互矛盾、要定产品范围、服务器、密钥、安全或 `autopilot.stopFor` 的事），会话交给你（Kimi 在邮件里附 Remote Control 的手机链接，Claude 发完邮件后在终端里打开），退出码 1；`refine-and-run` 没完成（它自己已发邮件说明），退出码 1。开始前工作区有已跟踪文件的改动，或在 master/main 上又没带 `--allow-main`，直接拒绝。重跑同一条命令就接着做。

### 分层验证与最终验收

实现和修复轮次按影响范围跑回归测试、类型检查；共享逻辑扩大到相关包测试，依赖或构建改动补相应构建／打包验证。评审先看代码并定向验证，确认阻塞问题后及时返回，不在每轮重复完整 CI。同类缺陷出现两轮时，要求分析共同根因和算法不变量，补系统性回归覆盖。

`run-milestones` 在启动提示中明确写入 `Final acceptance owner: run-milestones.`。这一模式下，独立 review 和定向验证通过后写 STATUS，把完整验收留给驱动统一执行；驱动仍按顺序执行 plan 中的每条验收命令，任何失败都会阻止提交，STATUS 保留，下次运行跳过 agent、只重新验收。`run-milestones-auto` 把这种失败先当作真实缺陷交给兜底 agent 分析：改了代码就清掉 STATUS、带 `--review` 重新评审。直接使用 `/implement-plan` 没有这条交接标记时，由 implementer 在审查通过后执行全部验收，再写 STATUS。这项优化不删除验收命令，也不会跳过最终门禁。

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

## 邮件通知

配置放在所有仓库之外：`~/.opencode-workflows/notify.env`（Windows：`%USERPROFILE%\.opencode-workflows\notify.env`）。没有这个文件时一切照常，只是不发邮件。一行一个 `KEY=VALUE`：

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

配置只交给发信模块，不进环境变量，opencode 和兜底 agent 都读不到。

## 开发

```bash
npm test
```

测试不访问网络，不发邮件，不需要 opencode：涉及 opencode 的流程用一个假的 opencode 跑。以后要发布到 npm，把 `package.json` 里的 `"private": true` 去掉、确认包名，然后 `npm publish`；安装方式变成 `npm install -g opencode-workflows`，用法不变。
