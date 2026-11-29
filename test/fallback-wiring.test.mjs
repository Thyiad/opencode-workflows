import assert from 'node:assert/strict'
import test from 'node:test'
import { SESSION_NOTE } from '../src/fallback.mjs'
import { HEADLESS_NOTE, PROMPTS, RESUME, TAKEOVER_HINTS } from '../src/fallback-provider.mjs'
import { draftPrompt } from '../src/auto-milestones.mjs'
import { batchMail, fallbackReportSection, fixPrompt, mailFor, parseArgs as parseRefine, refineSpec } from '../src/refine-plan.mjs'
import { autoRun, fixPrompt as fixMilestone, parseArgs as parseAuto, parseFailure } from '../src/run-milestones-auto.mjs'

const SLOT = { file: '/repo/.plan-refine-logs/fallback/run-1/35-foo/round-1.json', nonce: 'nonce-1' }
const decision = (next, extra = {}) => ({ next, rootCause: `根因-${next}`, summary: `经过-${next}`, actionsTaken: [], userActions: next === 'give-up' ? ['你来定'] : [], ...extra })

const reviewContext = prompt => ({
  title: 'M35：示例', spec: 'specs/35-foo', repo: '/repo', documents: ['specs/35-foo/plan.md'], kind: 'unresolved', outcome: '结论', problems: [],
  reportFile: '/repo/specs/35-foo/refine-report.md', runDir: '/repo/run', logFile: '/repo/log', round: 1, maxRounds: 1,
  continueCommand: 'refine-and-run --only 35', rerunCommand: 'refine-plan specs/35-foo', machineNotes: [], history: [], slot: SLOT, ...(prompt ? { prompt } : {}),
})

