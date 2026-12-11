#!/usr/bin/env node
// Refines a draft milestone plan before it is implemented, unattended, by
// running the opencode `/refine-plan` command (.opencode/commands/refine-plan.md)
// the way run-milestones.mjs runs implement-plan. opencode does the work: the
// plan-editor agent calls the plan-reviewer subagent, revises
// the plan, and repeats until the reviewer approves or the round limit is
// reached. This script only orchestrates and guards:
//
//   1. check the milestone, the agents and opencode before anything starts
//   2. run `/refine-plan <milestone> <max-rounds>` in a fresh
//      `opencode run --standalone` session, with the watchdog, the timeout and
//      Ctrl+C handling of run-milestones.mjs
//   3. afterwards, do not trust the agent: no file outside the documents in
//      scope may have changed, every round must have a review with a verdict,
//      and the rounds must stay within the limit
//   4. regenerate <milestone>/refine-report.md from the records, so the
//      rounds, the unresolved issues and the full diff are the runner's own
//   5. when the run needs the user (it failed, blocking issues are left at the
//      round limit, or 需人工决定 items wait), hand it to an OpenCode fallback
//      session on the user's shared service (fallback.mjs). The session settles
//      what it safely can in the documents in scope and answers `rerun` (the
//      review runs again, from round 1, so the reviewer checks its edits too)
//      or `give-up` (it cannot: above all every real decision, which it
//      analyses for the user instead). At most --fix-rounds rounds (default
//      1); a later round continues the same session.
//      A review that does not converge goes to the user instead, without the
//      fallback session and without another run: the plan's runs since its
//      last approval (and since the last --fresh) reached --max-total-rounds,
//      the first round of the latest run found no fewer blocking issues than
//      the first round of the run before, or a document in scope grew by more
//      than --max-growth percent (default 25) since the oldest of those runs.
//      Patching such a plan again only adds machinery; the user redesigns or
//      splits it and reviews it again with --fresh.
//      Within a run `--check` stops the loop the same way before every round
//      from round 2 (exit code 3, stopped.json in the record directory): on the
//      same growth limit, or when a blocking issue of the last round continues
//      (`[延续 R<k>-<m>]`) a blocking issue of the round before.
//      Review arbitration (optional: PLAN_ARBITER in config.env, or
//      --plan-arbiter; unset or `off` disables it): when the reviewer returns
//      CHANGES_REQUESTED, a read-only arbiter rules on every blocking issue
//      (采纳 / 降级 / 驳回 / 需人工决定) into round-<n>-arbiter.md. Only accepted
//      issues go to the editor; accepting none approves the round (the last
//      round too). The ruling replaces the review for the verdict, the blocking
//      issues and the convergence checks, and the report lists every ruling.
//   6. when the user is still needed, the session stops working on its own and
//      sums up what is left to decide (unless --no-handover); then send an
//      email (notify-mail.mjs settings, when present) that names the session,
//      so the user continues it from the paired phone or desktop. Nothing
//      waits for a terminal.
//
// Nothing is committed: review the diff and refine-report.md, then commit.
// refine-and-run.mjs commits an approved plan and goes on to implement it.
//
//   refine-plan specs/35-foo                    # up to 5 review rounds
//   refine-plan specs/35-foo --max-rounds 3
//   refine-plan specs/35-foo --also docs/BUSINESS-API.md   # the editor may change it too
//   refine-plan specs/35-foo --dry-run          # show scope, models and checks
//   refine-plan ../OPOC/specs/oauth-foo         # a plan in another repository
//   refine-plan specs/25-opoc-oauth-provider    # a cross-repository placeholder: its target
//
//   refine-plan --only 35,36 --max-rounds 3     # several plans, one after another
//   refine-plan --from 35 --to 37 --dry-run
//
// With --only/--from/--to the numbered specs of this repository's specs/ are
// refined one after another, each in its own session and record directory.
// run-milestones.mjs selects milestones the same way, and a spec that is
// already implemented (its STATUS exists) is skipped. The batch shares one
// --max-rounds and one --also list, and ends with a single summary email.
//
// The documents in scope are the plan.md and the --also files (paths in the
// plan's repository). Other files next to the plan, such as a contract
// snapshot, stay read-only unless named with --also.
//
// The plan's repository is found with git (it need not be the current one),
// opencode runs there with that repository's own .opencode (its /refine-plan
// command calls this command's steps, `refine-plan --start` and so on), and the
// records go to that repository's .plan-refine-logs/. Paths on the command line
// are relative to the current directory.
//
// In the opencode TUI the same command runs interactively: `/refine-plan specs/35-foo 3`.
//
// The command itself calls three steps of this script, so the records and the
// report are the same however it was started:
//   --start <milestone>   copy the documents in scope as the baseline into a new
//                         record directory .plan-refine-logs/<milestone>-<time>/
//   --check <record dir>  before each review: record the hashes and sizes of the
//                         documents it will see, and parse the `## 验收命令` block
//                         the way run-milestones.mjs does; refuse (exit 1) when
//                         the review of the round it checked last was not saved,
//                         and stop the loop (exit 3) when the review does not converge
//   --finish <record dir> check the run (scope since --start, rounds, verdicts,
//                         approval of the current documents) and write
//                         <milestone>/refine-report.md from the records
//
// Exit code: 0 approved, 4 approved but 需人工决定 items wait for the user,
// 3 finished with blocking issues left or a review that does not converge,
// 1 anything else. A batch exits with the worst of its specs.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DEFAULT_PLAN_SIZE, isMain, loadConfig, repoRootOf } from './config.mjs'
import {
  DEFAULT_TIMEOUT_MINUTES, decisionSlot, fallbackSettings, humanRules, modelLabel,
  recordSession, runId as newRunId, sessionEnvironment, sessionLines, sessionTitle, unattendedRules,
} from './fallback.mjs'
import { PROMPTS, prepareProvider } from './fallback-provider.mjs'
import { arbiterAgent, checkRoleEngines, formatRole, requireRoleModels, roleModelId, roleSettings, runRoleTurn } from './role-runner.mjs'
import { autopilotEnabled, readUserConfig } from './user-config.mjs'
import { DEFAULT_CONFIG_FILE, loadMailConfig, sendMail } from './notify-mail.mjs'
import { tradeoffLines, tradeoffReportSection, tradeoffsOf } from './tradeoffs.mjs'
import {
  MILESTONE_NUMBER, acceptanceCommands, crossRepoTarget, formatDuration, installInterruptHandler, listMilestones,
  milestoneTitle, parseNumberSpec, arbiterVerdict, readOnlyVerdictTurn, readProcessTable, selectMilestones, splitFrontmatter, stoppedNote, trackCancel, trackRoot,
} from './run-milestones.mjs'

// The current directory's repository: paths are shown relative to it.
const root = repoRootOf()
const LOGS = '.plan-refine-logs'
export const REPORT_FILE = 'refine-report.md'
// Never part of the documents in scope: the milestone runner's marker and the report.
const NOT_DOCUMENTS = new Set(['STATUS', REPORT_FILE])
// Where plan-editor may write (its edit permission says the same): documents
// in scope must lie in the first two, the records go to the last.
export const EDITABLE = ['specs', 'docs', LOGS]
const COMMAND = 'refine-plan'
const REVIEWER = 'plan-reviewer'
const ARBITER = 'plan-arbiter'
// Convergence: review rounds of one plan since its last approval (or --fresh)
// before the user takes over, and how many percent each document in scope may
// grow meanwhile (--max-growth, 0 = no limit). The growth limit is checked over
// that whole history, before a run, before the fallback and at every --check.
export const DEFAULT_MAX_TOTAL_ROUNDS = 10
export const DEFAULT_MAX_GROWTH = 25
// Review rounds of one run, the last one included: the first finds the real
// problems, the second checks the fixes, the third is the margin.
export const DEFAULT_MAX_ROUNDS = 3
// A document counts as grown only by at least this much too: a short one (an
// index, a note) may gain a few lines.
export const MIN_GROWTH_BYTES = 1024
// `--check` exits with this when it stopped the loop: the review does not converge.
export const CHECK_STOPPED_EXIT = 3
const STOP_FILE = 'stopped.json'

const USAGE = `用法：refine-plan <规格目录> [选项]
      refine-plan --only <编号>[,<编号>|范围] [选项]     （批量，见下）

  例：refine-plan specs/35-foo --max-rounds 3
      refine-plan ../OPOC/specs/01-foo      （其他仓库的 plan）
      refine-plan --only 35,36 --max-rounds 3
      refine-plan --from 35 --to 37 --dry-run

选项：
  --only <编号>[,<编号>|范围]   批量：只评审这些编号的规格，例如 35、35,36、35-37、35-37,40
  --from <编号> / --to <编号>   批量：评审本仓库 specs/ 里编号在这一段的规格（含两端）
  --max-rounds <n>              最多评审几轮（含最后一轮），默认 ${DEFAULT_MAX_ROUNDS}
  --max-total-rounds <n>        同一份 plan 自上次通过（或上次 --fresh）以来累计最多评审几轮，默认 ${DEFAULT_MAX_TOTAL_ROUNDS}；0 = 不限
  --max-growth <百分比>         范围内的每份文档自上次通过（或上次 --fresh）以来最多增长多少（还要至少多 1 KB 才算），默认 ${DEFAULT_MAX_GROWTH}；0 = 不限
  --fresh                       plan 已经重新设计或拆分：之前的评审记录不再计入「是否收敛」的判断
  --also <文件>[,<文件>]        另外允许修改的文档（相对 plan 所在仓库），可重复；默认只改 plan.md
  --agent-timeout-hours <n>     opencode 运行的超时，默认 6
  --stall-minutes <n>           看门狗：多少分钟没有进展算卡住，默认 10
  --stall-cpu-seconds <n>       看门狗：这段时间内 CPU 增长低于多少秒算没有进展，默认 10
  --config <文件>               用户配置（邮件、兜底和角色引擎），默认 ~/.opencode-workflows/config.env；旧名 --notify-config 仍可用
  --plan-editor <引擎[:模型]>   plan-editor 引擎：opencode（默认）或 agy（如 agy:gemini-4-neon-high）；平时写在 config.env 的 PLAN_EDITOR
  --plan-reviewer <引擎[:模型]> plan-reviewer 引擎：opencode（默认）或 agy（如 agy:gemini-4-neon-xhigh）；平时写在 config.env 的 PLAN_REVIEWER
  --plan-arbiter <引擎[:模型]>  评审仲裁：评审给出 CHANGES_REQUESTED 后逐条取舍，只把采纳的问题交给 plan-editor，一条不采纳即通过；
                                默认不启用，平时写在 config.env 的 PLAN_ARBITER；off 临时关闭
  --agy-model <模型>            agy 角色未写 :模型 时的默认模型（config.env 的 AGY_MODEL）
  --agy-effort <档位>           agy 角色的 --effort（low|medium|high|xhigh|max，config.env 的 AGY_EFFORT）
  --fallback-provider <名字>    这次用谁兜底：opencode、claude、kimi 或 agy（优先级见下）；旧名 --fixer 仍可用
  --fix-rounds <n>              评审需要处理时，最多几轮兜底会话（默认 1；0 = 不交给兜底会话，只发邮件）
  --fallback-timeout-minutes <n>  一轮兜底的时间上限，默认 ${DEFAULT_TIMEOUT_MINUTES}；旧名 --claude-timeout-minutes 仍可用
  --fallback-model <provider/model>  兜底会话的模型（优先级见下）
  --opencode-server <url>       兜底会话所在的 OpenCode 服务（默认：桌面端登记的后台服务）
  --no-handover                 需要你处理时，不让会话整理交接摘要，会话保持无人值守时的权限
  --accept-decisions            评审通过但有「需人工决定」的问题时也算通过，不停下来
  --autopilot                   默认关闭。评审不收敛或有「需人工决定」的问题时，让兜底会话把卡住的点定成取舍（写进 plan，并记入报告和邮件）；
                                命中 workflows.json 的 autopilot.stopFor、要改或推翻已定的决定、真正的安全风险时仍然交给你
                                （沿用已定决定、维持现有行为不算，会话自己定）
  --no-success-mail             全部通过时不发邮件（refine-and-run 用）
  --continue-command <命令>     邮件和兜底会话告诉你处理好后运行的命令（默认重跑本命令）
  --results-file <文件>         把每个规格的结果写成 JSON（refine-and-run 用）
  --dry-run                     只显示范围、模型和检查结果
  -h, --help                    显示本说明

需要你处理时（运行失败、达到轮次上限仍有阻塞问题、或有「需人工决定」的问题）：
先交给 OpenCode 兜底会话处理一轮——它只改范围内的文档，修好了就重新评审（新的 opencode 会话，
从第 1 轮开始）；真正要你决定的事它不替你决定，只整理出选项和推荐。还需要你时，会话停止自动修改、
整理出要你决定的问题，然后发邮件：写明会话标题、会话 ID、项目目录，在已配对的手机或电脑上打开
同一个会话继续，处理好后按「处理好后继续」的命令重跑（会重新评审）。不需要终端一直开着。
评审不收敛时（自上次通过以来累计评审达到 --max-total-rounds 轮、最近一次运行第 1 轮的阻塞问题不比上一次少、
或范围内的某份文档增长超过 --max-growth），不再交给兜底会话、也不再评审，直接交给你：重新设计或拆分反复出问题的部分，
可加 --fresh 重新评审。人工定稿并提交后也可通过 refine-and-run --only <编号> --skip-refine 开工。
运行当中也一样：从第 2 轮起，每轮评审前 --check 都按同一个 --max-growth 检查，并且上一轮的
阻塞问题延续（[延续 R<k>-<m>]）了再上一轮的阻塞问题时也停止评审，这次运行同样直接交给你。
plan.md 的大小（字节，同 wc -c）：超过提醒线（默认 ${DEFAULT_PLAN_SIZE.warnBytes}）时 --check 提示评审员点名最值得拆出或
删掉的部分，不阻塞；超过上限（默认 ${DEFAULT_PLAN_SIZE.maxBytes}）时，--dry-run 和 --start 报错，每轮 --check 都会停止评审，
先拆分或删减。两条线在 .opencode/workflows.json 的 planSize.warnBytes、planSize.maxBytes 里改，0 = 不限。
兜底：用谁 --fallback-provider > OPENCODE_WORKFLOWS_FALLBACK_PROVIDER > ~/.opencode-workflows/config.env 的 FALLBACK_PROVIDER >
默认 opencode（也可以是 claude、kimi）。opencode 的服务 --opencode-server（密码用 OPENCODE_PASSWORD）> OPENCODE_WORKFLOWS_SERVER >
config.env 的 OPENCODE_SERVER > 桌面端登记的后台服务；模型 --fallback-model > OPENCODE_WORKFLOWS_FALLBACK_MODEL > config.env 的 FALLBACK_MODEL >
默认 gogogo/claude-opus-5-5。plan-editor、plan-reviewer 的模型不受影响。
--autopilot：会话自己定的每一条取舍（卡住的点、定下的选择、理由）都必须以 tradeoffs 回传，并写进 refine-report.md 和邮件的「自动定的取舍」一节；
没有回传取舍就不算解决。.opencode/workflows.json 的 autopilot.stopFor 里的主题永远交给你。
退出码：0 通过，4 通过但有问题要你决定，3 达到上限仍有阻塞问题或评审不收敛，1 运行失败。

批量（--only/--from/--to）：按编号顺序逐个评审，每个规格一次独立的
opencode 会话和一个记录目录，全部共用一个 --max-rounds 和一份 --also；
已经实现过（有 STATUS）的规格跳过；结束时发一封邮件——评审多个规格时
是汇总邮件，只评审一个规格时和普通运行一样。批量只用于完整运行，
不能和 --start/--check/--finish 一起用。

/refine-plan 命令自己调用的分步模式：
  --start <里程碑目录>          保存评审前的原文，建立记录目录（可带 --also、--max-rounds、--max-growth）；
                                plan.md 超过 planSize.maxBytes 时报错，不建立记录目录
  --check <记录目录>            每轮评审前：记录文档版本和大小，并检查「## 验收命令」能否被里程碑脚本解析；
                                上一轮的评审没有保存时报错（退出码 1，什么也不记录）；评审不收敛时停止评审
                                （退出码 ${CHECK_STOPPED_EXIT}：某份文档增长超过 --max-growth，plan.md 超过 planSize.maxBytes，
                                或同一个阻塞问题连续两轮出现）
  --finish <记录目录>           根据记录目录里的各轮记录生成 refine-report.md`

