import assert from 'node:assert/strict'
import test from 'node:test'
import {
  checkRoleEngines, composeAgyRolePrompt, formatRole,
  parseRoleSpec, requireRoleModels, roleModelId, roleSettings,
} from '../src/role-runner.mjs'

test('parseRoleSpec parses provider, provider:model (preserving colons in model IDs), and rejects invalid values', () => {
  assert.deepEqual(parseRoleSpec(null), { provider: 'opencode', model: null, explicit: false, source: '默认值' })
  assert.deepEqual(parseRoleSpec('agy', { source: 'config.env' }), { provider: 'agy', model: null, explicit: true, source: 'config.env' })
  assert.deepEqual(
    parseRoleSpec('agy:gemini-4-neon-xhigh', { source: 'config.env' }),
    { provider: 'agy', model: 'gemini-4-neon-xhigh', explicit: true, source: 'config.env' },
  )
  assert.deepEqual(
    parseRoleSpec('opencode:openrouter/glm-5.4:free', { source: 'config.env' }),
    { provider: 'opencode', model: 'openrouter/glm-5.4:free', explicit: true, source: 'config.env' },
  )
  assert.throws(() => parseRoleSpec('agy:', { source: 'PLAN_EDITOR' }), /冒号后面缺少模型名/u)
  assert.throws(() => parseRoleSpec('codex', { source: 'PLAN_EDITOR' }), /只能是 opencode、agy/u)
})

test('roleSettings enforces flags > env > config.env > defaults and inherits AGY_MODEL / AGY_EFFORT', () => {
  const defaults = roleSettings({ env: {}, user: {} })
  assert.equal(defaults.implementer.provider, 'opencode')
  assert.equal(defaults.implementer.model, null)
  assert.equal(defaults.securityGate.provider, 'claude')

  const mixed = roleSettings({
    flags: { codeReviewer: 'opencode:glm/glm-5.4' },
    env: { OPENCODE_WORKFLOWS_PLAN_REVIEWER: 'opencode:openai/gpt-6.2-sol#xhigh' },
    user: {
      AGY_MODEL: 'gemini-4-neon-high',
      AGY_EFFORT: 'high',
      PLAN_EDITOR: 'agy',
      PLAN_REVIEWER: 'agy:gemini-4-neon-xhigh',
      IMPLEMENTER: 'opencode:deepseek/deepseek-flash#high',
      CODE_REVIEWER: 'agy',
      SECURITY_GATE_PROVIDER: 'agy:gemini-4-neon-xhigh',
    },
  })
  assert.equal(mixed.planEditor.provider, 'agy')
  assert.equal(mixed.planEditor.model, 'gemini-4-neon-high')
  assert.equal(mixed.planEditor.effort, 'high')
  assert.equal(mixed.planReviewer.provider, 'opencode')
  assert.equal(mixed.planReviewer.model, 'openai/gpt-6.2-sol#xhigh')
  assert.equal(mixed.implementer.provider, 'opencode')
  assert.equal(mixed.implementer.model, 'deepseek/deepseek-flash#high')
  assert.equal(mixed.codeReviewer.provider, 'opencode')
  assert.equal(mixed.codeReviewer.model, 'glm/glm-5.4')
  assert.equal(mixed.securityGate.provider, 'agy')
  assert.equal(mixed.securityGate.model, 'gemini-4-neon-xhigh')
  assert.deepEqual(requireRoleModels([
    ['PLAN_EDITOR', mixed.planEditor],
    ['PLAN_REVIEWER', mixed.planReviewer],
    ['IMPLEMENTER', mixed.implementer],
    ['CODE_REVIEWER', mixed.codeReviewer],
  ]), [])
})

test('requireRoleModels rejects opencode roles without an explicit model and allows agy default', () => {
  const roles = roleSettings({ env: {}, user: { PLAN_EDITOR: 'agy', IMPLEMENTER: 'opencode' } })
  const problems = requireRoleModels([['PLAN_EDITOR', roles.planEditor], ['IMPLEMENTER', roles.implementer]])
  assert.equal(problems.length, 1)
  assert.match(problems[0], /IMPLEMENTER=opencode:<provider\/model>/u)
})

test('formatRole, roleModelId and checkRoleEngines work without repo model lookups', () => {
  const roles = roleSettings({
    env: {},
    user: { AGY_MODEL: 'gemini-4-neon-high', PLAN_EDITOR: 'agy', PLAN_REVIEWER: 'agy:gemini-4-neon-xhigh', IMPLEMENTER: 'opencode:deepseek/deepseek-flash#high' },
  })
  assert.equal(formatRole(roles.planEditor), 'agy（gemini-4-neon-high）')
  assert.equal(formatRole(roles.planReviewer), 'agy（gemini-4-neon-xhigh）')
  assert.equal(formatRole(roles.implementer), 'opencode（deepseek/deepseek-flash#high）')
  assert.equal(roleModelId(roles.planReviewer), 'agy:gemini-4-neon-xhigh')
  assert.equal(roleModelId(roles.implementer), 'opencode:deepseek/deepseek-flash#high')

  let opencodeChecked = false
  let agyChecked = false
  const problems = checkRoleEngines([roles.planEditor, roles.planReviewer], {
    checkOpencode: () => { opencodeChecked = true; return 'no opencode' },
    checkAgyImpl: () => { agyChecked = true; return null },
  })
  assert.deepEqual(problems, [])
  assert.equal(opencodeChecked, false, 'pure agy roles do not require opencode')
  assert.equal(agyChecked, true)
})

test('composeAgyRolePrompt includes read-only enforcement when requested', () => {
  const prompt = composeAgyRolePrompt({ roleLabel: 'code-reviewer', readOnly: true, prompt: 'Review M12.' })
  assert.match(prompt, /Read-Only Enforcement/u)
  assert.match(prompt, /Review M12\./u)
})
