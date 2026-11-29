#!/usr/bin/env node
// The milestones one after another, unattended, without an opencode session
// watching: for every milestone it
//
//   1. takes the first milestone in specs/ (within --from/--to) that is not
//      implemented yet; when there is none, it has the fixer (Kimi Code by default,
//      Claude Code with --fixer claude) read the design documents and draft the next one's specs/NN-*/plan.md,
//      checks the draft (one new directory and nothing else, the size limit, a
//      parseable 「## 验收命令」) and commits it;
//   2. runs refine-and-run --only NN --autopilot: review, commit the plan,
//      implement, review, accept, commit and push, as that command does;
//   3. carries on with the next one.
//
// It stops when the design documents have no milestone left, at --to or after
// --max milestones, before a milestone that waits for someone else
// (autopilot.externalMilestones, or the session says so), and whenever the
// user is needed: refine-and-run did not finish, or the draft needs a decision.
// Running the same command again carries on where it stopped.
//
//   auto-milestones
//   auto-milestones --from 76 --to 80
//   auto-milestones --max 2 --fix-rounds 2
//
// Exit code: 0 nothing left to do (or --to / --max reached), 2 stopped before a
// milestone that waits for someone else, 1 the user is needed, 130 interrupted.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain, loadConfig, repoRootOf } from './config.mjs'
import { fixerFor, fixerId } from './fixer.mjs'
import { DEFAULT_CONFIG_FILE, loadMailConfig, sendMail } from './notify-mail.mjs'
import { isExternal } from './refine-and-run.mjs'
import { MILESTONE_NUMBER, acceptanceCommands, listMilestones, milestoneTitle, protectedBranch, statusOf } from './run-milestones.mjs'
import { tradeoffLines, tradeoffsOf } from './tradeoffs.mjs'

const root = repoRootOf()
const here = dirname(fileURLToPath(import.meta.url))
const refineAndRunScript = join(here, 'refine-and-run.mjs')
const logsDir = join(root, '.milestone-logs')
const DEFAULT_TIMEOUT_MINUTES = 60

export const USAGE = `用法：auto-milestones [选项]

无人值守地一个接一个推进里程碑，不需要开着 opencode 会话：
  1. 取 specs/ 里（--from/--to 范围内）第一个还没实现的里程碑；没有的话，让兜底 agent（默认 Kimi Code，--fixer claude 用 Claude Code）读设计文档，
     起草下一个里程碑的 specs/NN-*/plan.md。起草结果先检查（只新建了一个里程碑目录、没改别的文件、
     plan.md 不超过 planSize.maxBytes、「## 验收命令」能解析），再提交。
  2. 运行 refine-and-run --only NN --autopilot：评审 plan、提交、实现、审查、验收、提交并推送。
  3. 接着做下一个。
停下的情况：设计文档里没有后续里程碑；到了 --to 或做满 --max 个；下一个里程碑要等别人
（.opencode/workflows.json 的 autopilot.externalMilestones，或会话判断要等仓库外的团队）；需要你处理
（refine-and-run 没完成，或者起草要你做决定）。停下时发邮件；重跑同一条命令就接着做。

选项：
  --from <编号>                 从这个编号开始（之前的不管）
  --to <编号>                   做到这个编号为止
  --max <n>                     本次最多做几个里程碑（默认 0 = 不限）
  --dry-run                     只显示下一步要做什么
  --fixer kimi|claude           谁来起草（默认 kimi；也可以设环境变量 OPENCODE_WORKFLOWS_FIXER），也传给 refine-and-run
  --claude-timeout-minutes <n>  一轮起草的时间上限（默认 ${DEFAULT_TIMEOUT_MINUTES}），也原样传给 refine-and-run
  --notify-config <文件>        邮件配置（默认 ~/.opencode-workflows/notify.env），也传给 refine-and-run
  --no-handover                 起草要你决定时，不把会话交给你（不启动 Remote Control / 不在终端里打开会话）；也传给 refine-and-run
  -h, --help                    显示本说明
其余参数（--fix-rounds、--max-rounds、--allow-main……）原样传给 refine-and-run；--autopilot 总是带上。
不接受 --only 和规格目录：范围用 --from/--to。

退出码：0 没有可做的了（或到了 --to、--max），2 停在要等别人的里程碑前，1 需要你处理，130 手动中断。
`

