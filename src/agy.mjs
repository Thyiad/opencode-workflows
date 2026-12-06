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

// Only in a terminal: reopen the session interactively with Remote Control.
export const canHandover = () => Boolean(process.stdin.isTTY && process.stdout.isTTY)

export function handoverArgs(session) {
  return ['-r', session.id, '--remote-control', '-i', HANDOVER_PROMPT]
}

export function handover(session, cwd) {
  process.stdout.write([
    '',
    `接管：打开 Antigravity 会话 ${session.id}，并开启 Remote Control。`,
    `  终端命令：cd ${cwd} && agy -r ${session.id}`,
    '',
  ].join('\n'))
  return new Promise(resolvePromise => {
    let bin
    try { bin = resolveAgyBin() } catch (error) { process.stderr.write(`${error.message}\n`); resolvePromise(1); return }
    const child = spawn(bin, handoverArgs(session), { cwd, stdio: 'inherit' })
    child.on('close', code => resolvePromise(code ?? 1))
    child.on('error', error => { process.stderr.write(`无法启动 agy：${error.message}\n`); resolvePromise(1) })
  })
}

export function sessionLines({ session, handedOver, cwd }) {
  return [
    `接管 Antigravity 会话（会话 ID ${session.id}）：`,
    handedOver
      ? `  远程：电脑上已经用 Remote Control 打开了这个会话（终端窗口关闭后离线）。`
      : `  远程：先在电脑上运行下面第二条命令开启 Remote Control。`,
    `  电脑：在 ${cwd} 运行 agy -r ${session.id}`,
    `  电脑（同时开启 Remote Control）：agy -r ${session.id} --remote-control`,
  ]
}
