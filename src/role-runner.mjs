// Per-role engine & model routing across opencode and agy (and claude/agy for
// run-gated-stages' security gate).
//
// Each role is configured outside the repository (~/.opencode-workflows/config.env,
// environment variables, or CLI flags) as `<provider>` or `<provider>:<model>`:
//
//   PLAN_EDITOR       opencode (default) | agy | <provider>:<model>
//   PLAN_REVIEWER     opencode (default) | agy | <provider>:<model>
//   IMPLEMENTER       opencode (default) | agy | <provider>:<model>
//   CODE_REVIEWER     opencode (default) | agy | <provider>:<model>
//   SECURITY_GATE_PROVIDER  claude (default) | agy | <provider>:<model>
//   PLAN_ARBITER      optional (unset/off = disabled) | agy | <provider>:<model>
//   CODE_ARBITER      optional (unset/off = disabled) | agy | <provider>:<model>
//   AGY_MODEL         default model for any `agy` role that omits `:model`
//   AGY_EFFORT        optional `--effort` override for `agy` roles
//
// When running unattended, every stage runs an external round loop and
// dispatches each turn through `runRoleTurn()` using the engine and model
// declared in `~/.opencode-workflows/config.env` (never reading per-repo model
// overrides or ~/.config/opencode/*-model files).
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkAgy, runAgy, validateAgyEffort } from './agy.mjs'
import { formatDuration, killTree, MIN_OPENCODE_VERSION, opencodeVersionSupported, splitFrontmatter, windowsShellCommand } from './run-milestones.mjs'

export const ROLE_PROVIDERS = ['opencode', 'agy']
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
    return { ...parsed, effort: null }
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
  return `${role.provider}:${role.model ?? 'default'}`
}

export function formatRole(role) {
  if (role.provider === 'agy') {
    const model = role.model ? `${role.model}${role.effort ? ` (${role.effort})` : ''}` : '默认模型'
    return `agy（${model}）`
  }
  return `opencode（${role.model ?? '未配置模型'}）`
}

// Validate that every role about to run has a concrete model (for `opencode`,
// an explicit `opencode:<provider/model>` is required so all model config lives
// in `~/.opencode-workflows/config.env`; `agy` may omit `:model` to use AGY_MODEL
// or the CLI's default).
export function requireRoleModels(entries) {
  const problems = []
  for (const [key, role] of entries) {
    if (role.provider === 'opencode' && !role.model) {
      problems.push(`缺少 ${key} 的模型配置：请在 ~/.opencode-workflows/config.env 里写成 ${key}=opencode:<provider/model>（例如 opencode:deepseek/deepseek-flash#high），或改用 agy:<模型>`)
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

export function checkRoleEngines(roles, { checkOpencode = checkOpenCodeBin, checkAgyImpl = checkAgy } = {}) {
  const providers = new Set(roles.map(role => role.provider))
  const problems = []
  if (providers.has('opencode')) {
    const problem = checkOpencode()
    if (problem) problems.push(problem)
  }
  if (providers.has('agy')) {
    const problem = checkAgyImpl()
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

export function composeAgyRolePrompt({ agentFile = null, roleLabel = null, readOnly = false, prompt }) {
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

// Run one OpenCode CLI turn and capture its stdout text (so the driver can save
// review output or inspect it) while streaming progress to the console and log.
export function runOpenCodeTurn({
  agentName, model, prompt, cwd, logFile, timeoutMs, title,
  env = process.env, platform = process.platform, onChild = () => {},
}) {
  const opencode = env.OPENCODE_BIN || 'opencode'
  const args = [
    'run', '--standalone',
    ...(agentName ? ['--agent', agentName] : []),
    ...(model ? ['--model', model] : []),
    ...(title ? ['--title', title] : []),
  ]
  mkdirSync(dirname(logFile), { recursive: true })
  writeFileSync(logFile, `# opencode ${args.join(' ')}\n\n## Prompt\n\n${prompt}\n\n## output\n\n`)
  process.stdout.write(`OpenCode 日志：${logFile}（最长 ${formatDuration(timeoutMs)}）\n`)
  const command = platform === 'win32' ? windowsShellCommand(opencode, args) : opencode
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
      if (timedOut) return finish({ code: code ?? 1, output: stdout, error: `opencode 超过 ${formatDuration(timeoutMs)} 没有结束，已终止` })
      finish({ code: code ?? 1, output: stdout, error: code === 0 ? null : `opencode 以退出码 ${code} 结束` })
    })
    child.on('error', error => finish({ code: 1, output: stdout, error: `无法启动 opencode（${opencode}）：${error.message}` }))
  })
}

// Unified single-turn runner for external loops in refine-plan and run-milestones.
// Resolves { code, timedOut, output, error, sessionId?, logFile }.
export async function runRoleTurn({
  role, agentName = null, agentFile = null, roleLabel = null, inline = false,
  readOnly = false, prompt, cwd, logFile, timeoutMs, title = null, addDirs = [], onChild = () => {},
}) {
  if (role.provider === 'agy') {
    const fullPrompt = composeAgyRolePrompt({ agentFile, roleLabel, readOnly, prompt })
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
    prompt: inline ? composeAgyRolePrompt({ agentFile, roleLabel, readOnly, prompt }) : prompt,
    cwd, logFile, timeoutMs, title, onChild,
  })
}
