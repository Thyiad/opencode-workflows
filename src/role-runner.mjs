// Role engines: opencode (default), agy, dsh, codex. The security gate
// has its own provider list (claude or agy).
//
// Each role is configured outside the repository (~/.opencode-workflows/config.env,
// environment variables, or CLI flags) as `<provider>` or `<provider>:<model>`:
//
//   PLAN_EDITOR       <provider>[:<model>]
//   PLAN_REVIEWER     <provider>[:<model>]
//   IMPLEMENTER       <provider>[:<model>]
//   CODE_REVIEWER     <provider>[:<model>]
//   SECURITY_GATE_PROVIDER  claude (default) | agy | <provider>:<model>
//   PLAN_ARBITER      optional (unset/off = disabled) | <provider>[:<model>]
//   CODE_ARBITER      optional (unset/off = disabled) | <provider>[:<model>]
//   AGY_MODEL         default model for any `agy` role that omits `:model`
//   AGY_EFFORT        optional `--effort` override for `agy` roles
//
// When running unattended, every stage runs an external round loop and
// dispatches each turn through `runRoleTurn()` using the engine and model
// declared in `~/.opencode-workflows/config.env` (never reading per-repo model
// overrides or ~/.config/opencode/*-model files).
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkAgy, runAgy, validateAgyEffort } from './agy.mjs'
import { formatDuration, killTree, MIN_OPENCODE_VERSION, opencodeVersionSupported, splitFrontmatter, windowsShellCommand } from './run-milestones.mjs'

export const ROLE_PROVIDERS = ['opencode', 'agy', 'dsh', 'codex']
export const SECURITY_GATE_PROVIDERS = ['claude', 'agy']

export const ROLE_ENV = {
  planEditor: 'OPENCODE_WORKFLOWS_PLAN_EDITOR',
  planReviewer: 'OPENCODE_WORKFLOWS_PLAN_REVIEWER',
  implementer: 'OPENCODE_WORKFLOWS_IMPLEMENTER',
  codeReviewer: 'OPENCODE_WORKFLOWS_CODE_REVIEWER',
  securityGate: 'OPENCODE_WORKFLOWS_SECURITY_GATE_PROVIDER',
  planArbiter: 'OPENCODE_WORKFLOWS_PLAN_ARBITER',
  codeArbiter: 'OPENCODE_WORKFLOWS_CODE_ARBITER',
  agyModel: 'OPENCODE_WORKFLOWS_AGY_MODEL',
  agyEffort: 'OPENCODE_WORKFLOWS_AGY_EFFORT',
}

export const ROLE_USER_KEYS = {
  planEditor: 'PLAN_EDITOR',
  planReviewer: 'PLAN_REVIEWER',
  implementer: 'IMPLEMENTER',
  codeReviewer: 'CODE_REVIEWER',
  securityGate: 'SECURITY_GATE_PROVIDER',
  planArbiter: 'PLAN_ARBITER',
  codeArbiter: 'CODE_ARBITER',
  agyModel: 'AGY_MODEL',
  agyEffort: 'AGY_EFFORT',
}

// Parse `<provider>` or `<provider>:<model>`. Splits only on the first `:` so
// OpenCode models that contain a colon (e.g. `openrouter/model:free`) stay intact.
export function parseRoleSpec(raw, { allowed = ROLE_PROVIDERS, defaultProvider = 'opencode', source = '默认值' } = {}) {
  if (raw == null || String(raw).trim() === '') {
    return { provider: defaultProvider, model: null, explicit: false, source }
  }
  const value = String(raw).trim()
  const colon = value.indexOf(':')
  const provider = (colon < 0 ? value : value.slice(0, colon)).trim().toLowerCase()
  if (!allowed.includes(provider)) {
    throw new Error(`${source} 只能是 ${allowed.join('、')}（可写成 <引擎>:<模型>，收到：${raw}）`)
  }
  const model = colon < 0 ? null : value.slice(colon + 1).trim()
  if (colon >= 0 && !model) {
    throw new Error(`${source} 冒号后面缺少模型名（收到：${raw}）`)
  }
  if ((provider === 'dsh' || provider === 'codex') && model?.includes('#')) {
    const [name, effort, extra] = model.split('#')
    const efforts = provider === 'dsh' ? ['off', 'low', 'high', 'max'] : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
    if (!name.trim() || extra !== undefined || !efforts.includes(effort)) {
      throw new Error(`${source} 应写成 ${provider}:<模型>#<推理强度>，强度可选 ${efforts.join('、')}（收到：${raw}）`)
    }
    return { provider, model: name.trim(), effort, explicit: true, source }
  }
  return { provider, model, explicit: true, source }
}

