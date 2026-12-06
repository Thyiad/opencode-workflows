// The OpenCode fallback session of the unattended commands. When a run fails or
// needs the user, refine-plan.mjs and run-milestones-auto.mjs hand it to one
// session on the user's shared OpenCode service, with the whole failure as
// context. The session investigates, fixes what it safely can and writes a
// structured decision; later rounds of the same task continue that session.
// When the user is still needed, the session stops working on its own, writes
// down what has to be decided, and the user takes it over from the paired phone
// or desktop. The session belongs to the service, so it stays reachable after
// the command has exited.
//
// Only the fallback runs on the shared service: the implementer, reviewers and
// plan editor keep running in `opencode run --standalone` (run-milestones.mjs),
// whose process tree the watchdog and the timeouts can stop. Killing a local
// client does not stop a session on the shared service or the commands it
// started there, so a round is stopped through the API (interrupt) and only
// counts as stopped once the service no longer runs it nor any of its commands.
//
// Which service: --opencode-server <url> (or OPENCODE_WORKFLOWS_SERVER), with
// the password in OPENCODE_PASSWORD / OPENCODE_SERVER_PASSWORD as the opencode
// CLI takes it; otherwise the background service registered in
// $XDG_STATE_HOME/opencode/service.json (default ~/.local/state/…), which the
// OpenCode desktop app runs and the opencode CLI and the paired apps connect
// to. A service is never started here: without a reachable one the fallback
// is skipped and the run reports it.
//
// Which model: --fallback-model, then OPENCODE_WORKFLOWS_FALLBACK_MODEL, then
// FALLBACK_MODEL in the user configuration ~/.opencode-workflows/config.env,
// then DEFAULT_FALLBACK_MODEL; never the repository's settings. The roles of
// the main flow keep the models of their agent files. Whether this session or
// a headless Claude Code or Kimi Code round takes over is fallback-provider.mjs's.
//
// The answer: OpenCode has no JSON-schema output for a session turn (`opencode
// run --format json` prints events), so the session writes its decision as one
// JSON object to a file named in its prompt: one file per run, task and round,
// carrying a nonce of that round. A missing or malformed file, a failed or
// interrupted turn and a timeout are all failures, never a decision.
//
// Permissions: the session runs with the agent's own rules plus session rules.
// While unattended it may not ask questions, run git commands that change
// history or the index, run the workflow commands (no recursion) or edit the
// protected documents; any permission request that still comes up is rejected,
// since nobody would answer it. For the handover summary every tool is denied.
// Once handed over, those denials become `ask`, so the user decides.
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { MODEL_REF } from './config.mjs'
import { formatDuration } from './run-milestones.mjs'

export const DEFAULT_FALLBACK_MODEL = 'gogogo/claude-opus-5-5'
export const MODEL_ENV = 'OPENCODE_WORKFLOWS_FALLBACK_MODEL'
export const SERVER_ENV = 'OPENCODE_WORKFLOWS_SERVER'
export const PROVIDER_ENV = 'OPENCODE_WORKFLOWS_FALLBACK_PROVIDER'
// The kimi branch's old name of the same variable.
export const LEGACY_PROVIDER_ENV = 'OPENCODE_WORKFLOWS_FIXER'
// Who takes over a failure: this OpenCode service's session, or a headless
// Claude Code, Kimi Code or Antigravity CLI round (fallback-provider.mjs).
export const FALLBACK_PROVIDERS = ['opencode', 'claude', 'kimi', 'agy']
export const DEFAULT_FALLBACK_PROVIDER = 'opencode'
// The variables the opencode CLI reads for the password of an explicit --server.
export const PASSWORD_ENVS = ['OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD']
// Every API route used here exists in 2.1.4 and 2.2.7 (checked against both
// servers' /openapi.json).
export const MIN_SERVER_VERSION = [2, 1, 4]
export const DEFAULT_TIMEOUT_MINUTES = 60

// ---- settings --------------------------------------------------------------

