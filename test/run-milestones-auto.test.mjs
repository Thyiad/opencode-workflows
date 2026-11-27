import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DECISIONS, autoRun, claudeVersionSupported, fixPrompt, followUpPrompt, milestonesInScope, parseArgs,
  parseFailure, resolveClaudeBin, runnerArgsFor,
  fixRules,
} from '../src/run-milestones-auto.mjs'
import { startFakeOpenCode, writeAnswer } from './fake-opencode-server.mjs'

const M21 = { number: '21', name: '21-maintenance', rel: 'specs/21-maintenance', title: 'M21：系统维护' }
const M22 = { number: '22', name: '22-dsh-0.2.0', rel: 'specs/22-dsh-0.2.0', title: 'M22：DSH 升级到 0.2.0-rc.2' }
const FAIL_TAIL = '$ pnpm --filter qiwi-dsh-backend test\n...\n✗ 验收命令失败：pnpm --filter qiwi-dsh-backend test\n  修好后从这里继续：run-milestones --from 22\n'
const SLOT = { file: '/repo/.milestone-logs/fallback/run-1/22-dsh-0.2.0/round-1.json', nonce: 'nonce-1' }

const decision = (next, extra = {}) => ({
  next, rootCause: `根因-${next}`, summary: `经过-${next}`, actionsTaken: [`做了-${next}`],
  userActions: next === 'give-up' ? ['彻底退出 Kimi 后重跑'] : [], ...extra,
})

// A scripted world: the runner and the fallback session answer from queues and
// change the fake repository the way the real ones would. A runner step is
// 'commit' (acceptance passed: commit and push), 'fail' (acceptance failed),
// or a function of the repository returning the result. The session is created
// by the first round, with an ID the "service" makes.
function world({ runs, answers = [], mail = true, working = null, handoverResult = undefined, fallbackProblem = null }) {
  const repo = { done: new Set([M21.name]), head: 'base', upstream: 'base', commits: [], working, tree: 'tree-0', pushOk: true }
  const calls = { runner: [], fallback: [], handover: [], slots: [], mail: [], cleared: [], pushes: 0, log: '' }
  let clock = 0
  let created = 0
  const commit = () => {
    repo.done.add(M22.name)
    repo.working = null
    repo.head = `c${repo.commits.length}`
    repo.commits.push(`${repo.head} feat(M22): M22：DSH 升级到 0.2.0-rc.2`)
  }
  const deps = {
    command: 'run-milestones-auto --only 22', repoRoot: '/repo', mailTag: '[HARNESS]',
    endpoint: { url: 'http://127.0.0.1:49374', version: '2.2.7', explicit: false },
    fallbackProblem,
    now: () => (clock += 60_000),
    milestones: () => [M21, M22],
    targetOf: milestone => ({ cwd: '/repo', spec: milestone.rel, cross: false }),
    repoOf: () => '/repo',
    status: milestone => (repo.done.has(milestone.name) ? 'done' : repo.working === 'APPROVED' ? 'approved-uncommitted' : 'pending'),
    workingStatus: () => repo.working,
    clearStatus: milestone => { calls.cleared.push(milestone.name); repo.working = null },
    fingerprint: () => repo.tree,
    head: () => repo.head,
    isPushed: () => repo.head === repo.upstream,
    upstreamName: () => 'origin/feat/rewrite',
    protectedBranch: () => null,
    branch: () => 'feat/rewrite',
    commitsSince: () => [...repo.commits],
    push: () => {
      calls.pushes += 1
      if (repo.pushOk) repo.upstream = repo.head
      return { ok: repo.pushOk, output: repo.pushOk ? '' : 'fatal: unable to access gitee.com' }
    },
    gitStatus: () => ' M qiwi-dsh-backend/src/llm/gateway.ts',
    timingsMark: () => 0,
    timingsSince: () => [{ milestone: M22.name, agentMs: 60_000, acceptanceMs: 30_000, totalMs: 95_000, result: 'committed' }],
    attemptsOf: () => [{ startedAt: '2026-09-30T02:34:08.615Z', result: 'failed', agentMs: 0, acceptanceMs: 201_540 }],
    lastFailedMilestone: () => null,
    runnerLog: name => ({ path: `/repo/.milestone-logs/${name}-t.log`, bytes: 3_145_728 }),
    runRunner: async args => {
      calls.runner.push(args)
      const step = runs.shift()
      assert.ok(step, `unexpected runner call: ${args.join(' ')}`)
      if (step === 'commit') { commit(); repo.upstream = repo.head; return { args, code: 0, tail: '✓ 已提交' } }
      if (step === 'fail') return { args, code: 1, tail: FAIL_TAIL }
      return { args, ...step(repo, commit) }
    },
    decisionSlot: (name, round) => {
      calls.slots.push([name, round])
      return { file: `/repo/.milestone-logs/fallback/run-1/${name}/round-${round}.json`, nonce: `nonce-${round}` }
    },
    runFallback: async request => {
      calls.fallback.push(request)
      const answer = answers.shift()
      assert.ok(answer, 'unexpected fallback round')
      answer.effect?.(repo)
      if (answer.started === false) return { started: false, session: null, error: answer.error, stopped: true }
      const session = request.session ?? { id: `ses_server${++created}`, title: 'HARNESS · M22 实现失败兜底 · 11-15 09:30', directory: '/repo' }
      return { started: true, logFile: `/repo/.milestone-logs/fallback-${request.milestone.name}.log`, stopped: true, ...answer, session }
    },
    handover: async (session, info) => {
      calls.handover.push({ session: { ...session }, info })
      return handoverResult === undefined
        ? { summary: '1. 要不要换掉 Kimi：建议退出 Kimi 后重跑。', error: null, stopped: true, title: `${session.title} · 待你处理` }
        : handoverResult
    },
    interrupted: () => false,
    sendMail: mail ? async (subject, text) => { calls.mail.push({ subject, text }) } : null,
    log: text => { calls.log += text },
  }
  return { deps, calls, repo }
}