function pickValue(candidates) {
  return candidates.find(([value]) => typeof value === 'string' && value.trim() !== '') ?? [null, '默认值']
}

const OPENCODE_AGENT_BY_ROLE = {
  planEditor: 'plan-editor',
  planReviewer: 'plan-reviewer',
  implementer: 'implementer',
  codeReviewer: 'reviewer',
  planArbiter: 'plan-arbiter',
  codeArbiter: 'code-arbiter',
}

// Values that switch an optional role (the arbiters) off explicitly, so a CLI
// flag or environment variable can override a config.env that enables it.
const DISABLED_VALUES = new Set(['off', 'none', 'false', '0', 'no', 'disabled'])

// Parse optional `OPENCODE_CONFIG_CONTENT` (JSON injected by sandbox runners
// such as qwhub) as the lowest-priority fallback for opencode role models.
export function opencodeConfigModels(env = process.env) {
  const raw = env?.OPENCODE_CONFIG_CONTENT
  if (typeof raw !== 'string' || !raw.trim()) return {}
  let parsed
  try { parsed = JSON.parse(raw) } catch { return {} }
  const agents = parsed?.agents
  if (!agents || typeof agents !== 'object') return {}
  const models = {}
  for (const [roleKey, agentName] of Object.entries(OPENCODE_AGENT_BY_ROLE)) {
    const model = agents[agentName]?.model
    if (typeof model === 'string' && model.trim() && !model.trim().startsWith('{file:')) {
      models[roleKey] = `opencode:${model.trim()}`
    }
  }
  return models
}

// Resolve every role from flags > OPENCODE_WORKFLOWS_* > config.env > OPENCODE_CONFIG_CONTENT > default.
export function roleSettings({ flags = {}, env = process.env, user = {} } = {}) {
  const sandboxModels = opencodeConfigModels(env)
  const [agyModelRaw, agyModelSource] = pickValue([
    [flags.agyModel, '--agy-model'],
    [env[ROLE_ENV.agyModel], `环境变量 ${ROLE_ENV.agyModel}`],
    [user[ROLE_USER_KEYS.agyModel], `config.env 的 ${ROLE_USER_KEYS.agyModel}`],
  ])
  const agyModel = agyModelRaw ? agyModelRaw.trim() : null

  const [agyEffortRaw, agyEffortSource] = pickValue([
    [flags.agyEffort, '--agy-effort'],
    [env[ROLE_ENV.agyEffort], `环境变量 ${ROLE_ENV.agyEffort}`],
    [user[ROLE_USER_KEYS.agyEffort], `config.env 的 ${ROLE_USER_KEYS.agyEffort}`],
  ])
  const agyEffort = validateAgyEffort(agyEffortRaw, agyEffortSource)

  const resolve = (key, flagName, { allowed = ROLE_PROVIDERS, defaultProvider = 'opencode', sourceOverride = null } = {}) => {
    const [raw, source] = sourceOverride ?? pickValue([
      [flags[key], flagName],
      [env[ROLE_ENV[key]], `环境变量 ${ROLE_ENV[key]}`],
      [user[ROLE_USER_KEYS[key]], `config.env 的 ${ROLE_USER_KEYS[key]}`],
      [sandboxModels[key], '环境变量 OPENCODE_CONFIG_CONTENT'],
    ])
    const parsed = parseRoleSpec(raw, { allowed, defaultProvider, source })
    if (parsed.provider === 'agy') {
      return {
        ...parsed,
        model: parsed.model ?? agyModel,
        modelSource: parsed.model ? parsed.source : (agyModel ? agyModelSource : 'agy 默认模型'),
        effort: agyEffort,
      }
    }
    return { effort: null, ...parsed }
  }

  // Optional roles: null when nothing is configured or the value switches it off.
  const resolveOptional = (key, flagName) => {
    const [raw, source] = pickValue([
      [flags[key], flagName],
      [env[ROLE_ENV[key]], `环境变量 ${ROLE_ENV[key]}`],
      [user[ROLE_USER_KEYS[key]], `config.env 的 ${ROLE_USER_KEYS[key]}`],
      [sandboxModels[key], '环境变量 OPENCODE_CONFIG_CONTENT'],
    ])
    if (raw == null || DISABLED_VALUES.has(String(raw).trim().toLowerCase())) return null
    return resolve(key, flagName, { sourceOverride: [raw, source] })
  }

  return {
    agyModel,
    agyEffort,
    planEditor: resolve('planEditor', '--plan-editor'),
    planReviewer: resolve('planReviewer', '--plan-reviewer'),
    implementer: resolve('implementer', '--implementer'),
    codeReviewer: resolve('codeReviewer', '--code-reviewer'),
    securityGate: resolve('securityGate', '--security-gate-provider', { allowed: SECURITY_GATE_PROVIDERS, defaultProvider: 'claude' }),
    planArbiter: resolveOptional('planArbiter', '--plan-arbiter'),
    codeArbiter: resolveOptional('codeArbiter', '--code-arbiter'),
  }
}

