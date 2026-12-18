import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  checkRoleEngines, composeRolePrompt, formatRole, harnessEnv, opencodeConfigModels,
  parseRoleSpec, requireRoleModels, roleModelId, roleSettings, runRoleTurn,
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
  assert.throws(() => parseRoleSpec('unknown', { source: 'PLAN_EDITOR' }), /只能是 opencode、agy、dsh、codex/u)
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

test('opencodeConfigModels falls back to OPENCODE_CONFIG_CONTENT for sandbox runs without overriding config.env', () => {
  const sandboxEnv = {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      agents: {
        'plan-editor': { model: 'gogogo/claude-sonnet-5-5' },
        'plan-reviewer': { model: 'openai/gpt-6.2-sol#high' },
        implementer: { model: 'aliyun-bailian/deepseek-v4.1-flash-1017#high' },
        reviewer: { model: 'openai/gpt-6.2-sol#high' },
      },
    }),
  }
  assert.deepEqual(opencodeConfigModels(sandboxEnv), {
    planEditor: 'opencode:gogogo/claude-sonnet-5-5',
    planReviewer: 'opencode:openai/gpt-6.2-sol#high',
    implementer: 'opencode:aliyun-bailian/deepseek-v4.1-flash-1017#high',
    codeReviewer: 'opencode:openai/gpt-6.2-sol#high',
  })

  // Sandbox (no config.env): all 4 roles resolve cleanly to opencode models
  const sandboxRoles = roleSettings({ env: sandboxEnv, user: {} })
  assert.equal(sandboxRoles.planEditor.provider, 'opencode')
  assert.equal(sandboxRoles.planEditor.model, 'gogogo/claude-sonnet-5-5')
  assert.equal(sandboxRoles.implementer.model, 'aliyun-bailian/deepseek-v4.1-flash-1017#high')
  assert.deepEqual(requireRoleModels([
    ['PLAN_EDITOR', sandboxRoles.planEditor],
    ['PLAN_REVIEWER', sandboxRoles.planReviewer],
    ['IMPLEMENTER', sandboxRoles.implementer],
    ['CODE_REVIEWER', sandboxRoles.codeReviewer],
  ]), [])

  // Local machine (config.env present): config.env takes precedence over OPENCODE_CONFIG_CONTENT
  const localRoles = roleSettings({ env: sandboxEnv, user: { PLAN_EDITOR: 'agy:gemini-4-neon-high' } })
  assert.equal(localRoles.planEditor.provider, 'agy')
  assert.equal(localRoles.planEditor.model, 'gemini-4-neon-high')
  assert.equal(localRoles.codeReviewer.provider, 'opencode')
  assert.equal(localRoles.codeReviewer.model, 'openai/gpt-6.2-sol#high')

  // Invalid JSON or legacy `{file:...}` values are safely ignored
  assert.deepEqual(opencodeConfigModels({ OPENCODE_CONFIG_CONTENT: '{bad json' }), {})
  assert.deepEqual(opencodeConfigModels({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ agents: { reviewer: { model: '{file:~/.config/opencode/review-model}' } } }) }), {})
})

test('composeRolePrompt includes read-only enforcement when requested', () => {
  const prompt = composeRolePrompt({ roleLabel: 'code-reviewer', readOnly: true, prompt: 'Review M12.' })
  assert.match(prompt, /Read-Only Enforcement/u)
  assert.match(prompt, /Review M12\./u)
})

