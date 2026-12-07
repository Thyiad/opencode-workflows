// Headless Google Antigravity CLI (`agy`): find the CLI, run one `agy -p` turn
// (either a structured JSON-schema decision round for fallback/security-gate or
// a free-form review/edit turn for plan/code roles), and hand a fallback
// session over to the user.
//
// Antigravity CLI: `agy` on PATH (or AGY_BIN), logged in (`agy usage` exits 0).
// On Windows agy.exe is started directly (without cmd.exe), so `--json-schema`
// JSON arguments and multi-line prompts are never mangled by shell quoting.
// Prompts above MAX_INLINE_PROMPT_CHARS are written to a companion file next
// to the log file and referenced from a short `-p` argument so Windows' 32 KB
// CreateProcessW command-line limit is never hit.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { decisionSchema, HANDOVER_PROMPT, validateDecision } from './claude.mjs'
import { formatDuration, killTree } from './run-milestones.mjs'

export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
export const MAX_INLINE_PROMPT_CHARS = 12_000

// AGY_BIN, else `agy` on PATH. On Windows: agy.exe (native install), or the
// executable that an agy.cmd shim starts.
export function resolveAgyBin({ env = process.env, platform = process.platform, exists = existsSync, read = file => readFileSync(file, 'utf8') } = {}) {
  if (env.AGY_BIN) return env.AGY_BIN
  if (platform !== 'win32') return 'agy'
  const dirs = String(env.PATH ?? env.Path ?? '').split(';').map(dir => dir.trim().replace(/^"(.*)"$/u, '$1')).filter(Boolean)
  for (const dir of dirs) {
    const exe = join(dir, 'agy.exe')
    if (exists(exe)) return exe
    const shim = join(dir, 'agy.cmd')
    if (!exists(shim)) continue
    const target = /"%~?dp0%?\\([^"]+?\.exe)"/iu.exec(read(shim))?.[1]
    if (target && exists(join(dir, target))) return join(dir, target)
  }
  throw new Error('找不到 agy.exe：请安装 Antigravity CLI（agy），或用环境变量 AGY_BIN 指定 agy.exe 的完整路径')
}

export function validateAgyEffort(effort, source = 'AGY_EFFORT') {
  if (effort == null || String(effort).trim() === '') return null
  const value = String(effort).trim().toLowerCase()
  if (!AGY_EFFORTS.includes(value)) throw new Error(`${source} 只能是 ${AGY_EFFORTS.join('、')}（收到：${effort}）`)
  return value
}

