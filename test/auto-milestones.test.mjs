import assert from 'node:assert/strict'
import test from 'node:test'
import { DRAFT_DECISIONS, autoMilestones, draftCommitMessage, draftPrompt, inRange, parseArgs, planProblem, strayPaths } from '../src/auto-milestones.mjs'

const PLAN = '# M76：课堂分析报告推送\n\n## 验收命令\n\n```bash\npnpm test\n```\n'
const PLAN_SIZE = { warnBytes: 35_000, maxBytes: 50_000 }
const M = number => ({ number: String(number), name: `${number}-m${number}`, rel: `specs/${number}-m${number}`, title: `M${number}：第 ${number} 个` })
const decision = (next, extra = {}) => ({ next, rootCause: `根因-${next}`, summary: `经过-${next}`, actionsTaken: [], userActions: next === 'give-up' ? ['选 A 还是 B；推荐 A'] : [], ...extra })

// A scripted repository: milestones and their states, the session's answers
// (each may create spec directories and touch files), refine-and-run's exit codes.
function world({ milestones = [], done = [], answers = [], codes = [], external = [], dirty = [], branch = null, fallbackProblem = null, plans = {} } = {}) {
  const repo = { milestones: [...milestones], done: new Set(done.map(String)), files: {}, head: 'h0', plans: { ...plans } }
  const calls = { drafts: [], runs: [], commits: [], mail: [], handover: 0, log: '' }
  const deps = {
    mailTag: '[REPO]', endpoint: null,
    milestones: () => [...repo.milestones],
    status: milestone => (repo.done.has(milestone.number) ? 'done' : 'pending'),
    external: () => external,
    stopFor: () => ['计费'],
    dirty: () => dirty,
    protectedBranch: () => branch,
    fallbackProblem: async () => fallbackProblem,
    snapshot: () => ({ ...repo.files }),
    head: () => repo.head,
    slot: number => ({ file: `/repo/.milestone-logs/auto-milestones/run-1/round-${number}.json`, nonce: `n${number}` }),
    context: () => ({ repo: '/repo', planSize: PLAN_SIZE, protectedDocs: ['docs/BUSINESS-API.md'], machineNotes: [] }),
    draft: async request => {
      calls.drafts.push(request)
      const answer = answers.shift()
      assert.ok(answer, 'unexpected draft round')
      for (const number of answer.create ?? []) {
        repo.milestones.push(M(number))
        repo.files[`${M(number).rel}/plan.md`] = 'new'
        repo.plans[number] ??= PLAN
      }
      Object.assign(repo.files, answer.touch ?? {})
      if (answer.commit) repo.head = 'moved'
      return { started: true, stopped: true, session: { id: 'ses_draft', title: 'REPO · 下一个里程碑 起草 plan', directory: '/repo' }, ...answer }
    },
    plan: milestone => (repo.plans[milestone.number] ? { text: repo.plans[milestone.number], bytes: Buffer.byteLength(repo.plans[milestone.number]) } : null),
    commitDraft: (milestone, title) => { calls.commits.push([milestone.number, title]); return { ok: true, message: `✓ 已提交 ${milestone.rel}` } },
    runMilestone: async milestone => {
      calls.runs.push(milestone.number)
      const code = codes.shift() ?? 0
      if (code === 0) repo.done.add(milestone.number)
      return code
    },
    repoRoot: '/repo',
    canHandover: () => true,
    prepareHandover: async session => { session.remoteUrl = 'https://kimi.example/rc'; return session },
    sessionLines: ({ session }) => [`接管会话（会话 ID ${session.id}）：`, ...(session.remoteUrl ? [`  手机：打开 ${session.remoteUrl}`] : [])],
    interrupted: () => false,
    mail: async (subject, text) => { calls.mail.push({ subject, text }) },
    log: text => { calls.log += text },
  }
  return { deps, calls, repo }
}
const opts = (...argv) => ({ ...parseArgs(argv), argv })