export function parseModel(text) {
  const value = String(text ?? '').trim()
  if (!MODEL_REF.test(value)) throw new Error(`兜底模型要写成 provider/model（可带 #variant），例如 ${DEFAULT_FALLBACK_MODEL}：${value || '（空）'}`)
  const [, providerID, id, variant] = /^([^/]+)\/([^#]+)(?:#(.+))?$/u.exec(value)
  return { providerID, id, ...(variant ? { variant } : {}) }
}

export const modelLabel = model => `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ''}`

export function providerId(value, source = '兜底') {
  const id = String(value ?? '').trim().toLowerCase()
  if (!FALLBACK_PROVIDERS.includes(id)) throw new Error(`${source}只能是 ${FALLBACK_PROVIDERS.join('、')}（收到：${value}）`)
  return id
}

function parseFallbackProvider(value, source) {
  const raw = String(value ?? '').trim()
  const colon = raw.indexOf(':')
  if (colon < 0) return { provider: providerId(raw, source), inlineModel: null }
  const provider = providerId(raw.slice(0, colon), source)
  const inlineModel = raw.slice(colon + 1).trim()
  if (!inlineModel) throw new Error(`${source} 冒号后面缺少模型名（收到：${value}）`)
  return { provider, inlineModel }
}

// Who falls back, and for OpenCode the model, the service and the agent, each
// with where it came from. `flags` are the command line's { provider, model,
// server }; `user` is the user configuration (readUserConfig(), config.env).
// Nothing comes from the repository: which agent takes over is the user's
// machine and account, not the project's.
export function fallbackSettings({ flags = {}, env = process.env, user = {} } = {}) {
  const pick = candidates => candidates.find(([value]) => typeof value === 'string' && value.trim() !== '') ?? [null, null]
  const [providerText, providerSource] = pick([
    [flags.provider, '--fallback-provider'],
    [env[PROVIDER_ENV], `环境变量 ${PROVIDER_ENV}`],
    [env[LEGACY_PROVIDER_ENV], `环境变量 ${LEGACY_PROVIDER_ENV}`],
    [user.FALLBACK_PROVIDER, 'config.env 的 FALLBACK_PROVIDER'],
    [DEFAULT_FALLBACK_PROVIDER, '默认值'],
  ])
  const { provider, inlineModel } = parseFallbackProvider(providerText, `${providerSource}：兜底`)
  const [modelText, modelSource] = pick([
    [flags.model, '--fallback-model'],
    [inlineModel, providerSource],
    [env[MODEL_ENV], `环境变量 ${MODEL_ENV}`],
    [user.FALLBACK_MODEL, 'config.env 的 FALLBACK_MODEL'],
    ...(provider === 'agy' ? [
      [env.OPENCODE_WORKFLOWS_AGY_MODEL, '环境变量 OPENCODE_WORKFLOWS_AGY_MODEL'],
      [user.AGY_MODEL, 'config.env 的 AGY_MODEL'],
    ] : []),
    [DEFAULT_FALLBACK_MODEL, '默认值'],
  ])
  const [agyEffortRaw] = pick([
    [flags.agyEffort, '--agy-effort'],
    [env.OPENCODE_WORKFLOWS_AGY_EFFORT, '环境变量 OPENCODE_WORKFLOWS_AGY_EFFORT'],
    [user.AGY_EFFORT, 'config.env 的 AGY_EFFORT'],
  ])
  const [url, serverSource] = pick([
    [flags.server, '--opencode-server'], [env[SERVER_ENV], `环境变量 ${SERVER_ENV}`], [user.OPENCODE_SERVER, 'config.env 的 OPENCODE_SERVER'],
  ])
  const agyModel = provider === 'agy' && modelSource !== '默认值' ? modelText.trim() : null
  const model = provider === 'opencode' ? parseModel(modelText) : (MODEL_REF.test(String(modelText ?? '').trim()) ? parseModel(modelText) : null)
  return {
    provider, providerSource,
    model, modelSource,
    agyModel,
    agyEffort: agyEffortRaw ? agyEffortRaw.trim().toLowerCase() : null,
    agent: user.FALLBACK_AGENT?.trim() || null,
    server: url ? { url: url.trim(), source: serverSource } : null,
  }
}

export const registrationFile = (env = process.env) => join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'opencode', 'service.json')

export function versionAtLeast(text, minimum = MIN_SERVER_VERSION) {
  const match = /(\d+)\.(\d+)\.(\d+)/u.exec(String(text ?? ''))
  if (!match) return false
  const version = match.slice(1, 4).map(Number)
  const index = version.findIndex((part, position) => part !== minimum[position])
  return index < 0 || version[index] > minimum[index]
}

function normalizeUrl(text) {
  let url
  try { url = new URL(text) } catch { throw new Error(`OpenCode 服务地址不是合法的 URL：${text}`) }
  if (url.username || url.password) throw new Error('不要把密码写进 OpenCode 服务地址：用环境变量 OPENCODE_PASSWORD 提供')
  return url.origin
}

// ---- the service -------------------------------------------------------------

// The service to use, checked: { url, headers, source, version, pid }. Never
// starts one, and never falls back from an explicit server to another.
export async function connect({ server = null, env = process.env, file = registrationFile(env), fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  let registration = null
  if (existsSync(file)) { try { registration = JSON.parse(readFileSync(file, 'utf8')) } catch { registration = null } }
  let url
  let password
  let source
  if (server) {
    url = normalizeUrl(server.url)
    source = server.source
    password = PASSWORD_ENVS.map(name => env[name]).find(Boolean)
    // The registered service named explicitly: its own password, when none was given.
    if (!password && registration?.url && normalizeUrl(registration.url) === url) password = registration.password
  } else {
    if (!registration?.url) {
      throw new Error(`找不到 OpenCode 后台服务的登记（${file}）：先打开 OpenCode 桌面端（它运行并登记后台服务，手机配对的也是它），或用 --opencode-server 指定服务`)
    }
    url = normalizeUrl(registration.url)
    password = registration.password
    source = `后台服务登记 ${file}`
  }
  const headers = password ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` } : {}
  let response
  try {
    response = await fetchImpl(new URL('/api/info', url), { headers, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    throw new Error(`连不上 OpenCode 服务 ${url}（${source}）：${error.cause?.message ?? error.message}。${server ? '' : '打开 OpenCode 桌面端后重试。'}`)
  }
  if (response.status === 401) {
    throw new Error(`OpenCode 服务 ${url} 拒绝了认证：${server ? '用环境变量 OPENCODE_PASSWORD 提供它的密码' : '后台服务登记里的密码不对，重新打开 OpenCode 桌面端'}`)
  }
  if (!response.ok) throw new Error(`OpenCode 服务 ${url} 的 /api/info 返回 ${response.status}`)
  let info
  try { info = await response.json() } catch { throw new Error(`OpenCode 服务 ${url} 的 /api/info 不是 JSON`) }
  if (!server && Number.isInteger(registration.pid) && info.pid !== registration.pid) {
    throw new Error(`后台服务登记的进程（${registration.pid}）不是正在 ${url} 应答的进程（${info.pid}）：重新打开 OpenCode 桌面端，或用 --opencode-server 明确指定服务`)
  }
  if (!versionAtLeast(info.version)) throw new Error(`OpenCode 服务 ${url} 的版本 ${info.version ?? '未知'} 太旧，兜底会话需要 ${MIN_SERVER_VERSION.join('.')} 或更高`)
  return { url, headers, source, version: info.version, pid: info.pid, explicit: Boolean(server) }
}

export class ApiError extends Error {
  constructor(message, { status = null, tag = null } = {}) {
    super(message)
    this.status = status
    this.tag = tag
  }
}

// api(method, path, body?) → the parsed JSON body (null when empty); throws ApiError.
export function apiClient(endpoint, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  return async (method, path, body) => {
    let response
    try {
      response = await fetchImpl(new URL(path, endpoint.url), {
        method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
        headers: { ...endpoint.headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      })
    } catch (error) {
      throw new ApiError(`${method} ${path.split('?')[0]} 没有应答：${error.cause?.message ?? error.message}`)
    }
    const text = await response.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = null }
    if (!response.ok) throw new ApiError(`${method} ${path.split('?')[0]} 返回 ${response.status}：${json?.message ?? text.slice(0, 200)}`, { status: response.status, tag: json?._tag ?? null })
    return json
  }
}

const at = directory => `location[directory]=${encodeURIComponent(directory)}`
const sessionPath = (session, rest = '') => `/api/session/${encodeURIComponent(session.id)}${rest}`

// Why `model` cannot be used for a session in `directory`, or null.
export async function modelProblem(api, model, directory) {
  const models = (await api('GET', `/api/model?${at(directory)}`))?.data ?? []
  const found = models.find(item => item.providerID === model.providerID && (item.id === model.id || item.modelID === model.id))
  if (!found) return `OpenCode 服务上没有模型 ${modelLabel(model)}（按 ${directory} 的配置）：检查 provider 配置，或换一个兜底模型`
  if (found.enabled === false) return `模型 ${modelLabel(model)} 在 OpenCode 里被禁用了`
  return null
}

// Everything the fallback needs, checked once before the run: { endpoint, api,
// settings } or { problem } (why there will be no fallback).
export async function prepareFallback({ settings, directory, env = process.env, fetchImpl = fetch, file = registrationFile(env) }) {
  try {
    const endpoint = await connect({ server: settings.server, env, fetchImpl, file })
    const api = apiClient(endpoint, { fetchImpl })
    const problem = await modelProblem(api, settings.model, directory)
    return problem ? { problem, endpoint } : { endpoint, api, settings, problem: null }
  } catch (error) {
    return { problem: error.message }
  }
}

export const serverLabel = endpoint => `${endpoint.url}（OpenCode ${endpoint.version}，${endpoint.explicit ? endpoint.source : '桌面端运行的后台服务'}）`

// ---- permissions -------------------------------------------------------------

// git commands that change history, the index or the working tree wholesale:
// the runner commits, and the uncommitted work must survive.
export const GIT_WRITES = ['commit', 'push', 'reset', 'checkout', 'restore', 'stash', 'clean', 'rebase', 'merge', 'switch', 'cherry-pick', 'revert', 'am']
// No recursion: the fallback never starts the workflows or opencode itself.
export const WORKFLOW_COMMANDS = ['opencode', 'refine-plan', 'refine-and-run', 'run-milestones', 'run-milestones-auto', 'run-gated-stages']

// `edit` resources are matched against the location-relative path (and an
// external path as a canonical absolute one), so both forms are listed.
// Repository globs use `**`; OpenCode's `*` already crosses `/`.
export function pathRules(patterns, directory, effect) {
  const rules = []
  for (const pattern of patterns) {
    const glob = pattern.replaceAll('**', '*')
    const absolute = resolve(directory, glob).split(sep).join('/')
    const rel = relative(directory, resolve(directory, glob)).split(sep).join('/')
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) rules.push({ action: 'edit', resource: rel, effect })
    rules.push({ action: 'edit', resource: absolute, effect })
  }
  return rules
}

const shellRules = effect => [
  ...GIT_WRITES.map(command => ({ action: 'shell', resource: `git ${command} *`, effect })),
  ...WORKFLOW_COMMANDS.map(command => ({ action: 'shell', resource: `${command} *`, effect })),
]

// While nobody watches. `protect` are repository globs nobody may edit;
// `editable` (refine-plan) narrows edits to those paths and `answerDir`.
// Nobody answers a question then, and no subagent is started: its session
// would be one this wrapper neither follows nor stops.
export function unattendedRules({ directory, protect = [], editable = null, answerDir = null, effect = 'deny' }) {
  const answers = answerDir ? [`${relative(directory, answerDir).split(sep).join('/')}/*`] : []
  return [
    ...(effect === 'deny' ? ['question', 'subagent'].map(action => ({ action, resource: '*', effect: 'deny' })) : []),
    ...(editable ? [{ action: 'edit', resource: '*', effect }, ...pathRules([...editable, ...answers], directory, 'allow')] : []),
    ...pathRules(protect, directory, effect),
    ...shellRules(effect),
  ]
}

// Once handed over the user answers on the phone or the desktop: what was
// denied asks instead, and questions and subagents follow the agent's own rules again.
export const humanRules = options => unattendedRules({ ...options, answerDir: null, effect: 'ask' })

// The handover summary must not change anything: every tool is denied.
export const SUMMARY_RULES = [{ action: '*', resource: '*', effect: 'deny' }]

// What the session's shell commands need of this process's environment: the
// shared service was started elsewhere (by the desktop app), so it knows
// neither this terminal's PATH nor the variables the repository requires.
// Nothing else is passed, and the values are never logged.
export function sessionEnvironment(names = [], env = process.env) {
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH')
  const variables = {}
  if (pathKey && env[pathKey]) variables[pathKey] = env[pathKey]
  for (const name of names) if (env[name] !== undefined) variables[name] = env[name]
  return variables
}

// ---- the answer --------------------------------------------------------------

export function validateDecision(value, nexts, nonce = null) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '不是一个 JSON 对象'
  if (nonce !== null && value.nonce !== nonce) return 'nonce 不是这一轮的（可能是旧文件或别的会话写的）'
  if (!nexts.includes(value.next)) return `next 不是 ${nexts.join(' / ')} 之一`
  for (const key of ['rootCause', 'summary']) if (typeof value[key] !== 'string' || !value[key].trim()) return `${key} 为空`
  for (const key of ['actionsTaken', 'userActions']) {
    if (!Array.isArray(value[key]) || value[key].some(item => typeof item !== 'string')) return `${key} 不是字符串数组`
  }
  if (value.tradeoffs !== undefined) {
    const bad = !Array.isArray(value.tradeoffs) || value.tradeoffs.some(item => !item || typeof item !== 'object' || ['point', 'choice', 'reason'].some(key => typeof item[key] !== 'string' || !item[key].trim()))
    if (bad) return 'tradeoffs 不是 { point, choice, reason } 数组'
  }
  const extra = Object.keys(value).filter(key => !['nonce', 'next', 'rootCause', 'summary', 'actionsTaken', 'userActions', 'tradeoffs'].includes(key))
  if (extra.length) return `多出了字段：${extra.join('、')}`
  return null
}

// { decision } or { error }; the decision without the nonce.
export function readDecision(file, nexts, nonce) {
  if (!existsSync(file)) return { error: `兜底会话没有写出结论文件 ${file}` }
  let value
  try { value = JSON.parse(readFileSync(file, 'utf8')) } catch (error) { return { error: `结论文件不是合法的 JSON：${error.message}` } }
  const problem = validateDecision(value, nexts, nonce)
  if (problem) return { error: `结论文件格式不对：${problem}` }
  const { nonce: _ignored, ...decision } = value
  return { decision }
}

// Where one round answers: a file of its own and a nonce. `dir` is unique to
// the run and the task; the round number keeps the rounds apart.
export function decisionSlot(dir, round, random = () => randomBytes(8).toString('hex')) {
  return { file: join(dir, `round-${round}.json`), nonce: random() }
}

export function answerSection({ file, nonce, nexts, tradeoffs = false }) {
  return [
    '## Your answer',
    '',
    `Your structured answer is a file, not your reply: when you are done, write exactly one JSON object to \`${file}\` with the write tool. The wrapper reads only that file; a missing or malformed file counts as a failed round. Write it last, after every other change, and change nothing afterwards. Then end your turn with one short line.`,
    '',
    '```json',
    JSON.stringify({ nonce, next: nexts.join(' | '), rootCause: '一句话根因', summary: '分析与处理经过', actionsTaken: ['已经做了什么，每项一句'], userActions: ['需要用户做什么，每项一句；不需要时为空数组'], ...(tradeoffs ? { tradeoffs: [{ point: '卡住的点', choice: '定下的取舍', reason: '为什么这样定' }] } : {}) }, null, 2),
    '```',
    '',
    `- \`nonce\` is exactly \`${nonce}\`; \`next\` is one of ${nexts.map(next => `\`${next}\``).join(', ')}.`,
    tradeoffs ? '- `rootCause` and `summary` are non-empty strings, `actionsTaken` and `userActions` arrays of strings, `tradeoffs` an array of { point, choice, reason } objects with non-empty strings (one per stuck point you settled by choosing; an empty array when none); no other fields.' : '- `rootCause` and `summary` are non-empty strings, `actionsTaken` and `userActions` arrays of strings; no other fields.',
    '- Write the text fields in Simplified Chinese, `rootCause` as one line.',
    '',
  ].join('\n')
}

// Said in every prompt: how this session runs.
export const SESSION_NOTE = [
  '## How this session runs',
  '',
  '- Nobody is watching this turn and nobody will answer questions: the question tool is disabled, and any permission request is rejected automatically. If you need something only the user can do or allow, say so in `userActions` and choose `give-up`.',
  '- Do not start commands in the background, and do not end your turn while a command you started is still running: when your turn ends, the round ends, and the wrapper stops whatever is left.',
  '- The wrapper runs everything else: never run opencode or the workflow commands (refine-plan, refine-and-run, run-milestones, run-milestones-auto, run-gated-stages).',
  '- Later rounds of this task, and the user taking over afterwards, continue this very session.',
  '',
].join('\n')

// ---- one turn ------------------------------------------------------------------

const pause = (ms, signal) => new Promise(done => {
  if (signal?.aborted) return done()
  const timer = setTimeout(done, ms)
  signal?.addEventListener('abort', () => { clearTimeout(timer); done() }, { once: true })
})

const UNATTENDED_REJECTION = 'Nobody is watching this unattended run, so this was rejected automatically. If the work needs it, say so in userActions and choose give-up.'

// Nobody answers while unattended: a permission request is rejected and a form
// cancelled, so the turn goes on instead of waiting forever.
async function answerNobody(api, session, note) {
  for (const request of (await api('GET', sessionPath(session, '/permission')))?.data ?? []) {
    note(`⛔ 自动拒绝了一个权限请求（无人值守，没人能批准）：${request.action} ${(request.resources ?? []).join(' ').slice(0, 200)}`)
    await api('POST', sessionPath(session, `/permission/${encodeURIComponent(request.id)}/reply`), { decision: 'reject', message: UNATTENDED_REJECTION })
  }
  for (const form of (await api('GET', sessionPath(session, '/form')))?.data ?? []) {
    note(`⛔ 自动取消了一个提问（无人值守，没人回答）：${String(form.title ?? '').slice(0, 200)}`)
    await api('DELETE', sessionPath(session, `/form/${encodeURIComponent(form.id)}?message=${encodeURIComponent(UNATTENDED_REJECTION)}`))
  }
}

async function lastMessage(api, session, type) {
  return ((await api('GET', sessionPath(session, `/message?order=desc&limit=1&type=${type}`)))?.data ?? [])[0] ?? null
}

export const assistantText = message => (message?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n').trim()

// The shell commands of `session` still running on the service, as the service lists them.
async function runningShells(api, session) {
  return ((await api('GET', `/api/shell?${at(session.directory)}`))?.data ?? [])
    .filter(shell => shell.metadata?.sessionID === session.id && shell.status === 'running')
}

// Ends the commands the session left running (a background command would go on
// writing files). Resolves { confirmed, detail }.
async function quietShells(api, session, { waitMs, pollMs, sleep }) {
  let shells
  try { shells = await runningShells(api, session) } catch (error) { return { confirmed: false, detail: `无法列出这个会话的命令：${error.message}` } }
  if (shells.length === 0) return { confirmed: true, detail: '没有仍在运行的命令' }
  for (const shell of shells) {
    try { await api('DELETE', `/api/shell/${encodeURIComponent(shell.id)}?${at(session.directory)}`) } catch { /* checked below */ }
  }
  const deadline = Date.now() + waitMs
  for (;;) {
    try { shells = await runningShells(api, session) } catch (error) { return { confirmed: false, detail: `无法确认命令已结束：${error.message}` } }
    if (shells.length === 0) return { confirmed: true, detail: '结束了它留在后台的命令' }
    if (Date.now() >= deadline) return { confirmed: false, detail: `这些命令还在运行：${shells.map(shell => shell.command).join('；').slice(0, 300)}` }
    await sleep(pollMs)
  }
}

