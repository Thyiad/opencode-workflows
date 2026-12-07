import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fallbackSettings } from '../src/fallback.mjs'
import { prepareProvider } from '../src/fallback-provider.mjs'
import { parseArgs as parseAutoMilestones } from '../src/auto-milestones.mjs'
import { parseArgs as parseRefineAndRun } from '../src/refine-and-run.mjs'
import { parseArgs as parseRefine, refineExternal } from '../src/refine-plan.mjs'
import { parseArgs as parseGatedStages } from '../src/run-gated-stages.mjs'
import { parseArgs as parseMilestonesAuto } from '../src/run-milestones-auto.mjs'
import { externalCodeReviewPrompt, parseArgs as parseMilestones, parseReviewVerdict, runMilestoneExternal } from '../src/run-milestones.mjs'
import { roleSettings } from '../src/role-runner.mjs'
import { autopilotEnabled } from '../src/user-config.mjs'

function git(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
  return res.stdout
}

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'multi-engine-repo-'))
  git(['init', '-q', '-b', 'feat/test'], dir)
  git(['config', 'user.email', 'test@example.com'], dir)
  git(['config', 'user.name', 'Test'], dir)
  mkdirSync(join(dir, 'specs', '01-demo'), { recursive: true })
  mkdirSync(join(dir, '.opencode', 'agents'), { recursive: true })
  writeFileSync(join(dir, 'specs', '00-conventions.md'), '# Conventions\n')
  writeFileSync(join(dir, 'specs', '01-demo', 'plan.md'), [
    '# M01：示例功能',
    '',
    '## 目标',
    '实现示例。',
    '',
    '## 验收命令',
    '```bash',
    'node -e "process.exit(0)"',
    '```',
    '',
  ].join('\n'))
  writeFileSync(join(dir, '.opencode', 'agents', 'plan-editor.md'), '---\nmode: primary\n---\nEdit plans.\n')
  writeFileSync(join(dir, '.opencode', 'agents', 'plan-reviewer.md'), '---\nmode: all\n---\nReview plans.\n')
  writeFileSync(join(dir, '.opencode', 'agents', 'implementer.md'), '---\nmode: primary\n---\nImplement code.\n')
  writeFileSync(join(dir, '.opencode', 'agents', 'reviewer.md'), '---\nmode: all\n---\nReview code.\n')
  git(['add', '-A'], dir)
  git(['commit', '-q', '-m', 'init'], dir)
  return dir
}

test('fallbackSettings and prepareProvider support agy with agy model names (no provider/model restriction)', async () => {
  const settings = fallbackSettings({
    flags: { provider: 'agy' },
    env: {},
    user: { AGY_MODEL: 'gemini-4-neon-high', AGY_EFFORT: 'high' },
  })
  assert.equal(settings.provider, 'agy')
  assert.equal(settings.agyModel, 'gemini-4-neon-high')
  assert.equal(settings.agyEffort, 'high')

  const explicit = fallbackSettings({
    flags: { provider: 'agy', model: 'gemini-4-neon-xhigh' },
    env: {},
    user: {},
  })
  assert.equal(explicit.agyModel, 'gemini-4-neon-xhigh')

  const inlineAgy = fallbackSettings({
    env: {},
    user: { FALLBACK_PROVIDER: 'agy:claude-opus-5-5-high' },
  })
  assert.equal(inlineAgy.provider, 'agy')
  assert.equal(inlineAgy.agyModel, 'claude-opus-5-5-high')

  const inlineOpenCode = fallbackSettings({
    env: {},
    user: { FALLBACK_PROVIDER: 'opencode:openai/gpt-6.2-sol#xhigh' },
  })
  assert.equal(inlineOpenCode.provider, 'opencode')
  assert.deepEqual(inlineOpenCode.model, { providerID: 'openai', id: 'gpt-6.2-sol', variant: 'xhigh' })

  const provider = await prepareProvider({ settings: explicit, directory: '/repo', check: { agy: () => null } })
  assert.equal(provider.id, 'agy')
  assert.equal(provider.problem, null)
  assert.match(provider.describe, /agy -p.*gemini-4-neon-xhigh/u)
  assert.equal(provider.resumeCommand({ id: 'conv-9' }), 'agy -r conv-9')
})

