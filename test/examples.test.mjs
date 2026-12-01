// examples/.opencode is the template a new repository starts from: it must work
// with the commands of this package as it is.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../src/config.mjs'
import { expandCommand, splitFrontmatter } from '../src/run-milestones.mjs'

const examples = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'examples')
const read = path => readFileSync(join(examples, '.opencode', path), 'utf8')

test('every example agent denies everything it does not allow', () => {
  for (const file of readdirSync(join(examples, '.opencode', 'agents'))) {
    const text = read(`agents/${file}`)
    if (splitFrontmatter(text).fields.mode === 'primary') {
      assert.match(splitFrontmatter(text).fields.model ?? '', /^[\w-]+\/[\w.-]+(#\w+)?$/u, file)
    }
    assert.match(text, /^permissions:\n {2}- \{ action: "\*", resource: "\*", effect: deny \}/mu, `${file}: the catch-all deny comes first`)
  }
})

test('implement-plan: the command expands for the runner and names the implementer', () => {
  const command = expandCommand(read('commands/implement-plan.md'), 'specs/01-foo')
  assert.equal(command.agent, 'implementer')
  assert.match(command.prompt, /specs\/01-foo\/plan\.md/u)
  assert.match(read('agents/implementer.md'), /STATUS/u)
  assert.match(read('agents/implementer.md'), /action: subagent, resource: reviewer, effect: allow/u)
})

test('both reviewers use the configured review model and stay read-only', () => {
  const { agents } = JSON.parse(read('opencode.jsonc'))
  for (const name of ['reviewer', 'plan-reviewer']) {
    const reviewer = read(`agents/${name}.md`)
    assert.equal(splitFrontmatter(reviewer).fields.model, undefined, name)
    assert.equal(agents[name].model, '{file:~/.config/opencode/review-model}', name)
    assert.doesNotMatch(reviewer, /action: (edit|subagent)[^\n]*effect: allow/u, name)
  }
})

test('the example settings are valid', () => {
  const config = loadConfig(examples)
  assert.equal(config.name, 'MYAPP')
  assert.deepEqual(Object.keys(config.requiredEnv), ['MYAPP_TEST_DATABASE_URL'])
})

test('the autopilot template: the command points at the AGENTS.md block, which keeps its stop conditions', () => {
  const command = read('commands/auto-milestones.md')
  assert.match(command, /里程碑自动推进/u)
  assert.match(command, /opencode-workflows-init --apply --update-agents/u)
  const block = readFileSync(join(examples, 'AGENTS.workflows.md'), 'utf8')
  assert.match(block, /refine-and-run --only/u)
  assert.match(block, /--skip-refine/u)
  assert.match(block, /必须停下来问用户/u)
  for (const stop of ['仓库外的团队', '设计文档里已经写明的决定', '线上服务器配置', '安全方面拿不准']) assert.ok(block.includes(stop), stop)
  // The stop list is narrow: keeping a decision or existing behaviour is settled by the session.
  assert.ok(block.includes('沿用它、保持不变不算'), 'keeping a recorded decision is not a reason to stop')
  assert.ok(block.includes('维持现有行为或收窄的不算'), 'keeping existing behaviour is not a security stop')
  assert.ok(block.includes('不停下来问用户'), 'ordinary trade-offs are settled without asking')
  assert.match(block, /单独列出/u, 'every trade-off decided for the user is reported')
})

test('the setup template: adapts the repository files without touching the block, secrets or commits', () => {
  const command = read('commands/setup-workflows.md')
  assert.match(command, /opencode-workflows-init --apply/u)
  for (const part of ['workflows.json', 'requiredEnv', 'protectedDocs', 'machineNotes', 'AGENTS.md']) assert.ok(command.includes(part), part)
  assert.match(command, /OUTSIDE the `opencode-workflows` markers/u)
  assert.match(command, /Never write a secret value/u)
  assert.match(command, /Do not commit/u)
  assert.match(command, /Do not change any `model` setting/u)
  assert.match(command, /catch-all `deny` first/u)
})