// The arbiter agent instructions: the repository's own `.opencode/agents/<name>.md`
// when it has one, otherwise the copy bundled with this package, so a repository
// that was set up before the arbiters existed still gets the full instructions.
// `inline` tells runRoleTurn to put the instructions into the prompt (the
// OpenCode agent of that name does not exist in the repository).
export const BUNDLED_AGENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', '.opencode', 'agents')

export function arbiterAgent(cwd, name, { bundledDir = BUNDLED_AGENTS_DIR } = {}) {
  const own = join(cwd, '.opencode', 'agents', `${name}.md`)
  if (existsSync(own)) return { agentName: name, agentFile: own, inline: false }
  return { agentName: null, agentFile: join(bundledDir, `${name}.md`), inline: true }
}

export function roleModelId(role) {
  const suffix = role.provider !== 'agy' && role.effort ? `#${role.effort}` : ''
  return `${role.provider}:${role.model ?? 'default'}${suffix}`
}

export function formatRole(role) {
  if (role.provider === 'opencode') return `opencode（${role.model ?? '未配置模型'}）`
  const model = role.model ? `${role.model}${role.effort ? ` (${role.effort})` : ''}` : '默认模型'
  return `${role.provider}（${model}）`
}

// OpenCode needs an explicit model. The other CLIs can use their defaults.
export function requireRoleModels(entries) {
  const problems = []
  for (const [key, role] of entries) {
    if (role.provider === 'opencode' && !role.model) {
      problems.push(`缺少 ${key} 的模型配置：请在 ~/.opencode-workflows/config.env 里写成 ${key}=opencode:<provider/model>（例如 opencode:deepseek/deepseek-flash#high），或改用 agy、dsh、codex`)
    }
  }
  return problems
}

// Check only the CLI engines that the selected roles actually use.
export function checkOpenCodeBin({ env = process.env, platform = process.platform, spawner = spawnSync } = {}) {
  const opencode = env.OPENCODE_BIN || 'opencode'
  const command = platform === 'win32' ? windowsShellCommand(opencode, ['--version']) : opencode
  const result = spawner(command, platform === 'win32' ? [] : ['--version'], {
    encoding: 'utf8', shell: platform === 'win32', windowsHide: true, timeout: 30_000,
  })
  if (result.status !== 0) return `找不到 opencode 命令行（${opencode}）。请先安装 opencode CLI，或用 OPENCODE_BIN 指定路径。`
  if (!opencodeVersionSupported(result.stdout)) return `opencode 版本过低（${result.stdout.trim()}），需要 ${MIN_OPENCODE_VERSION.join('.')} 或更高。请运行 opencode upgrade。`
  return null
}

function harnessBin(provider, env) {
  if (provider === 'codex') return env.CODEX_BIN || 'codex'
  if (env.DSH_BIN) return env.DSH_BIN
  // With a quoted bare "dsh", cmd.exe can expand the launcher's %~dp0
  // against the target repository instead of the DeepSeek installation.
  if (process.platform === 'win32') {
    for (const entry of (env.PATH ?? env.Path ?? '').split(delimiter)) {
      const dir = entry.trim().replace(/^"(.*)"$/u, '$1')
      if (!isAbsolute(dir)) continue
      for (const file of ['dsh.exe', 'dsh.cmd']) {
        const bin = join(dir, file)
        if (existsSync(bin)) return bin
      }
    }
  }
  const bundled = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
  if (process.platform === 'darwin' && existsSync(bundled) &&
      !env.PATH?.split(delimiter).some(dir => existsSync(join(dir, 'dsh')))) return bundled
  return 'dsh'
}

