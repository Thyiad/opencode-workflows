#!/usr/bin/env node
// Runs run-milestones hands-off in the current repository and reports the outcome by email.
//
//   1. Run the runner with the given arguments (--only/--from/…), always with
//      --push.
//   2. Success: email ✅ with the milestones completed, the commits pushed and
//      the time spent.
//   3. Failure: hand it to an OpenCode fallback session on the user's shared
//      service (fallback.mjs). It investigates, fixes what it safely can and
//      writes a structured decision, on which this script re-runs the runner:
//        accept   only the environment was at fault and no file changed since
//                 the independent review approved: STATUS stays APPROVED, the
//                 runner skips the agent, re-runs acceptance and commits. The
//                 runner's acceptance is the first complete run (the agents run
//                 focused checks only), so a failure there counts as a defect
//                 until the log proves an environment cause
//        review   the session changed code: STATUS is cleared and the runner
//                 re-runs with --review, so the opencode reviewer re-reviews everything
//        resume   the implementation is unfinished: STATUS cleared, --resume
//        give-up  stop
//      At most --fix-rounds rounds per milestone (default 2); a later round
//      continues the same session with the new failure.
//      Fixed: the runner commits and pushes, email ✅ with what the session fixed.
//      Not fixed: the session stops working on its own and sums up what the
//      user has to decide (unless --no-handover), then email ❌ with the root
//      cause, what the user has to do and how to open the session on the
//      paired phone or desktop. Nothing waits for a terminal: the command exits
//      and the session stays on the service.
//
// Success is read from git, never from the session's words: every milestone in
// scope must have STATUS=APPROVED committed in HEAD, and HEAD must equal its
// upstream. The session never commits or pushes (HEAD moving during a round
// stops the run); the runner does both after its own acceptance run. `accept`
// is downgraded to `review` when the working tree changed during the round, so
// no change reaches a commit unreviewed.
//
//   run-milestones-auto --only 23
//   run-milestones-auto --only 23,24            # exactly these two
//   run-milestones-auto --from 23 --to 26 --fix-rounds 1
//
// Own options; everything else is passed to the runner:
//   --fix-rounds <n>                 fallback rounds per milestone (default 2; 0 = never)
//   --fallback-timeout-minutes <n>   one round (default 60); --claude-timeout-minutes is its old name
//   --fallback-model <provider/model>  the session's model (see fallback.mjs for the precedence)
//   --opencode-server <url>          the OpenCode service (default: the registered background service)
//   --config <file>                  the user settings, mail and fallback (default ~/.opencode-workflows/config.env)
//   --fallback-provider <name>       who falls back this time: opencode, claude or kimi
//   --no-handover                    no handover summary; the session keeps its unattended permissions
//   -h, --help                       usage (USAGE below, in Chinese for the user)
// --dry-run and --report only call the runner.
//
// Mail settings: see notify-mail.mjs. They are read here and passed to
// the mailer only, never put into process.env, so neither the runner, opencode
// nor the fallback session can see them. Without the file everything runs, without email.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain, loadConfig, repoRootOf } from './config.mjs'
import {
  DEFAULT_TIMEOUT_MINUTES, decisionSlot, fallbackSettings, humanRules, modelLabel,
  recordSession, runId as newRunId, sessionEnvironment, sessionLines, sessionTitle, unattendedRules,
} from './fallback.mjs'
import { PROMPTS, prepareProvider } from './fallback-provider.mjs'
import { DEFAULT_CONFIG_FILE, loadMailConfig, sendMail } from './notify-mail.mjs'
import { continueSelection, formatDuration, listMilestones, milestoneTitle, protectedBranch, selectMilestones, statusOf, stopTrees, summarizeTimings, targetOf } from './run-milestones.mjs'
import { tradeoffLines, tradeoffsOf } from './tradeoffs.mjs'
import { autopilotEnabled, readUserConfig } from './user-config.mjs'

// The repository this run works on (the current directory's), and the runner
// next to this file in the package.
const root = repoRootOf()
const runnerScript = join(dirname(fileURLToPath(import.meta.url)), 'run-milestones.mjs')
const logsDir = join(root, '.milestone-logs')
const timingsFile = join(logsDir, 'timings.jsonl')
const DEFAULT_MAIL_TAG = '[opencode-workflows]'
// Older imports of these from here keep working (run-gated-stages' security review still uses Claude Code).
export { MIN_CLAUDE_VERSION, claudeVersionSupported, resolveClaudeBin } from './claude.mjs'

export const USAGE = `用法：run-milestones-auto [驱动脚本的参数] [本脚本的参数]

在当前仓库无人值守地跑 run-milestones（总是带 --push），结束后发邮件：
  成功       邮件「✅ 成功」：完成的里程碑、推送的提交、耗时
  失败       交给 OpenCode 兜底会话（在你已配对的 OpenCode 服务上）分析修复，按它的结论重跑驱动脚本：
               accept 重新验收 / review 重新审查 / resume 继续实现 / give-up 放弃
    修好了   驱动脚本重新验收、提交并推送，邮件「✅ 成功（兜底修复后）」写明兜底会话做了什么
    没修好   会话停止自动修改，整理出要你决定的问题、选项和建议；邮件「❌ 失败：根因」写明
             会话标题、会话 ID、项目目录和打开方式：在已配对的手机或电脑上打开同一个会话继续
  是否成功只看 git：范围内每个里程碑的 STATUS 在 HEAD 里是 APPROVED，且 HEAD 已推送。
  兜底会话不提交、不推送；人工处理后按邮件里「修好后继续」的命令重跑，照常重新审查、验收再提交。

驱动脚本的参数（原样转给 run-milestones.mjs，见它开头的注释）：
  --only NN（可以写多个：--only 23,24 或 --only 23-26,29）、--from NN、--to NN、--resume、--review、
  --allow-dirty、--agent-timeout-hours 等；--only、--from、--to 一起用时取交集
  --dry-run、--report 只调用驱动脚本，不修复、不发邮件

本脚本的参数：
  --fix-rounds <n>                    每个里程碑最多几轮兜底修复（默认 2；0 = 不修，只发邮件）
  --fallback-timeout-minutes <n>      一轮兜底的时间上限（默认 ${DEFAULT_TIMEOUT_MINUTES}）；旧名 --claude-timeout-minutes 仍可用
  --fallback-model <provider/model>   兜底会话的模型（优先级见下）
  --opencode-server <url>             兜底会话所在的 OpenCode 服务（默认：桌面端登记的后台服务）
  --config <文件>                     用户配置（邮件、兜底和角色引擎，默认 ~/.opencode-workflows/config.env）；旧名 --notify-config 仍可用
  --fallback-provider <名字>          这次用谁兜底：opencode（默认）、claude、kimi 或 agy；平时写在 config.env 的 FALLBACK_PROVIDER；旧名 --fixer 仍可用
  --no-handover                       放弃后不让会话整理交接摘要，会话保持无人值守时的权限
  --autopilot                         默认关闭。失败时让兜底会话把实现和审查里的取舍点自己定下：写进里程碑目录的 NOTES.md，
                                      并记入邮件的「自动定的取舍」；改服务器、碰密钥和线上数据、需求相悖、改或推翻已定的决定、
                                      真正的安全风险、命中 autopilot.stopFor 的主题仍然交给你
  -h, --help                          显示本说明

例子：
  run-milestones-auto --only 23
  run-milestones-auto --only 23,24
  run-milestones-auto --from 23 --to 26 --fix-rounds 1
  run-milestones-auto --only 23 --fallback-model gogogo/claude-opus-5-5

兜底会话：
  用谁    --fallback-provider > 环境变量 OPENCODE_WORKFLOWS_FALLBACK_PROVIDER > config.env 的 FALLBACK_PROVIDER >
          默认 opencode；也可以是 claude（claude -p）、kimi（kimi -p）或 agy（agy -p）。以下两项只对 opencode 生效。
  服务    --opencode-server（密码用 OPENCODE_PASSWORD）> 环境变量 OPENCODE_WORKFLOWS_SERVER > config.env 的 OPENCODE_SERVER >
          OpenCode 桌面端登记的后台服务（~/.local/state/opencode/service.json）。不会自己启动服务。
  模型    --fallback-model > 环境变量 OPENCODE_WORKFLOWS_FALLBACK_MODEL > config.env 的 FALLBACK_MODEL >
          默认 gogogo/claude-opus-5-5。主流程各角色的模型不受影响。
  每一轮的提示词和过程在 .milestone-logs/fallback-*.log，创建过的会话记在 .milestone-logs/fallback-sessions.jsonl。

用户配置放在所有仓库之外（Windows：%USERPROFILE%\\.opencode-workflows\\config.env），邮件和兜底共用，一行一个 KEY=VALUE：
  SMTP_USER=<QQ 号>@qq.com
  SMTP_PASS=<QQ 邮箱的授权码，不是 QQ 密码>
  MAIL_TO=<收件地址>             可选，默认同 SMTP_USER；多个用逗号分隔
  FALLBACK_PROVIDER=opencode     可选：opencode、claude、kimi 或 agy
  授权码：QQ 邮箱网页版 → 设置 → 账户 → POP3/IMAP/SMTP 服务 → 开启 → 生成授权码
  试发一封：opencode-workflows-mail --test
没有这个文件或没写 SMTP_USER、SMTP_PASS 时照常运行，只是不发邮件。
详见根 README「兜底会话」。
`

