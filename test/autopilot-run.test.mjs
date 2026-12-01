import assert from 'node:assert/strict'
import test from 'node:test'
import { autoRun, fixPrompt, followUpPrompt, parseArgs, parseFailure } from '../src/run-milestones-auto.mjs'

const M21 = { number: '21', name: '21-maintenance', rel: 'specs/21-maintenance', title: 'M21：系统维护' }
const M22 = { number: '22', name: '22-dsh-0.2.0', rel: 'specs/22-dsh-0.2.0', title: 'M22：DSH 升级到 0.2.0-rc.2' }
const FAIL_TAIL = '$ pnpm test\n✗ 验收命令失败：pnpm test\n  修好后从这里继续：run-milestones --from 22\n'
const TRADEOFF = { point: '审查反复退回限流的并发窗口', choice: '接受极少数并发下多放行一次', reason: '堵住它要新增持久化计数，得不偿失' }

const decision = (next, extra = {}) => ({
  next, rootCause: `根因-${next}`, summary: `经过-${next}`, actionsTaken: [`做了-${next}`],
  userActions: next === 'give-up' ? ['涉及服务器配置，请你定'] : [], ...extra,
})

// A scripted world as in run-milestones-auto.test.mjs, plus the milestone's notes file.
function world({ runs, answers = [], stopFor = [] }) {
  const repo = { done: new Set([M21.name]), head: 'base', upstream: 'base', commits: [], working: null, notes: null }
  const calls = { runner: [], fallback: [], mail: [], handover: 0, log: '' }
  let clock = 0
  let created = 0
  const commit = () => {
    repo.done.add(M22.name)
    repo.working = null
    repo.head = `c${repo.commits.length}`
    repo.commits.push(`${repo.head} feat(M22): ${M22.title}`)
  }
  const deps = {
    command: 'run-milestones-auto --only 22 --autopilot', repoRoot: '/repo', mailTag: '[HARNESS]',
    endpoint: { url: 'http://127.0.0.1:49374', version: '2.2.7', explicit: false },
    fallbackProblem: null,
    now: () => (clock += 60_000),
    milestones: () => [M21, M22],
    targetOf: milestone => ({ cwd: '/repo', spec: milestone.rel, cross: false }),
    repoOf: () => '/repo',
    status: milestone => (repo.done.has(milestone.name) ? 'done' : 'pending'),
    workingStatus: () => repo.working,
    clearStatus: () => { repo.working = null },
    fingerprint: () => 'tree',
    head: () => repo.head,
    isPushed: () => repo.head === repo.upstream,
    upstreamName: () => 'origin/feat/x',
    protectedBranch: () => null,
    branch: () => 'feat/x',
    commitsSince: () => [...repo.commits],
    push: () => { repo.upstream = repo.head; return { ok: true, output: '' } },
    gitStatus: () => '',
    timingsMark: () => 0,
    timingsSince: () => [{ milestone: M22.name, agentMs: 60_000, acceptanceMs: 30_000, totalMs: 95_000, result: 'committed' }],
    attemptsOf: () => [],
    lastFailedMilestone: () => null,
    runnerLog: name => ({ path: `/repo/.milestone-logs/${name}-t.log`, bytes: 1_048_576 }),
    runRunner: async args => {
      calls.runner.push(args)
      const step = runs.shift()
      assert.ok(step, `unexpected runner call: ${args.join(' ')}`)
      if (step === 'commit') { commit(); repo.upstream = repo.head; return { args, code: 0, tail: '✓ 已提交' } }
      return { args, code: 1, tail: FAIL_TAIL }
    },
    decisionSlot: (name, round) => ({ file: `/repo/.milestone-logs/fallback/run-1/${name}/round-${round}.json`, nonce: `nonce-${round}` }),
    runFallback: async request => {
      calls.fallback.push(request)
      const answer = answers.shift()
      assert.ok(answer, 'unexpected fallback round')
      answer.effect?.(repo)
      const session = request.session ?? { id: `ses_server${++created}`, title: 'HARNESS · M22 实现失败兜底', directory: '/repo' }
      return { started: true, logFile: '/repo/.milestone-logs/fallback.log', stopped: true, ...answer, session }
    },
    handover: async session => { calls.handover += 1; return { summary: '请你决定', error: null, stopped: true, title: session.title } },
    stopFor: () => stopFor,
    notesHash: () => repo.notes,
    interrupted: () => false,
    sendMail: async (subject, text) => { calls.mail.push({ subject, text }) },
    log: text => { calls.log += text },
  }
  return { deps, calls, repo }
}

const auto = (...extra) => parseArgs(['--only', '22', '--autopilot', ...extra])
const writeNotes = repo => { repo.notes = '## 自动定的取舍\n- 接受极少数并发下多放行一次' }

test('--autopilot is off by default and is not passed on to the runner', () => {
  assert.equal(parseArgs(['--only', '22']).autopilot, false)
  const options = auto()
  assert.equal(options.autopilot, true)
  assert.ok(!options.runnerArgs.includes('--autopilot'), 'run-milestones does not know it')
})