// Ours, and given to refine-and-run as well: option → whether it takes a value.
const SHARED = new Map([['--fixer', true], ['--claude-timeout-minutes', true], ['--notify-config', true], ['--no-handover', false]])

export function parseArgs(argv) {
  const options = { from: null, to: null, max: 0, dryRun: false, help: false, handover: true, fixer: fixerId(),
    claudeTimeoutMinutes: DEFAULT_TIMEOUT_MINUTES, notifyConfig: DEFAULT_CONFIG_FILE, passArgs: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      const next = argv[++index]
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} 需要一个值`)
      return next
    }
    if (arg === '--from') options.from = value()
    else if (arg === '--to') options.to = value()
    else if (arg === '--max') options.max = Number(value())
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '-h' || arg === '--help') options.help = true
    else if (arg === '--autopilot') { /* always on */ }
    else if (arg === '--only') throw new Error('不接受 --only：范围用 --from/--to')
    else if (SHARED.has(arg)) {
      const pair = SHARED.get(arg) ? [arg, value()] : [arg]
      if (arg === '--fixer') options.fixer = fixerId(pair[1])
      if (arg === '--claude-timeout-minutes') options.claudeTimeoutMinutes = Number(pair[1])
      if (arg === '--notify-config') { options.notifyConfig = resolve(pair[1]); pair[1] = options.notifyConfig }
      if (arg === '--no-handover') options.handover = false
      options.passArgs.push(...pair)
    } else if (arg.startsWith('-')) {
      // refine-and-run's: it checks them. A value is whatever follows that is not an option.
      options.passArgs.push(arg)
      if (argv[index + 1] !== undefined && !argv[index + 1].startsWith('-')) options.passArgs.push(argv[++index])
    } else throw new Error(`不接受规格目录或别的位置参数（${arg}）：范围用 --from/--to`)
  }
  if (options.help) return options
  for (const key of ['from', 'to']) {
    if (options[key] !== null && !MILESTONE_NUMBER.test(options[key])) throw new Error(`--${key} 需要两位或以上的数字，例如 76`)
  }
  if (options.from !== null && options.to !== null && Number(options.from) > Number(options.to)) throw new Error('--from 不能大于 --to')
  if (!Number.isInteger(options.max) || options.max < 0) throw new Error('--max 需要非负整数')
  if (!Number.isFinite(options.claudeTimeoutMinutes) || options.claudeTimeoutMinutes <= 0) throw new Error('--claude-timeout-minutes 需要正数')
  return options
}

export const inRange = (milestone, { from = null, to = null }) =>
  (from === null || Number(milestone.number) >= Number(from)) && (to === null || Number(milestone.number) <= Number(to))

// The command that carries on, as the user typed it.
export const continueCommand = argv => ['auto-milestones', ...argv].map(arg => (/\s/u.test(arg) ? `"${arg}"` : arg)).join(' ')

// The files a round changed: paths whose content differs between two
// snapshots ({ path: hash }) or that appeared, outside `allowedDir` (null: anywhere).
export function strayPaths(before, after, allowedDir = null) {
  const changed = new Set([...Object.keys(after).filter(path => after[path] !== before[path]), ...Object.keys(before).filter(path => !(path in after))])
  return [...changed].filter(path => !allowedDir || !path.startsWith(`${allowedDir}/`)).sort()
}

// A draft the runner can take: a title, the size limit, parseable acceptance commands.
export function planProblem(text, bytes, planSize) {
  if (!text.split(/\r?\n/u).some(line => line.startsWith('# '))) return 'plan.md 没有「# 」标题'
  if (planSize.maxBytes > 0 && bytes > planSize.maxBytes) return `plan.md 有 ${bytes} 字节，超过 planSize.maxBytes ${planSize.maxBytes}`
  try { acceptanceCommands(text) } catch (error) { return error.message }
  return null
}

export function draftCommitMessage(milestone, title) {
  return `docs(M${Number(milestone.number)}): 起草 plan：${title.replace(/^M\d+[：:]\s*/u, '')}\n\n由 auto-milestones 无人值守起草，接着由 refine-and-run 评审。\nplan：${milestone.rel}/plan.md`
}

// ---- the drafting session -------------------------------------------------------

export const DRAFT_DECISIONS = ['drafted', 'done', 'wait', 'give-up']

const STATUS_TEXT = { done: '已实现', 'approved-uncommitted': '已实现未提交', pending: '未实现' }

export function draftPrompt(context) {
  const { repo, milestones, from = null, to = null, external = [], stopFor = [], planSize, protectedDocs = [], machineNotes = [] } = context
  const target = planSize.warnBytes > 0 ? Math.min(planSize.warnBytes, 40_000) : 40_000
  return [
    '# Unattended: draft the next milestone plan',
    '',
    'You were started by `auto-milestones`, which takes the milestones of this repository one after another with nobody watching. Every milestone that exists under `specs/` is implemented; your job is to draft the plan of the next one, so the wrapper can have it reviewed and implemented. This is a headless session: nobody is watching and nobody will answer questions. Give your structured answer last; the wrapper acts on `next` and emails your text fields to the user: write `rootCause`, `summary`, `actionsTaken`, `userActions` and `tradeoffs` in Simplified Chinese, `rootCause` as one line.',
    '',
    '## Where things stand',
    '',
    `- Repository: \`${repo}\``,
    '- Milestones under `specs/` (number, directory, state in HEAD):',
    ...(milestones.length ? milestones.map(item => `  - M${Number(item.number)} \`${item.rel}\`: ${STATUS_TEXT[item.status] ?? item.status}`) : ['  - (none yet)']),
    `- Range of this run: ${from ? `from M${Number(from)}` : 'from the next one'}${to ? ` up to M${Number(to)}` : ', no upper limit'}. Never draft a milestone outside it: answer \`done\` instead.`,
    ...(external.length ? [`- Milestones that wait for someone else (\`autopilot.externalMilestones\`): ${external.map(item => `\`${item}\``).join(', ')}.`] : []),
    '',
    '## What to do',
    '',
    '1. Read the section 「里程碑自动推进」 of `AGENTS.md`, then the design documents it and `README.md` point to, and find the milestone table. The next milestone is the first one after the last implemented one that has no directory under `specs/`. Check that every milestone it depends on is implemented.',
    `2. Draft \`specs/<NN>-<short-name>/plan.md\` the way the existing plans are written: read \`specs/00-conventions.md\` and the two most recent plans first. \`NN\` is the milestone number with at least two digits. The first heading is \`# M<number>：<title>\`. Scope only this milestone as the design documents describe it: do not add features, do not pull in later milestones. It needs a \`## 验收命令\` section with one \`\`\`bash block, one complete command per line. Keep it at most about ${target} bytes (\`wc -c\`): the review grows a plan by about 20%, and over ${planSize.maxBytes || 'the limit'} bytes it is not reviewed at all.`,
    '3. Where the design documents leave something open that you have to settle to write the plan, choose the simplest option that keeps their goals, write it into the plan as an explicit trade-off (what is accepted, what is left out, why), and list it in `tradeoffs` of your answer. A separate `NOTES.md` next to the plan is allowed for anything the implementer should know.',
    '',
    '## Choose `next`',
    '',
    '- `drafted`: you created exactly one new directory under `specs/` with its `plan.md` (and optionally `NOTES.md`), and changed nothing else.',
    '- `done`: the design documents list no milestone after the last implemented one (or none within the range of this run). Draft nothing.',
    '- `wait`: the next milestone waits for a team or system outside this repository, or it is one of the milestones listed as waiting for someone else. Draft nothing; name it in `summary` and say in `userActions` what has to happen first.',
    '- `give-up`: you cannot tell which milestone is next; a milestone it depends on is not implemented; the design documents contradict each other or the requirements; or drafting it needs a decision about product scope, servers, deployments, online data, credentials, money or security. Draft nothing. In `userActions` write each question with the options, their consequences and your recommendation.',
    ...(stopFor.length ? [`- Topics the user always keeps for themselves (\`autopilot.stopFor\`): ${stopFor.map(topic => `\`${topic}\``).join(', ')}. If the next milestone needs a decision about one of them, choose \`give-up\`.`] : []),
    '',
    '## Rules',
    '',
    `- Change only files inside the new milestone directory. Never edit existing plans, \`specs/00-conventions.md\`, ${['docs/requirements/**', ...protectedDocs].map(item => `\`${item}\``).join(', ')}, other documents or code. The wrapper compares the working tree before and after your round and stops if anything else changed.`,
    '- Never `git commit`, `push`, `reset`, `checkout`/`restore`, `stash` or `clean`: the wrapper commits the draft.',
    '- Do not implement anything and do not review the plan yourself: `refine-and-run` reviews it next. Never run opencode or the workflow commands (refine-plan, refine-and-run, run-milestones, run-milestones-auto, auto-milestones).',
    '- Read big files with grep, not whole. Never copy secrets into files or into your answer.',
    '',
    ...(machineNotes.length ? ['## Known facts about this machine', '', ...machineNotes.map(note => `- ${note}`), ''] : []),
    '## Trade-offs in your answer',
    '',
    `Autopilot is on for this run. \`next\` is one of ${DRAFT_DECISIONS.map(next => `\`${next}\``).join(', ')}; \`tradeoffs\` lists every trade-off you settled while drafting as { point, choice, reason } (an empty array when none).`,
  ].join('\n')
}