export function parseArgs(argv) {
  const options = { fixRounds: 2, fallbackTimeoutMinutes: DEFAULT_TIMEOUT_MINUTES, fallbackProvider: null, fallbackModel: null, opencodeServer: null,
    notifyConfig: DEFAULT_CONFIG_FILE, handover: true, autopilot: false, autopilotFlag: null, help: false, runnerArgs: [], deprecated: [] }
  const value = index => {
    if (argv[index] === undefined) throw new Error(`${argv[index - 1]} 需要一个值`)
    return argv[index]
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--fix-rounds') options.fixRounds = Number(value(++index))
    else if (arg === '--fallback-timeout-minutes') options.fallbackTimeoutMinutes = Number(value(++index))
    else if (arg === '--claude-timeout-minutes') {
      options.fallbackTimeoutMinutes = Number(value(++index))
      options.deprecated.push('--claude-timeout-minutes 已改名为 --fallback-timeout-minutes（旧名仍然有效）')
    } else if (arg === '--fallback-model') options.fallbackModel = value(++index)
    else if (arg === '--opencode-server') options.opencodeServer = value(++index)
    else if (arg === '--config' || arg === '--notify-config') {
      options.notifyConfig = resolve(value(++index))
      options.runnerArgs.push('--config', options.notifyConfig)
    }
    else if (arg === '--fallback-provider') options.fallbackProvider = value(++index)
    else if (arg === '--fixer') {
      options.fallbackProvider = value(++index)
      options.deprecated.push('--fixer 已改名为 --fallback-provider（旧名仍然有效）')
    }
    else if (arg === '--no-handover') options.handover = false
    else if (arg === '--autopilot') { options.autopilot = true; options.autopilotFlag = true }
    else if (arg === '--no-autopilot') { options.autopilot = false; options.autopilotFlag = false }
    else if (arg === '-h' || arg === '--help') options.help = true
    else options.runnerArgs.push(arg)
  }
  if (!Number.isInteger(options.fixRounds) || options.fixRounds < 0) throw new Error('--fix-rounds 需要非负整数')
  if (!Number.isFinite(options.fallbackTimeoutMinutes) || options.fallbackTimeoutMinutes <= 0) throw new Error('--fallback-timeout-minutes 需要正数')
  return options
}

// The first run keeps the user's own --resume/--review; a re-run carries the
// flag for the session's decision instead. --push is always on.
export function runnerArgsFor(baseArgs, mode = null) {
  const args = baseArgs.filter(arg => arg !== '--push' && (mode === null || (arg !== '--resume' && arg !== '--review')))
  if (mode === 'review' || mode === 'resume') args.push(`--${mode}`)
  return [...args, '--push']
}

const valueOfFlag = (runnerArgs, flag) => {
  const index = runnerArgs.indexOf(flag)
  return index >= 0 ? runnerArgs[index + 1] : null
}

export function milestonesInScope(runnerArgs, milestones) {
  return selectMilestones(milestones, {
    only: valueOfFlag(runnerArgs, '--only'), from: valueOfFlag(runnerArgs, '--from'), to: valueOfFlag(runnerArgs, '--to'),
  })
}

// --only or --to narrows the run, so "--from NN" would no longer stay inside it.
export const isRestricted = runnerArgs => runnerArgs.includes('--only') || runnerArgs.includes('--to')

// The runner ends every failure with "✗ <message>" and, when a milestone was
// involved, "修好后从这里继续：run-milestones --from NN" (or
// "--only NN,…" when the run was restricted by --only/--to).
export function parseFailure(output) {
  const lines = String(output).split(/\r?\n/u)
  const message = lines.findLast(line => line.startsWith('✗ '))?.slice(2).trim() ?? null
  const number = lines.map(line => /修好后从这里继续：.*--(?:from|only) (\d{2,})\b/u.exec(line)?.[1]).findLast(Boolean) ?? null
  return { message, number }
}

// The runner's own failed push, "git push 失败：…" (pushFailureMessage in
// run-milestones.mjs keeps it at the start of the line): the commits are made and
// pushing again is safe. A push the runner refused (a protected branch) does not
// start that way, and is not pushed here either.
export const isPushFailure = message => /^git push\b/u.test(message ?? '')

// ---- the fallback session -----------------------------------------------------

export const DECISIONS = ['accept', 'review', 'resume', 'give-up']

const fence = text => ['```', String(text).trimEnd() || '(empty)', '```'].join('\n')