test('the fix prompt asks for NOTES.md and tradeoffs only with --autopilot, and keeps what stays with the user', () => {
  const context = {
    milestone: M22, target: { cwd: '/repo', spec: M22.rel, cross: false }, failure: parseFailure(FAIL_TAIL), runnerLog: null,
    repoRoot: '/repo', round: 1, maxRounds: 2, runnerCommand: 'run-milestones --only 22', statusPath: `${M22.rel}/STATUS`,
    workingStatus: null, attempts: [], tail: FAIL_TAIL, gitStatus: '',
    slot: { file: '/repo/r1.json', nonce: 'nonce-1' },
  }
  const plain = fixPrompt(context)
  assert.doesNotMatch(plain, /Autopilot is on/u)
  assert.doesNotMatch(plain, /tradeoffs/u)
  const prompt = fixPrompt({ ...context, autopilot: true, stopFor: ['计费'] })
  assert.match(prompt, /## Autopilot is on/u)
  assert.match(prompt, /`specs\/22-dsh-0\.2\.0\/NOTES\.md`/u)
  assert.match(prompt, /## 自动定的取舍/u)
  assert.match(prompt, /server, its configuration, a deployment or online data/u)
  assert.match(prompt, /conflict between plan\.md and the requirement or design documents/u)
  assert.match(prompt, /autopilot\.stopFor.*`计费`/u)
  // Keeping a recorded decision and accepting a harmless race window are settled, not handed over.
  assert.match(prompt, /Keeping a recorded decision is a trade-off you settle yourself/u)
  assert.match(prompt, /Only changing or reversing such a decision is `give-up`/u)
  assert.match(prompt, /Keeping existing behaviour unchanged, or narrowing it, is not a security question/u)
  assert.match(prompt, /race window between two reads/u)
  assert.doesNotMatch(prompt, /anything about security you are not sure of/u)
  assert.match(prompt, /`tradeoffs` an array of/u)
  const follow = followUpPrompt({ ...context, round: 2, autopilot: true, previous: { decision: decision('review'), applied: 'review' } })
  assert.match(follow, /"tradeoffs"/u)
})

test('a trade-off recorded in NOTES.md and sent back: the runner re-reviews, and the mail lists it', async () => {
  const { deps, calls } = world({ runs: ['fail', 'commit'], answers: [{ decision: decision('review', { tradeoffs: [TRADEOFF] }), effect: writeNotes }] })
  const result = await autoRun(auto(), deps)
  assert.equal(result.outcome, 'success')
  assert.ok(calls.runner[1].includes('--review'))
  assert.match(calls.fallback[0].prompt, /## Autopilot is on/u)
  assert.match(result.text, /自动定的取舍/u)
  assert.match(result.text, /卡住的点：审查反复退回限流的并发窗口/u)
  assert.match(result.text, /定下的取舍：接受极少数并发下多放行一次/u)
  assert.match(result.text, /\(?22-dsh-0\.2\.0/u)
})

test('NOTES.md changed but no trade-offs sent back: stop, no re-run, the user is told', async () => {
  const { deps, calls } = world({ runs: ['fail'], answers: [{ decision: decision('review'), effect: writeNotes }] })
  const result = await autoRun(auto(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.runner.length, 1)
  assert.match(result.text, /改了 specs\/22-dsh-0\.2\.0\/NOTES\.md 却没有回传取舍/u)
})

test('trade-offs sent back but NOTES.md untouched: stop, no re-run', async () => {
  const { deps, calls } = world({ runs: ['fail'], answers: [{ decision: decision('review', { tradeoffs: [TRADEOFF] }) }] })
  const result = await autoRun(auto(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.runner.length, 1)
  assert.match(result.text, /NOTES\.md 没有改动，取舍没有写进里程碑目录/u)
})

test('give-up under --autopilot still goes to the user, with the session handed over', async () => {
  const { deps, calls } = world({ runs: ['fail'], answers: [{ decision: decision('give-up') }] })
  const result = await autoRun(auto(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.runner.length, 1)
  assert.equal(calls.handover, 1)
  assert.match(result.text, /涉及服务器配置，请你定/u)
})

test('without --autopilot nothing about NOTES.md is checked and no trade-offs are asked for', async () => {
  const { deps, calls } = world({ runs: ['fail', 'commit'], answers: [{ decision: decision('review'), effect: writeNotes }] })
  const result = await autoRun(parseArgs(['--only', '22']), deps)
  assert.equal(result.outcome, 'success')
  assert.doesNotMatch(calls.fallback[0].prompt, /Autopilot is on/u)
  assert.doesNotMatch(result.text, /自动定的取舍/u)
})

test('the stopFor topics of workflows.json reach the prompt', async () => {
  const { deps, calls } = world({ runs: ['fail', 'commit'], stopFor: ['计费'], answers: [{ decision: decision('review', { tradeoffs: [TRADEOFF] }), effect: writeNotes }] })
  await autoRun(auto(), deps)
  assert.match(calls.fallback[0].prompt, /`计费`/u)
})