// Cancels the session's current execution and waits until the service no
// longer runs it nor any of its commands. Only this session is touched: the
// service and its other sessions go on, and the history is kept.
// Resolves { confirmed, detail }.
export async function stopSession(api, session, { waitMs = 30_000, pollMs = 1_000, sleep = pause } = {}) {
  let requested
  try {
    const result = await api('POST', sessionPath(session, '/interrupt'))
    requested = result?.interrupted ? '已中断它的执行' : '它当时没有在执行'
  } catch (error) {
    requested = `中断请求失败（${error.message}）`
  }
  const deadline = Date.now() + waitMs
  let last = ''
  for (;;) {
    try {
      const running = Boolean((await api('GET', '/api/session/active'))?.data?.[session.id])
      if (!running) {
        const quiet = await quietShells(api, session, { waitMs: Math.max(0, deadline - Date.now()), pollMs, sleep })
        return { confirmed: quiet.confirmed, detail: `${requested}；${quiet.detail}` }
      }
      last = '会话仍在执行'
    } catch (error) {
      last = `查询失败：${error.message}`
    }
    if (Date.now() >= deadline) return { confirmed: false, detail: `${requested}；${formatDuration(waitMs)} 后仍无法确认已停止（${last}）` }
    await sleep(pollMs)
  }
}