const only22 = (...extra) => parseArgs(['--only', '22', ...extra])

test('success on the first run: --push added once, one email with commits and time', async () => {
  const { deps, calls } = world({ runs: ['commit'] })
  const result = await autoRun(only22('--push'), deps)
  assert.equal(result.outcome, 'success')
  assert.deepEqual(calls.runner, [['--only', '22', '--push']])
  assert.equal(calls.fallback.length, 0)
  assert.equal(calls.mail.length, 1)
  const [{ subject, text }] = calls.mail
  assert.equal(subject, '[HARNESS] M22 ✅ 成功')
  assert.match(text, /M22：DSH 升级到 0\.2\.0-rc\.2（specs\/22-dsh-0\.2\.0）/u)
  assert.match(text, /推送到 origin\/feat\/rewrite 的提交：\n {2}c0 feat\(M22\)/u)
  assert.match(text, /22-dsh-0\.2\.0 {2}1 次 {2}实现与审查 1 分 0 秒/u)
  assert.doesNotMatch(text, /兜底|Claude/u)
})

test('a transient failure: the session accepts, the runner re-runs acceptance and commits', async () => {
  const { deps, calls } = world({ runs: ['fail', 'commit'], working: 'APPROVED', answers: [{ decision: decision('accept') }] })
  const result = await autoRun(only22('--resume'), deps)
  assert.equal(result.outcome, 'success')
  // The user's --resume applies to the first run only.
  assert.deepEqual(calls.runner, [['--only', '22', '--resume', '--push'], ['--only', '22', '--push']])
  assert.deepEqual(calls.cleared, [])
  const [request] = calls.fallback
  assert.equal(request.session, null, 'the first round creates the session')
  assert.deepEqual(request.slot, SLOT)
  assert.equal(request.milestone, M22)
  assert.equal(request.timeoutMs, 60 * 60_000)
  assert.match(request.prompt, /✗ 验收命令失败：pnpm --filter qiwi-dsh-backend test/u)
  assert.match(request.prompt, /\/repo\/\.milestone-logs\/22-dsh-0\.2\.0-t\.log` \(3\.0 MB\)/u)
  assert.match(request.prompt, /`specs\/22-dsh-0\.2\.0\/STATUS` in the working tree: `APPROVED`/u)
  assert.match(request.prompt, /write exactly one JSON object to `\/repo\/\.milestone-logs\/fallback\/run-1\/22-dsh-0\.2\.0\/round-1\.json`/u)
  assert.match(request.prompt, /`nonce` is exactly `nonce-1`/u)
  assert.equal(calls.handover.length, 0, 'fixed: nothing to hand over')
  const [{ subject, text }] = calls.mail
  assert.equal(subject, '[HARNESS] M22 ✅ 成功（兜底修复后）')
  assert.match(text, /第 1 轮 · 22-dsh-0\.2\.0 · accept（重新验收）[\s\S]*会话：ses_server1/u)
  assert.match(text, /根因：根因-accept[\s\S]*- 做了-accept/u)
})

test('the session changed code: STATUS is cleared and the runner re-reviews with --review before it accepts and commits', async () => {
  const { deps, calls } = world({
    runs: ['fail', 'commit'], working: 'APPROVED',
    answers: [{ decision: decision('review'), effect: repo => { repo.tree = 'tree-1' } }],
  })
  assert.equal((await autoRun(only22(), deps)).outcome, 'success')
  assert.deepEqual(calls.cleared, [M22.name])
  assert.deepEqual(calls.runner[1], ['--only', '22', '--review', '--push'])
})

test('accept after changing files is downgraded to review, so the change is reviewed', async () => {
  const { deps, calls } = world({
    runs: ['fail', 'commit'], working: 'APPROVED',
    answers: [{ decision: decision('accept'), effect: repo => { repo.tree = 'tree-1' } }],
  })
  assert.equal((await autoRun(only22(), deps)).outcome, 'success')
  assert.deepEqual(calls.runner[1], ['--only', '22', '--review', '--push'])
  assert.match(calls.mail[0].text, /accept（重新验收） → 按 review 处理[\s\S]*改按 review 处理/u)
})

test('accept without APPROVED in STATUS stops instead of re-running a fresh agent', async () => {
  const { deps, calls } = world({ runs: ['fail'], working: null, answers: [{ decision: decision('accept') }] })
  const result = await autoRun(only22(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.runner.length, 1)
  assert.match(calls.mail[0].text, /兜底会话选择 accept，但 specs\/22-dsh-0\.2\.0\/STATUS 不是 APPROVED/u)
})

test('--resume from the session clears STATUS and continues the implementation', async () => {
  const { deps, calls } = world({ runs: ['fail', 'commit'], answers: [{ decision: decision('resume') }] })
  assert.equal((await autoRun(only22(), deps)).outcome, 'success')
  assert.deepEqual(calls.runner[1], ['--only', '22', '--resume', '--push'])
  assert.deepEqual(calls.cleared, [M22.name])
})

test('give-up: the stopped session sums up first, then the email names it and how to open it', async () => {
  const { deps, calls } = world({ runs: ['fail'], answers: [{ decision: decision('give-up', { rootCause: 'Kimi 占用了 out\\ci-package 里的 asar' }) }] })
  const result = await autoRun(only22(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(result.session.id, 'ses_server1')
  // The summary is asked for once the round is over, before the mail.
  assert.equal(calls.handover.length, 1)
  assert.equal(calls.handover[0].session.id, 'ses_server1')
  assert.equal(calls.handover[0].info.continueCommand, 'run-milestones-auto --only 22')
  assert.equal(calls.handover[0].info.milestone, M22.name)
  assert.ok(calls.log.indexOf('请它整理') < calls.log.indexOf('❌ 失败'))
  const [{ subject, text }] = calls.mail
  assert.equal(subject, '[HARNESS] M22 ❌ 失败：Kimi 占用了 out\\ci-package 里的 asar')
  assert.match(text, /你需要做的：\n {2}1\. 彻底退出 Kimi 后重跑/u)
  assert.match(text, /驱动脚本报告：✗ 验收命令失败/u)
  assert.match(text, /驱动脚本：\/repo\/\.milestone-logs\/22-dsh-0\.2\.0-t\.log/u)
  assert.match(text, /日志：\/repo\/\.milestone-logs\/fallback-22-dsh-0\.2\.0\.log/u)
  assert.match(text, /OpenCode 兜底会话「HARNESS · M22 实现失败兜底 · 11-15 09:30 · 待你处理」\n {2}会话 ID：ses_server1\n {2}项目目录：\/repo/u)
  assert.match(text, /服务：http:\/\/127\.0\.0\.1:49374（OpenCode 2\.2\.7，桌面端运行的后台服务）/u)
  assert.match(text, /手机：在已配对的 OpenCode App 里打开项目 \/repo/u)
  assert.match(text, /opencode --session ses_server1 \/repo/u)
  assert.match(text, /会话整理的待决事项：\n {2}1\. 要不要换掉 Kimi/u)
  // The run was --only 22: carrying on with "--from 22" would run past it.
  assert.match(text, /修好后继续：run-milestones-auto --only 22\n/u)
  assert.match(text, /都会照常审查、验收后才提交/u)
  assert.doesNotMatch(text, /claude --resume|Remote Control/u)
})

test('the failure email keeps a --from run open-ended and a restricted run inside its selection', async () => {
  const open = world({ runs: ['fail'], answers: [{ decision: decision('give-up') }] })
  await autoRun(parseArgs(['--from', '22']), open.deps)
  assert.match(open.calls.mail[0].text, /修好后继续：run-milestones-auto --from 22\n/u)
  assert.equal(open.calls.handover[0].info.continueCommand, 'run-milestones-auto --from 22')
  const bounded = world({ runs: ['fail'], answers: [{ decision: decision('give-up') }] })
  await autoRun(parseArgs(['--from', '21', '--to', '22']), bounded.deps)
  assert.match(bounded.calls.mail[0].text, /修好后继续：run-milestones-auto --only 22\n/u)
})

test('--no-handover: no summary turn, the email still names the session and says why there is no summary', async () => {
  const { deps, calls } = world({ runs: ['fail'], answers: [{ decision: decision('give-up') }] })
  const result = await autoRun(only22('--no-handover'), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.handover.length, 0)
  assert.match(calls.mail[0].text, /会话 ID：ses_server1[\s\S]*--no-handover：没有让会话整理交接摘要/u)
})

test('a summary that fails still leaves the session to the user, and the email says so', async () => {
  const { deps, calls } = world({ runs: ['fail'], answers: [{ decision: decision('give-up') }], handoverResult: { summary: null, error: '超过 10 分 0 秒 没有结束，已取消这次自动执行（已确认停止，会话和历史保留）', stopped: true, title: 'x' } })
  await autoRun(only22(), deps)
  assert.match(calls.mail[0].text, /交接摘要没有生成（超过 10 分/u)
})

test('two rounds that do not fix it: round two continues the same session, then it is handed over', async () => {
  const { deps, calls } = world({
    runs: ['fail', 'fail', 'fail'],
    answers: [{ decision: decision('review'), effect: repo => { repo.tree = 'tree-1' } }, { decision: decision('review', { rootCause: '第二次还是超时' }) }],
  })
  const result = await autoRun(only22(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.runner.length, 3)
  assert.equal(calls.fallback.length, 2)
  assert.equal(calls.fallback[1].session.id, 'ses_server1', 'the same session, not a new one')
  assert.deepEqual(calls.slots, [[M22.name, 1], [M22.name, 2]])
  assert.match(calls.fallback[1].prompt, /^# Round 2 of 2: the re-run failed again/u)
  assert.match(calls.fallback[1].prompt, /You answered `next: review`\. The wrapper then ran `run-milestones --only 22 --review --push`/u)
  assert.match(calls.fallback[1].prompt, /round-2\.json`[\s\S]*`nonce` is exactly `nonce-2`/u)
  assert.equal(calls.handover.length, 1)
  const [{ subject, text }] = calls.mail
  assert.equal(subject, '[HARNESS] M22 ❌ 失败：第二次还是超时')
  assert.match(text, /说明：兜底会话修复 2 轮后仍然失败。/u)
  assert.match(text, /第 1 轮[\s\S]*第 2 轮/u)
})

