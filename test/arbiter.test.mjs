import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { repoRootOf } from '../src/config.mjs'
import { parseArgs as parseRefineAndRun } from '../src/refine-and-run.mjs'
import { blockingIssueIds, collectDecisions, externalPlanRevisePrompt, parseArgs as parseRefine, readRounds, refineCommand, refineExternal } from '../src/refine-plan.mjs'
import { arbiterAgent, roleSettings } from '../src/role-runner.mjs'
import { arbiterVerdict, arbitrationEntry, externalCodeArbiterPrompt, externalCodeReviewPrompt, parseArgs as parseMilestones, runMilestoneExternal } from '../src/run-milestones.mjs'
import { failureReport, successReport } from '../src/run-milestones-auto.mjs'

function git(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
  return res.stdout
}

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'arbiter-repo-'))
  git(['init', '-q', '-b', 'feat/test'], dir)
  git(['config', 'user.email', 'test@example.com'], dir)
  git(['config', 'user.name', 'Test'], dir)
  mkdirSync(join(dir, 'specs', '01-demo'), { recursive: true })
  mkdirSync(join(dir, '.opencode', 'agents'), { recursive: true })
  writeFileSync(join(dir, '.gitignore'), '.milestone-logs/\n.plan-refine-logs/\n')
  writeFileSync(join(dir, 'specs', '00-conventions.md'), '# Conventions\n')
  writeFileSync(join(dir, 'specs', '01-demo', 'plan.md'), [
    '# M01：示例功能', '', '## 目标', '实现示例。', '', '## 验收命令', '```bash', 'node -e "process.exit(0)"', '```', '',
  ].join('\n'))
  for (const [name, body] of [['plan-editor', 'Edit plans.'], ['plan-reviewer', 'Review plans.'], ['implementer', 'Implement code.'], ['reviewer', 'Review code.']]) {
    writeFileSync(join(dir, '.opencode', 'agents', `${name}.md`), `---\nmode: all\n---\n${body}\n`)
  }
  git(['add', '-A'], dir)
  git(['commit', '-q', '-m', 'init'], dir)
  return dir
}

const ok = output => ({ code: 0, timedOut: false, error: null, output })

test('arbiter roles are optional: unset or off disables them, config.env / flags / env enable them', () => {
  const none = roleSettings({ env: {}, user: {} })
  assert.equal(none.planArbiter, null)
  assert.equal(none.codeArbiter, null)

  const configured = roleSettings({ env: {}, user: { AGY_MODEL: 'gemini-4-neon-high', PLAN_ARBITER: 'agy', CODE_ARBITER: 'agy:claude-opus-5-5-high' } })
  assert.equal(configured.planArbiter.provider, 'agy')
  assert.equal(configured.planArbiter.model, 'gemini-4-neon-high')
  assert.equal(configured.codeArbiter.model, 'claude-opus-5-5-high')

  const off = roleSettings({ flags: { codeArbiter: 'off' }, env: { OPENCODE_WORKFLOWS_PLAN_ARBITER: 'none' }, user: { PLAN_ARBITER: 'agy', CODE_ARBITER: 'agy' } })
  assert.equal(off.planArbiter, null)
  assert.equal(off.codeArbiter, null)

  assert.throws(() => roleSettings({ env: {}, user: { CODE_ARBITER: 'claude' } }), /CODE_ARBITER/u)

  assert.equal(parseRefine(['specs/01-demo', '--plan-arbiter', 'agy']).planArbiter, 'agy')
  assert.equal(parseMilestones(['--only', '01', '--code-arbiter', 'agy:gemini-4-neon-high']).codeArbiter, 'agy:gemini-4-neon-high')
  const rar = parseRefineAndRun(['--only', '01', '--plan-arbiter', 'agy', '--code-arbiter', 'agy'])
  assert.ok(rar.refineArgs.includes('--plan-arbiter'))
  assert.ok(!rar.autoArgs.includes('--plan-arbiter'))
  assert.ok(rar.autoArgs.includes('--code-arbiter'))
  assert.ok(!rar.refineArgs.includes('--code-arbiter'))
})