test('native role specs separate effort, preserve report IDs and leave the security gate unchanged', () => {
  const roles = roleSettings({
    flags: { planArbiter: 'codex:gpt-6.3-astra#xhigh' },
    env: { OPENCODE_WORKFLOWS_PLAN_EDITOR: 'dsh:deepseek-flash#high' },
    user: { CODE_ARBITER: 'dsh:deepseek-v4-pro', CODE_REVIEWER: 'codex', AGY_EFFORT: 'low' },
  })
  assert.equal(roles.planEditor.model, 'deepseek-flash')
  assert.equal(roles.planEditor.effort, 'high')
  assert.equal(roleModelId(roles.planEditor), 'dsh:deepseek-flash#high')
  assert.equal(roleModelId(roles.planArbiter), 'codex:gpt-6.3-astra#xhigh')
  assert.equal(formatRole(roles.planArbiter), 'codex（gpt-6.3-astra (xhigh)）')
  assert.equal(roles.codeArbiter.effort, null)
  assert.equal(formatRole(roles.codeReviewer), 'codex（默认模型）')
  for (const bad of ['dsh:deepseek-flash#xhigh', 'codex:#high', 'codex:gpt#', 'dsh:flash#low#high']) {
    assert.throws(() => roleSettings({ env: {}, user: { PLAN_EDITOR: bad } }), /PLAN_EDITOR.*推理强度/u)
  }
  assert.throws(() => roleSettings({ env: {}, user: { SECURITY_GATE_PROVIDER: 'codex' } }), /只能是 claude、agy/u)
})

test('Windows harnesses isolate only their own settings and honor explicit test isolation', () => {
  const env = Object.freeze({ Codex_Windows_Registered_Core: '1', CODEX_HOME: 'home', CODEX_BIN: 'custom', Node_Options: '--no-warnings' })
  assert.deepEqual(harnessEnv('codex', env, 'win32'), { CODEX_HOME: 'home', CODEX_BIN: 'custom', Node_Options: '--no-warnings' })
  assert.deepEqual(harnessEnv('dsh', env, 'win32'), { ...env, Node_Options: '--no-warnings --experimental-test-isolation=none' })
  for (const options of ['--test-isolation=process', '--experimental-test-isolation process', '--no-warnings "--test-isolation=none"']) {
    assert.deepEqual(harnessEnv('dsh', { NODE_OPTIONS: options }, 'win32'), { NODE_OPTIONS: options })
  }
  for (const provider of ['dsh', 'codex']) assert.deepEqual(harnessEnv(provider, env, 'linux'), env)
  assert.deepEqual(harnessEnv('opencode', env, 'win32'), env)
})

test('Windows dsh default runs node --test without spawning workers and preserves assertion failures', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const file = join(cwd, 'example.test.mjs')
  const env = harnessEnv('dsh', { ...process.env, NODE_OPTIONS: '' }, 'win32')
  const run = () => spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--test', file], {
    cwd, env, encoding: 'utf8', windowsHide: true, timeout: 10_000,
  })
  writeFileSync(file, "import test from 'node:test'\ntest('in process', () => console.log('CHECK_RAN'))\n")
  const passed = run()
  assert.equal(passed.status, 0, passed.stderr || passed.stdout)
  assert.match(passed.stdout, /CHECK_RAN/u)
  writeFileSync(file, "import test from 'node:test'\ntest('fails', () => { throw new Error('CHECK_FAILED') })\n")
  const failed = run()
  assert.equal(failed.status, 1)
  assert.match(failed.stdout, /CHECK_FAILED/u)
})

test('Windows dsh preflight resolves a PATH launcher relative to its install directory', { skip: process.platform !== 'win32' }, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh path-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const bin = join(cwd, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'dsh.cmd'), '@if not exist "%~dp0installed" exit /b 1\r\n@exit /b 0\r\n')
  writeFileSync(join(bin, 'installed'), '')
  const env = { ...process.env, DSH_BIN: '', Path: bin }
  delete env.PATH
  assert.deepEqual(checkRoleEngines([{ provider: 'dsh' }], { env }), [])
})