function failureSection(context) {
  const { failure, runnerLog, statusPath, workingStatus, attempts, tail, gitStatus } = context
  const lines = [
    `- Runner's verdict: \`✗ ${failure.message ?? '(no ✗ line)'}\``,
    runnerLog
      ? `- Runner log of this attempt: \`${runnerLog.path}\` (${(runnerLog.bytes / 1_048_576).toFixed(1)} MB): the whole opencode session (implementer and reviewer) plus the acceptance commands' output. Read it with \`tail -n 300\` and \`grep -n\`, never whole.`
      : '- No runner log was written for this attempt (it failed before the agent or the acceptance commands started).',
    `- \`${statusPath}\` in the working tree: ${workingStatus === null ? 'missing' : `\`${workingStatus}\``}`,
  ]
  if (attempts.length) {
    lines.push('- Attempts recorded in `.milestone-logs/timings.jsonl`:')
    for (const entry of attempts) lines.push(`  - ${entry.startedAt}: ${entry.result}, agent ${formatDuration(entry.agentMs ?? 0)}, acceptance ${formatDuration(entry.acceptanceMs ?? 0)}`)
  }
  lines.push('- Last lines of the runner\'s output:', '', fence(tail), '', '- `git status --short`:', '', fence(gitStatus || '(clean)'))
  return lines
}

// What the fixer is told to protect and to know for one milestone. The session
// works in this repository; for a cross-repository milestone it works in the
// target too, so the target's protected documents count as well (named from
// here) and both repositories' machine notes apply (they describe the same machine).
export function fixRules({ root, rootConfig, target, targetConfig = null }) {
  const protectedDocs = [...rootConfig.protectedDocs]
  if (target.cross && targetConfig) {
    const prefix = relative(root, target.cwd).split(sep).join('/')
    protectedDocs.push(`${prefix}/specs/**/plan.md`, `${prefix}/specs/00-conventions.md`, ...targetConfig.protectedDocs.map(doc => `${prefix}/${doc}`))
  }
  const machineNotes = [...new Set([...rootConfig.machineNotes, ...(target.cross && targetConfig ? targetConfig.machineNotes : [])])]
  return { protectedDocs, machineNotes }
}

// Never edited by the fallback, whatever the repository adds.
export const ALWAYS_PROTECTED = ['specs/**/plan.md', 'specs/00-conventions.md']

// The prompt of the first round. Later rounds continue the same session and get
// followUpPrompt() instead.
export function fixPrompt(context) {
  const { milestone, target, round, maxRounds, runnerCommand, repoRoot, runnerPath = 'run-milestones.mjs', protectedDocs = [], machineNotes = [], slot, prompt = PROMPTS.opencode } = context
  const protectedList = [...ALWAYS_PROTECTED, ...protectedDocs].map(item => `\`${item}\``)
  return [
    `# Unattended milestone fix: ${milestone.name}`,
    '',
    `You were started by \`run-milestones-auto\` because the milestone runner \`run-milestones\` failed. ${prompt.where} Investigate, fix what you safely can, verify, then write your structured answer (see "Your answer"). The wrapper acts on \`next\` and emails your text fields to the user.`,
    '',
    '## The failure',
    '',
    `- Command: \`${runnerCommand}\` in \`${repoRoot}\``,
    `- Milestone: ${milestone.title} — \`${milestone.rel}/plan.md\``,
    ...(target.cross ? [`- Cross-repository milestone: the agent works in \`${target.cwd}\` on \`${target.spec}\`, and its STATUS lives there.`] : []),
    ...failureSection(context),
    '',
    '## How the runner works',
    '',
    `Read the header comment of \`${runnerPath}\` (the runner).` + ' In short: for a milestone whose STATUS is not `APPROVED` it runs the opencode implementer, who implements, runs impact-scoped checks, has an independent reviewer approve and then writes `APPROVED` into STATUS. For a milestone whose STATUS is `APPROVED` but not committed it skips the agent and runs the acceptance commands (the ```bash block under `## 验收命令` in plan.md) itself. Only when all of them pass does it commit (`git add -A`) and push.',
    '',
    'The runner owns final acceptance (`Final acceptance owner: run-milestones.` in the agent prompt): during implementation and review only focused checks ran, so the runner\'s acceptance run is usually the first time the complete block, full CI included, ran on this code. A failing acceptance command is therefore a real defect in the milestone until the log proves otherwise; do not assume it is environmental because the review approved.',
    '',
    '## Choose `next`',
    '',
    '- `accept`: the implementation was finished and approved by the independent review, and the failure was environmental or transient and is gone now: the failing command passes when you rerun it unchanged, or the log shows one of the known environment causes of this machine. You changed no file in the repository, and the log shows no code change after the reviewer\'s approval. STATUS must contain exactly `APPROVED`; write it only when the log proves the review approved and just the runner\'s acceptance run failed. The runner then re-runs the acceptance commands and commits. If files did change during your round, the wrapper treats `accept` as `review`.',
    '- `review`: you changed code or tests to fix the failure, or the run stopped during the independent review. The wrapper clears STATUS and re-runs with `--review`: the opencode implementer starts with an independent review of all uncommitted changes (yours included), repairs what the reviewer finds, and the runner re-runs acceptance. Before answering, run the acceptance commands that failed (or the narrowest commands that cover your change) and make sure they pass.',
    '- `resume`: the implementation itself is unfinished (the agent timed out, crashed or stopped before completing plan.md). The wrapper clears STATUS and re-runs with `--resume`; a fresh agent finishes the work. Do not implement the rest of the plan yourself.',
    '- `give-up`: you cannot fix it safely, or the fix needs the user: a decision, a credential, a desktop application to close, a system or security setting, a conflict between plan.md and reality. Put the exact steps in `userActions`.',
    '',
    `This is round ${round} of at most ${maxRounds}. After \`give-up\` or the last round the user takes over this very session, ${prompt.takeoverWhere}.`,
    '',
    '## Rules',
    '',
    '- Never `git commit`, `push`, `reset`, `checkout`/`restore`, `stash` or `clean`, and never discard uncommitted changes: they are the milestone\'s work. The runner commits; a commit made in this session stops the whole run.',
    '- Do not weaken, skip, delete or loosen tests or acceptance commands: no `.skip`, no filters, no longer timeouts or added retries that hide a failure, no empty tests. Fix the cause.',
    `- Do not edit ${protectedList.slice(0, -1).join(', ')} or ${protectedList.at(-1)}. Follow \`specs/00-conventions.md\`; read it first.`,
    '- Do not kill, close or restart the user\'s desktop applications (editors, browsers, Docker Desktop, the OpenCode app and the like), and do not change system or security settings (icacls integrity labels or ACLs, Defender, firewall, services, registry). If the fix needs that, say exactly what in `userActions` and choose `give-up`.',
    '- Do not start commands that never end (watch mode, dev servers, interactive tools). Run long commands in the foreground with a generous timeout (pass a `timeout` of 3600000 to the shell tool for a full test suite).',
    '- Read big logs with grep/tail, not whole.',
    '- Never copy secrets (keys, tokens, passwords, connection strings with passwords) into files or into your answer.',
    '- Do not decide product requirements for the user: when the plan and reality disagree, explain the options in `userActions`.',
    '',
    ...(context.autopilot ? autopilotFixSection(context) : []),
    prompt.sessionNote,
    ...(machineNotes.length > 0 ? ['## Known facts about this machine', '', ...machineNotes.map(note => `- ${note}`), ''] : []),
    prompt.answer({ slot, nexts: DECISIONS, tradeoffs: Boolean(context.autopilot) }),
  ].join('\n')
}