// Only change the child environment. In particular, the runner must still
// execute the plan's final acceptance commands with normal test isolation.
export function harnessEnv(provider, env, platform = process.platform) {
  if (platform !== 'win32') return env
  if (provider === 'codex') {
    // A standalone CLI cannot use the parent desktop app's provisioning service.
    return Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'CODEX_WINDOWS_REGISTERED_CORE'))
  }
  if (provider !== 'dsh') return env
  // The Windows dsh sandbox blocks the named pipes used by node --test
  // to start a worker per file. The experimental spelling works on Node 24.
  const key = Object.keys(env).find(name => name.toUpperCase() === 'NODE_OPTIONS') ?? 'NODE_OPTIONS'
  const options = env[key] ?? ''
  if (/(?:^|[\s"])--(?:experimental[-_])?test[-_]isolation(?:[=\s"]|$)/u.test(options)) return env
  return { ...env, [key]: `${options} --experimental-test-isolation=none`.trim() }
}

function checkHarness(provider, env) {
  const bin = harnessBin(provider, env)
  const windows = process.platform === 'win32'
  const args = ['--version']
  const result = spawnSync(windows ? windowsShellCommand(bin, args) : bin, windows ? [] : args, {
    env: harnessEnv(provider, env), shell: windows, windowsHide: true, timeout: 30_000,
  })
  if (result.status !== 0) return `无法运行 ${bin} --version，请安装 ${provider === 'dsh' ? 'DeepSeek Harness' : 'Codex CLI'}，或用 ${provider.toUpperCase()}_BIN 指定路径。`
  return null
}

export function checkRoleEngines(roles, { checkOpencode = checkOpenCodeBin, checkAgyImpl = checkAgy, env = process.env } = {}) {
  const problems = []
  for (const provider of new Set(roles.map(role => role.provider))) {
    const problem = provider === 'opencode' ? checkOpencode()
      : provider === 'agy' ? checkAgyImpl() : checkHarness(provider, env)
    if (problem) problems.push(problem)
  }
  return problems
}

// Read `.opencode/agents/<name>.md` without YAML frontmatter so non-OpenCode
// engines (such as `agy`) follow the repository's exact role instructions.
export function readAgentInstructions(agentFile) {
  if (!agentFile || !existsSync(agentFile)) return ''
  const { body } = splitFrontmatter(readFileSync(agentFile, 'utf8'))
  return body.trim()
}

export function composeRolePrompt({ agentFile = null, roleLabel = null, readOnly = false, prompt }) {
  const sections = []
  const instructions = readAgentInstructions(agentFile)
  if (instructions) {
    sections.push(`# Role Instructions${roleLabel ? ` (${roleLabel})` : ''}\n\n${instructions}`)
  }
  if (readOnly) {
    sections.push([
      '# Read-Only Enforcement',
      '',
      'You are running as a strictly read-only independent reviewer.',
      'Do NOT create, modify, rename, or delete any file in the repository, and do NOT run any mutating git or package command.',
      'Only inspect files, git status/diff/log, and read-only verification commands allowed by your role instructions.',
    ].join('\n'))
  }
  sections.push(String(prompt ?? '').trim())
  return sections.join('\n\n---\n\n')
}

export { composeRolePrompt as composeAgyRolePrompt }

// All three CLIs take the prompt on stdin and write the final answer to
// stdout. Diagnostics go to the log, never into a review verdict.
function runCliTurn({ provider, bin, args, prompt, cwd, logFile, timeoutMs, env, platform = process.platform, onChild }) {
  mkdirSync(dirname(logFile), { recursive: true })
  writeFileSync(logFile, `# ${provider} ${args.join(' ')}\n\n## Prompt\n\n${prompt}\n\n## output\n\n`)
  process.stdout.write(`${provider === 'opencode' ? 'OpenCode' : provider} 日志：${logFile}（最长 ${formatDuration(timeoutMs)}）\n`)
  const command = platform === 'win32' ? windowsShellCommand(bin, args) : bin
  const spawnArgs = platform === 'win32' ? [] : args
  return new Promise(resolvePromise => {
    let stdout = ''
    let timedOut = false
    let settled = false
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolvePromise({ logFile, timedOut, ...result }) } }
    const child = spawn(command, spawnArgs, {
      cwd, shell: platform === 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: platform !== 'win32', env,
    })
    onChild(child)
    const timer = setTimeout(() => { timedOut = true; void killTree(child.pid) }, timeoutMs)
    child.stdin.on('error', () => { /* exited early */ })
    child.stdin.end(prompt)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk; process.stdout.write(chunk); appendFileSync(logFile, chunk) })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { process.stderr.write(chunk); appendFileSync(logFile, chunk) })
    child.on('close', code => {
      if (timedOut) return finish({ code: code ?? 1, output: stdout, error: `${provider} 超过 ${formatDuration(timeoutMs)} 没有结束，已终止` })
      finish({ code: code ?? 1, output: stdout, error: code === 0 ? null : `${provider} 以退出码 ${code} 结束` })
    })
    child.on('error', error => finish({ code: 1, output: stdout, error: `无法启动 ${provider}（${bin}）：${error.message}` }))
  })
}