test('dsh and codex run the role prompt on stdin, isolate diagnostics and enforce the requested sandbox', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'role harness-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const script = join(cwd, 'cli.cjs')
  writeFileSync(script, `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === '--version') process.exit(0)
const patch = args.includes('--patch') ? JSON.parse(fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8')) : null
const prompt = fs.readFileSync(0, 'utf8')
const { CODEX_WINDOWS_REGISTERED_CORE: core, NODE_OPTIONS: options } = process.env
fs.writeFileSync('call.json', JSON.stringify({ args, patch, prompt, core, options }))
console.error('diagnostic')
console.log('APPROVED')
process.exitCode = Number(process.env.FAKE_EXIT || 0)
`, { mode: 0o755 })
  const bin = process.platform === 'win32' ? join(cwd, 'cli.cmd') : script
  if (process.platform === 'win32') writeFileSync(bin, `@"${process.execPath}" "${script}" %*\r\n`)
  const env = { ...process.env, DSH_BIN: bin, CODEX_BIN: bin, OPENCODE_BIN: join(cwd, 'absent'),
    CODEX_WINDOWS_REGISTERED_CORE: '1', NODE_OPTIONS: '--no-warnings' }
  const agentFile = join(cwd, 'agent.md')
  writeFileSync(agentFile, '---\nmode: primary\n---\nFollow the plan.\n')
  const roles = roleSettings({ env: {}, user: { IMPLEMENTER: 'dsh:deepseek-flash#high', CODE_REVIEWER: 'codex:gpt-6.3-astra#high' } })
  assert.deepEqual(checkRoleEngines([roles.implementer, roles.codeReviewer], { env }), [])
  assert.match(checkRoleEngines([roles.implementer], { env: { ...env, DSH_BIN: env.OPENCODE_BIN } })[0], /DSH_BIN/u)
  for (const role of [roles.implementer, roles.codeReviewer]) {
    for (const readOnly of [true, false]) {
      const logFile = join(cwd, 'turn.log')
      const sandbox = readOnly ? 'read-only' : 'workspace-write'
      const result = await runRoleTurn({
        role, agentFile, readOnly, cwd, logFile, timeoutMs: 5000, env, addDirs: [cwd], prompt: 'Use 100%\n"quoted" 中文',
      })
      assert.equal(result.error, null)
      assert.equal(result.output.trim(), 'APPROVED')
      assert.match(readFileSync(logFile, 'utf8'), /diagnostic/u)
      const { args, patch, prompt, core, options } = JSON.parse(readFileSync(join(cwd, 'call.json'), 'utf8'))
      const windows = process.platform === 'win32'
      assert.equal(core, windows && role.provider === 'codex' ? undefined : '1')
      assert.equal(options, windows && role.provider === 'dsh' ? '--no-warnings --experimental-test-isolation=none' : '--no-warnings')
      assert.equal(prompt.includes('spawn EPERM'), windows && role.provider === 'dsh')
      assert.match(prompt, /Follow the plan\./u)
      assert.doesNotMatch(prompt, /mode: primary/u)
      assert.ok(prompt.endsWith('Use 100%\n"quoted" 中文'))
      assert.equal(prompt.includes('Read-Only Enforcement'), readOnly)
      if (role.provider === 'dsh') {
        assert.deepEqual(args, ['headless', '--patch', args[2], '--permission-mode', sandbox, '--approval-policy', 'never', '-'])
        assert.equal(existsSync(args[2]), false)
        assert.deepEqual(patch, [
          { id: 'credentials', disabled: false },
          { id: 'agent-default-model', config: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' } },
        ])
      } else {
        assert.deepEqual(args, ['exec', '--sandbox', sandbox, '-c', 'approval_policy=never', '--model', 'gpt-6.3-astra', '-c', 'model_reasoning_effort=high', '-'])
      }
    }
  }
  const failed = await runRoleTurn({
    role: roles.implementer, env: { ...env, FAKE_EXIT: '7' }, cwd, logFile: join(cwd, 'error.log'), timeoutMs: 5000, prompt: 'Fail',
  })
  assert.match(failed.error, /dsh 以退出码 7/u)
  assert.equal(existsSync(JSON.parse(readFileSync(join(cwd, 'call.json'), 'utf8')).args[2]), false)
})