const REASONS = {
  timeout: limit => `超过 ${formatDuration(limit)} 没有结束`,
  interrupted: () => '收到中断信号',
  model: (_limit, detail) => `模型请求反复失败（${detail}）`,
  connection: (_limit, detail) => `和 OpenCode 服务的连接中断（${detail}）`,
}

// Sends `text` and follows the turn until the session is idle again, rejecting
// what nobody can answer. Ends it through stopSession on timeout, abort
// (`signal`), a model that keeps failing, or a lost connection.
// Resolves { outcome?, error?, reason?, stopped, stopDetail }.
export async function driveTurn({ api, session, text, timeoutMs, signal = null, note = () => {}, timing = {} }) {
  const { pollMs = 3_000, cancelWaitMs = 30_000, maxRetries = 4, maxFailures = 10, sleep = pause } = timing
  let admitted
  try {
    const response = await api('POST', sessionPath(session, '/prompt'), { text })
    admitted = response?.data?.time?.created ?? Date.now()
  } catch (error) {
    // It may have been admitted all the same: make sure nothing runs.
    const stop = await stopSession(api, session, { waitMs: cancelWaitMs, pollMs: Math.min(pollMs, 1_000), sleep })
    return { error: `没能把提示词发给兜底会话：${error.message}`, stopped: stop.confirmed, stopDetail: stop.detail }
  }
  const deadline = Date.now() + timeoutMs
  let reason = null
  let detail = ''
  let failures = 0
  let sawActive = false
  let idlePolls = 0
  let info = null
  for (;;) {
    if (signal?.aborted) { reason = 'interrupted'; break }
    if (Date.now() >= deadline) { reason = 'timeout'; break }
    try {
      const running = Boolean((await api('GET', '/api/session/active'))?.data?.[session.id])
      info = (await api('GET', sessionPath(session)))?.data ?? null
      if (running) {
        sawActive = true
        idlePolls = 0
        await answerNobody(api, session, note)
        const retry = (await lastMessage(api, session, 'assistant'))?.retry
        if ((retry?.attempt ?? 0) >= maxRetries) { reason = 'model'; detail = `重试 ${retry.attempt} 次：${retry.error?.message ?? '未知错误'}`; break }
      } else {
        idlePolls += 1
      }
      failures = 0
      // Idle since this prompt; or, on a service without that timestamp, seen
      // running and then idle twice in a row.
      if (!running && ((info?.time?.idle ?? 0) >= admitted || (sawActive && idlePolls >= 2))) break
    } catch (error) {
      failures += 1
      note(`⚠ 查询兜底会话的状态失败（${failures}/${maxFailures}）：${error.message}`)
      if (failures >= maxFailures) { reason = 'connection'; detail = error.message; break }
    }
    await sleep(pollMs, signal)
  }
  if (reason) {
    note(`■ ${REASONS[reason](timeoutMs, detail)}：取消这次自动执行……`)
    const stop = await stopSession(api, session, { waitMs: cancelWaitMs, pollMs: Math.min(pollMs, 1_000), sleep })
    note(stop.confirmed ? `✓ 已确认停止（${stop.detail}），会话保留。` : `⚠ 没能确认已停止：${stop.detail}`)
    const how = stop.confirmed ? '已取消这次自动执行（已确认停止，会话和历史保留）' : `已请求取消，但没能确认它已停止：${stop.detail}`
    return { reason, error: `${REASONS[reason](timeoutMs, detail)}，${how}`, stopped: stop.confirmed, stopDetail: stop.detail }
  }
  const quiet = await quietShells(api, session, { waitMs: cancelWaitMs, pollMs: Math.min(pollMs, 1_000), sleep })
  if (quiet.detail !== '没有仍在运行的命令') note(`${quiet.confirmed ? '✓' : '⚠'} ${quiet.detail}`)
  return { outcome: info?.outcome ?? null, stopped: quiet.confirmed, stopDetail: quiet.detail }
}