test('without mail settings everything still runs, just without email', async () => {
  const { deps, calls } = world({ runs: ['fail', 'commit'], working: 'APPROVED', mail: false, answers: [{ decision: decision('accept') }] })
  assert.equal((await autoRun(only22(), deps)).outcome, 'success')
  assert.match(calls.log, /邮件通知未启用/u)
})

test('an unusable answer ends with a failure email that keeps the runner message and the session', async () => {
  const { deps, calls } = world({ runs: ['fail'], answers: [{ error: '结论文件格式不对：next 不是 accept / review / resume / give-up 之一' }] })
  const result = await autoRun(only22(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.runner.length, 1, 'never re-run on a missing decision')
  const [{ subject, text }] = calls.mail
  assert.equal(subject, '[HARNESS] M22 ❌ 失败：验收命令失败：pnpm --filter qiwi-dsh-backend test')
  assert.match(text, /说明：兜底会话没有给出可用的结论：结论文件格式不对/u)
  assert.match(text, /错误：结论文件格式不对/u)
  assert.match(text, /会话 ID：ses_server1/u)
})

test('a session that never got created leaves nothing to take over', async () => {
  const { deps, calls } = world({ runs: ['fail'], answers: [{ started: false, error: '没能在 OpenCode 服务上创建兜底会话：返回 500' }] })
  const result = await autoRun(only22(), deps)
  assert.equal(result.session, null)
  assert.equal(calls.handover.length, 0)
  assert.doesNotMatch(calls.mail[0].text, /会话 ID/u)
  assert.match(calls.mail[0].text, /没能在 OpenCode 服务上创建兜底会话/u)
})

test('no service or no model: the failure is reported, never handed to a fallback of the fallback', async () => {
  const { deps, calls } = world({ runs: ['fail'], fallbackProblem: '连不上 OpenCode 服务 http://127.0.0.1:49374（后台服务登记）' })
  const result = await autoRun(only22(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.fallback.length, 0)
  assert.equal(calls.runner.length, 1)
  assert.match(calls.mail[0].text, /说明：没有交给 OpenCode 兜底会话：连不上 OpenCode 服务/u)
})

test('a round whose stop cannot be confirmed stops the run: no re-run, no summary, a warning instead', async () => {
  const { deps, calls } = world({ runs: ['fail'], answers: [{ error: '超过 1 分 0 秒 没有结束，已请求取消，但没能确认它已停止：会话仍在执行', stopped: false }] })
  const result = await autoRun(only22(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.runner.length, 1)
  assert.equal(calls.handover.length, 0)
  assert.match(calls.mail[0].text, /兜底会话没能确认已停止，不再自动推进，也没有重跑驱动脚本/u)
  assert.match(calls.mail[0].text, /没能确认它的自动执行已经停止：先在 OpenCode 里打开这个会话，停止正在运行的任务/u)
})

test('a commit made during the round stops the run, whatever the session answered', async () => {
  const { deps, calls } = world({ runs: ['fail'], working: 'APPROVED', answers: [{ decision: decision('accept'), effect: repo => { repo.head = 'sneaky' } }] })
  const result = await autoRun(only22(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.runner.length, 1)
  assert.match(calls.mail[0].text, /兜底会话不允许提交，但这一轮里 HEAD 变了：\/repo（base → sneaky）/u)
})

test('a failure before any milestone started is reported without a fallback', async () => {
  const { deps, calls } = world({ runs: [() => ({ code: 1, tail: '\n✗ 没有设置 HARNESS_TEST_MONGODB_URI（…）。\n' })] })
  const result = await autoRun(only22(), deps)
  assert.equal(result.outcome, 'failure')
  assert.equal(calls.fallback.length, 0)
  assert.match(calls.mail[0].subject, /M22 ❌ 失败：没有设置 HARNESS_TEST_MONGODB_URI/u)
  assert.match(calls.mail[0].text, /说明：驱动脚本在开始里程碑之前就失败了/u)
  assert.match(calls.mail[0].text, /修好后继续：run-milestones-auto --only 22\n/u)
})

test('--fix-rounds 0 only reports the failure', async () => {
  const { deps, calls } = world({ runs: ['fail'] })
  assert.equal((await autoRun(only22('--fix-rounds', '0'), deps)).outcome, 'failure')
  assert.equal(calls.fallback.length, 0)
  assert.match(calls.mail[0].text, /自动修复已关闭/u)
})

test('a failed push is retried once, then the run carries on', async () => {
  const pushFailed = (repo, commit) => { commit(); return { code: 1, tail: '\n✗ git push 失败：fatal: unable to access\n' } }
  const { deps, calls } = world({ runs: [pushFailed, () => ({ code: 0, tail: '' })] })
  assert.equal((await autoRun(only22(), deps)).outcome, 'success')
  assert.equal(calls.pushes, 1)
  assert.equal(calls.runner.length, 2)
  assert.equal(calls.fallback.length, 0)
  assert.match(calls.mail[0].text, /c0 feat\(M22\)/u)
})

// The runner's own wording of a push that stopped it, with the milestone already committed.
async function pushStopped(error) {
  const { pushFailureMessage } = await import('../src/run-milestones.mjs')
  return `\n✗ ${pushFailureMessage(error, '22-dsh-0.2.0 已提交')}\n`
}

test('a failed push as the runner words it today is retried once, then the run carries on', async () => {
  const tail = await pushStopped(new Error('git push 失败：fatal: unable to access（仓库 /repo）'))
  const pushFailed = (repo, commit) => { commit(); return { code: 1, tail } }
  const { deps, calls } = world({ runs: [pushFailed, () => ({ code: 0, tail: '' })] })
  assert.equal((await autoRun(only22(), deps)).outcome, 'success')
  assert.equal(calls.pushes, 1)
  assert.equal(calls.runner.length, 2)
  assert.equal(calls.fallback.length, 0)
})

test('a push the runner refused (a protected branch) is not pushed by the wrapper behind its back', async () => {
  const tail = await pushStopped(new Error('/repo 当前在 main 分支，不推送。请先切到开发分支，或加 --allow-main。'))
  const refused = (repo, commit) => { commit(); return { code: 1, tail } }
  const { deps, calls } = world({ runs: [refused] })
  assert.equal((await autoRun(only22(), deps)).outcome, 'failure')
  assert.equal(calls.pushes, 0)
  assert.equal(calls.fallback.length, 0)
  assert.match(calls.mail[0].text, /--allow-main/u)
})

// Two repositories are in scope: M21's, another one on main with a commit that was
// never pushed (its milestone is finished), and M22's, the one being run.
function twoRepositories(options) {
  const { deps, calls, repo } = world(options)
  const pushed = []
  deps.repoOf = milestone => (milestone.name === M21.name ? '/other' : '/repo')
  deps.isPushed = cwd => (cwd === '/other' ? pushed.includes(cwd) : repo.head === repo.upstream)
  deps.protectedBranch = cwd => (cwd === '/other' ? 'main' : null)
  deps.push = cwd => {
    calls.pushes += 1
    pushed.push(cwd)
    if (cwd === '/repo') repo.upstream = repo.head
    return { ok: true, output: '' }
  }
  return { deps, calls, pushed }
}

test('a push retry after one repository failed does not push the repository that is on main', async () => {
  const tail = await pushStopped(new Error('git push 失败：fatal: unable to access（仓库 /repo）'))
  const pushFailed = (repo, commit) => { commit(); return { code: 1, tail } }
  const { deps, calls, pushed } = twoRepositories({ runs: [pushFailed] })
  assert.equal((await autoRun(parseArgs(['--only', '21,22']), deps)).outcome, 'failure')
  // Nothing is pushed, not even the repository that is fine, so that nothing is left pushed halfway.
  assert.deepEqual(pushed, [])
  assert.equal(calls.pushes, 0)
  assert.equal(calls.fallback.length, 0)
  assert.match(calls.mail[0].text, /\/other：当前在 main 分支/u)
  assert.match(calls.mail[0].text, /驱动脚本报告：✗ git push 失败/u)
  assert.match(calls.mail[0].text, /--allow-main/u)
})

test('with --allow-main the retry pushes every repository, the one on main included', async () => {
  const tail = await pushStopped(new Error('git push 失败：fatal: unable to access（仓库 /repo）'))
  const pushFailed = (repo, commit) => { commit(); return { code: 1, tail } }
  const { deps, calls, pushed } = twoRepositories({ runs: [pushFailed, () => ({ code: 0, tail: '' })] })
  assert.equal((await autoRun(parseArgs(['--only', '21,22', '--allow-main']), deps)).outcome, 'success')
  assert.deepEqual(pushed.sort(), ['/other', '/repo'])
  assert.equal(calls.runner.length, 2)
  assert.ok(calls.runner.every(args => args.includes('--allow-main')))
})

test('a push that keeps failing is reported with what to do', async () => {
  const pushFailed = (repo, commit) => { commit(); repo.pushOk = false; return { code: 1, tail: '\n✗ git push 失败：fatal\n' } }
  const { deps, calls } = world({ runs: [pushFailed] })
  assert.equal((await autoRun(only22(), deps)).outcome, 'failure')
  assert.match(calls.mail[0].text, /里程碑已提交，但推送失败[\s\S]*git push[\s\S]*fatal: unable to access gitee\.com/u)
})

test('an interrupted run neither calls the fallback nor sends mail', async () => {
  const { deps, calls } = world({ runs: [() => ({ code: 130, tail: '', interrupted: true })] })
  assert.equal((await autoRun(only22(), deps)).outcome, 'interrupted')
  assert.equal(calls.fallback.length + calls.mail.length, 0)
})

test('own options are split from the runner arguments', () => {
  const options = parseArgs(['--from', '22', '--fix-rounds', '1', '--no-handover', '--resume', '--fallback-timeout-minutes', '30',
    '--fallback-model', 'gogogo/claude-opus-5-5', '--opencode-server', 'http://127.0.0.1:4096'])
  assert.deepEqual(options.runnerArgs, ['--from', '22', '--resume'])
  assert.equal(options.fixRounds, 1)
  assert.equal(options.fallbackTimeoutMinutes, 30)
  assert.equal(options.fallbackModel, 'gogogo/claude-opus-5-5')
  assert.equal(options.opencodeServer, 'http://127.0.0.1:4096')
  assert.equal(options.handover, false)
  assert.deepEqual(options.deprecated, [])
  // The old name keeps working, with a note.
  const old = parseArgs(['--only', '22', '--claude-timeout-minutes', '45'])
  assert.equal(old.fallbackTimeoutMinutes, 45)
  assert.deepEqual(old.runnerArgs, ['--only', '22'])
  assert.match(old.deprecated[0], /已改名为 --fallback-timeout-minutes/u)
  assert.equal(parseArgs([]).fallbackTimeoutMinutes, 60)
  assert.throws(() => parseArgs(['--fallback-timeout-minutes', '0']), /需要正数/u)
  assert.equal(parseArgs(['-h']).help, true)
  assert.throws(() => parseArgs(['--fix-rounds', '-1']), /非负整数/u)
  assert.throws(() => parseArgs(['--notify-config']), /需要一个值/u)
})

test('runner arguments per mode', () => {
  const base = ['--from', '21', '--review', '--push']
  assert.deepEqual(runnerArgsFor(base), ['--from', '21', '--review', '--push'])
  assert.deepEqual(runnerArgsFor(base, 'accept'), ['--from', '21', '--push'])
  assert.deepEqual(runnerArgsFor(base, 'resume'), ['--from', '21', '--resume', '--push'])
  assert.deepEqual(milestonesInScope(['--from', '22'], [M21, M22]), [M22])
  assert.deepEqual(milestonesInScope(['--only', '21'], [M21, M22]), [M21])
  assert.deepEqual(milestonesInScope([], [M21, M22]), [M21, M22])
  assert.deepEqual(milestonesInScope(['--only', '21,22'], [M21, M22]), [M21, M22])
  assert.deepEqual(milestonesInScope(['--only', '21-22', '--to', '21'], [M21, M22]), [M21])
  assert.deepEqual(milestonesInScope(['--from', '21', '--to', '21'], [M21, M22]), [M21])
})

test('the runner failure line and resume hint are found in its output', () => {
  assert.equal(parseFailure('✗ x\n  修好后从这里继续：run-milestones --only 24,25\n').number, '24')
  assert.deepEqual(parseFailure(FAIL_TAIL), { message: '验收命令失败：pnpm --filter qiwi-dsh-backend test', number: '22' })
  assert.deepEqual(parseFailure('✗ 未知参数：--frm\n'), { message: '未知参数：--frm', number: null })
})

// run-gated-stages' security review still runs Claude Code; its lookup is re-exported here.
test('the Claude Code version check the security review uses is still exported', () => {
  assert.equal(claudeVersionSupported('2.1.282 (Claude Code)'), true)
  assert.equal(claudeVersionSupported('2.1.200 (Claude Code)'), false)
  assert.equal(claudeVersionSupported('3.0.0'), true)
})

test('on Windows claude.exe is found directly or through the npm shim', () => {
  const nodeDir = 'D:\\Program Files\\nodejs'
  const exe = join(nodeDir, 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe')
  const shim = '@ECHO off\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n'
  const files = new Map([[join(nodeDir, 'claude.cmd'), shim], [exe, '']])
  const fs = { exists: file => files.has(file), read: file => files.get(file) }
  assert.equal(resolveClaudeBin({ env: { PATH: `C:\\Windows;"${nodeDir}"` }, platform: 'win32', ...fs }), exe)
  files.set(join('C:\\Users\\me\\.local\\bin', 'claude.exe'), '')
  assert.equal(resolveClaudeBin({ env: { Path: `C:\\Users\\me\\.local\\bin;${nodeDir}` }, platform: 'win32', ...fs }), join('C:\\Users\\me\\.local\\bin', 'claude.exe'))
  assert.equal(resolveClaudeBin({ env: { CLAUDE_BIN: 'X:\\claude.exe' }, platform: 'win32', ...fs }), 'X:\\claude.exe')
  assert.equal(resolveClaudeBin({ env: {}, platform: 'darwin' }), 'claude')
  assert.throws(() => resolveClaudeBin({ env: { PATH: 'C:\\Windows' }, platform: 'win32', ...fs }), /CLAUDE_BIN/u)
})

test('the fix prompt carries the failure, the decision rules and the machine facts', () => {
  const context = {
    milestone: M22, target: { cwd: '/repo', spec: M22.rel, cross: false }, failure: parseFailure(FAIL_TAIL),
    runnerLog: { path: '/repo/.milestone-logs/x.log', bytes: 1_048_576 }, repoRoot: '/repo', round: 1, maxRounds: 2,
    runnerCommand: 'run-milestones --only 22 --push', statusPath: 'specs/22-dsh-0.2.0/STATUS',
    workingStatus: null, attempts: [], tail: FAIL_TAIL, gitStatus: '', slot: SLOT, runnerPath: '/pkg/src/run-milestones.mjs',
    // From the repository's .opencode/workflows.json.
    protectedDocs: ['docs/REWRITE-PLAN.md', 'docs/BUSINESS-API.md'],
    machineNotes: ['Kimi keeps handles on .asar files; check with icacls.', 'The Docker MongoDB stalls now and then.'],
  }
  const prompt = fixPrompt(context)
  for (const expected of [
    /`specs\/22-dsh-0\.2\.0\/STATUS` in the working tree: missing/u, /Never `git commit`, `push`/u,
    /Do not edit `specs\/\*\*\/plan\.md`, `specs\/00-conventions\.md`, `docs\/REWRITE-PLAN\.md` or `docs\/BUSINESS-API\.md`/u,
    /Do not kill, close or restart the user's desktop applications/u, /Read big logs with grep\/tail/u,
    /Read the header comment of `\/pkg\/src\/run-milestones\.mjs`/u,
    /## Known facts about this machine\n\n- Kimi keeps handles[^\n]*icacls\.\n- The Docker MongoDB/u, /Simplified Chinese/u, /round 1 of at most 2/u,
    /```\n\(clean\)\n```/u,
    // The answer is a file of this round, checked by its nonce; nobody answers questions; no recursion.
    /write exactly one JSON object to `\/repo\/\.milestone-logs\/fallback\/run-1\/22-dsh-0\.2\.0\/round-1\.json`/u, /`nonce` is exactly `nonce-1`/u,
    /`next` is one of `accept`, `review`, `resume`, `give-up`/u, /the question tool is disabled/u, /never run opencode or the workflow commands/u,
    /Do not decide product requirements for the user/u,
  ]) assert.match(prompt, expected)
  assert.doesNotMatch(prompt, /Claude/u)
  assert.deepEqual(DECISIONS, ['accept', 'review', 'resume', 'give-up'])
  const follow = followUpPrompt({ ...context, round: 2, previous: { decision: decision('accept'), applied: 'review', note: '工作区有改动' } })
  assert.match(follow, /You answered `next: accept`\. The wrapper applied it as `review`: 工作区有改动/u)
})

test('without protected documents or machine notes the prompt keeps the fixed rules and drops the facts section', () => {
  const prompt = fixPrompt({
    milestone: M22, target: { cwd: '/repo', spec: M22.rel, cross: false }, failure: parseFailure(FAIL_TAIL), runnerLog: null,
    repoRoot: '/repo', round: 1, maxRounds: 2, runnerCommand: 'run-milestones --only 22', statusPath: 'specs/22-dsh-0.2.0/STATUS',
    workingStatus: null, attempts: [], tail: FAIL_TAIL, gitStatus: '', slot: SLOT,
  })
  assert.match(prompt, /Do not edit `specs\/\*\*\/plan\.md` or `specs\/00-conventions\.md`/u)
  assert.doesNotMatch(prompt, /Known facts about this machine/u)
})

test('a cross-repository fix protects the target repository\'s documents too, named from here', () => {
  const rootConfig = { protectedDocs: ['docs/BUSINESS-API.md'], machineNotes: ['MongoDB 偶尔卡住'] }
  const targetConfig = { protectedDocs: ['specs/*/BUSINESS-API.md'], machineNotes: ['Redis 要在运行', 'MongoDB 偶尔卡住'] }
  const cross = fixRules({ root: '/work/OPOC-DSH', rootConfig, target: { cwd: '/work/OPOC', spec: 'specs/01-x', cross: true }, targetConfig })
  assert.deepEqual(cross.protectedDocs, ['docs/BUSINESS-API.md', '../OPOC/specs/**/plan.md', '../OPOC/specs/00-conventions.md', '../OPOC/specs/*/BUSINESS-API.md'])
  assert.deepEqual(cross.machineNotes, ['MongoDB 偶尔卡住', 'Redis 要在运行'])
  const local = fixRules({ root: '/work/OPOC-DSH', rootConfig, target: { cwd: '/work/OPOC-DSH', spec: 'specs/35-x', cross: false }, targetConfig })
  assert.deepEqual(local, { protectedDocs: ['docs/BUSINESS-API.md'], machineNotes: ['MongoDB 偶尔卡住'] })
  const prompt = fixPrompt({
    milestone: M22, target: { cwd: '/work/OPOC', spec: 'specs/01-x', cross: true }, failure: parseFailure(FAIL_TAIL), runnerLog: null,
    repoRoot: '/work/OPOC-DSH', round: 1, maxRounds: 2, runnerCommand: 'run-milestones --only 22', statusPath: 'specs/01-x/STATUS',
    workingStatus: null, attempts: [], tail: FAIL_TAIL, gitStatus: '', slot: SLOT, ...cross,
  })
  assert.match(prompt, /`\.\.\/OPOC\/specs\/\*\/BUSINESS-API\.md`/u)
  assert.match(prompt, /- Redis 要在运行/u)
})

// ---- the whole command, against a fake opencode and a fake OpenCode service ----

const AUTO = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'src', 'run-milestones-auto.mjs')
const unix = { skip: process.platform === 'win32' ? 'the fake opencode is a Unix script' : false }

// A repository with one milestone whose acceptance needs fixed.txt, pushed to a
// bare remote; the fake implementer writes feature.txt and STATUS each time.
function autoRepository() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'auto-e2e-')))
  const work = join(directory, 'work')
  const remote = join(directory, 'remote.git')
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  mkdirSync(work)
  execFileSync('git', ['init', '-q', '--bare', remote])
  git('init', '-q')
  git('symbolic-ref', 'HEAD', 'refs/heads/dev')
  for (const [key, value] of [['user.name', 'test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) git('config', key, value)
  git('remote', 'add', 'origin', remote)
  const calls = join(directory, 'agent-calls.txt')
  const fake = join(directory, 'fake-opencode')
  writeFileSync(fake, [
    `#!${process.execPath}`,
    "const fs = require('node:fs')",
    "if (process.argv[2] === '--version') { console.log('2.1.4'); process.exit(0) }",
    "if (process.argv.slice(2).join(' ') === 'debug agents --standalone') {",
    "  console.log(JSON.stringify([{ id: 'implementer', model: { providerID: 'fake', id: 'model' } }]))",
    "  process.exit(0)",
    "}",
    "let prompt = ''",
    "process.stdin.on('data', chunk => { prompt += chunk }).on('end', () => {",
    '  fs.appendFileSync(process.env.FAKE_OPENCODE_CALLS, `${prompt}\\n---\\n`)',
    "  fs.writeFileSync('feature.txt', 'done\\n')",
    "  fs.writeFileSync('specs/01-demo/STATUS', 'APPROVED\\n')",
    '})',
    '',
  ].join('\n'))
  chmodSync(fake, 0o755)
  mkdirSync(join(work, 'specs/01-demo'), { recursive: true })
  writeFileSync(join(work, 'specs/01-demo/plan.md'), ['# M01：示例', '', '## 验收命令', '', '```bash', 'node -e "process.exit(require(\'fs\').existsSync(\'fixed.txt\') ? 0 : 1)"', '```', ''].join('\n'))
  mkdirSync(join(work, '.opencode/commands'), { recursive: true })
  mkdirSync(join(work, '.opencode/agents'), { recursive: true })
  writeFileSync(join(work, '.opencode/commands/implement-plan.md'), '---\nagent: implementer\n---\n\nImplement $ARGUMENTS/plan.md\n')
  writeFileSync(join(work, '.opencode/agents/implementer.md'), '---\nmodel: fake/model\n---\n\nImplement.\n')
  writeFileSync(join(work, '.gitignore'), '.milestone-logs/\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  git('push', '-q', '-u', 'origin', 'dev')
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^OPENCODE_(WORKFLOWS_|PASSWORD$|SERVER_PASSWORD$)/u.test(name)))
  const start = (service, extra = []) => {
    const child = spawn(process.execPath, [AUTO, '--only', '01', '--opencode-server', service.url, '--notify-config', join(directory, 'no-mail.env'), ...extra], {
      cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...inherited, OPENCODE_BIN: fake, FAKE_OPENCODE_CALLS: calls, OPENCODE_PASSWORD: service.password, XDG_STATE_HOME: join(directory, 'state') },
    })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const done = new Promise(resolvePromise => child.on('close', code => resolvePromise({ code, output })))
    return { child, done, output: () => output }
  }
  return { directory, work, git, start, agentCalls: () => readFileSync(calls, 'utf8').split('\n---\n').filter(Boolean), cleanup: () => rmSync(directory, { recursive: true, force: true }) }
}

test('end to end: the session fixes the code and answers review; the runner re-reviews, accepts, commits and pushes', unix, async () => {
  const repo = autoRepository()
  const service = await startFakeOpenCode({
    onPrompt: async ({ session, text }) => {
      writeFileSync(join(session.directory, 'fixed.txt'), 'fixed\n')
      writeAnswer(text, { next: 'review', rootCause: '缺少 fixed.txt', summary: '补上了 fixed.txt', actionsTaken: ['写了 fixed.txt'], userActions: [] })
      return { reply: '已修复。' }
    },
  })
  try {
    const { code, output } = await repo.start(service).done
    assert.equal(code, 0, output)
    assert.match(output, /交给 OpenCode 兜底会话分析修复（第 1\/2 轮，新会话）/u)
    assert.match(output, /已清除 specs\/01-demo\/STATUS 里的 APPROVED/u)
    assert.match(output, /\$ run-milestones --only 01 --review --push/u)
    assert.match(output, /✅ 成功（兜底修复后）/u)
    // Nothing reached the commit on the session's word: the agent reviewed again and the runner accepted.
    const calls = repo.agentCalls()
    assert.equal(calls.length, 2)
    assert.match(calls[1], /start directly with the independent review/u)
    assert.match(repo.git('log', '-1', '--format=%s'), /^feat\(M01\): 示例/u)
    assert.equal(repo.git('show', 'HEAD:fixed.txt'), 'fixed\n')
    assert.equal(repo.git('rev-parse', 'HEAD'), repo.git('rev-parse', '@{u}'))
    const [session] = service.state.sessions.values()
    assert.equal(session.directory, repo.work)
    assert.match(session.title, /^work · M1 实现失败兜底 · /u)
    assert.match(session.prompts[0], /`specs\/01-demo\/STATUS` in the working tree: `APPROVED`/u)
    assert.ok(session.permissions.some(rule => rule.action === 'edit' && rule.resource === 'specs/*/plan.md' && rule.effect === 'deny'))
    const recorded = readFileSync(join(repo.work, '.milestone-logs', 'fallback-sessions.jsonl'), 'utf8')
    assert.equal(JSON.parse(recorded.trim()).sessionId, session.id)
    assert.doesNotMatch(recorded, new RegExp(service.password, 'u'))
  } finally {
    await service.close()
    repo.cleanup()
  }
})

test('end to end: Ctrl+C during a round cancels that session only, keeps it, and exits without mail', unix, async () => {
  const repo = autoRepository()
  const service = await startFakeOpenCode({
    onPrompt: async ({ session, turn, fake, text }) => {
      if (text === 'someone else') { await fake.hang(turn); return {} }
      fake.shell(session, 'pnpm test')
      await fake.hang(turn)
      return {}
    },
  })
  try {
    // Another session on the same service, busy throughout.
    const otherId = await (async () => {
      const auth = { authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString('base64')}`, 'content-type': 'application/json' }
      const created = await (await fetch(`${service.url}/api/session`, { method: 'POST', headers: auth, body: JSON.stringify({ title: 'other', location: { directory: repo.directory } }) })).json()
      await fetch(`${service.url}/api/session/${created.data.id}/prompt`, { method: 'POST', headers: auth, body: JSON.stringify({ text: 'someone else' }) })
      return created.data.id
    })()
    const run = repo.start(service)
    const deadline = Date.now() + 60_000
    let session = null
    while (Date.now() < deadline && !(session = [...service.state.sessions.values()].find(item => item.id !== otherId && item.active))) await new Promise(done => setTimeout(done, 50))
    assert.ok(session, run.output())
    run.child.kill('SIGINT')
    const { code, output } = await run.done
    assert.equal(code, 130, output)
    assert.match(output, new RegExp(`已取消兜底会话 ${session.id} 的自动执行（会话保留）`, 'u'))
    assert.doesNotMatch(output, /❌ 失败|✉/u)
    assert.equal(session.active, false)
    assert.equal(session.outcome, 'interrupted')
    assert.ok(service.state.shells.every(shell => shell.metadata.sessionID !== session.id || shell.status !== 'running'))
    assert.equal(service.state.deletedSessions.length, 0)
    assert.equal(service.session(otherId).active, true, 'the other session runs on')
    assert.ok(service.state.requests.filter(request => request.path.endsWith('/interrupt')).every(request => request.path.includes(session.id)))
    assert.equal(repo.agentCalls().length, 1, 'no further runner attempt')
  } finally {
    await service.close()
    repo.cleanup()
  }
})