test('existing plans first, then drafts, commits and runs the next one, until the design documents have none left', async () => {
  const { deps, calls } = world({
    milestones: [M(74), M(75)], done: [74],
    answers: [{ decision: decision('drafted', { tradeoffs: [{ point: '推送失败重试', choice: '只重试一次', reason: '少一套队列' }] }), create: [76] }, { decision: decision('done') }],
  })
  const result = await autoMilestones(opts(), deps)
  assert.equal(result.code, 0)
  assert.equal(result.outcome, 'finished')
  assert.deepEqual(calls.runs, ['75', '76'])
  assert.deepEqual(calls.commits, [['76', 'M76：课堂分析报告推送']])
  assert.equal(calls.drafts.length, 2)
  assert.match(calls.drafts[0].prompt, /M75 `specs\/75-m75`: 已实现/u)
  const [mail] = calls.mail
  assert.match(mail.subject, /^\[REPO\] ✅ auto-milestones：设计文档里没有后续里程碑了/u)
  assert.match(mail.text, /本次完成的里程碑：M75、M76/u)
  assert.match(mail.text, /本次起草的 plan：M76/u)
  assert.match(mail.text, /自动定的取舍[\s\S]*推送失败重试[\s\S]*只重试一次/u)
  assert.doesNotMatch(mail.text, /处理好后继续/u)
})

test('a milestone that waits for someone else: an existing plan is not run, a fresh draft is not committed', async () => {
  const existing = world({ milestones: [M(75), M(76)], done: [75], external: ['M76'] })
  const first = await autoMilestones(opts(), existing.deps)
  assert.equal(first.code, 2)
  assert.deepEqual(existing.calls.runs, [])
  assert.match(existing.calls.mail[0].text, /specs\/76-m76 在 autopilot\.externalMilestones 里/u)
  assert.match(existing.calls.mail[0].text, /处理好后继续：auto-milestones/u)

  const fresh = world({ milestones: [M(75)], done: [75], external: ['76'], answers: [{ decision: decision('drafted'), create: [76] }] })
  const second = await autoMilestones(opts(), fresh.deps)
  assert.equal(second.code, 2)
  assert.deepEqual(fresh.calls.commits, [])
  assert.deepEqual(fresh.calls.runs, [])
})

test('the session says the next one waits: nothing is drafted or run, exit 2', async () => {
  const { deps, calls } = world({ milestones: [M(75)], done: [75], answers: [{ decision: decision('wait', { summary: 'M76 要等同事按 SDK 重做前端' }) }] })
  const result = await autoMilestones(opts(), deps)
  assert.equal(result.code, 2)
  assert.deepEqual(calls.runs, [])
  assert.equal(result.handover, null)
  assert.match(calls.mail[0].text, /要等同事按 SDK 重做前端/u)
})

test('give-up: the session is handed over and the mail says what to decide', async () => {
  const { deps, calls } = world({ milestones: [M(75)], done: [75], answers: [{ decision: decision('give-up') }] })
  const result = await autoMilestones(opts(), deps)
  assert.equal(result.code, 1)
  assert.equal(result.handover.id, 'ses_draft')
  assert.match(calls.mail[0].text, /你需要做的：\n {2}1\. 选 A 还是 B；推荐 A/u)
  assert.match(calls.mail[0].text, /会话 ID ses_draft/u)
  assert.match(calls.mail[0].text, /手机：打开 https:\/\/kimi\.example\/rc/u, 'Remote Control is up before the mail')
  const quiet = world({ milestones: [M(75)], done: [75], answers: [{ decision: decision('give-up') }] })
  assert.equal((await autoMilestones(opts('--no-handover'), quiet.deps)).handover, null)
})