export function parseArgs(argv) {
  const options = { spec: null, maxRounds: DEFAULT_MAX_ROUNDS, maxTotalRounds: DEFAULT_MAX_TOTAL_ROUNDS, maxGrowth: DEFAULT_MAX_GROWTH, fresh: false, also: [], dryRun: false, help: false, start: false, check: null, finish: null,
    only: null, from: null, to: null, agentTimeoutHours: 6, stallMinutes: 10, stallCpuSeconds: 10, notifyConfig: DEFAULT_CONFIG_FILE,
    fixRounds: 1, fallbackTimeoutMinutes: DEFAULT_TIMEOUT_MINUTES, fallbackProvider: null, fallbackModel: null, opencodeServer: null, deprecated: [],
    planEditor: null, planReviewer: null, planArbiter: null, agyModel: null, agyEffort: null,
    handover: true, acceptDecisions: false, autopilot: false, autopilotFlag: null, successMail: true, continueCommand: null, resultsFile: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      const next = argv[++index]
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} 需要一个值`)
      return next
    }
    if (arg === '--max-rounds') options.maxRounds = Number(value())
    else if (arg === '--max-total-rounds') options.maxTotalRounds = Number(value())
    else if (arg === '--max-growth') options.maxGrowth = Number(value())
    else if (arg === '--fresh') options.fresh = true
    else if (arg === '--also') options.also.push(...value().split(',').map(item => item.trim()).filter(Boolean))
    else if (arg === '--only') options.only = value()
    else if (arg === '--from') options.from = value()
    else if (arg === '--to') options.to = value()
    else if (arg === '--agent-timeout-hours') options.agentTimeoutHours = Number(value())
    else if (arg === '--stall-minutes') options.stallMinutes = Number(value())
    else if (arg === '--stall-cpu-seconds') options.stallCpuSeconds = Number(value())
    else if (arg === '--config' || arg === '--notify-config') options.notifyConfig = resolve(value())
    else if (arg === '--plan-editor') options.planEditor = value()
    else if (arg === '--plan-reviewer') options.planReviewer = value()
    else if (arg === '--plan-arbiter') options.planArbiter = value()
    else if (arg === '--agy-model') options.agyModel = value()
    else if (arg === '--agy-effort') options.agyEffort = value()
    else if (arg === '--fallback-provider') options.fallbackProvider = value()
    else if (arg === '--fixer') {
      options.fallbackProvider = value()
      options.deprecated.push('--fixer 已改名为 --fallback-provider（旧名仍然有效）')
    }
    else if (arg === '--fix-rounds') options.fixRounds = Number(value())
    else if (arg === '--fallback-timeout-minutes') options.fallbackTimeoutMinutes = Number(value())
    else if (arg === '--claude-timeout-minutes') {
      options.fallbackTimeoutMinutes = Number(value())
      options.deprecated.push('--claude-timeout-minutes 已改名为 --fallback-timeout-minutes（旧名仍然有效）')
    } else if (arg === '--fallback-model') options.fallbackModel = value()
    else if (arg === '--opencode-server') options.opencodeServer = value()
    else if (arg === '--no-handover') options.handover = false
    else if (arg === '--accept-decisions') options.acceptDecisions = true
    else if (arg === '--autopilot') { options.autopilot = true; options.autopilotFlag = true }
    else if (arg === '--no-autopilot') { options.autopilot = false; options.autopilotFlag = false }
    else if (arg === '--no-success-mail') options.successMail = false
    else if (arg === '--continue-command') options.continueCommand = value()
    else if (arg === '--results-file') options.resultsFile = resolve(value())
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--start') options.start = true
    else if (arg === '--check') options.check = value()
    else if (arg === '--finish') options.finish = value()
    else if (arg === '-h' || arg === '--help') options.help = true
    else if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`)
    else if (options.spec === null) options.spec = arg
    else throw new Error(`只能给一个里程碑目录（多出：${arg}）`)
  }
  if (options.help) return options
  if ([options.start, options.check !== null, options.finish !== null, options.dryRun].filter(Boolean).length > 1) {
    throw new Error('--start、--check、--finish、--dry-run 只能用一个')
  }
  const batch = options.only !== null || options.from !== null || options.to !== null
  if (batch && (options.start || options.check !== null || options.finish !== null)) {
    throw new Error('批量选择（--only/--from/--to）只能用于完整运行，不能和 --start/--check/--finish 一起用')
  }
  if (options.finish !== null || options.check !== null) {
    if (options.spec !== null) throw new Error('--check 和 --finish 只需要记录目录，不要再给里程碑目录')
    return options
  }
  if (batch && options.spec !== null) throw new Error('给了 --only/--from/--to 就不要再给里程碑目录')
  if (!batch && options.spec === null) throw new Error('缺少里程碑目录，例如 specs/35-foo')
  if (!Number.isInteger(options.maxRounds) || options.maxRounds < 1) throw new Error('--max-rounds 需要正整数')
  for (const key of ['from', 'to']) {
    if (options[key] !== null && !MILESTONE_NUMBER.test(options[key])) throw new Error(`--${key} 需要两位或以上的数字，例如 03`)
  }
  if (options.only !== null) parseNumberSpec(options.only)
  if (options.from !== null && options.to !== null && Number(options.from) > Number(options.to)) throw new Error('--from 不能大于 --to')
  if (!Number.isInteger(options.fixRounds) || options.fixRounds < 0) throw new Error('--fix-rounds 需要非负整数')
  if (!Number.isInteger(options.maxTotalRounds) || options.maxTotalRounds < 0) throw new Error('--max-total-rounds 需要非负整数')
  if (!Number.isFinite(options.maxGrowth) || options.maxGrowth < 0) throw new Error('--max-growth 需要非负数（百分比）')
  for (const key of ['agentTimeoutHours', 'stallMinutes', 'stallCpuSeconds', 'fallbackTimeoutMinutes']) {
    if (!Number.isFinite(options[key]) || options[key] <= 0) throw new Error(`--${key.replace(/[A-Z]/gu, letter => `-${letter.toLowerCase()}`)} 需要正数`)
  }
  return options
}

// Repository-relative path with forward slashes, or null when it leaves the repository.
export function repoPath(path, base = root) {
  const rel = relative(base, resolve(base, path))
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

// The documents the editor may change: plan.md and the --also files. Other
// files next to the plan (for example a contract snapshot) stay read-only.
export function documentsInScope(spec, also = []) {
  return [...new Set([`${spec}/plan.md`, ...also])]
}

function gitTop(dir) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`${dir} 不在 git 仓库里`)
  return realpathSync.native(result.stdout.trim())
}

// The repository and the spec directory in it for a directory given on the
// command line (relative to `cwd`). A cross-repository placeholder of
// run-milestones.mjs stands for its target spec.
export function locate(path, cwd = process.cwd()) {
  const dir = resolve(cwd, path)
  if (!existsSync(join(dir, 'plan.md'))) throw new Error(`找不到 ${path}/plan.md`)
  const real = realpathSync.native(dir)
  const repo = gitTop(real)
  const spec = repoPath(real, repo)
  if (!spec) throw new Error(`${path} 是仓库根目录，不是规格目录`)
  // The placeholder names its target relative to its own repository.
  const cross = crossRepoTarget(readFileSync(join(real, 'plan.md'), 'utf8'), repo)
  if (!cross) return { repo, spec, placeholder: null }
  if (!existsSync(join(cross.repo, cross.spec, 'plan.md'))) throw new Error(`占位 ${spec} 指向的规格不存在：${join(cross.repo, cross.spec, 'plan.md')}`)
  const target = gitTop(cross.repo)
  return { repo: target, spec: repoPath(realpathSync.native(join(cross.repo, cross.spec)), target), placeholder: spec }
}

// How to name a spec of `repo` from this repository: "specs/35-foo" here, "../OPOC/specs/x" elsewhere.
export function displaySpec(repo, spec) {
  return repo === realpathSync.native(root) ? spec : relative(realpathSync.native(root), join(repo, spec)).split(sep).join('/')
}

// The numbered specs this repository's specs/ holds for --only/--from/--to, in
// number order, selected the way run-milestones.mjs selects milestones. A spec
// that is already implemented (its STATUS exists) is skipped; one that has no
// plan.md is an error, so a mistyped --only is not silently ignored.
export function refinableSpecs(options, directory = join(root, 'specs')) {
  const specs = []
  const skipped = []
  // A repository without specs/ simply has nothing to select.
  if (!existsSync(directory)) return { specs, skipped }
  for (const item of selectMilestones(listMilestones(directory), options)) {
    if (!existsSync(join(directory, item.name, 'plan.md'))) throw new Error(`找不到 ${item.rel}/plan.md`)
    if (existsSync(join(directory, item.name, 'STATUS'))) skipped.push(item.rel)
    else specs.push(item)
  }
  return { specs, skipped }
}

// The verdict is the first non-empty line, as the reviewer is told to write it;
// Markdown emphasis around it is tolerated, anything else is no verdict.
export function parseVerdict(text) {
  const first = String(text ?? '').split(/\r?\n/u).map(line => line.trim()).find(Boolean) ?? ''
  const word = first.replace(/^[#>*_`\s]+|[*_`\s.:：]+$/gu, '')
  return word === 'APPROVED' || word === 'CHANGES_REQUESTED' ? word : null
}

// The text of one "## <heading>" section, up to the next "## " heading.
export function section(text, heading) {
  const lines = String(text ?? '').split(/\r?\n/u)
  const start = lines.findIndex(line => line.trim().replace(/^##\s+/u, '') === heading && /^##\s/u.test(line.trim()))
  if (start < 0) return ''
  const end = lines.findIndex((line, index) => index > start && /^##\s/u.test(line.trim()))
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim()
}

// Distinct issue IDs (R<round>-<n>) in the review's blocking section: those
// that start a `###` heading, as reviewers and arbiters are told to write them
// (an ID mentioned in the body, e.g. "不要做：别按 R1-2 …", is not one of them).
// A section without any `###` heading falls back to every ID it mentions.
export function blockingIssueIds(review, round) {
  const text = section(review, '阻塞问题')
  const headings = text.split('\n').map(line => line.trim()).filter(line => /^###\s/u.test(line))
  const ids = headings.length > 0
    ? headings.map(line => new RegExp(`^###\\s+[*_]*(R${round}-\\d+)`, 'u').exec(line)?.[1]).filter(Boolean)
    : text.match(new RegExp(`R${round}-\\d+`, 'gu')) ?? []
  return [...new Set(ids)]
}

// The earlier issues each blocking issue of this round continues, as the
// reviewer marks them right after the issue's number: `### R3-1 [延续 R2-1] …`.
//   Map { 'R3-1' => ['R2-1'] }
export function continuedIssues(review, round) {
  const chains = new Map()
  for (const line of section(review, '阻塞问题').split('\n')) {
    const heading = new RegExp(`^###\\s+[*_]*(R${round}-\\d+)(.*)$`, 'u').exec(line.trim())
    const marker = heading && /^[*_\s:：]*[[【]延续[\s:：]*([^\]】]*)[\]】]/u.exec(heading[2])
    const earlier = marker?.[1].match(/R\d+-\d+/gu) ?? []
    if (earlier.length > 0) chains.set(heading[1], [...new Set([...(chains.get(heading[1]) ?? []), ...earlier])])
  }
  return chains
}

export function fileHash(file) {
  return existsSync(file) && statSync(file).isFile() ? createHash('sha1').update(readFileSync(file)).digest('hex') : 'missing'
}

// `git status` of the whole working tree with a content hash per entry, so an
// edit to an already modified file is noticed too, plus the git-ignored files
// where plan-editor may write (git status does not list those).
export function worktreeSnapshot(cwd = root) {
  const status = spawnSync('git', ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'], { cwd, encoding: 'utf8' })
  if (status.status !== 0) throw new Error(`git status 失败：${status.stderr}`)
  const snapshot = new Map()
  for (const entry of status.stdout.split('\0').filter(Boolean)) {
    const path = entry.slice(3)
    snapshot.set(path, `${entry.slice(0, 2)} ${fileHash(join(cwd, path))}`)
  }
  const dirs = EDITABLE.filter(dir => dir !== LOGS && existsSync(join(cwd, dir)))
  if (dirs.length > 0) {
    const ignored = spawnSync('git', ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...dirs], { cwd, encoding: 'utf8' })
    if (ignored.status !== 0) throw new Error(`git ls-files 失败：${ignored.stderr}`)
    for (const path of ignored.stdout.split('\0').filter(Boolean)) snapshot.set(path, `!! ${fileHash(join(cwd, path))}`)
  }
  return snapshot
}

export function changedPaths(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path)).sort()
}

// The editor may change the documents in scope and nothing else.
export function outsideScope(paths, documents) {
  const allowed = new Set(documents)
  return paths.filter(path => !allowed.has(path))
}

export function acceptanceCheck(planText) {
  try {
    const commands = acceptanceCommands(planText)
    return { ok: true, text: `OK：解析出 ${commands.length} 条命令：\n${commands.map(command => `    ${command}`).join('\n')}` }
  } catch (error) {
    return { ok: false, text: `错误（阻塞）：${error.message}` }
  }
}

// A tilde fence longer than any tilde run in the content, so the diff of a
// Markdown document with its own ``` blocks stays inside it (some Markdown
// link checkers, e.g. OPOC-DSH's check-doc-links, close a fence on the same
// character only).
export function fenced(content, info = '') {
  const longest = Math.max(3, ...(String(content).match(/~+/gu) ?? []).map(tildes => tildes.length))
  const fence = '~'.repeat(longest + 1)
  return `${fence}${info}\n${String(content).trimEnd()}\n${fence}`
}

export function diffStat(diff) {
  const stats = new Map()
  let current = null
  for (const line of String(diff).split('\n')) {
    const header = /^diff --git a\/(\S+) b\/(\S+)$/u.exec(line)
    if (header) {
      current = header[2] === 'dev/null' ? header[1] : header[2]
      stats.set(current, { added: 0, removed: 0 })
    } else if (current && line.startsWith('+') && !line.startsWith('+++')) stats.get(current).added += 1
    else if (current && line.startsWith('-') && !line.startsWith('---')) stats.get(current).removed += 1
  }
  return stats
}

// An approved report records, in an HTML comment, what its review approved:
// { documents: { path: hash }, decisions: <需人工决定 items>, accepted: <run
// with --accept-decisions> }. refine-and-run reviews a plan again once the
// documents are no longer that version (even when the change was committed),
// and does not implement it while decisions wait and were not accepted.
const REVIEWED_MARK = 'refine-plan reviewed:'

export function reviewedRecord(reportText) {
  const json = new RegExp(`<!-- ${REVIEWED_MARK} (\\{.*\\}) -->`, 'u').exec(String(reportText ?? ''))?.[1]
  let record = null
  try { record = json ? JSON.parse(json) : null } catch { return null }
  const valid = record && typeof record.documents === 'object' && record.documents !== null
    && Number.isInteger(record.decisions) && typeof record.accepted === 'boolean'
  return valid ? record : null
}

// The size of each document in scope, as `--check`, `--finish` and the review
// history measure it (a missing document counts as 0).
export function documentBytes(documents, cwd = root) {
  return Object.fromEntries(documents.map(document => {
    const file = join(cwd, document)
    return [document, existsSync(file) && statSync(file).isFile() ? statSync(file).size : 0]
  }))
}

const growthPercent = (from, to) => Math.round((to / from - 1) * 100)

// Why plan.md (`bytes`: the sizes of the documents in scope) is too large to
// review, or null. Without `planSize` (an older run, a library caller) there is no limit.
export function planSizeProblem(spec, bytes = {}, planSize = null) {
  const size = bytes[`${spec}/plan.md`]
  if (!(planSize?.maxBytes > 0) || !(size > planSize.maxBytes)) return null
  return `\`${spec}/plan.md\` 有 ${size} 字节，超过上限 ${planSize.maxBytes} 字节（.opencode/workflows.json 的 planSize.maxBytes）：`
    + '先拆分这份 plan 或删减，不要再补充规则'
}

// The size shown in the preview and before a review. Old runs did not record limits.
export function planSizeText(spec, bytes = {}, planSize = DEFAULT_PLAN_SIZE) {
  const size = bytes[`${spec}/plan.md`] ?? 0
  const problem = planSizeProblem(spec, bytes, planSize)
  if (problem) return problem
  const limits = [planSize?.warnBytes > 0 ? `提醒线 ${planSize.warnBytes}` : null, planSize?.maxBytes > 0 ? `上限 ${planSize.maxBytes}` : null].filter(Boolean)
  const line = `plan.md 大小：${size} 字节（${limits.length ? limits.join('，') : '不限'}）`
  return planSize?.warnBytes > 0 && size > planSize.warnBytes
    ? `${line}。超过提醒线：评审员在「非阻塞建议」里点名最值得拆出或删掉的部分，这一条不影响结论` : line
}

// planSize of the repository's .opencode/workflows.json; the defaults when the file is broken.
function repoPlanSize(repo) {
  try { return loadConfig(repo).planSize } catch { return DEFAULT_PLAN_SIZE }
}

// The report's 文档规模 row: per document whose size changed, its size before
// the run, at each round's --check and now, e.g.
// "`specs/x/plan.md`：评审前 38556 → 第 1 轮 38556 → 第 2 轮 51370 → 现在 51370 字节（+33%）".
export function sizeTrend({ baseline, rounds = [], current }) {
  const lines = Object.keys(current).flatMap(document => {
    const steps = [baseline[document] ?? 0, ...rounds.map(item => item.bytes[document] ?? 0), current[document]]
    if (steps.every(size => size === steps[0])) return []
    const from = baseline[document] ?? 0
    const growth = from > 0 ? `（${current[document] >= from ? '+' : ''}${growthPercent(from, current[document])}%）` : ''
    return [`\`${document}\`：${[`评审前 ${from}`, ...rounds.map(item => `第 ${item.round} 轮 ${item.bytes[document] ?? 0}`), `现在 ${current[document]}`].join(' → ')} 字节${growth}`]
  })
  return lines.length > 0 ? lines.join('<br>') : `未变（${Object.values(current).reduce((sum, size) => sum + size, 0)} 字节）`
}

export function renderReport({ title, date, reviewerModels, arbiterModels = [], editorModel, runDir, outcome, rounds, body, unresolved, diff, durationMs,
  problems = [], decisions = [], reviewed = null, sizes = null }) {
  const stats = diffStat(diff)
  const lines = [
    `# ${title}：plan 自动评审与修改记录`,
    '',
    `> 由 \`refine-plan\` 生成于 ${date}。这是修改记录，**不是需求**：实现以同目录的 plan.md 为准。`,
    `> 评审：${reviewerModels.map(model => `\`${model}\``).join('、') || '尚未调用'}；${arbiterModels.length > 0 ? `仲裁：${arbiterModels.map(model => `\`${model}\``).join('、')}；` : ''}修改：\`${editorModel}\`。各轮原文在本地 \`${runDir}\`（不提交）。`,
    '',
    ...(reviewed ? [`<!-- ${REVIEWED_MARK} ${JSON.stringify(reviewed)} -->`, ''] : []),
    '| 项目 | 结果 |',
    '|---|---|',
    `| 结论 | ${outcome} |`,
    `| 评审轮次 | ${rounds.length} |`,
    `| 改动的文档 | ${stats.size === 0 ? '无' : [...stats].map(([path, stat]) => `\`${path}\`（+${stat.added} / -${stat.removed}）`).join('<br>')} |`,
    ...(sizes ? [`| 文档规模 | ${sizeTrend(sizes)} |`] : []),
    `| 耗时 | ${formatDuration(durationMs)} |`,
    '',
    '## 各轮评审',
    '',
    '| 轮次 | 评审模型 | 结论 | 阻塞问题 | 修改方回应 |',
    '|---|---|---|---|---|',
    ...rounds.map(round => `| ${round.round} | \`${round.model}\` | ${round.arbiterText ? `${round.reviewVerdict} → 仲裁 ${round.verdict}` : round.verdict} | ${round.issues.length === 0 ? '—' : round.issues.join('、')} | ${round.responseFile ? '已回应' : '—'} |`),
    '',
  ]
  const rulings = rounds.filter(round => round.arbiterText)
  if (rulings.length > 0) {
    lines.push(
      '## 评审仲裁（各轮裁决）',
      '',
      '评审给出 CHANGES_REQUESTED 后，仲裁者逐条取舍：只有「采纳」的问题交给了修改方，上表「阻塞问题」一栏也只算采纳的。请抽查被「驳回」「降级」的意见。',
      '',
      ...rulings.flatMap(round => [`### 第 ${round.round} 轮（仲裁结论 ${round.verdict}，原文 \`${round.arbiterFile}\`）`, '', section(round.arbiterText, '裁决') || '（仲裁没有写出「## 裁决」一节，请看原文。）', '']),
    )
  }
  if (problems.length > 0) {
    lines.push('## 运行检查发现的问题', '', '下面这些说明这次的评审结果不可靠，需要先处理：', '', ...problems.map(problem => `- ${problem}`), '')
  }
  if (body) lines.push(body.trim(), '')
  if (decisions.length > 0) {
    lines.push('## 需人工决定的问题（各轮原文汇总）', '', ...decisions.flatMap(item => [`### ${item.source}`, '', item.text.trim(), '']))
  }
  if (unresolved) lines.push('## 仍未解决的阻塞问题（最后一轮评审）', '', unresolved.trim(), '')
  if (diff.trim()) {
    lines.push('## 完整 diff', '', '<details>', '<summary>展开（相对评审前的原文）</summary>', '', fenced(diff, 'diff'), '', '</details>', '')
  }
  return lines.join('\n')
}