// ---- one round -----------------------------------------------------------------

function logger(logFile, echo) {
  return text => {
    appendFileSync(logFile, `${new Date().toISOString()} ${text}\n`)
    echo?.write(`${text}\n`)
  }
}

// One round of a task: creates the session in the first round (`create`:
// { title, directory, model, agent, metadata, permissions, environment }) and
// hands it to `onSession` at once, so the ID is kept even when the round then
// fails; later rounds pass `session` and continue it.
// Resolves { started, session, decision?, error?, stopped, stopDetail, logFile }:
// `started` once a session exists; `stopped` false means the service may still
// be running it, and nothing may go on writing files.
export async function runRound({ api, session = null, create = null, prompt, slot, nexts, timeoutMs, logFile, signal = null,
  onSession = () => {}, echo = process.stdout, timing = {} }) {
  mkdirSync(dirname(logFile), { recursive: true })
  writeFileSync(logFile, `# OpenCode 兜底会话：${session ? `继续 ${session.id}` : '新会话'}\n\n## Prompt\n\n${prompt}\n\n## 过程\n\n`)
  const note = logger(logFile, echo)
  echo?.write(`兜底会话日志：${logFile}（最长 ${formatDuration(timeoutMs)}）\n`)
  if (!session) {
    try {
      const body = {
        title: create.title, location: { directory: create.directory }, model: create.model,
        metadata: create.metadata ?? {}, permissions: create.permissions ?? [], ...(create.agent ? { agent: create.agent } : {}),
      }
      const created = (await api('POST', '/api/session', body))?.data
      if (!created?.id) throw new Error('应答里没有会话 ID')
      session = { id: created.id, title: created.title ?? create.title, directory: create.directory, model: modelLabel(create.model) }
    } catch (error) {
      note(`✗ 没能创建兜底会话：${error.message}`)
      return { started: false, session: null, error: `没能在 OpenCode 服务上创建兜底会话：${error.message}`, stopped: true, logFile }
    }
    note(`会话 ${session.id}「${session.title}」，项目 ${session.directory}，模型 ${session.model}`)
    onSession(session)
    const variables = create.environment ?? {}
    if (Object.keys(variables).length) {
      try {
        await api('PUT', sessionPath(session, '/environment'), { variables })
        note(`已把这些环境变量交给会话的命令（不记录值）：${Object.keys(variables).join('、')}`)
      } catch (error) {
        note(`⚠ 没能设置会话的环境变量，命令只能用 OpenCode 服务自己的环境：${error.message}`)
      }
    }
  } else {
    note(`继续会话 ${session.id}「${session.title}」`)
  }
  mkdirSync(dirname(slot.file), { recursive: true })
  rmSync(slot.file, { force: true })
  const turn = await driveTurn({ api, session, text: prompt, timeoutMs, signal, note, timing })
  const base = { started: true, session, logFile, stopped: turn.stopped, stopDetail: turn.stopDetail }
  try {
    const reply = assistantText(await lastMessage(api, session, 'assistant'))
    if (reply) appendFileSync(logFile, `\n## 会话最后的回复\n\n${reply}\n`)
  } catch { /* the log only */ }
  if (existsSync(slot.file)) appendFileSync(logFile, `\n## 结论文件 ${slot.file}\n\n${readFileSync(slot.file, 'utf8')}\n`)
  if (turn.error) return { ...base, error: turn.error }
  if (turn.outcome === 'failed' || turn.outcome === 'interrupted') {
    let why = ''
    try { why = (await lastMessage(api, session, 'idle'))?.error?.message ?? '' } catch { /* not essential */ }
    const what = turn.outcome === 'failed' ? '兜底会话以失败结束' : '兜底会话被中断了（可能有人在 OpenCode 里停止了它）'
    return { ...base, error: `${what}${why ? `：${why}` : ''}` }
  }
  if (!turn.stopped) return { ...base, error: `兜底会话结束了，但没能确认它启动的命令都已停止：${turn.stopDetail}` }
  const answer = readDecision(slot.file, nexts, slot.nonce)
  note(answer.error ? `✗ ${answer.error}` : `✓ 结论：${answer.decision.next}`)
  return answer.error ? { ...base, error: answer.error } : { ...base, decision: answer.decision }
}