// ---- the loop ----------------------------------------------------------------------

const label = milestone => `M${Number(milestone.number)}`
const names = items => items.map(label).join('、') || '无'

// Every side effect goes through `deps`, so the tests drive the loop with fakes:
//   milestones()                 [{ number, name, rel, title }] under specs/
//   status(milestone)            'done' | 'approved-uncommitted' | 'pending' (statusOf)
//   external(), stopFor()        autopilot.externalMilestones / autopilot.stopFor
//   dirty()                      tracked changes, refused before anything starts
//   protectedBranch()            'master' | 'main' | null
//   fallbackProblem()            why the fixer cannot draft (not installed, not logged in), or null; async
//   snapshot(), head()           { path: hash } of the changed and untracked files; HEAD
//   draft({ prompt })            one headless fixer round: { started, session, decision?, error? }
//   slot(round), context()       unused here (null); the prompt facts (repo, planSize, protectedDocs, machineNotes)
//   plan(milestone)              { text, bytes } of its plan.md, or null
//   commitDraft(milestone, title)  { ok, message }
//   runMilestone(milestone)      refine-and-run's exit code
//   canHandover()                whether the session can be handed over
//   prepareHandover(session), sessionLines(...)   the fixer's: before the mail, and its lines in it
//   interrupted(), mail(subject, text), log(text), mailTag, repoRoot
// Resolves { outcome, code, reason, handover? }: `handover` is the session to reopen after the mail.
export async function autoMilestones(options, deps) {
  const finished = []
  const drafted = []
  const rounds = []
  let round = 0
  const carryOn = continueCommand(options.argv ?? [])

  const stop = async ({ outcome, code, reason, details = [], session = null, decision = null }) => {
    const handedOver = Boolean(session && code === 1 && options.handover && deps.canHandover())
    const icon = { finished: '✅', waiting: '⏸', failed: '❌' }[outcome]
    const subject = `${deps.mailTag} ${icon} auto-milestones：${reason.split('\n')[0].slice(0, 60)}`
    const lines = [
      `停下的原因：${reason}`,
      ...details.map(line => `  ${line}`),
      '',
      `本次完成的里程碑：${names(finished)}`,
      `本次起草的 plan：${names(drafted)}`,
      '',
    ]
    if (decision) {
      lines.push(`起草会话的结论：${decision.next}`, `根因：${decision.rootCause}`, `经过：${decision.summary}`)
      if (decision.userActions?.length) lines.push('你需要做的：', ...decision.userActions.map((item, index) => `  ${index + 1}. ${item}`))
      lines.push('')
    }
    lines.push(...tradeoffLines(tradeoffsOf(rounds)))
    if (handedOver && deps.prepareHandover) await deps.prepareHandover(session)
    if (session) lines.push(...deps.sessionLines({ session, handedOver, cwd: deps.repoRoot }), '')
    if (outcome !== 'finished') lines.push(`处理好后继续：${carryOn}`, '  （已实现的里程碑跳过，已有 plan 的直接评审、实现）', '')
    const text = `${lines.join('\n')}\n`
    deps.log(`\n${subject}\n\n${text}`)
    await deps.mail(subject, text)
    return { outcome, code, reason, finished, drafted, handover: handedOver ? session : null }
  }

  if (deps.dirty().length) {
    return stop({ outcome: 'failed', code: 1, reason: '工作区有未提交的改动，没有开始。', details: deps.dirty().slice(0, 20) })
  }
  const branch = deps.protectedBranch()
  if (branch && !(options.passArgs ?? []).includes('--allow-main')) {
    return stop({ outcome: 'failed', code: 1, reason: `当前在 ${branch} 分支上：不带 --allow-main 不会在这里提交 plan，也不会实现。切到开发分支后重跑。` })
  }

  for (let count = 0; ; count += 1) {
    if (deps.interrupted()) return { outcome: 'interrupted', code: 130, finished, drafted }
    if (options.max > 0 && count >= options.max) {
      return stop({ outcome: 'finished', code: 0, reason: `本次已做满 --max ${options.max} 个里程碑。` })
    }
    const all = deps.milestones()
    let next = all.find(item => inRange(item, options) && deps.status(item) !== 'done') ?? null
    if (!next && options.to !== null && all.some(item => Number(item.number) >= Number(options.to))) {
      return stop({ outcome: 'finished', code: 0, reason: `M${Number(options.to)} 及之前的里程碑都已实现（--to ${options.to}）。` })
    }

    if (!next) {
      const problem = await deps.fallbackProblem()
      if (problem) return stop({ outcome: 'failed', code: 1, reason: `specs/ 里的里程碑都已实现，要起草下一个，但兜底 agent 用不了：${problem}` })
      round += 1
      const slot = deps.slot(round)
      const prompt = draftPrompt({
        ...deps.context(), milestones: all.map(item => ({ ...item, status: deps.status(item) })),
        from: options.from, to: options.to, external: deps.external(), stopFor: deps.stopFor(), slot,
      })
      const before = deps.snapshot()
      const head = deps.head()
      deps.log(`\n━━ specs/ 里的里程碑都已实现，交给兜底 agent 起草下一个 plan（第 ${round} 次起草）━━\n`)
      const answer = await deps.draft({ prompt, slot })
      const session = answer.session ?? null
      if (session) session.stopped = answer.stopped !== false
      rounds.push({ number: round, decision: answer.decision ?? null })
      if (deps.interrupted()) return { outcome: 'interrupted', code: 130, finished, drafted }
      if (answer.stopped === false) return stop({ outcome: 'failed', code: 1, session, reason: `起草会话没能确认已停止，没有继续：${answer.error ?? answer.stopDetail ?? ''}` })
      if (deps.head() !== head) return stop({ outcome: 'failed', code: 1, session, reason: '起草会话不允许提交，但这一轮里 HEAD 变了；请先检查这些提交。' })
      if (answer.error) return stop({ outcome: 'failed', code: 1, session, reason: `起草会话没有给出可用的结论：${answer.error}` })
      const { decision } = answer
      const fresh = deps.milestones().filter(item => !all.some(old => old.name === item.name))
      if (decision.next !== 'drafted') {
        const stray = strayPaths(before, deps.snapshot())
        if (fresh.length || stray.length) {
          return stop({ outcome: 'failed', code: 1, session, decision, reason: `起草会话答了 ${decision.next}，却改动了文件，没有继续。`, details: stray })
        }
        if (decision.next === 'done') return stop({ outcome: 'finished', code: 0, session: null, decision, reason: '设计文档里没有后续里程碑了。' })
        if (decision.next === 'wait') return stop({ outcome: 'waiting', code: 2, session: null, decision, reason: `下一个里程碑要等别人：${decision.summary}` })
        return stop({ outcome: 'failed', code: 1, session, decision, reason: `起草下一个 plan 需要你决定：${decision.rootCause}` })
      }
      if (fresh.length !== 1) {
        return stop({ outcome: 'failed', code: 1, session, decision, reason: `起草会话答了 drafted，但 specs/ 里新建了 ${fresh.length} 个里程碑目录（应该正好一个）：${fresh.map(item => item.rel).join('、') || '无'}。没有提交。` })
      }
      next = fresh[0]
      const stray = strayPaths(before, deps.snapshot(), next.rel)
      if (stray.length) return stop({ outcome: 'failed', code: 1, session, decision, reason: `起草会话改动了 ${next.rel}/ 以外的文件，没有提交。`, details: stray })
      if (!inRange(next, options)) return stop({ outcome: 'failed', code: 1, session, decision, reason: `起草的 ${next.rel} 不在本次范围（--from/--to）内，没有提交。` })
      if (isExternal(next, deps.external())) {
        return stop({ outcome: 'waiting', code: 2, decision, reason: `起草的 ${next.rel} 在 autopilot.externalMilestones 里，要等别人先做完；草稿留在工作区，没有提交。` })
      }
      const plan = deps.plan(next)
      const draftProblem = plan ? planProblem(plan.text, plan.bytes, deps.context().planSize) : `${next.rel}/plan.md 不存在`
      if (draftProblem) return stop({ outcome: 'failed', code: 1, session, decision, reason: `起草的 ${next.rel}/plan.md 不能用：${draftProblem}。草稿留在工作区，没有提交。` })
      const title = milestoneTitle(plan.text, next.name)
      const commit = deps.commitDraft(next, title)
      if (!commit.ok) return stop({ outcome: 'failed', code: 1, decision, reason: `${next.rel} 的草稿提交失败：${commit.message}` })
      deps.log(`${commit.message}\n`)
      drafted.push(next)
    } else if (isExternal(next, deps.external())) {
      return stop({ outcome: 'waiting', code: 2, reason: `${next.rel} 在 autopilot.externalMilestones 里，要等别人先做完。` })
    }

    deps.log(`\n━━ ${label(next)}：refine-and-run --only ${next.number} --autopilot ━━\n`)
    const code = await deps.runMilestone(next)
    if (deps.interrupted() || code === 130) return { outcome: 'interrupted', code: 130, finished, drafted }
    if (code !== 0) {
      return stop({ outcome: 'failed', code: 1, reason: `${label(next)} 没有完成（refine-and-run 退出码 ${code}）。它已经发邮件说明了要你处理什么。` })
    }
    if (deps.status(next) !== 'done') {
      return stop({ outcome: 'failed', code: 1, reason: `refine-and-run 报告成功，但 ${next.rel}/STATUS 在 HEAD 里不是 APPROVED，没有继续。` })
    }
    finished.push(next)
    deps.log(`\n✓ ${label(next)} 已完成，接着做下一个。\n`)
  }
}