// The diff from the baseline copies to the current documents, with the
// baseline prefix removed so both sides show the repository path.
export function baselineDiff({ runDir, documents, cwd = root }) {
  const runRel = repoPath(runDir, cwd)
  const empty = join(runDir, 'empty')
  writeFileSync(empty, '')
  const parts = []
  for (const document of documents) {
    const before = join(runDir, 'baseline', document)
    const after = join(cwd, document)
    const left = existsSync(before) ? `${runRel}/baseline/${document}` : repoPath(empty, cwd)
    const right = existsSync(after) ? document : repoPath(empty, cwd)
    const result = spawnSync('git', ['diff', '--no-index', '--no-color', '--', left, right], { cwd, encoding: 'utf8' })
    if (result.status === 0) continue
    if (result.status !== 1) throw new Error(`git diff 失败：${result.stderr}`)
    parts.push(result.stdout
      .replaceAll(`${runRel}/baseline/`, '')
      .replaceAll(repoPath(empty, cwd), existsSync(before) ? document : 'dev/null'))
  }
  return parts.join('')
}

// Starts a run (`--start`): copies the documents in scope as the baseline,
// keeps a snapshot of the working tree for the final check, and records in
// meta.json what the report needs.
export function startRun({ spec, documents, title, models, maxRounds, maxGrowth = DEFAULT_MAX_GROWTH, planSize = null, cwd = root, now = new Date() }) {
  const runDir = join(cwd, LOGS, `${basename(spec)}-${now.toISOString().replace(/[:.]/gu, '-')}`)
  for (const document of documents) {
    mkdirSync(dirname(join(runDir, 'baseline', document)), { recursive: true })
    copyFileSync(join(cwd, document), join(runDir, 'baseline', document))
  }
  const meta = { spec, documents, title, models, maxRounds, maxGrowth, ...(planSize ? { planSize } : {}), startedAt: now.toISOString() }
  writeFileSync(join(runDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
  writeFileSync(join(runDir, 'worktree.json'), `${JSON.stringify(Object.fromEntries(worktreeSnapshot(cwd)), null, 2)}\n`)
  return runDir
}

export function readMeta(runDir) {
  const file = join(runDir, 'meta.json')
  if (!existsSync(file)) throw new Error(`${file} 不存在：这不是 --start 建立的记录目录`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

// The record directories `--start` made since `since`, newest first. Existing
// directory names can be excluded to keep rapid retries in the same second
// separate. A directory whose meta.json cannot be read is not one of them.
export function runDirsSince(spec, since, cwd = root, excluded = new Set()) {
  const dir = join(cwd, LOGS)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(name => !excluded.has(name) && name.startsWith(`${basename(spec)}-`) && existsSync(join(dir, name, 'meta.json')))
    .flatMap(name => { try { return [{ dir: join(dir, name), meta: readMeta(join(dir, name)) }] } catch { return [] } })
    .filter(item => item.meta.spec === spec && new Date(item.meta.startedAt) >= since)
    .sort((left, right) => right.meta.startedAt.localeCompare(left.meta.startedAt))
    .map(item => item.dir)
}

export function documentHashes(documents, cwd = root) {
  return Object.fromEntries(documents.map(document => [document, fileHash(join(cwd, document))]))
}

// `--check <run>`, run right before each review: records the hashes and sizes
// of the documents the coming review will see, so an approval is bound to
// them. It records nothing and throws when the round it checked last has no
// saved review. It stops the loop when the plan exceeds its size limit or the
// review does not converge (stopReasons): stopped.json then holds the reasons and the
// documents as they were, every later --check returns it again, and --finish
// reports the run as one that needs the user.
//   { round, check (null when stopped), size (planSizeText), stopped: null | { round, reasons, documents, bytes, stoppedAt } }
export function checkRound(runDir, cwd = root) {
  const meta = readMeta(runDir)
  const stopFile = join(runDir, STOP_FILE)
  if (existsSync(stopFile)) {
    const stopped = JSON.parse(readFileSync(stopFile, 'utf8'))
    return { round: stopped.round, check: null, stopped }
  }
  const rounds = readRounds(runDir, cwd)
  const round = rounds.length + 1
  const documentsFile = join(runDir, `round-${round}-documents.json`)
  if (existsSync(documentsFile)) {
    throw new Error(`第 ${round} 轮已经执行过 --check，但这一轮的评审没有保存（${repoPath(runDir, cwd)}/round-${round}-review.md 不存在）。`
      + '先用 write 工具把评审员的完整回复原样保存到这个文件，再执行 --check 开始下一轮。这次什么也没有记录。')
  }
  const bytes = documentBytes(meta.documents, cwd)
  const record = { documents: documentHashes(meta.documents, cwd), bytes }
  // The growth limit counts from the oldest run since the last approval (or
  // --fresh), as between runs; this run's own baseline covers the rest.
  const history = [...reviewHistory(meta.spec, cwd), { bytes: documentBytes(meta.documents, join(runDir, 'baseline')) }]
  const reasons = stopReasons({ round, rounds, history, bytes, maxGrowth: meta.maxGrowth ?? DEFAULT_MAX_GROWTH, spec: meta.spec, planSize: meta.planSize ?? null })
  if (reasons.length > 0) {
    const stopped = { round, reasons, ...record, stoppedAt: new Date().toISOString() }
    writeFileSync(stopFile, `${JSON.stringify(stopped, null, 2)}\n`)
    return { round, check: null, stopped }
  }
  writeFileSync(documentsFile, `${JSON.stringify(record, null, 2)}\n`)
  return {
    round, check: acceptanceCheck(readFileSync(join(cwd, meta.spec, 'plan.md'), 'utf8')), stopped: null,
    size: planSizeText(meta.spec, bytes, meta.planSize ?? null),
  }
}

// The blocking issues of the last review that continue a blocking issue of the
// review right before it: the same problem blocked two rounds in a row.
//   [{ issue: 'R3-1', continues: ['R2-1'] }]
export function repeatedBlocking(rounds) {
  const [previous, last] = rounds.slice(-2)
  if (!previous || !last || last.round !== previous.round + 1) return []
  const blocking = new Set(previous.issues)
  return [...continuedIssues(last.text, last.round)]
    .map(([issue, earlier]) => ({ issue, continues: earlier.filter(id => blocking.has(id)) }))
    .filter(chain => chain.continues.length > 0)
}

// The absolute size limit applies before every review. Growth and repeated
// blocking issues are checked from round 2, when there has been a review.
export function stopReasons({ round, rounds, history, bytes, maxGrowth = DEFAULT_MAX_GROWTH, spec = null, planSize = null }) {
  const reasons = []
  const tooLarge = spec ? planSizeProblem(spec, bytes, planSize) : null
  if (tooLarge) reasons.push(tooLarge)
  if (round < 2) return reasons
  const grown = growthProblem(history, bytes, maxGrowth)
  if (grown) reasons.push(`${grown}：plan 越改越长，应当简化或拆分，而不是继续补充`)
  const repeated = repeatedBlocking(rounds)
  if (repeated.length > 0) {
    const last = rounds.at(-1).round
    reasons.push(`同一个阻塞问题连续两轮出现：${repeated.map(chain => `第 ${last} 轮的 ${chain.issue} 延续第 ${last - 1} 轮的 ${chain.continues.join('、')}`).join('；')}。`
      + '应当围绕一条简单规则重写这一部分，或者交给用户决定，不要再打补丁')
  }
  return reasons
}

export const checkStopText = (stopped, runDir) => [
  `■ 评审不收敛，在第 ${stopped.round} 轮评审前停止：`,
  ...stopped.reasons.map(reason => `  - ${reason}`),
  `不要再修改范围内的文档，也不要再调用评审员：直接执行第 3 步（Finish），按该步骤运行 refine-plan --finish ${runDir}，把这份 plan 交给用户决定。`,
].join('\n')

// The rounds, read back from round-<n>-review.md, round-<n>-response.md,
// round-<n>-documents.json (from --check) and, in older runs, round-<n>-reviewer for model attribution.
// meta.json only names the models here, so the review history can read the
// rounds of a run that lost it; an unreadable documents.json counts as no --check.
export function readRounds(runDir, cwd = root) {
  let models = {}
  try { models = readMeta(runDir).models ?? {} } catch { /* the reviewers are named by their agent then */ }
  const runRel = repoPath(runDir, cwd)
  return readdirSync(runDir)
    .map(name => /^round-(\d+)-review\.md$/u.exec(name)?.[1]).filter(Boolean).map(Number).sort((left, right) => left - right)
    .map(round => {
      const reviewText = readFileSync(join(runDir, `round-${round}-review.md`), 'utf8').trim()
      // The arbiter's ruling, when it gave a usable one, replaces the review for
      // the verdict, the blocking issues and the convergence checks.
      const arbiterPath = join(runDir, `round-${round}-arbiter.md`)
      const ruling = existsSync(arbiterPath) ? readFileSync(arbiterPath, 'utf8').trim() : ''
      const arbiterText = arbiterVerdict(ruling, { round }) ? ruling : ''
      const text = arbiterText || reviewText
      const response = join(runDir, `round-${round}-response.md`)
      const reviewerFile = join(runDir, `round-${round}-reviewer`)
      const documentsFile = join(runDir, `round-${round}-documents.json`)
      const reviewer = existsSync(reviewerFile) ? readFileSync(reviewerFile, 'utf8').trim() : REVIEWER
      // { documents: { path: hash }, bytes: { path: size } }; older runs kept only the hashes.
      let checked = null
      try { checked = existsSync(documentsFile) ? JSON.parse(readFileSync(documentsFile, 'utf8')) : null } catch { /* no usable --check */ }
      const current = checked && typeof checked.documents === 'object' && checked.documents !== null
      return {
        round, text, reviewText, arbiterText, reviewer, model: models[reviewer] ?? reviewer,
        reviewVerdict: parseVerdict(reviewText) ?? '无结论',
        arbiterModel: arbiterText ? models[ARBITER] ?? ARBITER : null,
        arbiterFile: arbiterText ? `${runRel}/round-${round}-arbiter.md` : null,
        verdict: parseVerdict(text) ?? '无结论', issues: blockingIssueIds(text, round),
        reviewFile: `${runRel}/round-${round}-review.md`,
        responseFile: existsSync(response) ? `${runRel}/round-${round}-response.md` : null,
        responseText: existsSync(response) ? readFileSync(response, 'utf8') : '',
        documents: current ? checked.documents : checked,
        bytes: current && typeof checked.bytes === 'object' && checked.bytes !== null ? checked.bytes : null,
      }
    })
}

export function outcomeOf(rounds, maxRounds) {
  const last = rounds.at(-1)
  if (!last) return '没有完成任何一轮评审'
  if (last.verdict === 'APPROVED') return `第 ${last.round} 轮评审通过`
  if (last.responseFile) return `第 ${last.round} 轮评审后改了文档，但没有再评审：这些修改未经复核`
  const left = `仍有 ${last.issues.length || '若干'} 个阻塞问题未解决`
  return last.round >= maxRounds ? `达到 ${maxRounds} 轮上限，${left}` : `停在第 ${last.round} 轮，${left}`
}

// ---- convergence ---------------------------------------------------------------

const resetFile = (spec, cwd) => join(cwd, LOGS, `${basename(spec)}.history-reset`)

// `--fresh`: the plan was redesigned, so earlier runs no longer say anything
// about whether its review converges.
export function markFresh(spec, cwd = root, now = new Date()) {
  mkdirSync(join(cwd, LOGS), { recursive: true })
  writeFileSync(resetFile(spec, cwd), `${now.toISOString()}\n`)
}

// The runs of a spec that count for convergence, oldest first: those after the
// last --fresh and after the last run whose review approved the plan.
//   { dir, startedAt, rounds, firstRoundIssues (null without a review), approved,
//     planBytes, bytes: { document: size } (of the baseline) }
// Every record directory of the spec counts, however incomplete (historyRun).
export function reviewHistory(spec, cwd = root) {
  let since = new Date(0)
  const file = resetFile(spec, cwd)
  if (existsSync(file)) {
    const at = new Date(readFileSync(file, 'utf8').trim())
    if (!Number.isNaN(at.getTime())) since = at
  }
  const logs = join(cwd, LOGS)
  if (!existsSync(logs)) return []
  const runs = readdirSync(logs, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => historyRun(join(logs, entry.name), spec, cwd))
    .filter(run => run && new Date(run.startedAt) >= since)
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
  return runs.slice(runs.findLastIndex(run => run.approved) + 1)
}

// One record directory of `spec` as the history counts it, or null. A run that
// was killed, lost its meta.json or has unreadable records still counts with
// its baseline and every round it got to, reviewed or only checked.
function historyRun(dir, spec, cwd) {
  if (!basename(dir).startsWith(`${basename(spec)}-`)) return null
  let meta = null
  try { meta = readMeta(dir) } catch { /* the directory name and the baseline say the rest */ }
  if (meta ? meta.spec !== spec : !existsSync(join(dir, 'baseline', spec, 'plan.md'))) return null
  const stamp = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/u.exec(basename(dir))
  const startedAt = meta?.startedAt ?? (stamp ? `${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}.${stamp[5]}Z` : '')
  if (Number.isNaN(new Date(startedAt).getTime())) return null
  let rounds = []
  try { rounds = readRounds(dir, cwd) } catch { /* counted from the file names below */ }
  const started = readdirSync(dir).map(name => /^round-(\d+)-(?:review\.md|documents\.json)$/u.exec(name)?.[1]).filter(Boolean).map(Number)
  const bytes = documentBytes(Array.isArray(meta?.documents) ? meta.documents : [`${spec}/plan.md`], join(dir, 'baseline'))
  return {
    dir: repoPath(dir, cwd), startedAt, rounds: Math.max(0, ...started),
    firstRoundIssues: rounds[0]?.round === 1 ? (rounds[0].verdict === 'APPROVED' ? 0 : rounds[0].issues.length) : null,
    approved: rounds.at(-1)?.verdict === 'APPROVED',
    planBytes: bytes[`${spec}/plan.md`] || null, bytes,
  }
}

const kilobytes = bytes => `${Math.round(bytes / 1024)} KB`
const sizeText = bytes => (bytes >= 10_240 ? kilobytes(bytes) : `${bytes} 字节`)

// The documents in scope (`bytes`: their sizes now) that grew by more than
// `maxGrowth` percent (and MIN_GROWTH_BYTES), each against the oldest baseline
// of the history that has it, as one sentence; null when none did or without
// a limit (0). The same check runs between runs (convergenceProblem) and
// before every round (--check).
export function growthProblem(history, bytes = {}, maxGrowth = DEFAULT_MAX_GROWTH) {
  if (!(maxGrowth > 0)) return null
  const grown = Object.entries(bytes).flatMap(([document, size]) => {
    const start = history.find(run => run.bytes?.[document] > 0)?.bytes[document]
    return start && size - start >= MIN_GROWTH_BYTES && size > start * (1 + maxGrowth / 100)
      ? [`\`${document}\` 从 ${sizeText(start)} 增长到 ${sizeText(size)}（+${growthPercent(start, size)}%）`] : []
  })
  return grown.length > 0 ? `${grown.join('、')}，超过 --max-growth ${maxGrowth}%（自上次通过或 --fresh 以来）` : null
}

// Why the review of this plan does not converge, or null. `bytes` are the
// current sizes of the documents in scope. A plan.md over planSize.maxBytes is
// not reviewed at all, whatever its history.
export function convergenceProblem(history, { maxTotalRounds = DEFAULT_MAX_TOTAL_ROUNDS, maxGrowth = DEFAULT_MAX_GROWTH, bytes = {}, spec = null, planSize = null } = {}) {
  const tooLarge = spec ? planSizeProblem(spec, bytes, planSize) : null
  if (tooLarge) return tooLarge
  if (history.length === 0) return null
  const total = history.reduce((sum, run) => sum + run.rounds, 0)
  if (maxTotalRounds > 0 && total >= maxTotalRounds) {
    return `这份 plan 自上次通过以来已经评审了 ${total} 轮（${history.length} 次运行）仍未通过，达到累计上限 ${maxTotalRounds} 轮`
  }
  const firsts = history.filter(run => run.firstRoundIssues !== null)
  if (firsts.length >= 2) {
    const [previous, last] = firsts.slice(-2)
    if (last.firstRoundIssues > 0 && last.firstRoundIssues >= previous.firstRoundIssues) {
      return `连续两次运行的第 1 轮评审，阻塞问题没有减少（${previous.firstRoundIssues} → ${last.firstRoundIssues}）`
    }
  }
  return growthProblem(history, bytes, maxGrowth)
}

export const convergenceStop = problem =>
  `评审不收敛：${problem}。没有交给兜底会话，也不再评审：继续打补丁只会让 plan 更复杂。请重新设计或简化反复出问题的部分（或者拆分这份 plan），需要复审时加 --fresh 重新评审。人工确认并提交定稿后，也可以运行 refine-and-run --only <编号> --skip-refine 进入开发。`

// The history as the fallback session reads it.
export function historyLines(history = []) {
  if (history.length === 0) return []
  return [
    '## Earlier runs of this plan',
    '',
    'Since its last approval (oldest first); compare their reviews with this run\'s:',
    '',
    ...history.map(run => `- \`${run.dir}\`: ${run.rounds} round(s), first round ${run.firstRoundIssues ?? '—'} blocking issue(s), plan ${run.planBytes ? kilobytes(run.planBytes) : '?'} at the start`),
    '',
  ]
}

// Every 需人工决定 item of the run: the reviewers' sections and the editor's
// escalations, whatever the verdict and whether or not a document changed.
export function collectDecisions(rounds) {
  const items = []
  for (const round of rounds) {
    const reviewed = section(round.reviewText ?? round.text, '需人工决定')
    if (reviewed) items.push({ source: `第 ${round.round} 轮评审`, text: reviewed })
    const ruled = round.arbiterText ? section(round.arbiterText, '需人工决定') : ''
    if (ruled) items.push({ source: `第 ${round.round} 轮仲裁`, text: ruled })
    const escalated = round.responseText.split(/^(?=###\s)/mu).filter(block => /^###\s/u.test(block) && /结论[：:]\s*需人工决定/u.test(block))
    if (escalated.length > 0) items.push({ source: `第 ${round.round} 轮修改方`, text: escalated.join('\n').trim() })
  }
  return items
}

// Changes since --start outside the documents in scope, the report and the records.
export function strayChanges(before, after, documents, spec) {
  const changed = changedPaths(before, after).filter(path => !path.startsWith(`${LOGS}/`))
  return outsideScope(changed, [...documents, `${spec}/${REPORT_FILE}`])
}

// The stop `--check` recorded in this run (see checkRound), or null.
export function readStop(runDir) {
  const file = join(runDir, STOP_FILE)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

// The final check shared by `--finish` and the unattended run: what the
// records and the working tree must show for the result to be trusted.
export function auditRun(runDir, { cwd = root, rounds = readRounds(runDir, cwd), now = worktreeSnapshot(cwd) } = {}) {
  const meta = readMeta(runDir)
  const stopped = readStop(runDir)
  const problems = []
  const startFile = join(runDir, 'worktree.json')
  if (existsSync(startFile)) {
    const stray = strayChanges(new Map(Object.entries(JSON.parse(readFileSync(startFile, 'utf8')))), now, meta.documents, meta.spec)
    if (stray.length > 0) problems.push(`改动了范围以外的文件：${stray.join('、')}`)
  } else {
    problems.push('记录目录里没有工作区基准（worktree.json），无法检查改动范围')
  }
  if (rounds.length === 0 && stopped?.round !== 1) problems.push('一轮评审记录也没有')
  if (rounds.length > meta.maxRounds) problems.push(`评审了 ${rounds.length} 轮，超过上限 ${meta.maxRounds}`)
  rounds.forEach((round, index) => {
    if (round.round !== index + 1) problems.push(`评审记录不连续：缺少第 ${index + 1} 轮`)
    if (round.verdict === '无结论') problems.push(`第 ${round.round} 轮评审记录的第一行不是 APPROVED 或 CHANGES_REQUESTED`)
    if (!round.documents) problems.push(`第 ${round.round} 轮评审前没有执行 --check，不知道评审的是哪个版本`)
  })
  const last = rounds.at(-1)
  if (stopped) {
    // The edits after the last review are expected here: --check stopped
    // before they were reviewed. Nothing may change after the stop.
    const current = documentHashes(meta.documents, cwd)
    const edited = meta.documents.filter(document => current[document] !== stopped.documents?.[document])
    if (edited.length > 0) problems.push(`--check 在第 ${stopped.round} 轮评审前停止之后又改了文档：${edited.join('、')}`)
    if (rounds.length >= stopped.round) problems.push(`--check 在第 ${stopped.round} 轮评审前停止之后又评审了`)
  } else if (last?.documents) {
    const current = documentHashes(meta.documents, cwd)
    const edited = meta.documents.filter(document => current[document] !== last.documents[document])
    if (edited.length > 0) problems.push(`第 ${last.round} 轮评审之后又改了文档，当前内容没有经过评审：${edited.join('、')}`)
  }
  const plan = join(cwd, meta.spec, 'plan.md')
  const check = acceptanceCheck(existsSync(plan) ? readFileSync(plan, 'utf8') : '')
  if (!check.ok) problems.push(`当前 plan.md 的验收命令无法使用：${check.text.replace(/^错误（阻塞）：/u, '')}`)
  return [...new Set(problems)]
}

// The record directory of a newer run whose report is already in place, or
// null. A run that stalls for hours can finish after a later run of the same
// spec was approved and committed; its stale report must not replace that one.
export function newerReportRun(runDir, meta, cwd = root) {
  const reportFile = join(cwd, meta.spec, REPORT_FILE)
  if (!existsSync(reportFile)) return null
  const recorded = /各轮原文在本地 `([^`]+)`/u.exec(readFileSync(reportFile, 'utf8'))?.[1]
  if (!recorded) return null
  const otherDir = resolve(cwd, recorded)
  if (otherDir === resolve(runDir) || !existsSync(join(otherDir, 'meta.json'))) return null
  return new Date(readMeta(otherDir).startedAt) > new Date(meta.startedAt) ? recorded : null
}

// Writes <spec>/refine-report.md from the records (`--finish`): the final check,
// the rounds, the body the editor wrote to report-body.md, every 需人工决定
// item, the unresolved issues and the full diff. `approved` needs both the
// reviewer's APPROVED and a clean final check. A run --check stopped is never
// approved: `stalled` says why it does not converge.
export function finishRun(runDir, { cwd = root, now = new Date(), extraProblems = [], acceptDecisions = false } = {}) {
  const meta = readMeta(runDir)
  const rounds = readRounds(runDir, cwd)
  const stopped = readStop(runDir)
  if (rounds.length === 0 && stopped?.round !== 1) throw new Error(`${repoPath(runDir, cwd)} 里还没有任何一轮评审记录（round-1-review.md）`)
  const problems = [...new Set([...extraProblems, ...auditRun(runDir, { cwd, rounds })])]
  const newer = newerReportRun(runDir, meta, cwd)
  if (newer) problems.push(`refine-report.md 已由更晚开始的运行（${newer}）生成，这次的记录已过期，没有覆盖报告`)
  const last = rounds.at(-1)
  const verdict = last?.verdict ?? null
  const stalled = stopped ? stopped.reasons.join('；') : null
  const reviewed = stopped
    ? `评审不收敛，在第 ${stopped.round} 轮评审前停止${last?.responseFile ? `（第 ${last.round} 轮评审后的修改未经复核）` : ''}：${stalled}`
    : outcomeOf(rounds, meta.maxRounds)
  const approved = !stopped && verdict === 'APPROVED' && problems.length === 0
  const outcome = problems.length > 0 ? `运行检查未通过（评审记录：${reviewed}）` : reviewed
  const diff = baselineDiff({ runDir, documents: meta.documents, cwd })
  writeFileSync(join(runDir, 'changes.diff'), diff)
  const bodyFile = join(runDir, 'report-body.md')
  let body = existsSync(bodyFile) ? readFileSync(bodyFile, 'utf8').trim() : ''
  if (!body && last) {
    body = rounds.some(round => round.responseFile)
      ? '## 概要\n\n（修改方没有写出改动说明，请直接看下面的各轮记录和完整 diff。）'
      : '## 概要\n\n第一轮评审即通过，文档没有改动。'
  }
  const suggestions = verdict === 'APPROVED'
    ? [section(last.reviewText ?? last.text, '非阻塞建议'), last.arbiterText ? section(last.arbiterText, '非阻塞建议') : ''].filter(Boolean).join('\n\n')
    : ''
  if (suggestions) body += `\n\n## 最后一轮的非阻塞建议（未处理）\n\n${suggestions}`
  const decisions = collectDecisions(rounds)
  const sizes = {
    baseline: documentBytes(meta.documents, join(runDir, 'baseline')),
    rounds: rounds.filter(round => round.bytes).map(round => ({ round: round.round, bytes: round.bytes })),
    current: documentBytes(meta.documents, cwd),
  }
  const report = renderReport({
    title: meta.title, date: now.toLocaleString('zh-CN', { hour12: false }), reviewerModels: [...new Set(rounds.map(round => round.model))],
    arbiterModels: [...new Set(rounds.map(round => round.arbiterModel).filter(Boolean))],
    editorModel: meta.models?.['plan-editor'] ?? 'plan-editor', runDir: repoPath(runDir, cwd), outcome, rounds, body, problems, decisions,
    unresolved: verdict !== 'CHANGES_REQUESTED' ? null : last.text.replace(/^.*\r?\n/u, ''),
    diff, durationMs: now - new Date(meta.startedAt), sizes,
    // The audit has checked that nothing changed after the approving review.
    reviewed: approved ? { documents: documentHashes(meta.documents, cwd), decisions: decisionCount(decisions), accepted: acceptDecisions } : null,
  })
  const reportFile = `${meta.spec}/${REPORT_FILE}`
  if (!newer) writeFileSync(join(cwd, reportFile), report)
  return { approved, verdict, outcome, problems, decisions, reportFile, rounds, stalled, sizes }
}

// Appended to the expanded command. `opencode run` ends with the response, so
// nothing may be left in the background and the whole loop must finish first.
export function unattendedNote() {
  return [
    '',
    '## Running unattended',
    '',
    'You are running in a one-shot `opencode run` session started by `refine-plan`, with nobody watching. When your response ends, the whole run ends: nothing will wake you up again, and any background command is killed.',
    '',
    '- Do not start commands with `background: true`.',
    '- End your response only after `--finish` has run, or when you are stopping for good.',
    `- When \`--check\` exits with code ${CHECK_STOPPED_EXIT} (评审不收敛), the loop is over: do not edit the documents and do not invoke the reviewer again; go straight to Finish, as it says.`,
    '- Afterwards the runner repeats the final check of `--finish` (only the documents in scope changed, every round has a `--check` and a saved review with a verdict, the round limit held, nothing changed after the last review) and regenerates the report from the records. Breaking a rule is reported as a failed run.',
    '- When you invoke the reviewer, tell it it is running unattended too.',
    '',
  ].join('\n')
}

// Distinct 需人工决定 issues (R<round>-<n>), else the number of items.
export const decisionCount = items => new Set(items.flatMap(item => item.text.match(/R\d+-\d+/gu) ?? [])).size || items.length

// 'decisions': approved, but 需人工决定 items wait for the user.
export const ICONS = { approved: '✅', decisions: '❓', unresolved: '⚠️', failed: '❌' }

export function mailFor({ title, spec, result, outcome, problems = [], reportFile = null, runDir = null, logFile, durationMs, rounds = [],
  decisions: decisionItems = [], diffCommand = `git diff -- ${spec}`, tag = '', fallbackRounds = [], session = null, endpoint = null,
  handedOver = null, noHandover = false, stopReason = null, continueCommand = null, tradeoffs = [], sessionLinesOf = sessionLines }) {
  const decisions = decisionCount(decisionItems)
  const userActions = fallbackRounds.at(-1)?.decision?.userActions ?? []
  const pending = result !== 'approved'
  const lines = [
    `里程碑：${title}（${spec}）`,
    `结果：${outcome}`,
    `评审轮次：${rounds.length}`,
    ...(decisions ? [`需要你决定的问题：${decisions} 个（见报告）`] : []),
    `用时：${formatDuration(durationMs)}`,
    '',
    ...(problems.length ? ['运行检查发现的问题：', ...problems.map(problem => `- ${problem}`), ''] : []),
  ]
  if (pending && fallbackRounds.length) {
    const cause = fallbackRounds.at(-1).decision?.rootCause
    if (cause) lines.push(`根因：${cause}`)
    lines.push('你需要做的：')
    if (userActions.length) userActions.forEach((item, index) => lines.push(`  ${index + 1}. ${item}`))
    else lines.push('  看报告和下面兜底会话的记录处理，再按「处理好后继续」的命令接着跑。')
    lines.push('')
  }
  if (tradeoffs.length) lines.push(...tradeoffLines(tradeoffs))
  if (stopReason) lines.push(`说明：${stopReason}`, '')
  if (fallbackRounds.length) lines.push(pending ? '兜底会话已经做了：' : '兜底会话处理了什么：', ...fallbackRoundLines(fallbackRounds), '')
  if (session) lines.push(...sessionLinesOf({ session, endpoint, handedOver, noHandover }), '')
  if (pending && continueCommand) lines.push(`处理好后继续：${continueCommand}`, '  （会重新评审；只凭会话里的结论不会算通过）', '')
  lines.push(
    ...(reportFile ? [`改动说明：${reportFile}`, `查看改动：${diffCommand}`] : []),
    ...(runDir ? [`各轮记录：${runDir}`] : []),
    ...(logFile ? [`运行日志：${logFile}`] : []),
    '',
    '文档改动没有提交，复核后自行提交。',
  )
  const fixed = !pending && fallbackRounds.length ? '（兜底处理后）' : ''
  return { subject: `${tag ? `${tag} ` : ''}${ICONS[result]} plan 评审 ${title}：${outcome}${fixed}`, text: lines.join('\n') }
}

// ---- the fallback session ----------------------------------------------------

// What the session may answer after a run that needs the user.
export const FIX_DECISIONS = ['rerun', 'give-up']
const nextLabel = { rerun: 'rerun（重新评审）', 'give-up': 'give-up（交给你）' }

// Why a finished run cannot go on without someone: null when it is done.
export function pendingKind(result, acceptDecisions = false) {
  if (result.result !== 'approved') return result.result
  return !acceptDecisions && result.decisions.length > 0 ? 'decisions' : null
}

const KIND_TEXT = {
  failed: 'The run failed: the final check found problems, or opencode did not finish. Its result cannot be trusted.',
  unresolved: 'The round limit was reached with blocking issues left: see "仍未解决的阻塞问题" in the report and the last `round-<n>-review.md` (and `round-<n>-arbiter.md` when it exists: the review arbiter\'s ruling, whose accepted issues are the ones that block).',
  decisions: 'The reviewer approved, but items are marked 需人工决定: see "需人工决定的问题" in the report. They do not block the review, but the plan is not ready to implement until they are settled.',
}

const fence = text => ['```', String(text).trimEnd() || '(empty)', '```'].join('\n')

function runSection(context) {
  const { kind, outcome, problems, reportFile, runDir, logFile } = context
  return [
    `- How it ended: ${KIND_TEXT[kind]}`,
    `- refine-plan's verdict: \`${outcome}\``,
    ...(problems.length ? ['- Problems found by the final check:', '', fence(problems.map(problem => `- ${problem}`).join('\n')), ''] : []),
    reportFile
      ? `- Report: \`${reportFile}\` (the rounds, every 需人工决定 item, the unresolved blocking issues, the full diff since the run started)`
      : '- No report was written: the run did not get as far as a review.',
    runDir
      ? `- Records of this run: \`${runDir}\` (\`round-<n>-review.md\`, \`round-<n>-response.md\`, \`baseline/\` = the documents before this run)`
      : '- No record directory: `--start` never ran.',
    `- opencode's output for this run: \`${logFile}\`. Read it with \`tail -n 300\` and \`grep -n\`, never whole.`,
  ]
}

// Added to the prompt with --autopilot: the session may settle trade-offs
// itself, but every one has to come back in `tradeoffs`.
export function autopilotSection(context) {
  const { stopFor = [] } = context
  return [
    '## Autopilot is on',
    '',
    'The user started this run with `--autopilot` and is not available. For this run the `give-up` rule about trade-offs changes: when blocking issues remain because the review does not converge, or a 需人工决定 item is a choice between acceptable options, you settle it yourself instead of giving up.',
    '',
    '- Settle it by choosing the simplest option that keeps the plan\'s stated goals and its acceptance commands, and write the choice into the documents in scope (plan.md, and the milestone\'s NOTES.md when it is in scope) as an explicit trade-off: what is accepted, what is left out, why. Do not add machinery for a rare failure window: accept the risk or cut the scope, and say so.',
    '- Every trade-off you settle goes into `tradeoffs` of your answer as { point, choice, reason }. The wrapper copies them into refine-report.md and the mail under "自动定的取舍"; `next: rerun` without `tradeoffs` after a stuck point counts as not settled.',
    '- Keeping a recorded decision is a trade-off you settle yourself: when the plan, `specs/00-conventions.md` or a document the plan relies on already records a decision, keep it unchanged and list that in `tradeoffs`. Only changing or reversing such a decision is `give-up`.',
    '- "Security" here means a real risk: users could see data outside their scope, permissions get wider, credentials or secrets leak, data is lost, or money is involved. Keeping existing behaviour unchanged, or narrowing it, is not a security question: settle it.',
    '- Still `give-up`, never settle yourself: changing or reversing a recorded decision; a real security risk as defined above that you are not sure how to avoid; a milestone that waits for someone else; files outside the documents in scope that were changed.',
    ...(stopFor.length > 0 ? [`- Topics the user always keeps for themselves (\`autopilot.stopFor\`): ${stopFor.map(topic => `\`${topic}\``).join(', ')}. If a stuck point touches one of them, choose \`give-up\`.`] : []),
    '',
  ]
}

// The prompt of the first round. Later rounds continue the same session and get
// followUpPrompt() instead.
export function fixPrompt(context) {
  const { title, spec, repo, documents, round, maxRounds, continueCommand, machineNotes = [], slot, prompt = PROMPTS.opencode } = context
  return [
    `# Unattended plan review follow-up: ${title}`,
    '',
    `You were started by \`refine-plan\` because the unattended review of a milestone plan did not end cleanly. ${prompt.where} Investigate, fix what you safely can, then write your structured answer (see "Your answer"). The wrapper acts on \`next\` and emails your text fields to the user.`,
    '',
    '## What happened',
    '',
    `- Plan: \`${spec}/plan.md\` in \`${repo}\``,
    `- Documents in scope, the only files anyone may change: ${documents.map(document => `\`${document}\``).join(', ')}`,
    ...runSection(context),
    '',
    ...historyLines(context.history),
    '## How the review works',
    '',
    '`refine-plan` runs the opencode command `/refine-plan` (`.opencode/commands/refine-plan.md`): the plan-editor agent has the read-only plan-reviewer review the plan, revises it and repeats until the reviewer approves or the round limit is reached. The reviewer marks real user decisions `[需人工决定]`: the editor does not change them, and they do not block an approval. `.opencode/agents/plan-reviewer.md` holds the review standard; read it and `specs/00-conventions.md` first.',
    '',
    '## Choose `next`',
    '',
    '- `rerun`: the wrapper runs `refine-plan` again on the current documents: a fresh opencode session that reviews them from round 1, so the reviewer checks your edits too. Choose it when',
    '  - blocking issues were left at the round limit and you fixed them in the documents in scope, from facts in the code, the conventions and the documents the plan relies on;',
    '  - the run failed for a transient or environmental reason (opencode crashed or timed out, a model was unavailable, the watchdog stopped a stall), or the editor broke a rule of the records (a missing `--check`, a review without a verdict, an edit after the last review), and nothing outside the documents in scope was changed;',
    '  - a 需人工决定 item is settled explicitly by a document the plan relies on (a requirement under `docs/requirements/`, `specs/00-conventions.md`, a decision the plan itself records), and you aligned the plan with it, citing the source in `actionsTaken`.',
    '- `give-up`: everything else, above all every real decision: what to build, trade-offs, product behavior, anything the plan records as the user\'s own decision. Never make such a decision yourself and never change a decision the plan records. Give up too when files outside the documents in scope were changed (name them, do not revert them) or when the same failure comes back. In `userActions` write one item per decision: the question, the options with their consequences, and your recommendation with the reason, so the user can answer from the email alone.',
    '- Give up, do not rerun, when the review does not converge: the blocking issues left in this run are about the same part of the plan (the same section, mechanism or failure window) as blocking issues of an earlier run listed under "Earlier runs of this plan", or fixing them would add new persisted state or machinery for a rare failure window. Another round of patches makes the plan longer and gives the reviewer new corners to find. In `userActions` recommend redesigning or simplifying that part (for example: stop and let a human handle the rare case, accept the risk, change the component that causes it) or splitting the plan, and explain the options after a human resolves the issues: review again with `--fresh`, or commit the agreed plan and start implementation with `refine-and-run --only <number> --skip-refine`.',
    '',
    `This is round ${round} of at most ${maxRounds}. After \`give-up\` or the last round the user takes over this very session, ${prompt.takeoverWhere}. Then help them decide, write each decision into the documents in scope where it belongs (so later reviews and the implementer see it), and finally tell them to run \`${continueCommand}\`: it reviews the plan again. Once they have settled every 需人工决定 item, tell them to add \`--accept-decisions\`, or the reviewer may flag the same decisions again and stop the run.`,
    '',
    '## Rules',
    '',
    `- Change only the documents in scope (and your answer file). Never \`docs/requirements/**\`, never the review records under \`.plan-refine-logs/\` (they are the evidence), never code. ${prompt.enforced ? 'Edits elsewhere are denied, and the wrapper' : 'The wrapper'} compares the working tree before and after your round and stops if anything else changed.`,
    '- Never `git commit`, `push`, `reset`, `checkout`/`restore`, `stash` or `clean`, and never discard uncommitted changes.',
    '- Do not weaken the plan to get it approved: do not drop acceptance commands, requirements or scope the reviewer asked for, and do not blur a gap with vague wording.',
    '- Keep the `## 验收命令` section parseable: one ```bash block, one complete command per line.',
    '- Read big logs with grep/tail, not whole. Never copy secrets into files or into your answer.',
    '',
    ...(context.autopilot ? autopilotSection(context) : []),
    prompt.sessionNote,
    ...(machineNotes.length > 0 ? ['## Known facts about this machine', '', ...machineNotes.map(note => `- ${note}`), ''] : []),
    prompt.answer({ slot, nexts: FIX_DECISIONS, tradeoffs: Boolean(context.autopilot) }),
  ].join('\n')
}

export function followUpPrompt(context) {
  const { round, maxRounds, rerunCommand, slot, prompt = PROMPTS.opencode } = context
  return [
    `# Round ${round} of ${maxRounds}: the re-run did not end cleanly either`,
    '',
    `You answered \`next: rerun\`. The wrapper then ran \`${rerunCommand}\`, a fresh review from round 1, and it did not end cleanly:`,
    '',
    ...runSection(context),
    '',
    ...historyLines(context.history),
    'Same job, rules and machine facts as before. If this is the same problem and you cannot settle it for good, choose `give-up` and tell the user exactly what to do. This round answers in a new file with a new nonce:',
    '',
    prompt.answer({ slot, nexts: FIX_DECISIONS, tradeoffs: Boolean(context.autopilot) }),
  ].join('\n')
}

// The trade-offs live in tradeoffs.mjs (run-milestones-auto uses them too); the old import path keeps working.
export { tradeoffLines, tradeoffReportSection, tradeoffsOf }

export function fallbackRoundLines(rounds) {
  const lines = []
  for (const round of rounds) {
    lines.push(`  第 ${round.number} 轮 · ${round.decision ? nextLabel[round.decision.next] : '没有结论'} · ${formatDuration(round.durationMs)}`)
    if (round.sessionId) lines.push(`    会话：${round.sessionId}`)
    if (round.error) lines.push(`    错误：${round.error}`)
    if (round.decision) {
      lines.push(`    根因：${round.decision.rootCause}`, `    经过：${round.decision.summary}`)
      if (round.decision.actionsTaken.length) lines.push('    做了：', ...round.decision.actionsTaken.map(item => `      - ${item}`))
    }
    if (round.logFile) lines.push(`    日志：${round.logFile}`)
  }
  return lines
}

// Appended to the final refine-report.md: the report covers the last run only,
// whose baseline already holds the session's edits.
export function fallbackReportSection(rounds, earlierRuns, session = null, label = 'OpenCode 兜底会话') {
  return [
    '## 无人值守兜底会话的处理',
    '',
    `评审没有顺利结束，${label}${session ? `（${session.id}）` : ''}处理了 ${rounds.length} 轮。上面的各轮评审和 diff 只是最后一次运行的；之前的运行记录：${earlierRuns.length ? earlierRuns.map(dir => `\`${dir}\``).join('、') : '无'}（第一次运行的 \`baseline/\` 是评审前的原文）。`,
    '',
    '```text',
    ...fallbackRoundLines(rounds).map(line => line.slice(2)),
    '```',
    '',
  ].join('\n')
}

