import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadConfig } from '../src/config.mjs'
import { answerSection, validateDecision } from '../src/fallback.mjs'
import { batchMail, mailFor, parseArgs as parseRefine, refineSpec, tradeoffReportSection, tradeoffsOf } from '../src/refine-plan.mjs'
import { continueCommand, isExternal, parseArgs as parseRun, refineAndRun } from '../src/refine-and-run.mjs'

const TRADEOFF = { point: '授权码限流', choice: '只计已注册 AppId', reason: '省一套持久化状态' }
const SESSION = { id: 'ses_auto1', title: 'REPO · M35 plan 评审兜底', directory: '/repo' }
const dec = (next, extra = {}) => ({ next, rootCause: '根因', summary: '经过', actionsTaken: ['做了'], userActions: [], ...extra })

function world(options, { runs, answers = [], convergence = null }) {
  const calls = { runs: 0, fallback: [], fresh: 0, log: '' }
  let clock = 0
  const shell = { repo: '/repo', spec: 'specs/35-foo', shown: 'specs/35-foo', title: 'M35：示例', problems: [], decisions: [], rounds: [] }
  const deps = {
    fallbackProblem: null, label: 'M35',
    refineOnce: async () => {
      calls.runs += 1
      const next = runs.shift()
      assert.ok(next, 'unexpected refine run')
      return { ...shell, result: next.result, outcome: `结论-${next.result}`, runDir: `.plan-refine-logs/${next.result}`, logFile: 'log', durationMs: 60_000,
        paths: { logFile: '/repo/log', runDir: '/repo/run', reportFile: '/repo/r.md' }, convergence: null, ...next.extra }
    },
    convergence: () => convergence,
    notReviewed: outcome => ({ ...shell, outcome, logFile: null, durationMs: 0, paths: { logFile: null, runDir: null, reportFile: null } }),
    context: result => ({
      ...shell, documents: ['specs/35-foo/plan.md'], outcome: result.outcome, reportFile: result.paths.reportFile, runDir: result.paths.runDir,
      logFile: result.paths.logFile ?? '(none)', continueCommand: 'refine-and-run --only 35', rerunCommand: 'refine-plan specs/35-foo', machineNotes: [],
      autopilot: options.autopilot, stopFor: ['计费'],
    }),
    decisionSlot: round => ({ file: `/repo/answers/round-${round}.json`, nonce: `n${round}` }),
    runFallback: async request => {
      calls.fallback.push(request)
      const answer = answers.shift()
      assert.ok(answer, 'unexpected fallback round')
      return { started: true, stopped: true, logFile: '/repo/f.log', ...answer, session: request.session ?? { ...SESSION } }
    },
    handover: async session => ({ summary: 'x', error: null, stopped: true, title: session.title }),
    snapshot: () => 0, stray: () => [], head: () => 'base', now: () => (clock += 60_000),
    log: text => { calls.log += text },
    markFresh: () => { calls.fresh += 1 },
  }
  return { deps, calls }
}
const STALLED = { result: 'unresolved', extra: { convergence: '同一个阻塞问题连续两轮出现' } }

test('--autopilot is off by default and given to refine-plan and refine-and-run alike', () => {
  assert.equal(parseRefine(['specs/35-foo']).autopilot, false)
  assert.equal(parseRefine(['specs/35-foo', '--autopilot']).autopilot, true)
  const plain = parseRun(['--only', '35'])
  assert.equal(plain.autopilot, false)
  assert.ok(!plain.refineArgs.includes('--autopilot'))
  const auto = parseRun(['--only', '35', '--autopilot'])
  assert.equal(auto.autopilot, true)
  assert.ok(auto.refineArgs.includes('--autopilot'))
  assert.ok(auto.autoArgs.includes('--autopilot'), 'run-milestones-auto settles trade-offs of the implementation too')
  assert.ok(!plain.autoArgs.includes('--autopilot'))
  assert.match(continueCommand(auto), /--autopilot/u)
})