// ---- handing over ----------------------------------------------------------------

// The last turn before the user takes over, with every tool denied: what is
// left to decide, so the user finds it at the bottom of the session.
export function handoverPrompt(continueCommand) {
  return [
    '自动处理到此结束，接下来由用户在手机或电脑上接手这个会话。请用简体中文简短交代：',
    '1. 需要用户决定或处理的问题：每项写清选项、各自的后果和你的建议；',
    '2. 你已经做了什么（一两句）；',
    `3. 处理好之后怎样继续工作流：运行 \`${continueCommand}\`，它会重新评审、验收，不会只凭这里的结论就提交。`,
    '直接按你已有的结论回答，不要重新调查；这一步所有工具都已禁用，不要尝试修改文件。之后等用户答复再动手。',
  ].join('\n')
}

export const handedOverTitle = title => (title.endsWith('· 待你处理') ? title : `${title} · 待你处理`)

// Asks the stopped session for the summary, then switches it to the rules for
// the user (`rules`) and marks the title. Resolves { summary, error, stopped, title }.
export async function handover({ api, session, rules, continueCommand, timeoutMs, logFile, signal = null, echo = process.stdout, timing = {} }) {
  mkdirSync(dirname(logFile), { recursive: true })
  appendFileSync(logFile, `\n# 交接 ${session.id}\n\n`)
  const note = logger(logFile, echo)
  let error = null
  let summary = null
  try {
    await api('PATCH', sessionPath(session), { permissions: SUMMARY_RULES })
  } catch (failure) {
    // Without the read-only rules the summary turn could change files: skip it.
    note(`⚠ 没能把会话切到只读，不让它写交接摘要：${failure.message}`)
    return { summary: null, error: `没能把会话切到只读：${failure.message}`, stopped: true, title: session.title }
  }
  note('→ 请会话整理待你决定的问题（工具全部禁用）……')
  const turn = await driveTurn({ api, session, text: handoverPrompt(continueCommand), timeoutMs, signal, note, timing })
  if (turn.error) error = turn.error
  else {
    try { summary = assistantText(await lastMessage(api, session, 'assistant')) || null } catch (failure) { error = `读不到摘要：${failure.message}` }
    if (!summary && !error) error = '会话没有给出摘要'
  }
  if (summary) appendFileSync(logFile, `\n## 交接摘要\n\n${summary}\n`)
  // Still possibly running: it keeps the all-denying rules, and the user is told to stop it first.
  if (!turn.stopped) {
    note(`⚠ 没能确认交接摘要那一轮已停止，会话保持全部禁用：${turn.stopDetail ?? ''}`)
    return { summary, error: error ?? `没能确认交接摘要那一轮已停止：${turn.stopDetail ?? ''}`, stopped: false, title: session.title }
  }
  const title = handedOverTitle(session.title)
  try {
    await api('PATCH', sessionPath(session), { permissions: rules, title })
    note(`✓ 会话已交给你：「${title}」，提交、推送等操作会先问你。`)
  } catch (failure) {
    error ??= `没能切换到人工处理的权限：${failure.message}`
    note(`⚠ 没能切换到人工处理的权限：${failure.message}`)
    return { summary, error, stopped: true, title: session.title }
  }
  return { summary, error, stopped: true, title }
}