// One spec: run the review, and while it needs the user let the fallback
// session settle what it can and run the review again. Side effects go
// through `deps`, so the tests drive this with fakes:
//   refineOnce()            one unattended run, the result refineOnce() below returns
//   context(result)         the prompt facts of that result
//   fallbackProblem         why there is no fallback (no service, no model), or null
//   decisionSlot(round)     { file, nonce } of that round's answer
//   runFallback({ prompt, session, slot, round })   one round: runRound()'s result
//   handover(session)       handover()'s result, once the session has stopped
//   snapshot(), stray(before, after)   files the session changed outside the documents in scope
//   head()                  HEAD of the plan's repository
//   convergence()           why the review of this plan does not converge, or null (optional)
//   notReviewed(outcome)    the result of a run that did not happen (needed with convergence)
//   label, now(), log(text)
export async function refineSpec(options, deps) {
  const stalledBefore = deps.convergence?.() ?? null
  if (stalledBefore && !options.autopilot) {
    deps.log(`\n■ ${convergenceStop(stalledBefore)}\n`)
    return {
      ...deps.notReviewed(`评审不收敛，没有再评审：${stalledBefore}`), result: 'unresolved',
      fallbackRounds: [], earlierRuns: [], tradeoffs: [], stopReason: convergenceStop(stalledBefore), convergence: stalledBefore,
      session: null, handedOver: null, noHandover: false,
    }
  }
  // --autopilot: the history already says the review stalls, so the session settles it before any new review.
  let result = stalledBefore
    ? { ...deps.notReviewed(`评审不收敛，没有再评审：${stalledBefore}`), result: 'unresolved', convergence: stalledBefore }
    : await deps.refineOnce()
  const fallbackRounds = []
  const earlierRuns = []
  let session = null
  let stopReason = null
  let convergence = null
  for (let kind = pendingKind(result, options.acceptDecisions); kind; kind = pendingKind(result, options.acceptDecisions)) {
    // Decisions wait for the user anyway; a failing or unresolved review that
    // does not converge (in this run, as --check found, or over the runs) must
    // not be patched and run again.
    convergence = kind === 'decisions' ? null : result.convergence ?? deps.convergence?.() ?? null
    if (fallbackRounds.length >= options.fixRounds) {
      if (options.fixRounds > 0) stopReason = `兜底会话处理 ${fallbackRounds.length} 轮后仍然需要你处理。`
      break
    }
    if (deps.fallbackProblem) { stopReason = `没有交给 ${deps.fallbackLabel ?? 'OpenCode 兜底会话'}：${deps.fallbackProblem}`; break }
    if (convergence && !options.autopilot) break
    const round = fallbackRounds.length + 1
    const slot = deps.decisionSlot(round)
    const context = { ...deps.context(result), kind, round, maxRounds: options.fixRounds, slot }
    const before = deps.snapshot()
    const head = deps.head()
    const startedAt = deps.now()
    deps.log(`\n→ 评审需要处理（${kind}），交给 ${deps.fallbackLabel ?? 'OpenCode 兜底会话'}（第 ${round}/${options.fixRounds} 轮${session ? `，继续会话 ${session.id}` : '，新会话'}）……\n`)
    const answer = await deps.runFallback({ prompt: session ? followUpPrompt(context) : fixPrompt(context), session, slot, round })
    if (answer.session) session = answer.session
    if (session) session.stopped = answer.stopped !== false
    fallbackRounds.push({ number: round, kind, durationMs: deps.now() - startedAt, sessionId: session?.id ?? null,
      decision: answer.decision ?? null, error: answer.error ?? null, logFile: answer.logFile ?? null })
    if (answer.stopped === false) { stopReason = `兜底会话没能确认已停止，没有重新评审：${answer.error ?? answer.stopDetail ?? ''}`; break }
    if (deps.head() !== head) { stopReason = '兜底会话不允许提交，但这一轮里 HEAD 变了，没有重新评审；请先检查这些提交。'; break }
    if (answer.error) { stopReason = `兜底会话没有给出可用的结论：${answer.error}`; break }
    const stray = deps.stray(before, deps.snapshot())
    if (stray.length) { stopReason = `兜底会话改动了范围以外的文件：${stray.join('、')}，没有重新评审。`; break }
    if (answer.decision.next === 'give-up') break
    if (options.autopilot && (convergence || kind === 'decisions') && !answer.decision.tradeoffs?.length) {
      stopReason = '自动模式下兜底会话没有回传取舍（tradeoffs），卡住的点不算解决，没有重新评审；请自己定这些点。'
      break
    }
    if (result.runDir) earlierRuns.push(result.runDir)
    if (options.autopilot && convergence) deps.markFresh?.()
    deps.log('\n→ 兜底会话的结论：rerun，重新评审……\n')
    result = await deps.refineOnce()
  }
  const kind = pendingKind(result, options.acceptDecisions)
  if (!kind) convergence = null
  if (convergence) stopReason = [stopReason, convergenceStop(convergence)].filter(Boolean).join(' ')
  // The summary comes only once the automatic work has stopped, so nothing
  // writes files while the user takes over.
  let handedOver = null
  if (kind && session && session.stopped !== false && options.handover) {
    deps.log(`\n→ 兜底会话 ${session.id} 已停止自动修改，请它整理要你决定的问题……\n`)
    handedOver = await deps.handover(session)
    if (handedOver?.title) session.title = handedOver.title
    if (handedOver?.stopped === false) {
      session.stopped = false
      stopReason = [stopReason, `交接摘要那一轮没能确认已停止，兜底会话 ${session.id} 可能还在运行。`].filter(Boolean).join(' ')
    }
  }
  return {
    ...result, result: kind ?? 'approved',
    outcome: kind === 'decisions' ? `${result.outcome}，${decisionCount(result.decisions)} 个问题需要你决定` : result.outcome,
    fallbackRounds, earlierRuns, stopReason, convergence, session, handedOver, noHandover: Boolean(session) && !options.handover,
    tradeoffs: tradeoffsOf(fallbackRounds),
  }
}