// Added to the prompt with --autopilot: the session may settle trade-offs
// itself, but every one goes into the milestone's NOTES.md and back in `tradeoffs`.
export function autopilotFixSection(context) {
  const { target, stopFor = [] } = context
  const notes = `${target.spec}/NOTES.md`
  return [
    '## Autopilot is on',
    '',
    'The user started this run with `--autopilot` and is not available. For this run the rules about decisions change: when the failure comes down to a choice between acceptable technical options (the review keeps bouncing the milestone at the same place, two ways to satisfy the plan, a rare failure window that would need new machinery), you settle it yourself instead of choosing `give-up`.',
    '',
    `- Pick the simplest option that keeps the plan's stated goals and its acceptance commands. Record it in \`${notes}\` (create the file if it is missing, append and never rewrite what is there) under the heading \`## 自动定的取舍\`: the stuck point, what was chosen, why. The runner commits that file with the milestone.`,
    '- Every trade-off also goes into `tradeoffs` of your answer as { point, choice, reason }, the same content as in the file: the wrapper copies them into the email. A round that edits the notes file without `tradeoffs`, or returns `tradeoffs` without editing the file, is not accepted and the run stops.',
    '- Keeping a recorded decision is a trade-off you settle yourself: when plan.md, `specs/00-conventions.md` or a design document already records a decision, keep it unchanged and record that like any other trade-off. Only changing or reversing such a decision is `give-up`.',
    '- "Security" here means a real risk: users could see data outside their scope, permissions get wider, credentials or secrets leak, data is lost, or money is involved. Keeping existing behaviour unchanged, or narrowing it, is not a security question: settle it. So is a review that keeps bouncing on a race window between two reads whose worst outcome is a smaller result or an over-cautious error, never data outside the scope: accept that window and record it.',
    '- Still `give-up`, never settle yourself: anything that needs a change to a server, its configuration, a deployment or online data; credentials, secrets or money; a real security risk as defined above that you are not sure how to avoid; a conflict between plan.md and the requirement or design documents it relies on (what to build is the user\'s decision); changing or reversing a recorded decision; a desktop application to close or a system or security setting.',
    '- Never settle a trade-off by weakening the plan: no dropped or loosened acceptance commands, tests or scope. Cutting scope is the user\'s decision.',
    ...(stopFor.length > 0 ? [`- Topics the user always keeps for themselves (\`autopilot.stopFor\`): ${stopFor.map(topic => `\`${topic}\``).join(', ')}. If the failure touches one of them, choose \`give-up\`.`] : []),
    '',
  ]
}

export function followUpPrompt(context) {
  const { round, maxRounds, runnerCommand, previous, slot, prompt = PROMPTS.opencode } = context
  const applied = previous.applied && previous.applied !== previous.decision?.next
    ? ` The wrapper applied it as \`${previous.applied}\`: ${previous.note}` : ''
  return [
    `# Round ${round} of ${maxRounds}: the re-run failed again`,
    '',
    `You answered \`next: ${previous.decision?.next}\`.${applied} The wrapper then ran \`${runnerCommand}\`, and it failed again:`,
    '',
    ...failureSection(context),
    '',
    'Same job, rules and machine facts as before. If this is the same root cause and you cannot fix it for good, choose `give-up` and tell the user exactly what to do. This round answers in a new file with a new nonce:',
    '',
    prompt.answer({ slot, nexts: DECISIONS, tradeoffs: Boolean(context.autopilot) }),
  ].join('\n')
}

// ---- reports ----------------------------------------------------------------