test('autopilotEnabled resolves --autopilot / --no-autopilot > env > config.env > false', () => {
  assert.equal(autopilotEnabled({ env: {}, user: {} }), false)
  assert.equal(autopilotEnabled({ env: {}, user: { AUTOPILOT: 'true' } }), true)
  assert.equal(autopilotEnabled({ env: { OPENCODE_WORKFLOWS_AUTOPILOT: 'false' }, user: { AUTOPILOT: 'true' } }), false)
  assert.equal(autopilotEnabled({ flag: false, env: { OPENCODE_WORKFLOWS_AUTOPILOT: 'true' }, user: { AUTOPILOT: 'true' } }), false)
  assert.equal(autopilotEnabled({ flag: true, env: {}, user: { AUTOPILOT: 'false' } }), true)
  assert.throws(() => autopilotEnabled({ env: {}, user: { AUTOPILOT: 'maybe' } }), /只能是 true 或 false/u)

  assert.equal(parseRefine(['specs/01-demo', '--no-autopilot']).autopilotFlag, false)
  assert.equal(parseMilestonesAuto(['--only', '01', '--no-autopilot']).autopilotFlag, false)
  assert.equal(parseRefineAndRun(['--only', '01', '--no-autopilot']).autopilotFlag, false)
})

test('CLI flag forwarding across refine-plan, run-milestones, run-milestones-auto, refine-and-run, auto-milestones and run-gated-stages', () => {
  const rp = parseRefine(['specs/01-demo', '--plan-editor', 'agy', '--plan-reviewer', 'opencode:openai/gpt-6.2-sol#xhigh', '--agy-model', 'gemini-4-neon-high', '--agy-effort', 'high'])
  assert.equal(rp.planEditor, 'agy')
  assert.equal(rp.planReviewer, 'opencode:openai/gpt-6.2-sol#xhigh')
  assert.equal(rp.agyModel, 'gemini-4-neon-high')
  assert.equal(rp.agyEffort, 'high')

  const rm = parseMilestones(['--only', '01', '--implementer', 'opencode', '--code-reviewer', 'agy:gemini-4-neon-xhigh', '--review-rounds', '4', '--config', 'my.env'])
  assert.equal(rm.implementer, 'opencode')
  assert.equal(rm.codeReviewer, 'agy:gemini-4-neon-xhigh')
  assert.equal(rm.reviewRounds, 4)
  assert.match(rm.notifyConfig, /my\.env$/u)

  const auto = parseMilestonesAuto(['--only', '01', '--fallback-provider', 'agy', '--code-reviewer', 'agy', '--config', 'my.env'])
  assert.equal(auto.fallbackProvider, 'agy')
  assert.ok(auto.runnerArgs.includes('--code-reviewer'))
  assert.ok(auto.runnerArgs.includes('--config'))

  const rar = parseRefineAndRun([
    '--only', '01', '--plan-editor', 'agy', '--plan-reviewer', 'opencode:openai/gpt-6.2-sol#xhigh',
    '--implementer', 'opencode', '--code-reviewer', 'agy', '--agy-model', 'gemini-4-neon-high', '--review-rounds', '2',
  ])
  assert.ok(rar.refineArgs.includes('--plan-editor'))
  assert.ok(rar.refineArgs.includes('--plan-reviewer'))
  assert.ok(rar.refineArgs.includes('--agy-model'))
  assert.ok(!rar.autoArgs.includes('--plan-editor'))
  assert.ok(rar.autoArgs.includes('--implementer'))
  assert.ok(rar.autoArgs.includes('--code-reviewer'))
  assert.ok(rar.autoArgs.includes('--agy-model'))
  assert.ok(rar.autoArgs.includes('--review-rounds'))

  const am = parseAutoMilestones(['--from', '01', '--fallback-provider', 'agy', '--agy-model', 'gemini-4-neon-high', '--code-reviewer', 'agy'])
  assert.equal(am.fallbackProvider, 'agy')
  assert.ok(am.passArgs.includes('--agy-model'))
  assert.ok(am.passArgs.includes('--code-reviewer'))

  const gs = parseGatedStages(['--pipeline', 'demo', '--security-gate-provider', 'agy:gemini-4-neon-xhigh'])
  assert.equal(gs.securityGateProvider, 'agy:gemini-4-neon-xhigh')
})