test('a stalled review under --autopilot: the session settles it, every trade-off is recorded, the review runs again', async () => {
  const options = parseRefine(['specs/35-foo', '--autopilot'])
  const { deps, calls } = world(options, { runs: [STALLED, { result: 'approved' }], answers: [{ decision: dec('rerun', { tradeoffs: [TRADEOFF] }) }] })
  const result = await refineSpec(options, deps)
  assert.equal(result.result, 'approved')
  assert.equal(calls.runs, 2)
  assert.equal(calls.fresh, 1, 'the old history must not stop the new review again')
  assert.deepEqual(result.tradeoffs, [{ ...TRADEOFF, round: 1 }])
  const { prompt } = calls.fallback[0]
  assert.match(prompt, /## Autopilot is on/u)
  assert.match(prompt, /`tradeoffs` an array of/u)
  assert.match(prompt, /autopilot\.stopFor.*`计费`/u)
  const mail = mailFor({ ...result, spec: result.shown })
  assert.match(mail.text, /自动定的取舍/u)
  assert.match(mail.text, /卡住的点：授权码限流/u)
  assert.match(tradeoffReportSection(result.tradeoffs), /## 自动定的取舍[\s\S]*定下的取舍：只计已注册 AppId[\s\S]*理由：省一套持久化状态/u)
  const batch = batchMail([{ ...result, result: 'approved', shown: 'specs/35-foo' }], '[X]')
  assert.match(batch.text, /自动定的取舍[\s\S]*授权码限流 → 只计已注册 AppId/u)
})

test('a stuck point without trade-offs is not settled: no new review, the user decides', async () => {
  const options = parseRefine(['specs/35-foo', '--autopilot'])
  const { deps, calls } = world(options, { runs: [STALLED], answers: [{ decision: dec('rerun') }] })
  const result = await refineSpec(options, deps)
  assert.equal(calls.runs, 1)
  assert.equal(result.result, 'unresolved')
  assert.match(result.stopReason, /没有回传取舍/u)
  assert.equal(calls.fresh, 0)
  const decisions = [{ source: '第 1 轮评审', text: '### R1-2：要不要保留旧接口' }]
  const again = world(options, { runs: [{ result: 'approved', extra: { decisions } }], answers: [{ decision: dec('rerun') }] })
  const second = await refineSpec(options, again.deps)
  assert.equal(again.calls.runs, 1)
  assert.equal(second.result, 'decisions')
  assert.match(second.stopReason, /没有回传取舍/u)
})

test('give-up under --autopilot still hands the plan to the user', async () => {
  const options = parseRefine(['specs/35-foo', '--autopilot'])
  const { deps, calls } = world(options, { runs: [STALLED], answers: [{ decision: dec('give-up', { userActions: ['涉及计费，请你定'] }) }] })
  const result = await refineSpec(options, deps)
  assert.equal(result.result, 'unresolved')
  assert.equal(calls.runs, 1)
  assert.deepEqual(result.tradeoffs, [])
})

test('without --autopilot a stalled review never reaches the session', async () => {
  const options = parseRefine(['specs/35-foo'])
  const { deps, calls } = world(options, { runs: [STALLED], answers: [] })
  const result = await refineSpec(options, deps)
  assert.equal(result.result, 'unresolved')
  assert.equal(calls.fallback.length, 0)
  assert.equal(calls.fresh, 0)
  const before = world(options, { runs: [], convergence: '累计评审已达 6 轮' })
  const stopped = await refineSpec(options, before.deps)
  assert.equal(stopped.result, 'unresolved')
  assert.equal(before.calls.runs, 0)
  assert.equal(before.calls.fallback.length, 0)
})

test('a history that already stalls: --autopilot lets the session settle it before any new review', async () => {
  const options = parseRefine(['specs/35-foo', '--autopilot'])
  const { deps, calls } = world(options, { runs: [{ result: 'approved' }], answers: [{ decision: dec('rerun', { tradeoffs: [TRADEOFF] }) }], convergence: '累计评审已达 6 轮' })
  const result = await refineSpec(options, deps)
  assert.equal(calls.fallback.length, 1)
  assert.equal(calls.runs, 1, 'only the review after the session')
  assert.equal(result.result, 'approved')
  assert.equal(result.tradeoffs.length, 1)
})

test('the trade-offs of every round are collected in order', () => {
  const rounds = [{ number: 1, decision: { tradeoffs: [TRADEOFF] } }, { number: 2, decision: null }, { number: 3, decision: { tradeoffs: [{ ...TRADEOFF, point: '第二点' }] } }]
  assert.deepEqual(tradeoffsOf(rounds).map(item => [item.round, item.point]), [[1, '授权码限流'], [3, '第二点']])
  assert.equal(tradeoffReportSection([]), '')
})

test('the answer carries tradeoffs only when asked, and they are validated', () => {
  const base = { next: 'rerun', rootCause: 'a', summary: 'b', actionsTaken: [], userActions: [] }
  const nexts = ['rerun', 'give-up']
  assert.equal(validateDecision(base, nexts), null)
  assert.equal(validateDecision({ ...base, tradeoffs: [TRADEOFF] }, nexts), null)
  assert.equal(validateDecision({ ...base, tradeoffs: [] }, nexts), null)
  assert.match(validateDecision({ ...base, tradeoffs: 'x' }, nexts), /tradeoffs/u)
  assert.match(validateDecision({ ...base, tradeoffs: [{ point: 'a', choice: 'b' }] }, nexts), /tradeoffs/u)
  assert.match(validateDecision({ ...base, tradeoffs: [{ point: 'a', choice: ' ', reason: 'c' }] }, nexts), /tradeoffs/u)
  assert.match(answerSection({ file: '/f.json', nonce: 'n1', nexts, tradeoffs: true }), /"tradeoffs"/u)
  assert.doesNotMatch(answerSection({ file: '/f.json', nonce: 'n1', nexts }), /tradeoffs/u)
})

test('workflows.json: autopilot is optional and checked', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ow-autopilot-'))
  try {
    mkdirSync(join(repo, '.opencode'))
    const write = value => writeFileSync(join(repo, '.opencode', 'workflows.json'), JSON.stringify(value))
    assert.deepEqual(loadConfig(repo).autopilot, { stopFor: [], externalMilestones: [] })
    write({ autopilot: { stopFor: ['计费'], externalMilestones: ['M76'] } })
    assert.deepEqual(loadConfig(repo).autopilot, { stopFor: ['计费'], externalMilestones: ['M76'] })
    write({ autopilot: { stopFor: '计费' } })
    assert.throws(() => loadConfig(repo), /autopilot\.stopFor 必须是字符串数组/u)
    write({ autopilot: { other: 1 } })
    assert.throws(() => loadConfig(repo), /autopilot 只认 stopFor、externalMilestones/u)
    write({ autopilot: [] })
    assert.throws(() => loadConfig(repo), /autopilot 必须是对象/u)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

const M = number => ({ number: String(number), name: `${number}-x`, rel: `specs/${number}-x`, title: `M${number}` })

test('externalMilestones are matched by number, M-number or directory, in any case', () => {
  const m76 = M(76)
  assert.ok(isExternal(m76, ['M76']))
  assert.ok(isExternal(m76, ['m76']))
  assert.ok(isExternal(m76, ['76']))
  assert.ok(isExternal(m76, ['specs/76-x']))
  assert.ok(isExternal(m76, ['76-x']))
  assert.ok(!isExternal(m76, ['M75']))
  assert.ok(!isExternal(m76, []))
})

function runWorld(external) {
  const calls = { refine: 0, implement: 0, mail: [], log: '' }
  const deps = {
    scope: () => [M(75), M(76)],
    state: () => ({ status: 'pending', statusFile: false, refined: false }),
    refine: async () => { calls.refine += 1; return { code: 0, records: [] } },
    commitPlan: () => ({ ok: true, message: 'ok' }),
    implement: async () => { calls.implement += 1; return 0 },
    protectedBranches: () => [], unpushed: () => [], interrupted: () => false,
    externalMilestones: () => external,
    log: text => { calls.log += text },
    mailFailure: async (subject, text) => { calls.mail.push({ subject, text }) },
  }
  return { deps, calls }
}

test('--autopilot stops before a milestone that waits for someone else: nothing is reviewed or written', async () => {
  const { deps, calls } = runWorld(['M76'])
  const result = await refineAndRun(parseRun(['--only', '75-76', '--autopilot']), deps)
  assert.equal(result.code, 1)
  assert.equal(result.phase, 'external')
  assert.deepEqual(result.pending.map(item => item.number), ['76'])
  assert.equal(calls.refine, 0)
  assert.equal(calls.implement, 0)
  assert.match(calls.mail[0].subject, /自动模式/u)
  assert.match(calls.mail[0].text, /specs\/76-x/u)
  assert.match(calls.mail[0].text, /处理好后继续：refine-and-run --only 75-76 --autopilot/u)
})

test('without --autopilot externalMilestones change nothing', async () => {
  const { deps, calls } = runWorld(['M76'])
  const result = await refineAndRun(parseRun(['--only', '75-76']), deps)
  assert.notEqual(result.phase, 'external')
  assert.equal(calls.refine, 1)
})