const label = milestones => {
  const names = milestones.map(item => `M${Number(item.number)}`)
  if (names.length === 0) return '里程碑'
  return names.length > 3 ? `${names[0]}–${names.at(-1)}` : names.join('、')
}
const oneLine = (text, max = 60) => {
  const line = String(text ?? '').replace(/\s+/gu, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
const resultLabel = { committed: '✓ 已提交', failed: '✗ 失败', timeout: '⏱ 超时', interrupted: '■ 手动中断' }
const nextLabel = { accept: 'accept（重新验收）', review: 'review（重新审查）', resume: 'resume（继续实现）', 'give-up': 'give-up（放弃）' }
const time = ms => new Date(ms).toLocaleString('zh-CN', { hour12: false })

function timingLines(report) {
  const lines = report.timings.rows.map(row => `  ${row.milestone}  ${row.attempts} 次  实现与审查 ${formatDuration(row.agentMs)}  验收 ${formatDuration(row.acceptanceMs)}  合计 ${formatDuration(row.totalMs)}  ${resultLabel[row.result] ?? row.result}`)
  const fallbackMs = report.rounds.reduce((sum, round) => sum + round.durationMs, 0)
  if (report.rounds.length) lines.push(`  兜底会话分析修复 ${report.rounds.length} 轮，${formatDuration(fallbackMs)}`)
  lines.push(`  总用时 ${formatDuration(report.finishedAt - report.startedAt)}（${time(report.startedAt)} → ${time(report.finishedAt)}）`)
  return lines
}

function commitLines(report) {
  const lines = []
  for (const entry of report.commits) {
    lines.push(`推送到 ${entry.upstream ?? '上游'} 的提交${entry.cwd === report.repoRoot ? '' : `（${entry.cwd}）`}：`)
    for (const line of entry.lines) lines.push(`  ${line}`)
  }
  return lines
}

function roundLines(rounds) {
  const lines = []
  for (const round of rounds) {
    const decided = round.decision ? nextLabel[round.decision.next] : '没有结论'
    lines.push(`  第 ${round.number} 轮 · ${round.milestone} · ${decided}${round.applied && round.applied !== round.decision?.next ? ` → 按 ${round.applied} 处理` : ''} · ${formatDuration(round.durationMs)}`)
    if (round.sessionId) lines.push(`    会话：${round.sessionId}`)
    if (round.note) lines.push(`    说明：${round.note}`)
    if (round.error) lines.push(`    错误：${round.error}`)
    if (round.decision) {
      lines.push(`    根因：${round.decision.rootCause}`, `    经过：${round.decision.summary}`)
      if (round.decision.actionsTaken.length) {
        lines.push('    做了：')
        for (const item of round.decision.actionsTaken) lines.push(`      - ${item}`)
      }
    }
    if (round.logFile) lines.push(`    日志：${round.logFile}`)
  }
  return lines
}

export function successReport(report) {
  const done = report.completed.length ? report.completed : report.scope
  const subject = `${report.mailTag ?? DEFAULT_MAIL_TAG} ${label(done)} ✅ 成功${report.rounds.length ? '（兜底修复后）' : ''}`
  const lines = [
    report.completed.length
      ? `里程碑已完成并推送（分支 ${report.branch}）。${report.rounds.length ? '中途失败过，兜底会话修复后通过了驱动脚本自己的审查与验收。' : ''}`
      : `范围内的里程碑都已完成，本次没有需要执行的（分支 ${report.branch}）。`,
    '',
  ]
  if (report.completed.length) {
    lines.push('完成的里程碑：')
    for (const item of report.completed) lines.push(`  ${item.title}（${item.rel}）`)
    lines.push('')
  }
  if (report.arbitrations?.length) {
    lines.push('审查意见经仲裁取舍（请抽查被驳回、降级的意见，并处理需人工决定的问题）：', ...report.arbitrations.map(file => `  ${file}`), '')
  }
  if (report.commits.length) lines.push(...commitLines(report), '')
  if (report.rounds.length) lines.push('兜底会话修复了什么：', ...roundLines(report.rounds), '', ...tradeoffLines(tradeoffsOf(report.rounds)))
  lines.push('耗时（本次运行的全部尝试）：', ...timingLines(report), '', `命令：${report.command}`)
  return { subject, text: `${lines.join('\n')}\n` }
}

export function failureReport(report) {
  const { failed, rounds, session } = report
  const lastDecision = rounds.findLast(round => round.milestone === failed.milestone?.name)?.decision ?? null
  // The session's verdict, else the runner's own "✗" line, else why the wrapper stopped.
  const cause = lastDecision?.rootCause ?? failed.message ?? report.reason ?? '未知原因'
  const resumeCommand = failed.milestone
    ? `run-milestones-auto ${continueSelection(report.scope.map(item => item.number), failed.milestone.number, report.restricted)}`
    : report.command
  const subject = `${report.mailTag ?? DEFAULT_MAIL_TAG} ${label(failed.milestone ? [failed.milestone] : report.scope)} ❌ 失败：${oneLine(cause)}`
  const lines = [
    failed.milestone
      ? `${failed.milestone.title}（${failed.milestone.rel}）没有完成，${rounds.length ? '兜底会话没能修好，' : ''}需要你处理。`
      : '里程碑驱动脚本在开始里程碑之前就失败了，需要你处理。',
    '',
    `根因：${cause}`,
  ]
  if (report.reason && report.reason !== cause) lines.push(`说明：${report.reason}`)
  if (failed.message && failed.message !== cause) lines.push(`驱动脚本报告：✗ ${failed.message}`)
  lines.push('')
  const userActions = lastDecision?.userActions ?? report.userActions ?? []
  lines.push('你需要做的：')
  if (userActions.length) userActions.forEach((item, index) => lines.push(`  ${index + 1}. ${item}`))
  else lines.push('  按上面的原因和下面的日志修好，再按「修好后继续」的命令接着跑。')
  lines.push('')
  if (report.details) lines.push('详情：', ...report.details.split('\n').map(line => `  ${line}`), '')
  if (rounds.length) lines.push('兜底会话已经做了：', ...roundLines(rounds), '', ...tradeoffLines(tradeoffsOf(rounds)))
  lines.push('日志：')
  if (failed.runnerLog) lines.push(`  驱动脚本：${failed.runnerLog}`)
  lines.push(`  耗时记录：${join(report.repoRoot, '.milestone-logs', 'timings.jsonl')}`, '')
  if (session) lines.push(...(report.sessionLines ?? sessionLines)({ session, endpoint: report.endpoint, handedOver: report.handedOver, noHandover: report.noHandover }), '')
  lines.push(`修好后继续：${resumeCommand}`)
  if (failed.milestone) lines.push('  （STATUS 已是 APPROVED 时直接重新验收；改过代码、只差审查时加 --review；接着未完成的实现做加 --resume。都会照常审查、验收后才提交）')
  lines.push('')
  if (report.completed.length) {
    lines.push('本次已完成的里程碑：')
    for (const item of report.completed) lines.push(`  ${item.title}（${item.rel}）`)
    lines.push('')
  }
  if (report.arbitrations?.length) {
    lines.push('已完成的里程碑里，审查意见经仲裁取舍（请抽查被驳回、降级的意见，并处理需人工决定的问题）：', ...report.arbitrations.map(file => `  ${file}`), '')
  }
  if (report.commits.length) lines.push(...commitLines(report), '')
  lines.push('耗时（本次运行的全部尝试）：', ...timingLines(report), '', `命令：${report.command}`)
  return { subject, text: `${lines.join('\n')}\n` }
}

// ---- the loop ---------------------------------------------------------------

// Every side effect goes through `deps` (see createDeps below), so the tests
// drive this loop with fakes. The fallback session goes through
//   fallbackProblem          why there is no fallback (no service, no model), or null
//   decisionSlot(name, n)    { file, nonce } of round n for that milestone
//   runFallback(request)     one round: runRound()'s result
//   handover(session, info)  handover()'s result, after the session stopped
// Resolves { outcome: 'success' | 'failure' | 'interrupted', subject?, text? }.
export async function autoRun(options, deps) {
  const startedAt = deps.now()
  const all = deps.milestones()
  const scope = milestonesInScope(options.runnerArgs, all)
  const repos = [...new Set(scope.map(item => deps.repoOf(item)))]
  const startHeads = new Map(repos.map(cwd => [cwd, deps.head(cwd)]))
  const doneAtStart = new Set(scope.filter(item => deps.status(item) === 'done').map(item => item.name))
  const timingsMark = deps.timingsMark()
  const rounds = []
  const sessions = new Map()
  let mode = null
  let pushRetried = false
  let lastRun = null

  const deliver = async (outcome, extra = {}) => {
    const failedName = extra.failed?.milestone?.name
    const session = failedName ? sessions.get(failedName) ?? null : null
    // Only once the automatic work has stopped: the summary is the session's
    // last word, and nothing writes files while the user takes over.
    let handedOver = null
    if (outcome === 'failure' && session && session.stopped !== false && options.handover) {
      deps.log(`\n→ 兜底会话 ${session.id} 已停止自动修改，请它整理要你决定的问题……\n`)
      handedOver = await deps.handover(session, { continueCommand: extra.continueCommand, milestone: failedName })
      if (handedOver?.title) session.title = handedOver.title
      if (deps.interrupted()) return { outcome: 'interrupted', session }
    }
    const completed = scope.filter(item => !doneAtStart.has(item.name) && deps.status(item) === 'done')
    const report = {
      command: deps.command, repoRoot: deps.repoRoot, mailTag: deps.mailTag, branch: deps.branch(), scope, rounds, startedAt, finishedAt: deps.now(),
      completed,
      arbitrations: completed.map(item => deps.arbitrationOf?.(item) ?? null).filter(Boolean),
      commits: repos
        .map(cwd => ({ cwd, upstream: deps.upstreamName(cwd), lines: deps.commitsSince(cwd, startHeads.get(cwd)) }))
        .filter(entry => entry.lines.length),
      timings: summarizeTimings(deps.timingsSince(timingsMark)),
      session, endpoint: deps.endpoint ?? null, handedOver, noHandover: Boolean(session) && !options.handover, restricted: isRestricted(options.runnerArgs),
      ...(deps.sessionLines ? { sessionLines: deps.sessionLines } : {}),
      ...extra,
    }
    const { subject, text } = outcome === 'success' ? successReport(report) : failureReport(report)
    deps.log(`\n${subject}\n\n${text}\n`)
    if (!deps.sendMail) {
      deps.log('（邮件通知未启用，没有发邮件。）\n')
    } else {
      try {
        await deps.sendMail(subject, text)
        deps.log('✉ 已发送邮件通知。\n')
      } catch (error) {
        deps.log(`⚠ 邮件发送失败：${error.message}\n`)
      }
    }
    return { outcome, subject, text, session, handedOver }
  }

  for (;;) {
    lastRun = await deps.runRunner(runnerArgsFor(options.runnerArgs, mode))
    if (lastRun.interrupted || deps.interrupted()) return { outcome: 'interrupted' }
    const failure = lastRun.code === 0 ? null : parseFailure(lastRun.tail)
    if (!failure) {
      const pending = scope.filter(item => deps.status(item) !== 'done')
      if (pending.length) {
        return deliver('failure', { failed: { milestone: pending[0], message: null }, reason: `驱动脚本报告成功，但 ${pending.map(item => item.name).join('、')} 的 STATUS 在 HEAD 里不是 APPROVED。` })
      }
    }
    // Committed but not pushed: the runner's push failed (it stops right
    // there) or never happened. Push once more; on success carry on.
    const unpushed = repos.filter(cwd => !deps.isPushed(cwd))
    if (unpushed.length && (!failure || isPushFailure(failure.message))) {
      // The runner pushes only past its own --allow-main check, and so does this
      // retry: every repository is checked before the first one is pushed, so a
      // repository on master/main also keeps the others from being pushed halfway.
      const onMain = options.runnerArgs.includes('--allow-main')
        ? []
        : unpushed.map(cwd => ({ cwd, branch: deps.protectedBranch(cwd) })).filter(item => item.branch)
      if (onMain.length) {
        return deliver('failure', {
          failed: { milestone: null, message: null },
          reason: '里程碑已提交，但没有推送：有仓库在 master/main 分支上，没带 --allow-main 不会自动推送（其它仓库也不推，免得只推一半）。',
          details: [...onMain.map(item => `${item.cwd}：当前在 ${item.branch} 分支`), ...(failure ? [`驱动脚本报告：✗ ${failure.message}`] : [])].join('\n'),
          userActions: ['切到开发分支后重跑同一条命令；确实要推到 master/main 时，加 --allow-main 重跑。'],
        })
      }
      const failed = pushRetried ? unpushed.map(cwd => ({ cwd, ok: false, output: '已重试过一次推送' })) : unpushed.map(cwd => ({ cwd, ...deps.push(cwd) })).filter(result => !result.ok)
      pushRetried = true
      if (failed.length) {
        return deliver('failure', {
          failed: { milestone: null, message: failure?.message ?? null },
          reason: '里程碑已提交，但推送失败。',
          details: failed.map(result => `${result.cwd}：${result.output}`).join('\n'),
          userActions: ['检查网络和 git 凭据（远端有新提交时先 git pull --rebase），然后在仓库里运行 git push。'],
        })
      }
      deps.log('✓ 已补推送。\n')
      if (!failure) return deliver('success')
      mode = null
      continue
    }
    if (!failure) return deliver('success')

    const milestone = (failure.number && all.find(item => item.number === failure.number)) || deps.lastFailedMilestone(timingsMark, all)
    const runnerLog = milestone ? deps.runnerLog(milestone.name) : null
    const failed = { milestone, message: failure.message, runnerLog: runnerLog?.path ?? null }
    if (!milestone) {
      return deliver('failure', { failed, reason: '驱动脚本在开始里程碑之前就失败了（参数、环境或工具的问题），没有交给兜底会话。' })
    }
    const continueCommand = `run-milestones-auto ${continueSelection(scope.map(item => item.number), milestone.number, isRestricted(options.runnerArgs))}`
    const previous = rounds.filter(round => round.milestone === milestone.name)
    if (previous.length >= options.fixRounds) {
      return deliver('failure', { failed, continueCommand, reason: options.fixRounds === 0 ? '自动修复已关闭（--fix-rounds 0）。' : `兜底会话修复 ${previous.length} 轮后仍然失败。` })
    }
    // No service or no model: report it; the fallback never falls back to itself.
    if (deps.fallbackProblem) {
      return deliver('failure', { failed, continueCommand, reason: `没有交给 ${deps.fallbackLabel ?? 'OpenCode 兜底会话'}：${deps.fallbackProblem}` })
    }
    // A session left running by an earlier round must not be continued, nor may the runner write files.
    const known = sessions.get(milestone.name)
    if (known && known.stopped === false) {
      return deliver('failure', { failed, continueCommand, reason: `兜底会话 ${known.id} 没能确认已停止，不再自动推进。` })
    }

    const target = deps.targetOf(milestone)
    const slot = deps.decisionSlot(milestone.name, previous.length + 1)
    const context = {
      milestone, target, failure, runnerLog, repoRoot: deps.repoRoot, runnerPath: deps.runnerPath, slot,
      ...(deps.fixRules ? deps.fixRules(target) : { protectedDocs: [], machineNotes: [] }),
      round: previous.length + 1, maxRounds: options.fixRounds, previous: previous.at(-1),
      runnerCommand: `run-milestones ${lastRun.args?.join(' ') ?? ''}`.trim(),
      statusPath: `${target.spec}/STATUS`, workingStatus: deps.workingStatus(milestone),
      attempts: deps.attemptsOf(milestone.name), tail: lastRun.tail.split(/\r?\n/u).slice(-60).join('\n'),
      gitStatus: deps.gitStatus(target.cwd),
      autopilot: options.autopilot, stopFor: deps.stopFor?.() ?? [], prompt: deps.prompt,
    }
    const before = deps.fingerprint(milestone)
    const notesBefore = options.autopilot && deps.notesHash ? deps.notesHash(milestone) : null
    const heads = new Map([...new Set([...repos, target.cwd])].map(cwd => [cwd, deps.head(cwd)]))
    const fallbackStarted = deps.now()
    deps.log(`\n→ ${milestone.name} 失败，交给 ${deps.fallbackLabel ?? 'OpenCode 兜底会话'}分析修复（第 ${context.round}/${options.fixRounds} 轮${known ? `，继续会话 ${known.id}` : '，新会话'}）……\n`)
    const answer = await deps.runFallback({
      prompt: known ? followUpPrompt(context) : fixPrompt(context),
      session: known ?? null, milestone, target, slot, round: context.round, timeoutMs: options.fallbackTimeoutMinutes * 60_000,
      protectedDocs: context.protectedDocs,
    })
    const session = answer.session ?? known ?? null
    if (session) {
      session.stopped = answer.stopped !== false
      sessions.set(milestone.name, session)
    }
    const round = {
      milestone: milestone.name, number: context.round, durationMs: deps.now() - fallbackStarted, sessionId: session?.id ?? null,
      decision: answer.decision ?? null, error: answer.error ?? null, logFile: answer.logFile ?? null, applied: null, note: null,
    }
    rounds.push(round)
    if (deps.interrupted()) return { outcome: 'interrupted', session }
    if (answer.stopped === false) {
      return deliver('failure', { failed, continueCommand, reason: `兜底会话没能确认已停止，不再自动推进，也没有重跑驱动脚本：${answer.error ?? answer.stopDetail ?? ''}` })
    }
    const moved = [...heads].filter(([cwd, head]) => deps.head(cwd) !== head)
    if (moved.length) {
      return deliver('failure', {
        failed, continueCommand,
        reason: `兜底会话不允许提交，但这一轮里 HEAD 变了：${moved.map(([cwd, head]) => `${cwd}（${head?.slice(0, 7)} → ${deps.head(cwd)?.slice(0, 7)}）`).join('、')}。没有重跑驱动脚本，请先检查这些提交。`,
      })
    }
    if (answer.error) return deliver('failure', { failed, continueCommand, reason: `兜底会话没有给出可用的结论：${answer.error}` })

    let next = answer.decision.next
    if (next === 'give-up') return deliver('failure', { failed, continueCommand })
    // --autopilot: a trade-off is written to the milestone's notes and sent back, or it is not settled.
    if (options.autopilot && deps.notesHash) {
      const notesPath = `${target.spec}/NOTES.md`
      const changed = deps.notesHash(milestone) !== notesBefore
      const reported = (answer.decision.tradeoffs ?? []).length > 0
      if (changed && !reported) {
        return deliver('failure', { failed, continueCommand, reason: `自动模式下兜底会话改了 ${notesPath} 却没有回传取舍（tradeoffs），没有记录的取舍不算数，没有重跑驱动脚本；请看这个文件，不同意就改回去。` })
      }
      if (!changed && reported) {
        return deliver('failure', { failed, continueCommand, reason: `自动模式下兜底会话回传了取舍，但 ${notesPath} 没有改动，取舍没有写进里程碑目录，没有重跑驱动脚本。` })
      }
    }
    if (next === 'accept') {
      if (deps.fingerprint(milestone) !== before) {
        next = 'review'
        round.note = '兜底会话选择 accept，但这一轮里工作区的文件有改动，改按 review 处理，让审查员复查。'
      } else if (deps.workingStatus(milestone) !== 'APPROVED') {
        return deliver('failure', { failed, continueCommand, reason: `兜底会话选择 accept，但 ${context.statusPath} 不是 APPROVED。` })
      }
    }
    if (next !== 'accept') deps.clearStatus(milestone)
    round.applied = next
    mode = next
    deps.log(`\n→ 兜底会话的结论：${nextLabel[next]}。重新运行里程碑驱动脚本……\n`)
  }
}

// ---- real side effects ------------------------------------------------------

const children = new Map()
const cancellers = new Set()
let interrupted = false

function gitOut(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  return result.status === 0 ? result.stdout : null
}

function readTimings() {
  if (!existsSync(timingsFile)) return []
  return readFileSync(timingsFile, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
}

// Fingerprint of everything uncommitted except STATUS files: tracked changes
// and the content of untracked, not ignored files.
function fingerprint(cwd) {
  const hash = createHash('sha256')
  hash.update(gitOut(['diff', 'HEAD', '--binary', '--', '.', ':(exclude,glob)specs/*/STATUS'], cwd) ?? '')
  const untracked = (gitOut(['ls-files', '--others', '--exclude-standard', '-z'], cwd) ?? '').split('\0')
    .filter(file => file && !/(^|\/)specs\/[^/]+\/STATUS$/u.test(file)).sort()
  for (const file of untracked) {
    hash.update(`\0${file}\0`)
    try { hash.update(readFileSync(join(cwd, file))) } catch { hash.update('?') }
  }
  return hash.digest('hex')
}

function track(child, kind) {
  children.set(child.pid, kind)
  child.on('close', () => children.delete(child.pid))
}

function runRunner(args) {
  process.stdout.write(`\n$ run-milestones ${args.join(' ')}\n`)
  return new Promise(resolvePromise => {
    let tail = ''
    let settled = false
    const finish = result => { if (!settled) { settled = true; resolvePromise({ args, tail, ...result }) } }
    const child = spawn(process.execPath, [runnerScript, ...args], { cwd: root, stdio: ['inherit', 'pipe', 'pipe'], env: process.env })
    track(child, 'runner')
    for (const [stream, target] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      stream.setEncoding('utf8')
      stream.on('data', chunk => { target.write(chunk); tail = (tail + chunk).slice(-64 * 1024) })
    }
    child.on('close', code => finish({ code: code ?? 1, interrupted: interrupted || code === 130 }))
    child.on('error', error => finish({ code: 1, tail: `✗ 无法启动驱动脚本：${error.message}` }))
  })
}

const stamp = () => new Date().toISOString().replace(/[:.]/gu, '-')

function createDeps({ mailConfig, command, config, fallback, options }) {
  const repoOf = milestone => targetOf(milestone).cwd
  const run = newRunId()
  const answersDir = join(logsDir, 'fallback', run)
  const sessionsFile = join(logsDir, 'fallback-sessions.jsonl')
  const { endpoint = null, settings = null } = fallback
  // The rules of one milestone's session: never the protected documents, never
  // the git commands that change history, never the workflows themselves.
  const rulesFor = (protectedDocs, human) => (human ? humanRules : unattendedRules)({ directory: root, protect: [...ALWAYS_PROTECTED, ...protectedDocs] })
  const protectedOf = new Map()
  return {
    command, repoRoot: root, runnerPath: runnerScript, mailTag: `[${config.name}]`,
    // The target's own settings; a broken file there must not hide the failure being fixed.
    fixRules: target => {
      let targetConfig = null
      if (target.cross) { try { targetConfig = loadConfig(target.cwd) } catch { targetConfig = null } }
      return fixRules({ root, rootConfig: config, target, targetConfig })
    },
    now: () => Date.now(),
    milestones: () => listMilestones().map(item => ({ ...item, title: milestoneTitle(readFileSync(join(item.dir, 'plan.md'), 'utf8'), item.name) })),
    targetOf, repoOf,
    status: milestone => statusOf(milestone),
    workingStatus: milestone => {
      const target = targetOf(milestone)
      const file = join(target.cwd, target.spec, 'STATUS')
      return existsSync(file) ? readFileSync(file, 'utf8').trim() : null
    },
    // Back to what HEAD has (usually: no file), so the runner hands the
    // milestone to the agent again.
    clearStatus: milestone => {
      const target = targetOf(milestone)
      const file = join(target.cwd, target.spec, 'STATUS')
      if (!existsSync(file) || statusOf(milestone) === 'done') return
      const committed = gitOut(['show', `HEAD:${target.spec}/STATUS`], target.cwd)
      if (committed === null) unlinkSync(file)
      else writeFileSync(file, committed)
      process.stdout.write(`已清除 ${relative(root, file) || file} 里的 APPROVED，让 agent 重新接手。\n`)
    },
    stopFor: () => config.autopilot?.stopFor ?? [],
    // The arbitration record a milestone committed (run-milestones, CODE_ARBITER), or null.
    arbitrationOf: milestone => {
      const target = targetOf(milestone)
      const file = join(target.cwd, target.spec, 'ARBITRATION.md')
      return existsSync(file) ? (relative(root, file) || file).split(sep).join('/') : null
    },
    // The milestone's notes file, where --autopilot records what it settled: null when there is none.
    notesHash: milestone => {
      const target = targetOf(milestone)
      const file = join(target.cwd, target.spec, 'NOTES.md')
      return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null
    },
    fingerprint: milestone => fingerprint(repoOf(milestone)),
    head: cwd => gitOut(['rev-parse', 'HEAD'], cwd)?.trim() ?? null,
    isPushed: cwd => {
      const upstream = gitOut(['rev-parse', '@{u}'], cwd)?.trim()
      return Boolean(upstream) && upstream === gitOut(['rev-parse', 'HEAD'], cwd)?.trim()
    },
    upstreamName: cwd => gitOut(['rev-parse', '--abbrev-ref', '@{u}'], cwd)?.trim() ?? null,
    protectedBranch,
    branch: () => gitOut(['rev-parse', '--abbrev-ref', 'HEAD'], root)?.trim() ?? '?',
    commitsSince: (cwd, from) => (from ? gitOut(['log', '--format=%h %s', `${from}..HEAD`], cwd) ?? '' : '').split('\n').filter(Boolean),
    push: cwd => {
      process.stdout.write(`\n$ git push（${cwd}）\n`)
      const result = spawnSync('git', ['push'], { cwd, encoding: 'utf8', windowsHide: true })
      return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() || result.error?.message || '' }
    },
    gitStatus: cwd => (gitOut(['status', '--short', '--untracked-files=all'], cwd) ?? '').split('\n').slice(0, 100).join('\n'),
    timingsMark: () => readTimings().length,
    timingsSince: mark => readTimings().slice(mark),
    attemptsOf: name => readTimings().filter(entry => entry.milestone === name),
    lastFailedMilestone: (mark, milestones) => {
      const entry = readTimings().slice(mark).findLast(item => item.result !== 'committed')
      return entry ? milestones.find(item => item.name === entry.milestone) ?? null : null
    },
    runnerLog: name => {
      if (!existsSync(logsDir)) return null
      const file = readdirSync(logsDir).filter(item => item.startsWith(`${name}-`) && item.endsWith('.log')).sort().at(-1)
      return file ? { path: join(logsDir, file), bytes: statSync(join(logsDir, file)).size } : null
    },
    runRunner,
    fallbackProblem: fallback.problem ?? null, fallbackLabel: fallback.label, prompt: fallback.prompt, sessionLines: fallback.sessionLines,
    endpoint,
    decisionSlot: (name, round) => decisionSlot(join(answersDir, name), round),
    runFallback: async ({ prompt, session, milestone, target, slot, timeoutMs, protectedDocs }) => {
      protectedOf.set(milestone.name, protectedDocs)
      const controller = new AbortController()
      // Not "<milestone>-…": the runner takes the newest such log as the
      // interrupted run's log for --resume.
      const logFile = join(logsDir, `fallback-${milestone.name}-${stamp()}.log`)
      const promise = fallback.runRound({
        session, prompt, slot, nexts: DECISIONS, timeoutMs, logFile, signal: controller.signal,
        create: {
          title: sessionTitle({ repo: config.name, label: `M${Number(milestone.number)}`, purpose: '实现失败兜底' }),
          directory: root, model: settings.model, agent: settings.agent, addDirs: target?.cross ? [target.cwd] : [],
          metadata: { source: 'opencode-workflows', command: 'run-milestones-auto', run, milestone: milestone.name },
          permissions: rulesFor(protectedDocs, false),
          environment: sessionEnvironment(Object.keys(config.requiredEnv), process.env),
        },
        onSession: created => recordSession(sessionsFile, {
          command, run, milestone: milestone.name, sessionId: created.id, title: created.title, directory: created.directory,
          provider: fallback.id, server: endpoint?.url ?? null, model: fallback.id === 'opencode' ? modelLabel(settings.model) : null,
        }),
      })
      const cancel = async () => {
        controller.abort()
        const result = await promise
        process.stderr.write(result.session
          ? `${result.stopped ? '已取消' : '⚠ 没能确认已取消'}兜底会话 ${result.session.id} 的自动执行（会话保留）：${result.stopDetail ?? ''}\n`
          : '')
      }
      cancellers.add(cancel)
      try { return await promise } finally { cancellers.delete(cancel) }
    },
    handover: async (session, { continueCommand, milestone } = {}) => {
      const controller = new AbortController()
      const promise = fallback.handover({
        session, continueCommand: continueCommand ?? command, signal: controller.signal,
        rules: rulesFor(protectedOf.get(milestone) ?? [], true),
        timeoutMs: Math.min(10, options.fallbackTimeoutMinutes) * 60_000,
        logFile: join(logsDir, `fallback-handover-${stamp()}.log`),
      })
      const cancel = async () => { controller.abort(); await promise }
      cancellers.add(cancel)
      try { return await promise } finally { cancellers.delete(cancel) }
    },
    interrupted: () => interrupted,
    sendMail: mailConfig ? (subject, text) => sendMail(mailConfig, { subject, text }) : null,
    log: text => process.stdout.write(text),
  }
}

// On Windows, Ctrl+C reaches every process on the console; on Unix the runner
// shares this process group. Either way the runner stops opencode and records
// the interrupted attempt itself, so wait for it. No signal reaches a fallback
// session on the shared service: its round is cancelled through the API, and
// ends once the service confirms the stop (or fails to).
function installInterruptHandler() {
  const handler = async signal => {
    if (interrupted) {
      process.stderr.write('\n再次中断，立即退出。兜底会话如果还在运行，按上面的会话 ID 在 OpenCode 里停止它。\n')
      await stopTrees([...children.keys()])
      process.exit(130)
    }
    interrupted = true
    process.stderr.write(`\n收到 ${signal}：不再自动修复，也不发邮件；等驱动脚本收尾、兜底会话的自动执行取消后退出。（再按一次 Ctrl+C 立即结束全部进程）\n`)
    for (const cancel of cancellers) void cancel()
    for (const [pid] of children) {
      if (process.platform !== 'win32' && signal !== 'SIGINT') { try { process.kill(pid, signal) } catch { /* gone */ } }
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, handler)
}

// The fallback's service and model, checked once before the run: a problem
// does not stop the run, it only means a failure is reported without a fallback.
async function setUpFallback(options) {
  if (options.fixRounds === 0) return { problem: '自动修复已关闭（--fix-rounds 0）' }
  let fallback
  try {
    const settings = fallbackSettings({
      flags: { provider: options.fallbackProvider, model: options.fallbackModel, server: options.opencodeServer }, user: readUserConfig(options.notifyConfig),
    })
    fallback = await prepareProvider({ settings, directory: root })
    if (!fallback.problem) process.stdout.write(`兜底会话：${fallback.describe}（${fallback.label}，${settings.providerSource}）\n`)
  } catch (error) {
    fallback = { problem: error.message }
  }
  if (fallback.problem) process.stderr.write(`⚠ ${fallback.problem}。失败时将不会交给兜底会话。\n`)
  return fallback
}

async function main() {
  const argv = process.argv.slice(2)
  const options = parseArgs(argv)
  if (options.help) { process.stdout.write(USAGE); return }
  options.autopilot = autopilotEnabled({ flag: options.autopilotFlag, user: readUserConfig(options.notifyConfig) })
  for (const note of options.deprecated) process.stderr.write(`⚠ ${note}\n`)
  if (options.runnerArgs.some(arg => arg === '--dry-run' || arg === '--report')) {
    const result = spawnSync(process.execPath, [runnerScript, ...options.runnerArgs], { cwd: root, stdio: 'inherit' })
    process.exit(result.status ?? 1)
  }
  let mailConfig = null
  try {
    mailConfig = loadMailConfig(options.notifyConfig)
    process.stdout.write(mailConfig
      ? `邮件通知：${mailConfig.to.join('、')}\n`
      : `邮件通知未启用：找不到 ${options.notifyConfig}（格式见 opencode-workflows 的 README「邮件通知」）。\n`)
  } catch (error) {
    process.stderr.write(`⚠ ${error.message}。本次不发邮件。\n`)
  }
  const config = loadConfig(root)
  const fallback = await setUpFallback(options)
  installInterruptHandler()
  const command = `run-milestones-auto ${argv.join(' ')}`.trim()
  const result = await autoRun(options, createDeps({ mailConfig, command, config, fallback, options }))
  if (result.outcome === 'interrupted') process.exit(130)
  // Claude reopens the session in this terminal, Kimi writes its summary into it; OpenCode summed up before the mail.
  if (result.outcome === 'failure' && result.handedOver && result.session && fallback.afterMail) await fallback.afterMail(result.session, root)
  process.exit(result.outcome === 'success' ? 0 : 1)
}

if (isMain(import.meta.url)) {
  main().catch(error => { process.stderr.write(`\n✗ ${error.message}\n  用法：run-milestones-auto --help\n`); process.exit(1) })
}