// ---- real side effects -----------------------------------------------------------

const git = (args, cwd = root) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 })

function snapshot() {
  const entries = git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']).stdout.split('\0').filter(Boolean)
  const result = {}
  for (const entry of entries) {
    const path = entry.slice(3)
    const file = join(root, path)
    result[path] = existsSync(file) && statSync(file).isFile() ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'gone'
  }
  return result
}

let interrupted = false
const children = new Set()

function runChild(script, args) {
  process.stdout.write(`\n$ refine-and-run ${args.join(' ')}\n`)
  return new Promise(resolvePromise => {
    const child = spawn(process.execPath, [script, ...args], { cwd: root, stdio: 'inherit', env: process.env })
    child.on('close', code => resolvePromise(code ?? 1))
    child.on('error', error => { process.stderr.write(`无法启动 refine-and-run：${error.message}\n`); resolvePromise(1) })
  })
}

function createDeps(options, config, mailConfig) {
  const fixer = fixerFor(options.fixer)
  const stamp = () => new Date().toISOString().replace(/[:.]/gu, '-')
  let problem
  return {
    mailTag: `[${config.name}]`, repoRoot: root,
    milestones: () => (existsSync(join(root, 'specs')) ? listMilestones() : [])
      .filter(item => existsSync(join(item.dir, 'plan.md')))
      .map(item => ({ ...item, title: milestoneTitle(readFileSync(join(item.dir, 'plan.md'), 'utf8'), item.name) })),
    status: milestone => statusOf(milestone),
    external: () => config.autopilot.externalMilestones,
    stopFor: () => config.autopilot.stopFor,
    dirty: () => git(['status', '--porcelain', '--untracked-files=no']).stdout.split('\n').filter(Boolean),
    protectedBranch: () => protectedBranch(root),
    fallbackProblem: async () => (problem === undefined ? (problem = fixer.check()) : problem),
    snapshot,
    head: () => git(['rev-parse', 'HEAD']).stdout.trim(),
    slot: () => null,
    context: () => ({ repo: root, planSize: config.planSize, protectedDocs: config.protectedDocs, machineNotes: config.machineNotes }),
    draft: async ({ prompt }) => {
      const session = { id: randomUUID(), title: '下一个里程碑 起草 plan', directory: root }
      const answer = await fixer.run({
        prompt, sessionId: session.id, resume: false, name: session.title, cwd: root, nexts: DRAFT_DECISIONS,
        timeoutMs: options.claudeTimeoutMinutes * 60_000, logFile: join(logsDir, `auto-milestones-draft-${fixer.id}-${stamp()}.log`),
        onChild: child => { children.add(child); child.on('close', () => children.delete(child)) },
      })
      if (answer.sessionId) session.id = answer.sessionId
      return { ...answer, session: answer.started ? session : null, stopped: true }
    },
    plan: milestone => {
      const file = join(root, milestone.rel, 'plan.md')
      return existsSync(file) ? { text: readFileSync(file, 'utf8'), bytes: statSync(file).size } : null
    },
    commitDraft: (milestone, title) => {
      const add = git(['add', '-A', '--', milestone.rel])
      if (add.status !== 0) return { ok: false, message: `git add 失败：${add.stderr.trim()}` }
      const commit = git(['commit', '-q', '-m', draftCommitMessage(milestone, title), '--only', '--', milestone.rel])
      if (commit.status !== 0) return { ok: false, message: `git commit 失败：${`${commit.stdout}${commit.stderr}`.trim()}` }
      return { ok: true, message: `✓ 已提交起草的 plan：${git(['log', '--oneline', '-1']).stdout.trim()}` }
    },
    runMilestone: milestone => runChild(refineAndRunScript, ['--only', milestone.number, '--autopilot', ...options.passArgs]),
    canHandover: fixer.canHandover,
    prepareHandover: session => fixer.prepareHandover(session, root, logsDir),
    sessionLines: fixer.sessionLines,
    interrupted: () => interrupted,
    mail: async (subject, text) => {
      if (!mailConfig) { process.stdout.write('（邮件通知未启用，没有发邮件。）\n'); return }
      try { await sendMail(mailConfig, { subject, text }) } catch (error) { process.stderr.write(`⚠ 邮件发送失败：${error.message}\n`) }
    },
    log: text => process.stdout.write(text),
  }
}