test('refineExternal runs cross-engine Plan Review (opencode) <-> Plan Editor (agy), writes report, and blocks read-only mutations', async () => {
  const repo = makeTempRepo()
  try {
    const roles = roleSettings({
      env: {},
      user: { AGY_MODEL: 'gemini-4-neon-high', PLAN_EDITOR: 'agy', PLAN_REVIEWER: 'opencode:openai/gpt-6.2-sol#xhigh' },
    })
    const prepared = {
      repo, spec: 'specs/01-demo', shown: 'specs/01-demo', placeholder: null, also: [],
      documents: ['specs/01-demo/plan.md'], editor: 'plan-editor',
      models: { 'plan-editor': 'agy:gemini-4-neon-high', 'plan-reviewer': 'openai/gpt-6.2-sol#xhigh' },
      opencodeModels: {}, roles, native: false, title: 'M01：示例功能',
      check: { ok: true, text: '1 条（node -e "process.exit(0)"）' },
      planSize: { warnBytes: 35000, maxBytes: 50000 }, sizeText: 'plan.md 大小：100 字节',
    }
    const calls = []
    const result = await refineExternal({
      options: { maxRounds: 3, maxGrowth: 25, agentTimeoutHours: 1, acceptDecisions: false },
      prepared,
      log: () => {},
      runTurn: async req => {
        calls.push({ role: req.role.provider, model: req.role.model, agentName: req.agentName, readOnly: req.readOnly })
        if (req.agentName === 'plan-reviewer' && calls.length === 1) {
          return { code: 0, timedOut: false, error: null, output: 'CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1 补充错误码说明\n缺少错误码。\n' }
        }
        if (req.agentName === 'plan-editor' && !req.readOnly) {
          const planPath = join(repo, 'specs/01-demo/plan.md')
          writeFileSync(planPath, `${readFileSync(planPath, 'utf8')}\n## 错误码\n- E001\n`)
          return { code: 0, timedOut: false, error: null, output: '## 处理结果\n\n### R1-1：补充错误码说明\n- 结论：已修改\n- 改动：specs/01-demo/plan.md：新增错误码\n- 理由：补齐规格\n' }
        }
        if (req.agentName === 'plan-reviewer') {
          return { code: 0, timedOut: false, error: null, output: 'APPROVED\n\n已补齐。\n' }
        }
        return { code: 0, timedOut: false, error: null, output: '## 概要\n\n补齐了错误码说明。\n' }
      },
    })
    assert.equal(result.result, 'approved', `problems: ${result.problems.join('; ')}`)
    assert.equal(calls.length, 4)
    assert.deepEqual(calls.map(c => c.role), ['opencode', 'agy', 'opencode', 'agy'])
    assert.ok(existsSync(join(repo, 'specs/01-demo/refine-report.md')))
    assert.match(readFileSync(join(repo, 'specs/01-demo/refine-report.md'), 'utf8'), /补齐了错误码说明/u)

    // Read-only reviewer mutation is caught and rejected
    const bad = await refineExternal({
      options: { maxRounds: 2, maxGrowth: 25, agentTimeoutHours: 1, acceptDecisions: false },
      prepared,
      log: () => {},
      runTurn: async () => {
        writeFileSync(join(repo, 'specs/01-demo/plan.md'), `${readFileSync(join(repo, 'specs/01-demo/plan.md'), 'utf8')}\nmutated\n`)
        return { code: 0, timedOut: false, error: null, output: 'APPROVED\n' }
      },
    })
    assert.equal(bad.result, 'failed')
    assert.ok(bad.problems.some(p => p.includes('只读评审员')))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('externalCodeReviewPrompt enforces pragmatic blocking threshold and Round 2+ convergence', () => {
  const r1 = externalCodeReviewPrompt({ spec: 'specs/01-demo', round: 1, maxReviewRounds: 3 })
  assert.match(r1, /Do NOT block on speculative edge cases/u)
  assert.doesNotMatch(r1, /Round 2\+ convergence rule/u)

  const r2 = externalCodeReviewPrompt({ spec: 'specs/01-demo', round: 2, maxReviewRounds: 3, previousReviews: ['.milestone-logs/01-demo-round-1-review.md'] })
  assert.match(r2, /Round 2\+ convergence rule/u)
  assert.match(r2, /01-demo-round-1-review\.md/u)
})

test('runMilestoneExternal runs Implement (opencode) <-> Code Review (agy), handles --review, and writes STATUS only on APPROVED', async () => {
  assert.equal(parseReviewVerdict('**APPROVED**\nLooks good'), 'APPROVED')
  assert.equal(parseReviewVerdict('CHANGES_REQUESTED\nFix bug'), 'CHANGES_REQUESTED')
  assert.equal(parseReviewVerdict('I think it looks fine'), null)

  const repo = makeTempRepo()
  try {
    const roles = roleSettings({
      env: {},
      user: { IMPLEMENTER: 'opencode', CODE_REVIEWER: 'agy:gemini-4-neon-xhigh' },
    })
    const milestone = { number: '01', name: '01-demo', dir: join(repo, 'specs', '01-demo') }
    const target = { cwd: repo, spec: 'specs/01-demo', cross: false }
    const logsDirPath = join(repo, '.milestone-logs')
    const calls = []
    const res = await runMilestoneExternal({
      milestone, target,
      options: { agentTimeoutHours: 1, reviewRounds: 3 },
      roles,
      command: { agent: 'implementer', prompt: 'Implement specs/01-demo/plan.md' },
      opencodeModels: { implementer: 'deepseek/deepseek-flash#high' },
      logFile: join(logsDirPath, '01-demo.log'),
      logsDirPath,
      log: () => {},
      runTurn: async req => {
        calls.push({ role: req.role.provider, model: req.role.model, agentName: req.agentName, readOnly: req.readOnly, prompt: req.prompt })
        if (req.agentName === 'implementer') {
          writeFileSync(join(repo, 'demo.js'), `export const v = ${calls.length}\n`)
          return { code: 0, timedOut: false, error: null, output: 'done' }
        }
        if (calls.filter(c => c.agentName === 'reviewer').length === 1) {
          return { code: 0, timedOut: false, error: null, output: 'CHANGES_REQUESTED\n\n### B1\nMissing edge case.\n' }
        }
        return { code: 0, timedOut: false, error: null, output: 'APPROVED\n\nAll good.\n' }
      },
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.rounds, 2)
    assert.deepEqual(calls.map(c => c.role), ['opencode', 'agy', 'opencode', 'agy'])
    // Round 2 implementer receives round 1 review path
    assert.match(calls[2].prompt, /01-demo-round-1-review\.md/u)
    assert.equal(readFileSync(join(repo, 'specs/01-demo/STATUS'), 'utf8').trim(), 'APPROVED')

    // --review skips round 1 implementer and goes straight to code reviewer
    rmSync(join(repo, 'specs/01-demo/STATUS'))
    const reviewOnlyCalls = []
    const resReview = await runMilestoneExternal({
      milestone, target,
      options: { agentTimeoutHours: 1, reviewRounds: 2 },
      roles,
      command: { agent: 'implementer', prompt: 'Implement specs/01-demo/plan.md' },
      opencodeModels: { implementer: 'deepseek/deepseek-flash#high' },
      resume: { resuming: true, review: true },
      logFile: join(logsDirPath, '01-demo-review.log'),
      logsDirPath,
      log: () => {},
      runTurn: async req => {
        reviewOnlyCalls.push(req.agentName)
        return { code: 0, timedOut: false, error: null, output: 'APPROVED\n' }
      },
    })
    assert.equal(resReview.ok, true)
    assert.deepEqual(reviewOnlyCalls, ['reviewer'])

    // Read-only code reviewer mutation is rejected and does NOT write STATUS
    rmSync(join(repo, 'specs/01-demo/STATUS'))
    const badReview = await runMilestoneExternal({
      milestone, target,
      options: { agentTimeoutHours: 1, reviewRounds: 2 },
      roles,
      command: { agent: 'implementer', prompt: 'Implement specs/01-demo/plan.md' },
      opencodeModels: { implementer: 'deepseek/deepseek-flash#high' },
      resume: { resuming: true, review: true },
      logFile: join(logsDirPath, '01-demo-bad.log'),
      logsDirPath,
      log: () => {},
      runTurn: async () => {
        writeFileSync(join(repo, 'demo.js'), 'mutated by reviewer\n')
        return { code: 0, timedOut: false, error: null, output: 'APPROVED\n' }
      },
    })
    assert.equal(badReview.ok, false)
    assert.match(badReview.error, /只读代码审查员/u)
    assert.equal(existsSync(join(repo, 'specs/01-demo/STATUS')), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