function fail(message) {
  process.stderr.write(`\n✗ ${message}\n`)
  process.exit(1)
}

// The plan, its repository, documents and models, checked; shared by the full
// run, the batch and --start. Throws, so a batch can record one bad spec and go
// on; the callers turn it into a failure.
function prepare(options, roles = roleSettings({ flags: { planEditor: options.planEditor, planReviewer: options.planReviewer, planArbiter: options.planArbiter, agyModel: options.agyModel, agyEffort: options.agyEffort }, user: readUserConfig(options.notifyConfig) })) {
  const { repo, spec, placeholder } = locate(options.spec)
  const shown = displaySpec(repo, spec)
  if (existsSync(join(repo, spec, 'STATUS'))) throw new Error(`${shown}/STATUS 已存在：这个规格已经实现过，不再改它的 plan。`)
  const also = options.also.map(path => {
    const rel = repoPath(path, repo)
    if (!rel || NOT_DOCUMENTS.has(basename(rel)) || !existsSync(join(repo, rel)) || !statSync(join(repo, rel)).isFile()) {
      throw new Error(`--also 的文件不存在、不在 plan 所在的仓库里，或者不能修改：${path}（路径相对 ${repo}）`)
    }
    if (!EDITABLE.some(dir => dir !== LOGS && rel.startsWith(`${dir}/`))) {
      throw new Error(`--also 只能是 ${EDITABLE.filter(dir => dir !== LOGS).join('/、')}/ 下的文档（plan-editor 只能写这些目录）：${path}`)
    }
    return rel
  })
  const commandFile = join(repo, '.opencode', 'commands', `${COMMAND}.md`)
  const command = existsSync(commandFile) ? splitFrontmatter(readFileSync(commandFile, 'utf8')) : { fields: {} }
  const editor = command.fields.agent || 'plan-editor'
  const models = {
    [editor]: roleModelId(roles.planEditor),
    [REVIEWER]: roleModelId(roles.planReviewer),
    ...(roles.planArbiter ? { [ARBITER]: roleModelId(roles.planArbiter) } : {}),
  }
  const preflight = options.dryRun || options.start
  const planSize = preflight ? loadConfig(repo).planSize : repoPlanSize(repo)
  const bytes = documentBytes([`${spec}/plan.md`], repo)
  if (preflight) {
    const tooLarge = planSizeProblem(spec, bytes, planSize)
    if (tooLarge) throw new Error(`没有开始评审：${tooLarge}。`)
  }
  const planText = readFileSync(join(repo, spec, 'plan.md'), 'utf8')
  return {
    repo, spec, shown, placeholder, also, documents: documentsInScope(spec, also), editor, models, roles, commandFile,
    title: milestoneTitle(planText, basename(spec)), check: acceptanceCheck(planText),
    planSize, sizeText: planSizeText(spec, bytes, planSize),
  }
}