test('arbiterAgent prefers the repository agent and falls back to the bundled instructions inline', () => {
  const repo = makeTempRepo()
  try {
    const bundled = arbiterAgent(repo, 'code-arbiter')
    assert.equal(bundled.inline, true)
    assert.equal(bundled.agentName, null)
    assert.ok(existsSync(bundled.agentFile), bundled.agentFile)
    assert.match(readFileSync(bundled.agentFile, 'utf8'), /Hard floors/u)
    assert.ok(existsSync(arbiterAgent(repo, 'plan-arbiter').agentFile))

    writeFileSync(join(repo, '.opencode', 'agents', 'code-arbiter.md'), '---\nmode: all\n---\nOwn rules.\n')
    const own = arbiterAgent(repo, 'code-arbiter')
    assert.deepEqual(own, { agentName: 'code-arbiter', agentFile: join(repo, '.opencode', 'agents', 'code-arbiter.md'), inline: false })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('code review prompts carry earlier rulings and the arbiter prompt names the last round', () => {
  const review = externalCodeReviewPrompt({ spec: 'specs/01-demo', round: 2, maxReviewRounds: 3, previousReviews: ['a-review.md'], previousRulings: ['a-arbiter.md'] })
  assert.match(review, /a-arbiter\.md/u)
  assert.match(review, /is closed: do NOT raise it again/u)
  assert.match(review, /R2-<n>/u)
  const last = externalCodeArbiterPrompt({ spec: 'specs/01-demo', round: 3, maxReviewRounds: 3, reviewFile: 'r3.md' })
  assert.match(last, /last review round/u)
  const entry = arbitrationEntry({ round: 1, maxRounds: 3, verdict: 'APPROVED', rulingText: 'APPROVED\n\n## 裁决\n\n| R1-1 | x | 驳回 | y |\n', reviewer: 'r', arbiter: 'a', reviewFile: 'rv.md', rulingFile: 'rl.md', at: new Date('2026-01-01T00:00:00Z') })
  assert.match(entry, /^## 2026-01-01T00:00:00\.000Z · 第 1\/3 轮 · 仲裁结论：APPROVED/u)
  assert.match(entry, /^### 裁决$/mu)
  assert.doesNotMatch(entry, /^APPROVED$/mu)
})

function milestoneFixture(repo, user) {
  return {
    milestone: { number: '01', name: '01-demo', dir: join(repo, 'specs', '01-demo') },
    target: { cwd: repo, spec: 'specs/01-demo', cross: false },
    roles: roleSettings({ env: {}, user }),
    command: { agent: 'implementer', prompt: 'Implement specs/01-demo/plan.md' },
    logsDirPath: join(repo, '.milestone-logs'),
  }
}

test('runMilestoneExternal: an arbiter that accepts nothing approves, and the ruling is recorded in ARBITRATION.md', async () => {
  const repo = makeTempRepo()
  try {
    const fx = milestoneFixture(repo, { IMPLEMENTER: 'opencode:deepseek/deepseek-flash#high', CODE_REVIEWER: 'opencode:openai/gpt-6.2-sol#xhigh', CODE_ARBITER: 'agy:gemini-4-neon-high' })
    const calls = []
    const res = await runMilestoneExternal({
      ...fx, options: { agentTimeoutHours: 1, reviewRounds: 3 }, logFile: join(fx.logsDirPath, 'a.log'), log: () => {},
      runTurn: async req => {
        calls.push(req)
        if (req.roleLabel === 'implementer') { writeFileSync(join(repo, 'demo.js'), 'export const v = 1\n'); return ok('done') }
        if (req.roleLabel === 'code-reviewer') return ok('CHANGES_REQUESTED\n\n## Blocking issues\n\n### R1-1 Missing retry on rare double fault\n')
        return ok('APPROVED\n\n## 裁决\n\n| 编号 | 审查意见 | 裁决 | 理由 |\n|---|---|---|---|\n| R1-1 | 双重故障重试 | 驳回 | 需要两个独立故障 |\n')
      },
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.rounds, 1)
    assert.equal(res.arbitrated, 1)
    assert.deepEqual(calls.map(c => c.roleLabel), ['implementer', 'code-reviewer', 'code-arbiter'])
    const arbiterCall = calls[2]
    assert.equal(arbiterCall.role.provider, 'agy')
    assert.equal(arbiterCall.readOnly, true)
    assert.equal(arbiterCall.inline, true)
    assert.match(arbiterCall.prompt, /01-demo-round-1-review\.md/u)
    assert.equal(readFileSync(join(repo, 'specs/01-demo/STATUS'), 'utf8').trim(), 'APPROVED')
    const audit = readFileSync(join(repo, 'specs/01-demo/ARBITRATION.md'), 'utf8')
    assert.match(audit, /^# 审查仲裁记录/u)
    assert.match(audit, /仲裁结论：APPROVED/u)
    assert.match(audit, /需要两个独立故障/u)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('runMilestoneExternal: accepted findings go to the implementer as the ruling, and the last round can be released by the arbiter', async () => {
  const repo = makeTempRepo()
  try {
    const fx = milestoneFixture(repo, { IMPLEMENTER: 'opencode:deepseek/deepseek-flash#high', CODE_REVIEWER: 'opencode:openai/gpt-6.2-sol#xhigh', CODE_ARBITER: 'agy:gemini-4-neon-high' })
    const calls = []
    let arbiterTurns = 0
    const res = await runMilestoneExternal({
      ...fx, options: { agentTimeoutHours: 1, reviewRounds: 2 }, logFile: join(fx.logsDirPath, 'b.log'), log: () => {},
      runTurn: async req => {
        calls.push(req)
        if (req.roleLabel === 'implementer') { writeFileSync(join(repo, 'demo.js'), `export const v = ${calls.length}\n`); return ok('done') }
        if (req.roleLabel === 'code-reviewer') return ok('CHANGES_REQUESTED\n\n### R-1 something\n')
        arbiterTurns += 1
        return arbiterTurns === 1
          ? ok('CHANGES_REQUESTED\n\n## 裁决\n\n| R1-1 | bug | 采纳 | 正常使用触发 |\n| R1-2 | hardening | 驳回 | plan 未要求 |\n\n## 阻塞问题\n\n### R1-1 bug\n- 最小改法：改一行\n')
          : ok('APPROVED\n\n## 裁决\n\n| R2-1 | 重提 R1-2 | 驳回 | 已裁定且无新证据 |\n')
      },
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.rounds, 2)
    assert.deepEqual(calls.map(c => c.roleLabel), ['implementer', 'code-reviewer', 'code-arbiter', 'implementer', 'code-reviewer', 'code-arbiter'])
    // Round 2: the implementer reads the ruling, the reviewer is told about it.
    assert.match(calls[3].prompt, /Arbitrated Review Feedback From Round 1/u)
    assert.match(calls[3].prompt, /01-demo-round-1-arbiter\.md/u)
    assert.match(calls[4].prompt, /01-demo-round-1-arbiter\.md/u)
    assert.match(calls[5].prompt, /last review round/u)
    assert.match(calls[5].prompt, /01-demo-round-1-arbiter\.md/u)
    const audit = readFileSync(join(repo, 'specs/01-demo/ARBITRATION.md'), 'utf8')
    assert.equal(audit.match(/^## .*仲裁结论/gmu).length, 2)
    assert.equal(readFileSync(join(repo, 'specs/01-demo/STATUS'), 'utf8').trim(), 'APPROVED')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('runMilestoneExternal: an unusable ruling falls back to the raw review; a mutating arbiter fails the run', async () => {
  const repo = makeTempRepo()
  try {
    const fx = milestoneFixture(repo, { IMPLEMENTER: 'opencode:deepseek/deepseek-flash#high', CODE_REVIEWER: 'opencode:openai/gpt-6.2-sol#xhigh', CODE_ARBITER: 'agy:gemini-4-neon-high' })
    const calls = []
    let reviews = 0
    const res = await runMilestoneExternal({
      ...fx, options: { agentTimeoutHours: 1, reviewRounds: 2 }, logFile: join(fx.logsDirPath, 'c.log'), log: () => {},
      runTurn: async req => {
        calls.push(req)
        if (req.roleLabel === 'implementer') { writeFileSync(join(repo, 'demo.js'), `export const v = ${calls.length}\n`); return ok('done') }
        if (req.roleLabel === 'code-reviewer') { reviews += 1; return ok(reviews === 1 ? 'CHANGES_REQUESTED\n\n### R1-1 bug\n' : 'APPROVED\n') }
        return ok('I think this is fine')
      },
    })
    assert.equal(res.ok, true, res.error)
    // The arbiter is retried once, then the implementer gets the raw review.
    assert.deepEqual(calls.map(c => c.roleLabel), ['implementer', 'code-reviewer', 'code-arbiter', 'code-arbiter', 'implementer', 'code-reviewer'])
    assert.match(calls[4].prompt, /Independent Review Feedback From Round 1/u)
    assert.doesNotMatch(calls[4].prompt, /Arbitrated/u)
    assert.equal(existsSync(join(repo, 'specs/01-demo/ARBITRATION.md')), false)

    rmSync(join(repo, 'specs/01-demo/STATUS'))
    const bad = await runMilestoneExternal({
      ...fx, options: { agentTimeoutHours: 1, reviewRounds: 2 }, resume: { resuming: true, review: true },
      logFile: join(fx.logsDirPath, 'd.log'), log: () => {},
      runTurn: async req => {
        if (req.roleLabel === 'code-reviewer') return ok('CHANGES_REQUESTED\n\n### R1-1 bug\n')
        writeFileSync(join(repo, 'demo.js'), 'mutated by arbiter\n')
        return ok('APPROVED\n')
      },
    })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /只读的审查仲裁者/u)
    assert.equal(existsSync(join(repo, 'specs/01-demo/STATUS')), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

function planFixture(repo, user, maxRounds = 3) {
  const roles = roleSettings({ env: {}, user })
  return {
    options: { maxRounds, maxGrowth: 25, agentTimeoutHours: 1, acceptDecisions: false },
    prepared: {
      repo, spec: 'specs/01-demo', shown: 'specs/01-demo', placeholder: null, also: [],
      documents: ['specs/01-demo/plan.md'], editor: 'plan-editor',
      models: { 'plan-editor': 'agy:x', 'plan-reviewer': 'opencode:openai/gpt-6.2-sol#xhigh', 'plan-arbiter': 'agy:gemini-4-neon-high' },
      roles, title: 'M01：示例功能', check: { ok: true, text: '1 条' },
      planSize: { warnBytes: 35000, maxBytes: 50000 }, sizeText: 'plan.md 大小：100 字节',
    },
  }
}

const planUser = { PLAN_EDITOR: 'agy:claude-sonnet-5-5-medium', PLAN_REVIEWER: 'opencode:openai/gpt-6.2-sol#xhigh', PLAN_ARBITER: 'agy:gemini-4-neon-high' }

function editPlan(repo, line) {
  const planPath = join(repo, 'specs/01-demo/plan.md')
  writeFileSync(planPath, `${readFileSync(planPath, 'utf8')}\n${line}\n`)
}

test('refineExternal: rejected issues do not count for convergence, only accepted ones reach the editor, and the report lists the rulings', async () => {
  const repo = makeTempRepo()
  try {
    const { options, prepared } = planFixture(repo, planUser)
    const calls = []
    let reviews = 0
    let rulings = 0
    const result = await refineExternal({
      options, prepared, log: () => {},
      runTurn: async req => {
        calls.push(req)
        if (req.roleLabel === 'plan-reviewer') {
          reviews += 1
          if (reviews === 1) return ok('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1 错误码缺失\n\n### R1-2 需要分布式锁\n')
          // Re-raises the rejected R1-2: without the arbiter --check would stop the run here.
          if (reviews === 2) return ok('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R2-1 [延续 R1-2] 仍然需要分布式锁\n\n### R2-2 新的矛盾\n')
          return ok('APPROVED\n\n## 非阻塞建议\n\n- 可以再精简\n')
        }
        if (req.roleLabel === 'plan-arbiter') {
          rulings += 1
          if (rulings === 1) return ok('CHANGES_REQUESTED\n\n## 裁决\n\n| 编号 | 评审意见 | 裁决 | 理由 |\n|---|---|---|---|\n| R1-1 | 错误码 | 采纳 | 实现者要猜 |\n| R1-2 | 分布式锁 | 驳回 | 过度设计 |\n\n## 阻塞问题\n\n### R1-1 错误码缺失\n- 最小改法：列出 E001\n')
          return ok('CHANGES_REQUESTED\n\n## 裁决\n\n| R2-1 | 分布式锁 | 驳回 | 已裁定 |\n| R2-2 | 矛盾 | 采纳 | 与仓库冲突 |\n\n## 阻塞问题\n\n### R2-2 新的矛盾\n- 最小改法：删掉一句\n\n## 需人工决定\n\n### R2-3 是否保留旧接口\n')
        }
        if (req.roleLabel === 'plan-editor') { editPlan(repo, `- 修改 ${calls.length}`); return ok('## 处理结果\n\n### R1-1：已修改\n') }
        return ok('## 概要\n\n按仲裁采纳的问题修改。\n')
      },
    })
    assert.equal(result.result, 'approved', `problems: ${result.problems.join('; ')}`)
    assert.deepEqual(calls.map(c => c.roleLabel), ['plan-reviewer', 'plan-arbiter', 'plan-editor', 'plan-reviewer', 'plan-arbiter', 'plan-editor', 'plan-reviewer', 'plan-editor (report)'])
    const [, arbiter1, editor1, review2, arbiter2] = calls
    assert.equal(arbiter1.readOnly, true)
    assert.equal(arbiter1.inline, true)
    assert.match(arbiter1.prompt, /round-1-review\.md/u)
    assert.match(editor1.prompt, /round-1-arbiter\.md/u)
    assert.match(editor1.prompt, /Address exactly the issues listed/u)
    assert.match(review2.prompt, /round-1-arbiter\.md/u)
    assert.match(review2.prompt, /is closed: do NOT raise it again/u)
    assert.match(arbiter2.prompt, /round-1-arbiter\.md` \(your ruling\)/u)

    const runDir = resolve(repoRootOf(), result.runDir)
    const rounds = readRounds(runDir, repo)
    assert.deepEqual(rounds.map(r => r.issues), [['R1-1'], ['R2-2'], []])
    assert.deepEqual(rounds.map(r => r.reviewVerdict), ['CHANGES_REQUESTED', 'CHANGES_REQUESTED', 'APPROVED'])
    assert.ok(collectDecisions(rounds).some(item => item.source === '第 2 轮仲裁'))

    const report = readFileSync(join(repo, 'specs/01-demo/refine-report.md'), 'utf8')
    assert.match(report, /仲裁：`agy:gemini-4-neon-high`/u)
    assert.match(report, /CHANGES_REQUESTED → 仲裁 CHANGES_REQUESTED/u)
    assert.match(report, /## 评审仲裁（各轮裁决）/u)
    assert.match(report, /过度设计/u)
    assert.match(report, /是否保留旧接口/u)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('refineExternal: an accepted issue that continues an accepted one still stops the run; the last-round arbiter can approve', async () => {
  const repo = makeTempRepo()
  try {
    const { options, prepared } = planFixture(repo, planUser)
    let reviews = 0
    const stalled = await refineExternal({
      options, prepared, log: () => {},
      runTurn: async req => {
        if (req.roleLabel === 'plan-reviewer') {
          reviews += 1
          return ok(reviews === 1 ? 'CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1 幂等规则不一致\n' : 'CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R2-1 [延续 R1-1] 幂等规则仍不一致\n')
        }
        if (req.roleLabel === 'plan-arbiter') {
          return ok(reviews === 1
            ? 'CHANGES_REQUESTED\n\n## 裁决\n\n| R1-1 | 幂等 | 采纳 | 矛盾 |\n\n## 阻塞问题\n\n### R1-1 幂等规则不一致\n'
            : 'CHANGES_REQUESTED\n\n## 裁决\n\n| R2-1 | 幂等 | 采纳 | 仍矛盾 |\n\n## 阻塞问题\n\n### R2-1 [延续 R1-1] 幂等规则仍不一致\n')
        }
        if (req.roleLabel === 'plan-editor') { editPlan(repo, `- 改 ${reviews}`); return ok('## 处理结果\n') }
        return ok('## 概要\n\n未收敛。\n')
      },
    })
    assert.equal(stalled.result, 'unresolved', `problems: ${stalled.problems.join('; ')}`)
    assert.match(stalled.convergence ?? '', /同一个阻塞问题连续两轮出现/u)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }

  const repo2 = makeTempRepo()
  try {
    const { options, prepared } = planFixture(repo2, planUser, 1)
    const result = await refineExternal({
      options, prepared, log: () => {},
      runTurn: async req => {
        if (req.roleLabel === 'plan-reviewer') return ok('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1 需要更多加固\n')
        if (req.roleLabel === 'plan-arbiter') {
          assert.match(req.prompt, /last review round/u)
          return ok('APPROVED\n\n## 裁决\n\n| R1-1 | 加固 | 驳回 | plan 未要求 |\n')
        }
        throw new Error(`unexpected turn ${req.roleLabel}`)
      },
    })
    assert.equal(result.result, 'approved', `problems: ${result.problems.join('; ')}`)
    const report = readFileSync(join(repo2, 'specs/01-demo/refine-report.md'), 'utf8')
    assert.match(report, /第 1 轮评审通过/u)
    assert.match(report, /refine-plan reviewed:/u)
  } finally {
    rmSync(repo2, { recursive: true, force: true })
  }
})

test('refineExternal without PLAN_ARBITER behaves as before (no arbiter turn)', async () => {
  const repo = makeTempRepo()
  try {
    const { options, prepared } = planFixture(repo, { PLAN_EDITOR: 'agy', PLAN_REVIEWER: 'opencode:openai/gpt-6.2-sol#xhigh' }, 1)
    const labels = []
    const result = await refineExternal({
      options, prepared, log: () => {},
      runTurn: async req => { labels.push(req.roleLabel); return ok('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1 x\n') },
    })
    assert.deepEqual(labels, ['plan-reviewer'])
    assert.equal(result.result, 'unresolved')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('successReport lists the arbitration records of the completed milestones', () => {
  const { text } = successReport({
    completed: [{ title: 'M01：示例', rel: 'specs/01-demo' }], scope: [], rounds: [], commits: [], branch: 'feat/x',
    arbitrations: ['specs/01-demo/ARBITRATION.md'], timings: { rows: [], total: null }, command: 'run-milestones-auto --only 01',
    startedAt: new Date(), finishedAt: new Date(),
  })
  assert.match(text, /审查意见经仲裁取舍/u)
  assert.match(text, /specs\/01-demo\/ARBITRATION\.md/u)
})

test('arbiterVerdict accepts a ruling only when its verdict agrees with its accepted issues', () => {
  const accepted = 'CHANGES_REQUESTED\n\n## 裁决\n\n| R2-1 | x | 采纳 | y |\n\n## 阻塞问题\n\n### R2-1 [延续 R1-1] 仍不一致\n- 不要做：别按 R2-3 加锁\n'
  assert.equal(arbiterVerdict(accepted, { round: 2 }), 'CHANGES_REQUESTED')
  assert.equal(arbiterVerdict('**APPROVED**\n\n## 裁决\n\n| R2-1 | x | 驳回 | y |\n', { round: 2 }), 'APPROVED')
  // CHANGES_REQUESTED without any accepted issue, or under another heading / another round's number.
  assert.equal(arbiterVerdict('CHANGES_REQUESTED\n\n## 裁决\n\n| R2-1 | x | 驳回 | y |\n', { round: 2 }), null)
  assert.equal(arbiterVerdict('CHANGES_REQUESTED\n\n## 采纳的问题\n\n### R2-1 x\n', { round: 2 }), null)
  assert.equal(arbiterVerdict('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1 x\n', { round: 2 }), null)
  // APPROVED that still lists an accepted issue.
  assert.equal(arbiterVerdict('APPROVED\n\n## 阻塞问题\n\n### R2-1 x\n', { round: 2 }), null)
  assert.equal(arbiterVerdict('looks fine', { round: 1 }), null)
})

test('blockingIssueIds counts the issue headings only, and falls back to every ID without headings', () => {
  const ruling = '## 阻塞问题\n\n### R2-1 [延续 R1-1] 仍不一致\n- 不要做：不要按 R2-3 引入分布式锁\n\n### **R2-2** 新矛盾\n\n## 需人工决定\n\n### R2-4 x\n'
  assert.deepEqual(blockingIssueIds(ruling, 2), ['R2-1', 'R2-2'])
  assert.deepEqual(blockingIssueIds('## 阻塞问题\n\n- R2-1 一句话\n- R2-2 另一句\n', 2), ['R2-1', 'R2-2'])
})

test('the continue command keeps --plan-arbiter, and the editor marks rulings handed to a human apart from its own decisions', () => {
  const options = { maxRounds: 3, maxTotalRounds: 10, maxGrowth: 25, planEditor: null, planReviewer: null, planArbiter: 'off', agyModel: null, agyEffort: null, also: [] }
  assert.match(refineCommand(options, 'specs/01-demo'), /--plan-arbiter off/u)
  assert.doesNotMatch(refineCommand({ ...options, planArbiter: null }, 'specs/01-demo'), /--plan-arbiter/u)
  const prompt = externalPlanRevisePrompt({ round: 1, spec: 'specs/01-demo', documents: ['specs/01-demo/plan.md'], runDirRel: 'logs/run', ruled: true })
  assert.match(prompt, /结论：仲裁转交人工/u)
  // A response that lists the arbiter's human items this way is not collected twice.
  const decisions = collectDecisions([{ round: 1, text: 'x', reviewText: 'CHANGES_REQUESTED', arbiterText: 'CHANGES_REQUESTED\n\n## 需人工决定\n\n### R1-2 旧接口\n', responseText: '## 处理结果\n\n### R1-2：旧接口\n- 结论：仲裁转交人工\n' }])
  assert.deepEqual(decisions.map(item => item.source), ['第 1 轮仲裁'])
})

test('refineExternal: a ruling that contradicts itself is retried, then the round falls back to the raw review', async () => {
  const repo = makeTempRepo()
  try {
    const { options, prepared } = planFixture(repo, planUser, 1)
    const labels = []
    const result = await refineExternal({
      options, prepared, log: () => {},
      runTurn: async req => {
        labels.push(req.roleLabel)
        if (req.roleLabel === 'plan-reviewer') return ok('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1 x\n')
        return ok('CHANGES_REQUESTED\n\n## 裁决\n\n| R1-1 | x | 驳回 | y |\n')
      },
    })
    assert.deepEqual(labels, ['plan-reviewer', 'plan-arbiter', 'plan-arbiter'])
    assert.equal(result.result, 'unresolved')
    const runDir = resolve(repoRootOf(), result.runDir)
    assert.equal(existsSync(join(runDir, 'round-1-arbiter.md')), false)
    assert.ok(existsSync(join(runDir, 'round-1-arbiter-invalid.md')))
    assert.deepEqual(readRounds(runDir, repo).map(r => r.issues), [['R1-1']])
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('failureReport lists the arbitration records of milestones completed before the failure', () => {
  const failed = { milestone: { name: '02-next', number: '02', title: 'M02：下一个', rel: 'specs/02-next' }, message: '验收命令失败' }
  const { text } = failureReport({
    failed, rounds: [], session: null, scope: [{ number: '01' }, { number: '02' }], restricted: false,
    completed: [{ title: 'M01：示例', rel: 'specs/01-demo' }], arbitrations: ['specs/01-demo/ARBITRATION.md'],
    commits: [], timings: { rows: [], total: null }, command: 'run-milestones-auto --from 01', branch: 'feat/x', repoRoot: tmpdir(),
    startedAt: new Date(), finishedAt: new Date(),
  })
  assert.match(text, /审查意见经仲裁取舍/u)
  assert.match(text, /specs\/01-demo\/ARBITRATION\.md/u)
})