function dryRun(options, deps) {
  const all = deps.milestones()
  const next = all.find(item => inRange(item, options) && deps.status(item) !== 'done')
  if (next) {
    process.stdout.write(`下一步：${next.rel}（${next.title}）已有 plan，运行 refine-and-run --only ${next.number} --autopilot ${options.passArgs.join(' ')}\n`)
    if (isExternal(next, deps.external())) process.stdout.write('  ⚠ 它在 autopilot.externalMilestones 里：实际运行时会在它之前停下。\n')
  } else {
    process.stdout.write(`下一步：specs/ 里${options.from || options.to ? '范围内' : ''}的里程碑都已实现，让兜底 agent 读设计文档起草下一个 plan，检查、提交后再运行 refine-and-run --autopilot。\n`)
  }
  process.stdout.write(`之后一个接一个做下去${options.to ? `，到 M${Number(options.to)} 为止` : ''}${options.max ? `，最多 ${options.max} 个` : ''}。\n`)
  return 0
}

async function main() {
  const argv = process.argv.slice(2)
  let options
  try { options = { ...parseArgs(argv), argv } } catch (error) { process.stderr.write(`\n✗ ${error.message}\n  用法：auto-milestones --help\n`); process.exit(1) }
  if (options.help) { process.stdout.write(USAGE); return }
  const config = loadConfig(root)
  let mailConfig = null
  try { mailConfig = loadMailConfig(options.notifyConfig) } catch (error) { process.stderr.write(`⚠ ${error.message}。本次不发邮件。\n`) }
  const deps = createDeps(options, config, mailConfig)
  if (options.dryRun) process.exit(dryRun(options, deps))
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      if (interrupted) process.exit(130)
      interrupted = true
      process.stderr.write(`\n收到 ${signal}：不再继续下一个里程碑；等正在运行的命令收尾后退出。（再按一次 Ctrl+C 立即退出）\n`)
      for (const child of children) { try { child.kill() } catch { /* gone */ } }
    })
  }
  const result = await autoMilestones(options, deps)
  if (result.handover) await fixerFor(options.fixer).handover(result.handover, root)
  process.exit(result.code)
}

if (isMain(import.meta.url)) {
  main().catch(error => { process.stderr.write(`\n✗ ${error.message}\n  用法：auto-milestones --help\n`); process.exit(1) })
}