export function runOpenCodeTurn({ agentName, model, title, env = process.env, onChild = () => {}, ...turn }) {
  const args = [
    'run', '--standalone',
    ...(agentName ? ['--agent', agentName] : []),
    ...(model ? ['--model', model] : []),
    ...(title ? ['--title', title] : []),
  ]
  return runCliTurn({ ...turn, provider: 'opencode', bin: env.OPENCODE_BIN || 'opencode', args, env, onChild })
}

async function runHarnessTurn({ role, readOnly, env: parentEnv, ...turn }) {
  const { provider, model, effort } = role
  const bin = harnessBin(provider, parentEnv)
  const env = harnessEnv(provider, parentEnv)
  const sandbox = readOnly ? 'read-only' : 'workspace-write'
  if (provider === 'codex') {
    const args = [
      'exec', '--sandbox', sandbox, '-c', 'approval_policy=never',
      ...(model ? ['--model', model] : []),
      ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
      '-',
    ]
    return runCliTurn({ ...turn, provider, bin, args, env })
  }

  if (process.platform === 'win32') {
    turn.prompt = [
      'Windows DeepSeek sandbox: for focused Node tests, run one test file per `node --test` invocation. Files can share process state here.',
      'If a test itself needs a blocked child process (spawn EPERM), report the exact command and the unverified checks. Keep the tests and final acceptance commands intact.',
      '',
      turn.prompt,
    ].join('\n')
  }

  // Headless disables the desktop credential store by default. Let dsh read
  // its own saved API key without putting secrets in the patch or the log.
  const patch = [{ id: 'credentials', disabled: false }]
  if (model) {
    patch.push({ id: 'agent-default-model', config: {
      provider: 'deepseek-official', model, ...(effort ? { reasoningEffort: effort } : {}),
    } })
  }
  const dir = mkdtempSync(join(tmpdir(), 'workflows-dsh-'))
  try {
    const file = join(dir, 'role.yml')
    writeFileSync(file, JSON.stringify(patch))
    const args = ['headless', '--patch', file, '--permission-mode', sandbox, '--approval-policy', 'never', '-']
    return await runCliTurn({ ...turn, provider, bin, args, env })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Unified single-turn runner for external loops in refine-plan and run-milestones.
// Resolves { code, timedOut, output, error, sessionId?, logFile }.
export async function runRoleTurn({
  role, agentName = null, agentFile = null, roleLabel = null, inline = false,
  readOnly = false, prompt, cwd, logFile, timeoutMs, title = null, addDirs = [], onChild = () => {}, env = process.env,
}) {
  const fullPrompt = role.provider === 'opencode' && !inline ? prompt : composeRolePrompt({ agentFile, roleLabel, readOnly, prompt })
  if (role.provider === 'codex' || role.provider === 'dsh') {
    return runHarnessTurn({ role, readOnly, prompt: fullPrompt, cwd, logFile, timeoutMs, onChild, env })
  }
  if (role.provider === 'agy') {
    const result = await runAgy({
      prompt: fullPrompt,
      model: role.model,
      effort: role.effort,
      addDirs,
      timeoutMs,
      cwd,
      logFile,
      onChild,
      label: roleLabel ? `Antigravity（${roleLabel}）` : 'Antigravity（agy）',
    })
    return {
      code: result.code ?? (result.error ? 1 : 0),
      timedOut: Boolean(result.timedOut),
      output: result.response ?? '',
      error: result.error ?? null,
      sessionId: result.sessionId ?? null,
      logFile: result.logFile ?? logFile,
    }
  }
  // `inline`: the repository has no OpenCode agent of this name, so the default
  // agent runs with the role instructions in its prompt.
  return runOpenCodeTurn({
    agentName: inline ? null : agentName, model: role.model,
    prompt: fullPrompt, env,
    cwd, logFile, timeoutMs, title, onChild,
  })
}