// The header of one run: the spec, the documents in scope, the models and the
// acceptance check, as they are printed before the run and by --dry-run.
function scopeLines(options, prepared) {
  const { repo, shown, placeholder, documents, editor, roles, title, check } = prepared
  return [
    `规格：${title}（${shown}${placeholder ? `，占位 ${placeholder}` : ''}）`,
    ...(repo === realpathSync.native(root) ? [] : [`仓库：${repo}（用它自己的 .opencode）`]),
    '范围内的文档：',
    ...documents.map(document => `  ${document}`),
    `执行引擎：${editor}（${formatRole(roles.planEditor)}）↔ ${REVIEWER}（${formatRole(roles.planReviewer)}）`,
    `评审仲裁：${roles.planArbiter ? `${ARBITER}（${formatRole(roles.planArbiter)}）` : '未启用'}`,
    `最多 ${options.maxRounds} 轮评审`,
    `文档增长上限：${growthLimitText(options.maxGrowth)}`,
    prepared.sizeText,
    `验收命令：${check.text}`,
    '',
  ]
}

const growthLimitText = maxGrowth => (maxGrowth > 0 ? `每份文档自上次通过（或 --fresh）以来最多增长 ${maxGrowth}%（--max-growth）` : '不限（--max-growth 0）')

export function externalPlanReviewPrompt({ round, maxRounds, spec, documents, checkText, sizeText, runDirRel, rulings = [] }) {
  const lines = [
    `# Plan review, round ${round} of at most ${maxRounds}`,
    '',
    `Milestone directory: \`${spec}\``,
    'Documents in scope (review these; the editor may change only these):',
    ...documents.map(doc => `- \`${doc}\``),
    'Shared rules: `specs/00-conventions.md`',
    '',
    '## Milestone runner pre-review check',
    '',
    `验收命令：${checkText}`,
    sizeText,
    '',
  ]
  if (round > 1) {
    lines.push('Read these earlier reviews and responses before you start (oldest first):', '')
    for (let earlier = 1; earlier < round; earlier += 1) {
      lines.push(`- \`${runDirRel}/round-${earlier}-review.md\``)
      if (rulings.includes(earlier)) lines.push(`- \`${runDirRel}/round-${earlier}-arbiter.md\` (the review arbiter's ruling on that review)`)
      lines.push(`- \`${runDirRel}/round-${earlier}-response.md\``)
    }
    lines.push('')
    if (rulings.length > 0) {
      lines.push('An issue the arbiter ruled 驳回, 降级 or 需人工决定 is closed: do NOT raise it again, also not reworded, unless you show a new concrete contradiction in the current documents and say explicitly why the ruling no longer holds. Issues the arbiter ruled 采纳 must now be resolved: verify them.', '')
    }
  }
  lines.push(
    `Number your issues R${round}-1, R${round}-2, …, and follow the output format in your instructions exactly: the first line of your response is the verdict (\`APPROVED\` or \`CHANGES_REQUESTED\`).`,
    ...(round > 1 ? [
      'Mark a blocking issue that continues an earlier blocking issue with `[延续 R<k>-<m>]` right after its number, as your instructions say.',
      'Round 2+ convergence rule: focus on verifying earlier blockers and checking whether the edits introduced concrete contradictions or regressions; do not invent new hypothetical nits or extra hardening beyond the plan\'s goals. If no true blocker remains, return `APPROVED`.',
    ] : []),
    ...(round === maxRounds ? ['This is the last round: whatever you list as blocking goes to the user unresolved.'] : []),
    '',
    'Do not edit any file. Return only the review text directly.',
  )
  return lines.join('\n')
}

export function externalPlanArbiterPrompt({ round, maxRounds, spec, documents, runDirRel, rulings = [] }) {
  const lines = [
    `# Plan review arbitration, round ${round} of at most ${maxRounds}`,
    '',
    `Milestone directory: \`${spec}\``,
    'Documents in scope (the editor may change only these):',
    ...documents.map(doc => `- \`${doc}\``),
    'Shared rules: `specs/00-conventions.md`',
    '',
    `The plan reviewer returned CHANGES_REQUESTED. Its review: \`${runDirRel}/round-${round}-review.md\`. Read it in full, verify each blocking issue against the documents and the repository, and rule on every one as your instructions say.`,
  ]
  if (round > 1) {
    lines.push('', 'Earlier rounds (oldest first): stay consistent with your earlier rulings, and check that the issues you accepted are now resolved.')
    for (let earlier = 1; earlier < round; earlier += 1) {
      lines.push(`- \`${runDirRel}/round-${earlier}-review.md\``)
      if (rulings.includes(earlier)) lines.push(`- \`${runDirRel}/round-${earlier}-arbiter.md\` (your ruling)`)
      lines.push(`- \`${runDirRel}/round-${earlier}-response.md\``)
    }
  }
  lines.push(
    '',
    round >= maxRounds
      ? 'This is the last review round: if you accept any issue, the run ends unresolved and goes to the user; if you accept none, the plan is approved. The bar is the same as in every round.'
      : 'If you accept any issue, the editor gets ONLY your ruling and addresses exactly the accepted issues; if you accept none, the plan is approved.',
    'Copy the heading of every accepted issue exactly, number and any `[延续 R<k>-<m>]` marker included: refine-plan reads them for its convergence checks.',
    '',
    'Do not edit any file. Your response MUST begin with a single verdict line (`APPROVED` or `CHANGES_REQUESTED`); return only the ruling text.',
  )
  return lines.join('\n')
}

export function externalPlanRevisePrompt({ round, spec, documents, runDirRel, ruled = false }) {
  return [
    `# Task: revise (round ${round})`,
    '',
    `Milestone directory: \`${spec}\``,
    ruled
      ? `Read the review arbiter's ruling in \`${runDirRel}/round-${round}-arbiter.md\` (it rules on the review in \`${runDirRel}/round-${round}-review.md\`, which you may read for detail), then inspect the documents in scope and the repository as needed. Address exactly the issues listed under \`## 阻塞问题\` of the ruling, following each 最小改法 and respecting each 不要做. Issues the ruling marks 驳回, 降级 or 需人工决定 are closed: do not change the documents for them; in \`## 处理结果\` list them with "结论：仲裁驳回" / "结论：仲裁降级" / "结论：仲裁转交人工" and one line each (use "结论：需人工决定" only for an accepted issue you yourself find needs the user).`
      : `Read the review in \`${runDirRel}/round-${round}-review.md\`, then inspect the documents in scope and the repository as needed.`,
    'You may edit ONLY these documents in scope (never touch any other file, never run git commit/push, and never run `refine-plan` commands):',
    ...documents.map(doc => `- \`${doc}\``),
    '',
    'Follow the rules and `# Task: revise` output format in your instructions.',
    `Do NOT write \`${runDirRel}/round-${round}-response.md\` yourself: return your complete Chinese response (\`## 处理结果\`, \`## 采纳的非阻塞建议\`, \`## 本轮规模\`) directly as your final message; the wrapper saves it verbatim.`,
  ].join('\n')
}

export function externalPlanReportPrompt({ spec, documents, runDirRel, rounds, rulings = [] }) {
  return [
    '# Task: report',
    '',
    `Milestone directory: \`${spec}\``,
    'Do NOT edit any file in the repository.',
    `Read the diff in \`${runDirRel}/changes.diff\` (or compare \`${runDirRel}/baseline/<doc>\` with current documents) and every round's records:`,
    ...documents.map(doc => `- Document in scope: \`${doc}\``),
    ...rounds.flatMap(n => [
      `- \`${runDirRel}/round-${n}-review.md\``,
      ...(rulings.includes(n) ? [`- \`${runDirRel}/round-${n}-arbiter.md\` (the review arbiter's ruling: only its 采纳 issues were sent to the editor; list its 驳回 and 降级 issues under \`## 未采纳的问题\` as 「仲裁驳回」/「仲裁降级」)`] : []),
      ...(n < rounds.length ? [`- \`${runDirRel}/round-${n}-response.md\``] : []),
    ]),
    '',
    'Follow `# Task: report` in your instructions and return ONLY the report body (`## 概要`, `## 改动明细`, `## 未采纳的问题`, `## 需要你决定的问题`, `## 建议重点复核`) in Chinese as your final message; the wrapper saves it to `report-body.md`.',
  ].join('\n')
}