test('refine-plan: the review follow-up speaks to the provider that runs it', () => {
  const opencode = fixPrompt(reviewContext())
  assert.equal(fixPrompt(reviewContext(PROMPTS.opencode)), opencode, 'no prompt means OpenCode, word for word')
  assert.match(opencode, /fallback session on the user's OpenCode service/u)
  assert.match(opencode, /Edits elsewhere are denied, and the wrapper compares/u)
  assert.ok(opencode.includes(SESSION_NOTE))
  for (const [id, product] of [['claude', 'headless Claude Code session'], ['kimi', 'headless Kimi Code session']]) {
    const text = fixPrompt(reviewContext(PROMPTS[id]))
    assert.match(text, new RegExp(product, 'u'))
    assert.ok(text.includes(`takes over this very session, ${PROMPTS[id].takeoverWhere}.`))
    assert.ok(text.includes(HEADLESS_NOTE))
    assert.doesNotMatch(text, /Edits elsewhere are denied/u, 'only OpenCode enforces the scope')
    assert.match(text, /The wrapper compares the working tree before and after your round/u)
    assert.doesNotMatch(text, /nonce/u, 'no answer file of ours')
  }
  assert.match(fixPrompt(reviewContext(PROMPTS.claude)), /JSON schema of this run/u)
})

test('refine-plan: logs, the report and the mails name the provider', async () => {
  const run = { repo: '/repo', spec: 'specs/35-foo', shown: 'specs/35-foo', title: 'M35：示例', result: 'unresolved', outcome: '结论', problems: [], decisions: [], rounds: [{}],
    runDir: 'run', logFile: 'log', durationMs: 1, paths: { logFile: '/repo/log', runDir: '/repo/run', reportFile: '/repo/r.md' } }
  let log = ''
  const session = { id: 'claude-session-1', title: 'REPO · M35 plan 评审兜底', directory: '/repo' }
  const deps = {
    fallbackProblem: null, fallbackLabel: 'Claude 兜底会话', label: 'M35',
    refineOnce: async () => run,
    context: () => ({ ...reviewContext(PROMPTS.claude), outcome: run.outcome }),
    decisionSlot: () => SLOT,
    runFallback: async request => ({ started: true, stopped: true, session, decision: decision('give-up'), prompt: request.prompt }),
    handover: async () => ({ summary: null, error: null, stopped: true, title: session.title }),
    snapshot: () => 0, stray: () => [], head: () => 'h', now: () => 0,
    log: text => { log += text },
  }
  const result = await refineSpec(parseRefine(['specs/35-foo']), deps)
  assert.match(log, /交给 Claude 兜底会话（第 1\/1 轮，新会话）/u)
  const blocked = await refineSpec(parseRefine(['specs/35-foo']), { ...deps, fallbackProblem: 'Claude Code 没有登录' })
  assert.match(blocked.stopReason, /^没有交给 Claude 兜底会话：Claude Code 没有登录/u)
  assert.match(fallbackReportSection(result.fallbackRounds, [], session, 'Claude 兜底会话'), /评审没有顺利结束，Claude 兜底会话（claude-session-1）处理了 1 轮/u)
  const lines = ({ session: shown }) => [`接管 Claude 会话（会话 ID ${shown.id}）：`]
  const mail = mailFor({ ...result, spec: result.shown, sessionLinesOf: lines })
  assert.match(mail.text, /接管 Claude 会话（会话 ID claude-session-1）/u)
  assert.doesNotMatch(mail.text, /OpenCode/u)
  const claude = { id: 'claude', label: 'Claude 兜底会话', resumeCommand: RESUME.claude, takeoverHint: TAKEOVER_HINTS.claude }
  const batch = batchMail([{ ...result, shown: 'specs/35-foo' }, { ...result, shown: 'specs/36-bar', session: { ...session, id: 'claude-session-2' } }], '[X]', null, claude)
  assert.match(batch.text, /接管：Claude 兜底会话，会话 ID claude-session-1，项目 \/repo：claude --resume claude-session-1/u)
  assert.ok(batch.text.includes(TAKEOVER_HINTS.claude))
  assert.doesNotMatch(batch.text, /OpenCode/u)
  const opencodeBatch = batchMail([{ ...result, shown: 'specs/35-foo' }, { ...result, shown: 'specs/36-bar' }], '[X]')
  assert.match(opencodeBatch.text, /接管：OpenCode 会话「REPO · M35 plan 评审兜底」/u, 'without a provider the OpenCode wording stays')
})

test('refine-plan, run-milestones-auto, auto-milestones: --fallback-provider, its old name --fixer and --config', () => {
  const refine = parseRefine(['specs/35-foo', '--fallback-provider', 'claude', '--config', 'x.env'])
  assert.equal(refine.fallbackProvider, 'claude')
  assert.match(refine.notifyConfig, /x\.env$/u)
  const old = parseRefine(['specs/35-foo', '--fixer', 'kimi'])
  assert.equal(old.fallbackProvider, 'kimi')
  assert.match(old.deprecated.join(), /--fixer 已改名为 --fallback-provider/u)
  const auto = parseAuto(['--only', '22', '--fallback-provider', 'kimi', '--config', 'y.env'])
  assert.equal(auto.fallbackProvider, 'kimi')
  assert.match(auto.notifyConfig, /y\.env$/u)
  assert.ok(!auto.runnerArgs.includes('--fallback-provider'), 'not the runner\'s')
  assert.equal(parseAuto(['--only', '22', '--fixer', 'claude']).fallbackProvider, 'claude')
})

const M21 = { number: '21', name: '21-maintenance', rel: 'specs/21-maintenance', title: 'M21：系统维护' }
const M22 = { number: '22', name: '22-x', rel: 'specs/22-x', title: 'M22：示例' }
const FAIL_TAIL = '✗ 验收命令失败：pnpm test\n  修好后从这里继续：run-milestones --from 22\n'

test('run-milestones-auto: the fix prompt, the logs and the failure mail follow the provider', async () => {
  const context = {
    milestone: M22, target: { cwd: '/repo', spec: M22.rel, cross: false }, failure: parseFailure(FAIL_TAIL), runnerLog: null, repoRoot: '/repo',
    round: 1, maxRounds: 1, runnerCommand: 'run-milestones --only 22', statusPath: `${M22.rel}/STATUS`, workingStatus: null, attempts: [], tail: FAIL_TAIL, gitStatus: '',
    slot: { file: '/repo/a.json', nonce: 'n1' },
  }
  assert.equal(fixMilestone({ ...context, prompt: PROMPTS.opencode }), fixMilestone(context))
  const kimi = fixMilestone({ ...context, prompt: PROMPTS.kimi })
  assert.match(kimi, /headless Kimi Code session/u)
  assert.ok(kimi.includes(`takes over this very session, ${PROMPTS.kimi.takeoverWhere}.`))
  assert.ok(kimi.includes(HEADLESS_NOTE))
  assert.doesNotMatch(kimi, /nonce/u)

  let log = ''
  let mail = null
  const repo = { head: 'h0', upstream: 'h0' }
  let clock = 0
  const deps = {
    command: 'run-milestones-auto --only 22', repoRoot: '/repo', mailTag: '[X]', fallbackProblem: null, fallbackLabel: 'Kimi 兜底会话', prompt: PROMPTS.kimi,
    sessionLines: ({ session }) => [`接管 Kimi 会话（会话 ID ${session.id}）：`, '  电脑：kimi -r ' + session.id],
    now: () => (clock += 1000), milestones: () => [M21, M22], targetOf: m => ({ cwd: '/repo', spec: m.rel, cross: false }), repoOf: () => '/repo',
    status: m => (m === M21 ? 'done' : 'pending'), workingStatus: () => null, clearStatus: () => {}, fingerprint: () => 't', head: () => repo.head,
    isPushed: () => true, upstreamName: () => 'origin/x', protectedBranch: () => null, branch: () => 'x', commitsSince: () => [], push: () => ({ ok: true, output: '' }),
    gitStatus: () => '', timingsMark: () => 0, timingsSince: () => [], attemptsOf: () => [], lastFailedMilestone: () => null, runnerLog: () => null,
    runRunner: async args => ({ args, code: 1, tail: FAIL_TAIL }),
    decisionSlot: () => ({ file: '/repo/a.json', nonce: 'n1' }),
    runFallback: async request => ({ started: true, stopped: true, session: { id: 'session_kimi', title: 'M22 修复', directory: '/repo' }, decision: decision('give-up'), prompt: request.prompt }),
    handover: async session => ({ summary: null, error: null, stopped: true, title: session.title }),
    interrupted: () => false,
    sendMail: async (subject, text) => { mail = { subject, text } },
    log: text => { log += text },
  }
  const result = await autoRun(parseAuto(['--only', '22', '--fix-rounds', '1']), deps)
  assert.equal(result.outcome, 'failure')
  assert.match(log, /22-x 失败，交给 Kimi 兜底会话分析修复（第 1\/1 轮，新会话）/u)
  assert.match(mail.text, /接管 Kimi 会话（会话 ID session_kimi）[\s\S]*kimi -r session_kimi/u)
  assert.doesNotMatch(mail.text, /OpenCode/u)
  assert.equal(result.session.id, 'session_kimi', 'main hands this session to afterMail')
  assert.ok(result.handedOver, 'the handover before the mail ran')
  const blocked = await autoRun(parseAuto(['--only', '22']), { ...deps, fallbackProblem: 'Kimi Code CLI 没有安装' })
  assert.match(blocked.text, /没有交给 Kimi 兜底会话：Kimi Code CLI 没有安装/u)
})

test('auto-milestones: the drafting prompt follows the provider and says autopilot is on', () => {
  const context = {
    repo: '/repo', milestones: [{ ...M21, status: 'done' }], planSize: { warnBytes: 35_000, maxBytes: 50_000 }, slot: { file: '/repo/a.json', nonce: 'n1' },
  }
  const opencode = draftPrompt(context)
  assert.equal(draftPrompt({ ...context, prompt: PROMPTS.opencode }), opencode)
  assert.match(opencode, /fallback session on the user's OpenCode service/u)
  assert.match(opencode, /`nonce` is exactly `n1`/u)
  assert.match(opencode, /autopilot is on for this run/u, 'Kimi answers tradeoffs only when the task says so')
  const claude = draftPrompt({ ...context, prompt: PROMPTS.claude })
  assert.match(claude, /headless Claude Code session/u)
  assert.match(claude, /JSON schema of this run[\s\S]*`tradeoffs`/u)
  assert.doesNotMatch(claude, /nonce/u)
  assert.ok(claude.includes(HEADLESS_NOTE))
})