test('a draft is checked before it is committed', async () => {
  const two = world({ milestones: [M(75)], done: [75], answers: [{ decision: decision('drafted'), create: [76, 77] }] })
  assert.equal((await autoMilestones(opts(), two.deps)).code, 1)
  assert.match(two.calls.mail[0].text, /新建了 2 个里程碑目录/u)
  assert.deepEqual(two.calls.commits, [])

  const stray = world({ milestones: [M(75)], done: [75], answers: [{ decision: decision('drafted'), create: [76], touch: { 'specs/75-m75/plan.md': 'edited' } }] })
  assert.equal((await autoMilestones(opts(), stray.deps)).code, 1)
  assert.match(stray.calls.mail[0].text, /改动了 specs\/76-m76\/ 以外的文件[\s\S]*specs\/75-m75\/plan\.md/u)
  assert.deepEqual(stray.calls.commits, [])

  const bad = world({ milestones: [M(75)], done: [75], plans: { 76: '# M76：x\n\n没有验收命令\n' }, answers: [{ decision: decision('drafted'), create: [76] }] })
  assert.equal((await autoMilestones(opts(), bad.deps)).code, 1)
  assert.match(bad.calls.mail[0].text, /plan\.md 不能用：plan\.md 里没有「## 验收命令」一节/u)

  const moved = world({ milestones: [M(75)], done: [75], answers: [{ decision: decision('drafted'), create: [76], commit: true }] })
  assert.equal((await autoMilestones(opts(), moved.deps)).code, 1)
  assert.match(moved.calls.mail[0].text, /HEAD 变了/u)

  const outside = world({ milestones: [M(75)], done: [75], answers: [{ decision: decision('drafted'), create: [77] }] })
  assert.equal((await autoMilestones(opts('--to', '76'), outside.deps)).code, 1)
  assert.match(outside.calls.mail[0].text, /不在本次范围/u)
})

test('an answer other than drafted that changed files is not trusted', async () => {
  const { deps, calls } = world({ milestones: [M(75)], done: [75], answers: [{ decision: decision('done'), touch: { 'docs/x.md': 'edited' } }] })
  assert.equal((await autoMilestones(opts(), deps)).code, 1)
  assert.match(calls.mail[0].text, /答了 done，却改动了文件/u)
})

test('refine-and-run that does not finish stops the chain', async () => {
  const { deps, calls } = world({ milestones: [M(75), M(76)], codes: [1] })
  const result = await autoMilestones(opts('--fix-rounds', '2'), deps)
  assert.equal(result.code, 1)
  assert.deepEqual(calls.runs, ['75'])
  assert.match(calls.mail[0].text, /M75 没有完成（refine-and-run 退出码 1）/u)
  assert.match(calls.mail[0].text, /处理好后继续：auto-milestones --fix-rounds 2/u)
})

test('--max and --to end the run', async () => {
  const max = world({ milestones: [M(75), M(76), M(77)] })
  assert.equal((await autoMilestones(opts('--max', '2'), max.deps)).code, 0)
  assert.deepEqual(max.calls.runs, ['75', '76'])
  const to = world({ milestones: [M(75), M(76), M(77)] })
  assert.equal((await autoMilestones(opts('--to', '76'), to.deps)).code, 0)
  assert.deepEqual(to.calls.runs, ['75', '76'])
  assert.equal(to.calls.drafts.length, 0)
  assert.match(to.calls.mail[0].text, /M76 及之前的里程碑都已实现/u)
  const from = world({ milestones: [M(74), M(75)], codes: [] , done: [] })
  await autoMilestones(opts('--from', '75', '--max', '1'), from.deps)
  assert.deepEqual(from.calls.runs, ['75'])
})

test('nothing starts on uncommitted changes, on master/main, or without a session to draft', async () => {
  const dirty = world({ milestones: [M(75)], dirty: [' M src/x.js'] })
  assert.equal((await autoMilestones(opts(), dirty.deps)).code, 1)
  assert.deepEqual(dirty.calls.runs, [])
  const main = world({ milestones: [M(75)], branch: 'main' })
  assert.equal((await autoMilestones(opts(), main.deps)).code, 1)
  const allowed = world({ milestones: [M(75)], branch: 'main', answers: [{ decision: decision('done') }] })
  await autoMilestones(opts('--allow-main'), allowed.deps)
  assert.deepEqual(allowed.calls.runs, ['75'])
  const none = world({ milestones: [M(75)], done: [75], fallbackProblem: '找不到 OpenCode 服务' })
  assert.equal((await autoMilestones(opts(), none.deps)).code, 1)
  assert.match(none.calls.mail[0].text, /用不了：找不到 OpenCode 服务/u)
})

test('a run that did not mark the milestone done does not go on', async () => {
  const { deps, calls } = world({ milestones: [M(75), M(76)] })
  deps.runMilestone = async milestone => { calls.runs.push(milestone.number); return 0 }
  assert.equal((await autoMilestones(opts(), deps)).code, 1)
  assert.deepEqual(calls.runs, ['75'])
  assert.match(calls.mail[0].text, /STATUS 在 HEAD 里不是 APPROVED/u)
})

test('options: own ones, shared ones and the rest for refine-and-run', () => {
  assert.equal(parseArgs(['--fixer', 'claude']).fixer, 'claude')
  assert.deepEqual(parseArgs(['--fixer', 'claude']).passArgs, ['--fixer', 'claude'])
  assert.throws(() => parseArgs(['--fixer', 'gpt']), /--fixer 只能是/u)
  const options = parseArgs(['--from', '76', '--to', '80', '--max', '2', '--fix-rounds', '2', '--allow-main', '--claude-timeout-minutes', '30', '--no-handover', '--autopilot'])
  assert.deepEqual([options.from, options.to, options.max, options.claudeTimeoutMinutes, options.handover], ['76', '80', 2, 30, false])
  assert.deepEqual(options.passArgs, ['--fix-rounds', '2', '--allow-main', '--claude-timeout-minutes', '30', '--no-handover'])
  assert.throws(() => parseArgs(['--only', '76']), /不接受 --only/u)
  assert.throws(() => parseArgs(['specs/76-x']), /不接受规格目录/u)
  assert.throws(() => parseArgs(['--from', '7']), /两位或以上/u)
  assert.throws(() => parseArgs(['--from', '80', '--to', '76']), /--from 不能大于 --to/u)
  assert.throws(() => parseArgs(['--max', '-1']), /需要一个值|非负整数/u)
  assert.ok(inRange(M(76), { from: '76', to: null }))
  assert.ok(!inRange(M(75), { from: '76', to: null }))
})

test('the drafting prompt: scope, range, size, what stays with the user, and the answer', () => {
  const prompt = draftPrompt({
    repo: '/repo', milestones: [{ ...M(75), status: 'done' }], from: '76', to: '80', external: ['M76'], stopFor: ['计费'],
    planSize: PLAN_SIZE, protectedDocs: ['docs/BUSINESS-API.md'], machineNotes: ['Docker 有时要重启'], slot: { file: '/repo/a.json', nonce: 'n1' },
  })
  for (const expected of [/「里程碑自动推进」 of `AGENTS\.md`/u, /from M76 up to M80/u, /`M76`/u, /about 35000 bytes/u, /over 50000 bytes it is not reviewed/u,
    /`docs\/BUSINESS-API\.md`/u, /`计费`/u, /Docker 有时要重启/u, /`next` is one of `drafted`, `done`, `wait`, `give-up`/u, /Autopilot is on for this run[\s\S]*`tradeoffs` lists every trade-off/u,
    /Never `git commit`/u, /Do not add features|do not add features/u]) assert.match(prompt, expected)
  assert.deepEqual(DRAFT_DECISIONS, ['drafted', 'done', 'wait', 'give-up'])
})

test('helpers: stray paths, plan problems, the commit message', () => {
  assert.deepEqual(strayPaths({ a: '1', 'specs/76-x/plan.md': '1' }, { a: '2', 'specs/76-x/plan.md': '2', b: '1' }, 'specs/76-x'), ['a', 'b'])
  assert.deepEqual(strayPaths({ a: '1' }, {}), ['a'])
  assert.equal(planProblem(PLAN, 100, PLAN_SIZE), null)
  assert.match(planProblem(PLAN, 60_000, PLAN_SIZE), /超过 planSize\.maxBytes 50000/u)
  assert.match(planProblem('没有标题', 10, PLAN_SIZE), /没有「# 」标题/u)
  assert.equal(planProblem(PLAN, 60_000, { warnBytes: 0, maxBytes: 0 }), null)
  assert.match(draftCommitMessage(M(76), 'M76：课堂分析报告推送'), /^docs\(M76\): 起草 plan：课堂分析报告推送\n/u)
})