// External multi-engine plan refine loop: this script runs startRun / checkRound /
// finishRun itself and dispatches each reviewer/editor turn to its configured
// engine (`agy` or `opencode`). Used whenever either role is non-opencode or
// carries an explicit `:model` override.
export async function refineExternal({ options, prepared, runTurn = runRoleTurn, log = text => process.stdout.write(text), now = () => new Date() }) {
  const { repo, spec, shown, documents, editor, models, roles, title } = prepared
  log(`${scopeLines(options, prepared).join('\n')}\n`)
  const started = now()
  mkdirSync(join(repo, LOGS), { recursive: true })
  const logFile = join(repo, LOGS, `${basename(spec)}-${started.toISOString().replace(/[:.]/gu, '-')}.runner.log`)
  writeFileSync(logFile, `# refine-plan external loop (${spec})\n\n`)
  const inRepo = path => displaySpec(repo, repoPath(path, repo))
  log(`运行日志：${inRepo(logFile)}\n\n`)

  const runDir = startRun({
    spec, documents, title, models, maxRounds: options.maxRounds, maxGrowth: options.maxGrowth,
    planSize: prepared.planSize, cwd: repo, now: started,
  })
  const runDirRel = repoPath(runDir, repo)
  const before = worktreeSnapshot(repo)
  const timeoutMs = options.agentTimeoutHours * 3_600_000
  const reviewerAgentFile = join(repo, '.opencode', 'agents', `${REVIEWER}.md`)
  const editorAgentFile = join(repo, '.opencode', 'agents', `${editor}.md`)
  const arbiter = roles.planArbiter ? arbiterAgent(repo, ARBITER) : null
  const rulings = []
  // The arbiter's read-only check: the records under .plan-refine-logs/ are the runner's own.
  const docsSnapshot = cwd => new Map([...worktreeSnapshot(cwd)].filter(([path]) => !path.startsWith(`${LOGS}/`)))
  const problems = []
  let anyRevision = false
  const completedRounds = []

  for (let round = 1; round <= options.maxRounds; round += 1) {
    const checked = checkRound(runDir, repo)
    if (checked.stopped) {
      log(`\n■ ${checkStopText(checked.stopped, runDirRel)}\n`)
      break
    }
    log(`\n→ 第 ${round}/${options.maxRounds} 轮 Plan 评审（${formatRole(roles.planReviewer)}）……\n`)
    const reviewPrompt = externalPlanReviewPrompt({
      round, maxRounds: options.maxRounds, spec, documents,
      checkText: checked.check.text, sizeText: checked.size, runDirRel, rulings,
    })
    let reviewText = ''
    let reviewFailed = null
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const beforeReview = worktreeSnapshot(repo)
      const turnLog = join(runDir, `round-${round}-reviewer${attempt > 1 ? `-retry${attempt}` : ''}.log`)
      appendFileSync(logFile, `round ${round} reviewer (${roles.planReviewer.provider}): ${turnLog}\n`)
      const turn = await runTurn({
        role: roles.planReviewer, agentName: REVIEWER, agentFile: reviewerAgentFile,
        roleLabel: REVIEWER, readOnly: true,
        prompt: reviewPrompt, cwd: repo, logFile: turnLog, timeoutMs,
        title: `plan-review ${basename(spec)} R${round}`, onChild: trackRoot,
      })
      const mutated = changedPaths(beforeReview, worktreeSnapshot(repo)).filter(path => !path.startsWith(`${LOGS}/`))
      if (mutated.length > 0) {
        reviewFailed = `只读评审员（第 ${round} 轮）改动了文件：${mutated.join('、')}`
        break
      }
      if (turn.timedOut) { reviewFailed = `第 ${round} 轮评审超时（超过 ${options.agentTimeoutHours} 小时）`; break }
      if (turn.error) {
        if (attempt === 1) { log(`⚠ 第 ${round} 轮评审失败（${turn.error}），重试一次……\n`); continue }
        reviewFailed = `第 ${round} 轮评审失败：${turn.error}`
        break
      }
      reviewText = String(turn.output ?? '').trim()
      if (parseVerdict(reviewText)) { reviewFailed = null; break }
      if (attempt === 1) { log(`⚠ 第 ${round} 轮评审未以 APPROVED / CHANGES_REQUESTED 开头，重试一次……\n`); continue }
      reviewFailed = `第 ${round} 轮评审没有给出有效结论（首行不是 APPROVED 或 CHANGES_REQUESTED）`
    }
    if (reviewText) writeFileSync(join(runDir, `round-${round}-review.md`), `${reviewText}\n`)
    if (reviewFailed) { problems.push(reviewFailed); break }
    completedRounds.push(round)
    let verdict = parseVerdict(reviewText)
    log(`✓ 第 ${round} 轮评审结论：${verdict}\n`)

    // Review arbitration: only the issues the arbiter accepts go to the editor,
    // and accepting none approves the round (readRounds reads the ruling back).
    let ruled = false
    if (verdict === 'CHANGES_REQUESTED' && arbiter) {
      log(`\n→ 第 ${round}/${options.maxRounds} 轮评审仲裁（${formatRole(roles.planArbiter)}）……\n`)
      const logBase = join(runDir, `round-${round}-arbiter`)
      appendFileSync(logFile, `round ${round} arbiter (${roles.planArbiter.provider}): ${logBase}.log\n`)
      const ruling = await readOnlyVerdictTurn({
        runTurn, log, what: `第 ${round} 轮评审仲裁`, logBase, parse: text => arbiterVerdict(text, { round }), snapshot: docsSnapshot,
        request: {
          role: roles.planArbiter, agentName: arbiter.agentName, agentFile: arbiter.agentFile, inline: arbiter.inline,
          roleLabel: ARBITER,
          prompt: externalPlanArbiterPrompt({ round, maxRounds: options.maxRounds, spec, documents, runDirRel, rulings }),
          cwd: repo, timeoutMs, title: `plan-arbiter ${basename(spec)} R${round}`, onChild: trackRoot,
        },
      })
      if (ruling.mutated.length > 0) { problems.push(`只读的评审仲裁者（第 ${round} 轮）改动了文件：${ruling.mutated.join('、')}`); break }
      if (ruling.timedOut) { problems.push(`第 ${round} 轮评审仲裁超时（超过 ${options.agentTimeoutHours} 小时）`); break }
      if (ruling.verdict) {
        writeFileSync(join(runDir, `round-${round}-arbiter.md`), `${ruling.text}\n`)
        rulings.push(round)
        verdict = ruling.verdict
        ruled = true
        log(`✓ 第 ${round} 轮仲裁结论：${verdict}${verdict === 'APPROVED' ? '（没有采纳任何阻塞问题，视为评审通过）' : ''}\n`)
      } else {
        // Without a usable ruling the round falls back to the raw review, as without an arbiter.
        if (ruling.text) writeFileSync(join(runDir, `round-${round}-arbiter-invalid.md`), `${ruling.text}\n`)
        log(`⚠ ${ruling.error}；本轮改用评审原文。\n`)
        appendFileSync(logFile, `round ${round} arbiter fell back to the raw review: ${ruling.error}\n`)
      }
    }
    if (verdict === 'APPROVED' || round === options.maxRounds) break

    log(`\n→ 第 ${round}/${options.maxRounds} 轮修改 plan（${formatRole(roles.planEditor)}）……\n`)
    const revisePrompt = externalPlanRevisePrompt({ round, spec, documents, runDirRel, ruled })
    const editLog = join(runDir, `round-${round}-editor.log`)
    appendFileSync(logFile, `round ${round} editor (${roles.planEditor.provider}): ${editLog}\n`)
    const editTurn = await runTurn({
      role: roles.planEditor, agentName: editor, agentFile: editorAgentFile,
      roleLabel: editor, readOnly: false,
      prompt: revisePrompt, cwd: repo, logFile: editLog, timeoutMs,
      title: `plan-edit ${basename(spec)} R${round}`, onChild: trackRoot,
    })
    const stray = strayChanges(before, worktreeSnapshot(repo), documents, spec)
    if (stray.length > 0) { problems.push(`改动了范围以外的文件：${stray.join('、')}`); break }
    if (editTurn.timedOut) { problems.push(`第 ${round} 轮修改超时（超过 ${options.agentTimeoutHours} 小时）`); break }
    if (editTurn.error) { problems.push(`第 ${round} 轮修改失败：${editTurn.error}`); break }
    const responseText = String(editTurn.output ?? '').trim()
    if (responseText) writeFileSync(join(runDir, `round-${round}-response.md`), `${responseText}\n`)
    anyRevision = true
  }

  if (anyRevision && problems.length === 0) {
    const diff = baselineDiff({ runDir, documents, cwd: repo })
    writeFileSync(join(runDir, 'changes.diff'), diff)
    const beforeReport = worktreeSnapshot(repo)
    log(`\n→ 生成改动报告摘要（${formatRole(roles.planEditor)}）……\n`)
    const reportTurn = await runTurn({
      role: roles.planEditor, agentName: editor, agentFile: editorAgentFile,
      roleLabel: `${editor} (report)`, readOnly: true,
      prompt: externalPlanReportPrompt({ spec, documents, runDirRel, rounds: completedRounds, rulings }),
      cwd: repo, logFile: join(runDir, 'report-editor.log'), timeoutMs,
      title: `plan-report ${basename(spec)}`, onChild: trackRoot,
    })
    const mutated = changedPaths(beforeReport, worktreeSnapshot(repo)).filter(path => !path.startsWith(`${LOGS}/`))
    if (mutated.length > 0) problems.push(`生成报告时改动了文档：${mutated.join('、')}`)
    else if (!reportTurn.error && String(reportTurn.output ?? '').trim()) {
      writeFileSync(join(runDir, 'report-body.md'), `${String(reportTurn.output).trim()}\n`)
    }
  }

  const stray = strayChanges(before, worktreeSnapshot(repo), documents, spec)
  if (stray.length > 0) problems.push(`改动了范围以外的文件：${stray.join('、')}`)

  let finished = null
  if (readRounds(runDir, repo).length > 0 || readStop(runDir)?.round === 1) {
    try { finished = finishRun(runDir, { cwd: repo, extraProblems: problems, acceptDecisions: options.acceptDecisions }) } catch (error) { problems.push(`生成报告失败：${error.message}`) }
  } else {
    problems.push('一轮评审记录也没有')
  }
  if (finished) problems.splice(0, problems.length, ...finished.problems)
  const result = problems.length > 0 || !finished ? 'failed' : finished.approved ? 'approved' : 'unresolved'
  return {
    repo, spec, shown, title, result,
    outcome: finished ? finished.outcome : '运行没有正常完成，没有评审记录',
    problems, reportFile: finished ? `${shown}/${REPORT_FILE}` : null, runDir: inRepo(runDir),
    logFile: inRepo(logFile), durationMs: now() - started, rounds: finished?.rounds ?? [], decisions: finished?.decisions ?? [],
    convergence: finished?.stalled ?? null,
    paths: { logFile, runDir, reportFile: finished ? join(repo, spec, REPORT_FILE) : null },
    diffCommand: repo === realpathSync.native(root) ? `git diff -- ${spec}` : `git -C ${relative(realpathSync.native(root), repo).split(sep).join('/')} diff -- ${spec}`,
  }
}

// One unattended run of one plan: always runs through the unified external loop.
async function refineOnce(options, prepared) {
  return refineExternal({ options, prepared })
}

// The one mail a batch sends: the count per outcome, the total time and one
// line per spec, with the problems of the runs that failed.
// Worst first: a failure, then an unresolved review, then pending decisions.
export const worstResult = results => ['failed', 'unresolved', 'decisions'].find(kind => results.some(result => result.result === kind)) ?? 'approved'

// The exit code of a run: 0 approved, 4 decisions pending, 3 unresolved, 1 failed.
export const EXIT_CODES = { approved: 0, decisions: 4, unresolved: 3, failed: 1 }

// A spec that has no review of its own in this run: it could not be prepared,
// or the batch stopped before it. Counts as failed.
const notReviewed = (label, outcome) => ({
  label, shown: label, title: label, result: 'failed', outcome, problems: [outcome], reportFile: null, runDir: null, logFile: null,
  durationMs: 0, rounds: [], decisions: [], diffCommand: null, fallbackRounds: [], session: null,
})

// The specs one after another (`refineOne(entry)` reviews one). A fallback
// session whose stop could not be confirmed may still be writing files, so no
// later spec is reviewed: the results so far are kept, the rest are recorded
// as not reviewed, and the batch is not a success.
// Resolves { results, halted: { label, session } | null }.
export async function refineEntries(entries, { refineOne, log = () => {} }) {
  const results = []
  let halted = null
  for (const entry of entries) {
    const label = entry.target.label
    if (halted) {
      results.push(notReviewed(label, `未评审：批量评审已中止（${halted.label} 的兜底会话 ${halted.session.id} 没能确认已停止）`))
      continue
    }
    if (entry.error) {
      log(`✗ ${label}：${entry.error}\n\n`)
      results.push(notReviewed(label, `准备失败：${entry.error}`))
      continue
    }
    const result = await refineOne(entry)
    results.push(result)
    if (result.session?.stopped === false) {
      halted = { label, session: result.session }
      log(`\n■ ${label} 的兜底会话 ${result.session.id} 没能确认已停止，可能还在运行：中止批量评审，后面的规格不再评审。先在 OpenCode 里停止这个会话。\n`)
    }
  }
  return { results, halted }
}

export function batchMail(results, tag, halted = null, provider = null) {
  const icon = ICONS
  const counts = { approved: 0, decisions: 0, unresolved: 0, failed: 0 }
  for (const result of results) counts[result.result] += 1
  const overall = worstResult(results)
  const parts = []
  if (counts.approved > 0) parts.push(`通过 ${counts.approved}`)
  if (counts.decisions > 0) parts.push(`待决定 ${counts.decisions}`)
  if (counts.unresolved > 0) parts.push(`未解决 ${counts.unresolved}`)
  if (counts.failed > 0) parts.push(`失败 ${counts.failed}`)
  const decisions = results.reduce((sum, result) => sum + (result.decisions?.length ?? 0), 0)
  const totalMs = results.reduce((sum, result) => sum + (result.durationMs ?? 0), 0)
  return {
    subject: `${tag ? `${tag} ` : ''}${icon[overall]} plan 评审 ${results.length} 个：${parts.join('、')}`,
    text: [
      `批量评审 ${results.length} 个规格：${parts.join('、')}`,
      ...(halted ? [`■ 批量评审已中止：${halted.label} 的兜底会话 ${halted.session.id} 没能确认已停止，可能还在运行；先在 OpenCode 里停止它，后面的规格没有评审。`] : []),
      `总用时：${formatDuration(totalMs)}`,
      ...(decisions ? [`需要你决定的问题：${decisions} 个（见各自的 refine-report.md）`] : []),
      '',
      ...results.flatMap(result => [
        `${icon[result.result]} ${result.shown}：${result.outcome}`,
        ...(result.problems ?? []).map(problem => `    - ${problem}`),
        ...(result.reportFile ? [`    改动说明：${result.reportFile}`] : []),
        ...(result.fallbackRounds?.length ? [`    兜底会话处理 ${result.fallbackRounds.length} 轮：${result.fallbackRounds.at(-1).decision?.rootCause ?? result.fallbackRounds.at(-1).error}`] : []),
        ...(result.result !== 'approved' && result.fallbackRounds?.at(-1)?.decision?.userActions.length
          ? result.fallbackRounds.at(-1).decision.userActions.map(item => `    → ${item}`) : []),
        ...(result.tradeoffs?.length
          ? ['    自动定的取舍（--autopilot，请过目）：', ...result.tradeoffs.flatMap((item, index) => [`      ${index + 1}. ${item.point} → ${item.choice}（${item.reason}）`])]
          : []),
        ...(result.result !== 'approved' && result.session
          ? [!provider || provider.id === 'opencode'
            ? `    接管：OpenCode 会话「${result.session.title}」，会话 ID ${result.session.id}，项目 ${result.session.directory}${result.session.stopped === false ? '（⚠ 没能确认它已停止，先在 OpenCode 里停止它）' : ''}`
            : `    接管：${provider.label}，会话 ID ${result.session.id}，项目 ${result.session.directory}：${provider.resumeCommand(result.session)}`]
          : []),
      ]),
      '',
      ...(results.some(result => result.result !== 'approved' && result.session)
        ? [provider?.takeoverHint ?? '在已配对的手机 OpenCode App 或电脑上的 OpenCode 打开对应项目，在会话列表里按标题找；终端里也可以 opencode --session <会话 ID> <项目目录>。', '']
        : []),
      '文档改动没有提交，复核后自行提交。',
    ].join('\n'),
  }
}