// ---- naming and reporting --------------------------------------------------------

const two = number => String(number).padStart(2, '0')

// Tells the repository, the spec or milestone and the purpose apart, and one
// run from the next.
export function sessionTitle({ repo, label, purpose, date = new Date() }) {
  const stamp = `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`
  return `${repo} · ${label} ${purpose} · ${stamp}`
}

// A run's own directory for the answers, so neither an old file nor a
// concurrent run can be read as this run's answer.
export const runId = (date = new Date(), random = () => randomBytes(3).toString('hex')) => `${date.toISOString().replace(/[:.]/gu, '-')}-${random()}`

// One line per session ever created, so its ID survives whatever happens next.
export function recordSession(file, entry) {
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
}

// How the user opens the session: from the paired phone, the desktop app or a
// terminal, all on the same service. No link is made up: the pairing links of
// `opencode pair` are one-time credentials, not session addresses.
export function sessionLines({ session, endpoint = null, handedOver = null, noHandover = false }) {
  const lines = [`OpenCode 兜底会话「${handedOver?.title ?? session.title}」`, `  会话 ID：${session.id}`, `  项目目录：${session.directory}`]
  if (endpoint) lines.push(`  服务：${serverLabel(endpoint)}`)
  if (session.stopped === false || handedOver?.stopped === false) {
    lines.push('  ⚠ 没能确认它的自动执行已经停止：先在 OpenCode 里打开这个会话，停止正在运行的任务，确认没有命令还在跑，再接手或重跑工作流。')
  } else if (noHandover) {
    lines.push('  自动处理已停止（--no-handover：没有让会话整理交接摘要，会话仍是无人值守时的权限）。')
  } else if (handedOver && !handedOver.error) {
    lines.push('  自动处理已停止，会话已交给你：它在最后一条回复里整理了要你决定的事，提交、推送等操作会先问你。')
  } else if (handedOver?.error) {
    lines.push(`  自动处理已停止；交接摘要没有生成（${handedOver.error}）。`)
  }
  lines.push(
    `  手机：在已配对的 OpenCode App 里打开项目 ${session.directory}，会话列表里找「${handedOver?.title ?? session.title}」。`,
    '  电脑：OpenCode 桌面端里打开同一个项目，找同名会话；或在终端运行：',
    `    opencode${endpoint?.explicit ? ` --server ${endpoint.url}` : ''} --session ${session.id} ${quoteArg(session.directory)}`,
  )
  if (handedOver?.summary) lines.push('', '会话整理的待决事项：', ...handedOver.summary.split('\n').map(line => `  ${line}`))
  return lines
}

const quoteArg = text => (/[\s"'$`]/u.test(text) ? `"${text.replaceAll('"', '\\"')}"` : text)