// Why agy cannot run here, or null. `agy --version` checks the binary;
// `agy usage` exits non-zero when logged out.
export function checkAgy({ env = process.env, platform = process.platform, spawner = spawnSync } = {}) {
  try {
    const bin = resolveAgyBin({ env, platform })
    const version = spawner(bin, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    if (version.status !== 0) return `无法运行 ${bin} --version：请确认已安装 Antigravity CLI（agy）`
    const usage = spawner(bin, ['usage'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    if (usage.status !== 0) return 'Antigravity CLI（agy）尚未登录或凭据已失效：先在终端运行 agy 完成登录'
    return null
  } catch (error) {
    return error.message
  }
}

// Try to parse a JSON object from agy's response text when structured_output
// is absent or needs fallback extraction.
function parseJsonText(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  try { return JSON.parse(trimmed) } catch { /* maybe fenced */ }
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/iu.exec(trimmed)?.[1]
  if (fenced) {
    try { return JSON.parse(fenced) } catch { /* not JSON */ }
  }
  return null
}

// `agy --output-format json -p "..."` prints one JSON result object:
// { conversation_id, status: 'SUCCESS' | 'ERROR', response, structured_output?, error?, usage? }
export function parseAgyOutput(stdout, { nexts = null, validator = null } = {}) {
  const text = String(stdout ?? '').trim()
  let parsed = null
  for (const candidate of [text, ...text.split(/\r?\n/u).reverse()]) {
    if (!candidate.startsWith('{')) continue
    try { parsed = JSON.parse(candidate); break } catch { /* try the next candidate */ }
  }
  if (!parsed) return { error: `Antigravity（agy）没有输出可解析的 JSON：${text.slice(0, 200) || '（空）'}` }
  const sessionId = parsed.conversation_id || parsed.session_id || null
  const usage = parsed.usage ?? null
  const response = typeof parsed.response === 'string' ? parsed.response : ''
  if (parsed.error || (parsed.status && parsed.status !== 'SUCCESS')) {
    const detail = String(parsed.error || parsed.response || parsed.finished_reason || parsed.status || '').slice(0, 300)
    return { sessionId, usage, response, error: `Antigravity（agy）执行失败：${detail}` }
  }
  if (nexts || validator) {
    const structured = parsed.structured_output ?? parseJsonText(response)
    const problem = validator ? validator(structured) : validateDecision(structured, nexts)
    if (problem) return { sessionId, usage, response, error: `Antigravity（agy）的结论格式不对：${problem}` }
    return { sessionId, usage, response, decision: structured, structuredOutput: structured }
  }
  return { sessionId, usage, response }
}

// Always place `-p <prompt>` last: agy treats `-p` as requiring an immediate
// value and rejects flags that follow it as the prompt.
export function agyArgs({
  prompt, sessionId = null, resume = false, model = null, effort = null,
  addDirs = [], schema = null, disableSlashCommands = true,
}) {
  return [
    '--output-format', 'json',
    '--mode', 'auto',
    '--dangerously-skip-permissions',
    ...(disableSlashCommands ? ['--disable-slash-commands'] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...(schema ? ['--json-schema', JSON.stringify(schema)] : []),
    ...(resume && sessionId ? ['-r', sessionId] : []),
    ...addDirs.flatMap(dir => ['--add-dir', dir]),
    '-p', prompt,
  ]
}

// Keep `-p` well below Windows' 32 KB CreateProcessW command-line limit by
// staging large prompts in a companion file next to the log file.
export function prepareAgyPrompt(prompt, logFile, { maxInlineChars = MAX_INLINE_PROMPT_CHARS } = {}) {
  const text = String(prompt ?? '')
  if (text.length <= maxInlineChars || !logFile) return { promptArg: text, promptFile: null, extraAddDirs: [] }
  const promptFile = `${logFile}.prompt.md`
  mkdirSync(dirname(promptFile), { recursive: true })
  writeFileSync(promptFile, text)
  return {
    promptArg: `Read \`${promptFile}\` in full and follow every instruction in it completely. Do not ask questions.`,
    promptFile,
    extraAddDirs: [dirname(promptFile)],
  }
}

function uniqueDirs(dirs) {
  return [...new Set(dirs.filter(Boolean))]
}

// One headless `agy -p` turn in `cwd`. The prompt, stderr and stdout go to
// `logFile`. Resolves { started, logFile, sessionId?, response?, decision?,
// structuredOutput?, usage?, timedOut?, code?, error? }.
export function runAgy({
  prompt, sessionId = null, resume = false, model = null, effort = null,
  addDirs = [], schema = null, nexts = null, validator = null,
  timeoutMs, cwd, logFile, onChild = () => {}, label = 'Antigravity（agy）',
}) {
  mkdirSync(dirname(logFile), { recursive: true })
  const staged = prepareAgyPrompt(prompt, logFile)
  const dirs = uniqueDirs([...addDirs, ...staged.extraAddDirs])
  const header = `# agy${resume && sessionId ? ` -r ${sessionId}` : ''}${model ? ` --model ${model}` : ''}${effort ? ` --effort ${effort}` : ''}`
  writeFileSync(logFile, `${header}\n\n## Prompt\n\n${prompt}\n\n## stderr\n\n`)
  let bin
  try { bin = resolveAgyBin() } catch (error) { return Promise.resolve({ error: error.message, started: false, timedOut: false, code: 1, logFile }) }
  process.stdout.write(`${label}日志：${logFile}（最长 ${formatDuration(timeoutMs)}）\n`)
  const args = agyArgs({ prompt: staged.promptArg, sessionId, resume, model, effort, addDirs: dirs, schema })
  return new Promise(resolvePromise => {
    let stdout = ''
    let started = false
    let timedOut = false
    let settled = false
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolvePromise({ started, timedOut, logFile, ...result }) } }
    const child = spawn(bin, args, {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32', env: process.env,
    })
    child.on('spawn', () => { started = true })
    onChild(child)
    const timer = setTimeout(() => { timedOut = true; void killTree(child.pid) }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { process.stderr.write(chunk); appendFileSync(logFile, chunk) })
    child.on('close', code => {
      appendFileSync(logFile, `\n## stdout (exit ${code})\n\n${stdout}\n`)
      if (timedOut) return finish({ code: code ?? 1, sessionId, error: `超过 ${formatDuration(timeoutMs)} 没有结束，已终止` })
      const parsed = parseAgyOutput(stdout, { nexts, validator })
      finish({
        ...parsed,
        code: code ?? 1,
        sessionId: parsed.sessionId ?? sessionId,
        error: parsed.error ?? (code === 0 ? null : `agy 以退出码 ${code} 结束`),
      })
    })
    child.on('error', error => finish({ code: 1, error: `无法启动 agy（${bin}）：${error.message}` }))
  })
}

// Structured decision round for fallback-provider.mjs (`cliRound` contract).
export function runAgyDecision({
  prompt, sessionId = null, resume = false, model = null, effort = null,
  addDirs = [], timeoutMs, cwd, logFile, nexts, onChild = () => {},
}) {
  return runAgy({
    prompt, sessionId, resume, model, effort, addDirs,
    schema: decisionSchema(nexts), nexts, timeoutMs, cwd, logFile, onChild,
  })
}

// Only in a terminal: kept for interface parity; agy handover runs headless
// through the background `agy remote-control` daemon and works without a TTY.
export const canHandover = () => true

export const REMOTE_CONTROL_DEFAULT_URL = 'https://antigravity.google.com'

export const HANDOVER_SUMMARY_PROMPT = [
  '我稍后会在手机或电脑上接手这个会话。请先用简体中文简短交代：',
  '1. 需要我决定或处理的问题，每项写清选项、各自的后果和你的建议；',
  '2. 你已经做了什么（一两句）。',
  '直接按你刚才的结论回答，不要重新调查，也不要修改任何文件，等我答复后再动手。',
].join('\n')

// Parse `agy remote-control status` output across Windows (Task Scheduler) and Unix.
export function parseRemoteControlStatus(output) {
  const text = String(output ?? '')
  const notRunning = /not registered|not running|stopped|disabled/iu.test(text)
  const statusLine = /^\s*(?:Daemon\s+)?Status:\s*([^\r\n]+)/imu.exec(text)?.[1]?.trim() ?? null
  const rawName = /^\s*Instance name:\s*([^\r\n(]+)/imu.exec(text)?.[1]?.trim() ?? ''
  const instanceName = rawName && !/^not\b/iu.test(rawName) ? rawName : null
  const matchedUrl = /find it at\s+(https?:\/\/[^\s)]+)/iu.exec(text)?.[1] ?? null
  const running = !notRunning && (
    statusLine !== null
      ? /^(?:Running|active\b)/iu.test(statusLine)
      : Boolean(instanceName && matchedUrl)
  )
  const url = matchedUrl ?? (running ? REMOTE_CONTROL_DEFAULT_URL : null)
  return { running, instanceName, url }
}

export function remoteControlInfo({ env = process.env, platform = process.platform, spawner = spawnSync } = {}) {
  try {
    const bin = resolveAgyBin({ env, platform })
    const result = spawner(bin, ['remote-control', 'status'], { encoding: 'utf8', timeout: 30_000 })
    const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    return { ...parseRemoteControlStatus(combined), exitCode: result.status, raw: combined.trim() }
  } catch (error) {
    return { running: false, instanceName: null, url: null, exitCode: 1, error: error.message }
  }
}

// Ensures the background `agy remote-control` daemon is running so the user can
// take over from web/mobile even after this CLI process exits.
export function ensureRemoteControl({ env = process.env, platform = process.platform, spawner = spawnSync } = {}) {
  const current = remoteControlInfo({ env, platform, spawner })
  if (current.running) {
    return { running: true, started: false, instanceName: current.instanceName, url: current.url ?? REMOTE_CONTROL_DEFAULT_URL }
  }
  let bin
  try { bin = resolveAgyBin({ env, platform }) } catch (error) { return { running: false, error: error.message } }
  const start = spawner(bin, ['remote-control', 'start'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  const after = remoteControlInfo({ env, platform, spawner })
  if (after.running) {
    return { running: true, started: true, instanceName: after.instanceName, url: after.url ?? REMOTE_CONTROL_DEFAULT_URL }
  }
  const detail = `${start.stdout ?? ''}\n${start.stderr ?? ''}`.trim().split(/\r?\n/u).slice(-4).join(' / ')
  return {
    running: false,
    error: `Antigravity Remote Control 没有启动${detail ? `：${detail.slice(0, 300)}` : ''}（可手动运行 agy remote-control start）`,
  }
}

// Before the failure mail: ensure Remote Control daemon is up and attach its
// instance name and URL to `session` so the mail carries direct takeover details.
export async function prepareHandover(session, { env = process.env, platform = process.platform, spawner = spawnSync } = {}) {
  const remote = ensureRemoteControl({ env, platform, spawner })
  if (remote.running) {
    session.remoteInstance = remote.instanceName
    session.remoteUrl = remote.url ?? REMOTE_CONTROL_DEFAULT_URL
  } else {
    session.remoteError = remote.error
  }
  return session
}

export function handoverArgs(session, { model = null, effort = null } = {}) {
  return agyArgs({
    prompt: HANDOVER_SUMMARY_PROMPT,
    sessionId: session.id,
    resume: true,
    model,
    effort,
  })
}

// After the mail: run one headless turn on `session` to leave a clear Chinese
// handover summary as its latest message, then exit (daemon keeps it reachable).
export function handover(session, cwd, { model = null, effort = null } = {}) {
  process.stdout.write([
    '',
    `接管：Antigravity 会话 ${session.id}，先让它整理需要你决定的事……`,
    '',
  ].join('\n'))
  return new Promise(resolvePromise => {
    let bin
    try { bin = resolveAgyBin() } catch (error) { process.stderr.write(`${error.message}\n`); resolvePromise(1); return }
    let stdout = ''
    const child = spawn(bin, handoverArgs(session, { model, effort }), {
      cwd, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, detached: process.platform !== 'win32', env: process.env,
    })
    const timer = setTimeout(() => { void killTree(child.pid) }, 10 * 60_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.on('close', code => {
      clearTimeout(timer)
      const parsed = parseAgyOutput(stdout)
      if (parsed.response) process.stdout.write(`${parsed.response.trim()}\n`)
      process.stdout.write(`\n${sessionLines({ session, handedOver: true, cwd }).join('\n')}\n`)
      resolvePromise(code ?? 1)
    })
    child.on('error', error => {
      clearTimeout(timer)
      process.stderr.write(`无法启动 agy：${error.message}\n`)
      process.stdout.write(`\n${sessionLines({ session, handedOver: true, cwd }).join('\n')}\n`)
      resolvePromise(1)
    })
  })
}

export function sessionLines({ session, handedOver, cwd }) {
  const lines = [`接管 Antigravity 会话（会话 ID ${session.id}）：`]
  if (session.remoteUrl) {
    const machine = session.remoteInstance ? `选择机器「${session.remoteInstance}」，` : ''
    lines.push(`  手机/网页：打开 ${session.remoteUrl}，登录同一个 Google 账号，${machine}在会话列表里找会话 ${session.id}（工作目录 ${cwd}）。${handedOver ? '会话最后一条消息是需要你决定的事项。' : ''}电脑关机、休眠或断网时连不上。`)
  } else {
    if (session.remoteError) lines.push(`  ${session.remoteError}`)
    lines.push(`  手机/网页：先在电脑上运行 agy remote-control start，再打开 ${REMOTE_CONTROL_DEFAULT_URL} 登录同一个 Google 账号接管会话。`)
  }
  lines.push(`  电脑：在 ${cwd} 运行 agy -r ${session.id}`)
  return lines
}