async function main() {
  let options
  try { options = parseArgs(process.argv.slice(2)) } catch (error) { fail(`${error.message}\n\n${USAGE}`) }
  if (options.help) { process.stdout.write(`${USAGE}\n`); return }

  // The steps the /refine-plan command runs.
  if (options.finish) {
    let result
    try {
      const runDir = realpathSync.native(resolve(options.finish))
      result = finishRun(runDir, { cwd: gitTop(runDir) })
    } catch (error) { fail(error.message) }
    process.stdout.write([
      `${result.approved ? '✓' : '✗'} ${result.outcome}。`,
      ...(result.problems.length ? ['运行检查发现的问题：', ...result.problems.map(problem => `  - ${problem}`)] : []),
      `改动说明：${result.reportFile}`,
      '',
    ].join('\n'))
    process.exit(result.problems.length ? 1 : 0)
  }
  if (options.check) {
    let result
    try {
      const runDir = realpathSync.native(resolve(options.check))
      result = checkRound(runDir, gitTop(runDir))
    } catch (error) { fail(error.message) }
    if (result.stopped) {
      process.stdout.write(`${checkStopText(result.stopped, options.check)}\n`)
      process.exit(CHECK_STOPPED_EXIT)
    }
    process.stdout.write(`第 ${result.round} 轮评审前的文档版本已记录。\n验收命令：${result.check.text}\n${result.size}\n`)
    process.exit(result.check.ok ? 0 : 1)
  }

  // The batch selects several numbered specs of this repository; a plain run is one target.
  const batch = options.only !== null || options.from !== null || options.to !== null
  const targets = []
  if (batch) {
    let picked
    try { picked = refinableSpecs(options) } catch (error) { fail(error.message) }
    if (picked.skipped.length > 0) process.stdout.write(`已实现，跳过：${picked.skipped.join('、')}\n`)
    if (picked.specs.length === 0) fail('没有匹配的可评审规格（--only/--from/--to）。')
    for (const item of picked.specs) targets.push({ label: item.rel, path: join(root, 'specs', item.name) })
    // Only a real batch announces itself; one selected spec runs like a plain run.
    if (targets.length > 1) process.stdout.write(`批量评审 ${targets.length} 个规格，逐个运行：\n${targets.map(target => `  ${target.label}`).join('\n')}\n\n`)
  } else {
    targets.push({ label: options.spec, path: options.spec })
  }

  const userConfig = readUserConfig(options.notifyConfig)
  try { options.autopilot = autopilotEnabled({ flag: options.autopilotFlag, user: userConfig }) } catch (error) { fail(error.message) }
  let roles
  try {
    roles = roleSettings({
      flags: { planEditor: options.planEditor, planReviewer: options.planReviewer, planArbiter: options.planArbiter, agyModel: options.agyModel, agyEffort: options.agyEffort },
      user: userConfig,
    })
  } catch (error) { fail(error.message) }

  // Resolve every target's plan up front: a bad spec fails its own run only.
  const entries = targets.map(target => {
    try { return { target, prepared: prepare({ ...options, spec: target.path }, roles) } }
    catch (error) { return { target, error: error.message } }
  })
  if (options.dryRun) {
    let failed = 0
    for (const entry of entries) {
      if (entry.error) { failed += 1; process.stdout.write(`✗ ${entry.target.label}：${entry.error}\n\n`); continue }
      process.stdout.write(`${scopeLines(options, entry.prepared).join('\n')}\n\n`)
    }
    process.exit(failed > 0 ? 1 : 0)
  }
  if (entries.every(entry => entry.error)) fail([...new Set(entries.map(entry => entry.error))].join('\n'))

  // --fresh starts the convergence count anew for every selected plan (not for --start).
  if (options.fresh && !options.start) {
    for (const entry of entries.filter(item => item.prepared)) {
      markFresh(entry.prepared.spec, entry.prepared.repo)
      process.stdout.write(`--fresh：${entry.prepared.shown} 之前的评审记录不再计入是否收敛的判断。\n`)
    }
  }

  if (options.start) {
    const { repo, spec, documents, title, models, check, planSize, sizeText } = entries[0].prepared
    const runDir = startRun({ spec, documents, title, models, maxRounds: options.maxRounds, maxGrowth: options.maxGrowth, planSize, cwd: repo })
    process.stdout.write([
      `记录目录：${repoPath(runDir, repo)}`,
      '范围内的文档：',
      ...documents.map(document => `  ${document}`),
      `最多 ${options.maxRounds} 轮评审`,
      `文档增长上限：${growthLimitText(options.maxGrowth)}`,
      sizeText,
      `验收命令：${check.text}`,
      '',
    ].join('\n'))
    return
  }

  const activeRoles = [['PLAN_EDITOR', roles.planEditor], ['PLAN_REVIEWER', roles.planReviewer], ...(roles.planArbiter ? [['PLAN_ARBITER', roles.planArbiter]] : [])]
  const modelProblems = requireRoleModels(activeRoles)
  if (modelProblems.length > 0) fail(modelProblems.join('\n'))
  const engineProblems = checkRoleEngines(activeRoles.map(([, role]) => role))
  if (engineProblems.length > 0) fail(engineProblems.join('\n'))
  if (activeRoles.some(([, role]) => role.provider === 'opencode')) {
    try { await readProcessTable() } catch (error) {
      fail(`看门狗读不到进程表：${error.message}\n  请在能运行 ${process.platform === 'win32' ? 'PowerShell 和 WMI' : 'ps'} 的终端里启动。`)
    }
  }
  let mailConfig = null
  try {
    mailConfig = loadMailConfig(options.notifyConfig)
    process.stdout.write(mailConfig ? `邮件通知：${mailConfig.to.join('、')}\n` : `邮件通知未启用：找不到 ${options.notifyConfig}。\n`)
  } catch (error) {
    process.stderr.write(`⚠ ${error.message}。本次不发邮件。\n`)
  }

  installInterruptHandler(survivors => {
    process.stderr.write(`${stoppedNote(survivors)}文档的改动保留在工作区；评审前的原文和各轮记录在 ${LOGS}/ 下这次的记录目录里。\n`)
  })

  // The fallback's service and model, checked once, up front: a problem only
  // means a review that needs the user goes straight to the mail.
  let fallback = { problem: '已关闭（--fix-rounds 0）' }
  for (const note of options.deprecated) process.stderr.write(`⚠ ${note}\n`)
  if (options.fixRounds > 0) {
    try {
      const settings = fallbackSettings({
        flags: { provider: options.fallbackProvider, model: options.fallbackModel, server: options.opencodeServer }, user: readUserConfig(options.notifyConfig),
      })
      fallback = await prepareProvider({ settings, directory: realpathSync.native(root) })
      if (!fallback.problem) process.stdout.write(`兜底会话：${fallback.describe}（${fallback.label}，${settings.providerSource}）\n`)
    } catch (error) {
      fallback = { problem: error.message }
    }
    if (fallback.problem) process.stderr.write(`⚠ ${fallback.problem}。评审需要处理时无法交给兜底会话。\n`)
  }
  const run = newRunId()

  const { results, halted } = await refineEntries(entries, {
    log: text => process.stdout.write(text),
    refineOne: async entry => {
      const result = await refineSpec(options, specDeps(options, entry.prepared, fallback, run))
      if (result.fallbackRounds.length && result.paths?.reportFile && existsSync(result.paths.reportFile)) {
        appendFileSync(result.paths.reportFile, `\n${fallbackReportSection(result.fallbackRounds, result.earlierRuns, result.session, fallback.label)}${tradeoffReportSection(result.tradeoffs)}`)
      }
      if (result.convergence && result.paths?.reportFile && existsSync(result.paths.reportFile)) {
        appendFileSync(result.paths.reportFile, `\n## 评审不收敛\n\n${result.stopReason}\n`)
      }
      // Now, before the next spec's review can change a shared --also document.
      const hashes = documentHashes([...entry.prepared.documents, `${result.spec}/${REPORT_FILE}`], result.repo)
      return { ...result, label: entry.target.label, hashes, continueCommand: options.continueCommand ?? refineCommand(options, result.shown) }
    },
  })
  if (options.resultsFile) writeFileSync(options.resultsFile, `${JSON.stringify(resultsRecord(results), null, 2)}\n`)

  // One reviewed spec gets the plain single-run mail, however it was selected;
  // only a real batch sends the summary. Every session that waits for the user
  // has stopped and summed up by now (refineSpec), so the mail is the last step.
  const single = results[0]
  const mail = results.length > 1
    ? batchMail(results, `[${loadConfig(root).name}]`, halted, fallback.runRound ? fallback : null)
    : mailFor({ title: single.title, spec: single.shown, result: single.result, outcome: single.outcome,
      problems: single.problems, reportFile: single.reportFile, runDir: single.runDir, logFile: single.logFile,
      durationMs: single.durationMs, rounds: single.rounds, decisions: single.decisions,
      tag: `[${loadConfig(single.repo ?? root).name}]`, diffCommand: single.diffCommand, fallbackRounds: single.fallbackRounds, tradeoffs: single.tradeoffs,
      session: single.result === 'approved' ? null : single.session, endpoint: fallback.endpoint ?? null, handedOver: single.handedOver,
      noHandover: single.noHandover, stopReason: single.stopReason, continueCommand: single.continueCommand,
      ...(fallback.sessionLines ? { sessionLinesOf: fallback.sessionLines } : {}) })
  process.stdout.write(`\n${mail.subject}\n\n${mail.text}\n`)
  const overall = worstResult(results)
  if (overall === 'approved' && !options.successMail) process.stdout.write('（全部通过，按 --no-success-mail 不发邮件。）\n')
  else if (mailConfig) {
    try {
      await sendMail(mailConfig, mail)
      process.stdout.write('✉ 已发送邮件通知。\n')
    } catch (error) {
      process.stderr.write(`⚠ 邮件发送失败：${error.message}\n`)
    }
  }
  // Claude reopens the first session that waits for the user in this terminal,
  // Kimi writes its summary into it; OpenCode summed up before the mail.
  const takeover = results.find(result => result.result !== 'approved' && result.session && result.handedOver && result.session.stopped !== false)
  if (takeover && fallback.afterMail) await fallback.afterMail(takeover.session, takeover.repo)
  process.exit(EXIT_CODES[overall])
}

// --results-file, for refine-and-run: each spec's result and the hashes of its
// documents and report taken right after its own review, so a wrapper commits
// exactly what was reviewed (a later spec or the handover may edit them).
export function resultsRecord(results) {
  return results.map(result => ({
    label: result.label, repo: result.repo ?? null, spec: result.spec ?? null, result: result.result, hashes: result.hashes ?? {},
  }))
}

// The command that reviews one spec again, as the user typed its options.
// --fresh is left out on purpose: repeating it would hide the convergence check.
export function refineCommand(options, shown) {
  return ['refine-plan', shown, ...(options.maxRounds !== DEFAULT_MAX_ROUNDS ? ['--max-rounds', String(options.maxRounds)] : []),
    ...(options.maxTotalRounds !== DEFAULT_MAX_TOTAL_ROUNDS ? ['--max-total-rounds', String(options.maxTotalRounds)] : []),
    ...(options.maxGrowth !== DEFAULT_MAX_GROWTH ? ['--max-growth', String(options.maxGrowth)] : []),
    ...(options.planEditor ? ['--plan-editor', options.planEditor] : []),
    ...(options.planReviewer ? ['--plan-reviewer', options.planReviewer] : []),
    ...(options.planArbiter ? ['--plan-arbiter', options.planArbiter] : []),
    ...(options.agyModel ? ['--agy-model', options.agyModel] : []),
    ...(options.agyEffort ? ['--agy-effort', options.agyEffort] : []),
    ...options.also.flatMap(path => ['--also', path])].join(' ')
}

// The real side effects of refineSpec() for one prepared spec. The session
// works in the plan's repository and may edit only the documents in scope and
// its answer files; the answers of this run and spec have a directory of their own.
function specDeps(options, prepared, fallback, run) {
  const { repo, spec, shown, documents, title } = prepared
  let repoConfig = { name: basename(repo), machineNotes: [], requiredEnv: {}, autopilot: { stopFor: [], externalMilestones: [] } }
  try { repoConfig = loadConfig(repo) } catch { /* a broken file must not hide the review */ }
  const number = /^(\d+)-/u.exec(basename(spec))?.[1]
  const label = number ? `M${Number(number)}` : basename(spec)
  const rerunCommand = refineCommand(options, shown)
  const continueCommand = options.continueCommand ?? rerunCommand
  const answerDir = join(repo, LOGS, 'fallback', run, basename(spec))
  const { endpoint = null, settings = null } = fallback
  const stamp = () => new Date().toISOString().replace(/[:.]/gu, '-')
  const git = args => spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true })
  return {
    fallbackProblem: fallback.problem ?? null, fallbackLabel: fallback.label, label,
    refineOnce: () => refineOnce(options, prepared),
    convergence: () => convergenceProblem(reviewHistory(spec, repo), {
      maxTotalRounds: options.maxTotalRounds, maxGrowth: options.maxGrowth, bytes: documentBytes(documents, repo),
      spec, planSize: repoConfig.planSize ?? DEFAULT_PLAN_SIZE,
    }),
    notReviewed: outcome => ({
      repo, spec, shown, title, outcome, problems: [], reportFile: null, runDir: null, logFile: null, durationMs: 0, rounds: [], decisions: [],
      paths: { logFile: null, runDir: null, reportFile: null },
      diffCommand: repo === realpathSync.native(root) ? `git diff -- ${spec}` : `git -C ${relative(realpathSync.native(root), repo).split(sep).join('/')} diff -- ${spec}`,
    }),
    context: result => ({
      title, spec, repo, documents, outcome: result.outcome, problems: result.problems,
      reportFile: result.paths?.reportFile ?? null, runDir: result.paths?.runDir ?? null, logFile: result.paths?.logFile ?? '(none)',
      continueCommand, rerunCommand, machineNotes: repoConfig.machineNotes, history: reviewHistory(spec, repo),
      autopilot: options.autopilot, stopFor: repoConfig.autopilot?.stopFor ?? [], prompt: fallback.prompt,
    }),
    markFresh: () => markFresh(spec, repo),
    decisionSlot: round => decisionSlot(answerDir, round),
    runFallback: async ({ prompt, session, slot }) => {
      const controller = new AbortController()
      const promise = fallback.runRound({
        session, prompt, slot, nexts: FIX_DECISIONS, timeoutMs: options.fallbackTimeoutMinutes * 60_000, signal: controller.signal,
        logFile: join(repo, LOGS, `fallback-${basename(spec)}-${stamp()}.log`),
        create: {
          title: sessionTitle({ repo: repoConfig.name, label, purpose: 'plan 评审兜底' }),
          directory: repo, model: settings.model, agent: settings.agent,
          metadata: { source: 'opencode-workflows', command: 'refine-plan', run, spec: shown },
          permissions: unattendedRules({ directory: repo, editable: documents, answerDir }),
          environment: sessionEnvironment(Object.keys(repoConfig.requiredEnv), process.env),
        },
        onSession: created => recordSession(join(repo, LOGS, 'fallback-sessions.jsonl'), {
          command: 'refine-plan', run, spec: shown, sessionId: created.id, title: created.title, directory: created.directory,
          provider: fallback.id, server: endpoint?.url ?? null, model: fallback.id === 'opencode' ? modelLabel(settings.model) : (settings.agyModel ?? null),
        }),
      })
      // Ctrl+C: cancel this session's execution through the service before
      // exiting; the main flow then never resumes (the handler exits).
      const untrack = trackCancel(async () => {
        controller.abort()
        const result = await promise
        if (result.session) {
          process.stderr.write(`${result.stopped ? '已取消' : '⚠ 没能确认已取消'}兜底会话 ${result.session.id} 的自动执行（会话保留）：${result.stopDetail ?? ''}\n`)
        }
      })
      const result = await promise
      untrack()
      return controller.signal.aborted ? new Promise(() => {}) : result
    },
    handover: async session => {
      const controller = new AbortController()
      const promise = fallback.handover({
        session, continueCommand, rules: humanRules({ directory: repo, editable: documents }), signal: controller.signal,
        timeoutMs: Math.min(10, options.fallbackTimeoutMinutes) * 60_000,
        logFile: join(repo, LOGS, `fallback-handover-${basename(spec)}-${stamp()}.log`),
      })
      const untrack = trackCancel(async () => { controller.abort(); await promise })
      const result = await promise
      untrack()
      return controller.signal.aborted ? new Promise(() => {}) : result
    },
    snapshot: () => worktreeSnapshot(repo),
    stray: (before, after) => strayChanges(before, after, documents, spec),
    head: () => git(['rev-parse', 'HEAD']).stdout?.trim() ?? null,
    now: () => Date.now(),
    log: text => process.stdout.write(text),
  }
}

if (isMain(import.meta.url)) {
  main().catch(error => fail(error.message))
}
