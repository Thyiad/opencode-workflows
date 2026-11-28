// Headless Kimi Code CLI for the unattended commands, the counterpart of
// claude.mjs: find the CLI, run one `kimi -p` round that ends in a structured
// answer, and hand the session over to the user through Kimi Remote Control.
//
// Kimi: the `kimi` CLI (npm @moonshot-ai/kimi-code or the install script),
// 2.6.0 or later, logged in (`kimi login`, or the desktop app's login: they
// share ~/.kimi-code). Remote Control needs a paid membership. KIMI_BIN
// overrides the lookup, KIMI_CODE_HOME the data directory.
//
// Differences from Claude Code that shape this file:
//   - no --json-schema: the prompt asks for the answer as a JSON file in the
//     logs directory, which is read and validated after the round;
//   - no --session-id: Kimi names the session, and the id is read from the
//     round's stream-json output (`session.resume_hint`), else from
//     `kimi session list`;
//   - the prompt is a file the short -p argument points to, so it never meets a
//     command line limit or cmd.exe quoting on Windows;
//   - Remote Control is a separate, long-lived process (`kimi rc`) serving every
//     session of this machine, not one terminal: the handover makes sure it runs
//     and asks the session for a summary headless, so the user can take over from
//     the phone or the computer after this process has exited.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { validateDecision } from './claude.mjs'
import { formatDuration, killTree, windowsShellCommand } from './run-milestones.mjs'

export const MIN_KIMI_VERSION = [2, 6, 0]

export const resolveKimiBin = (env = process.env) => env.KIMI_BIN || 'kimi'

export const kimiHome = (env = process.env) => env.KIMI_CODE_HOME || join(homedir(), '.kimi-code')

// npm's kimi.cmd shim needs cmd.exe on Windows; a native kimi.exe does not.
function command(bin, args, platform = process.platform) {
  if (platform !== 'win32' || /\.exe$/iu.test(bin)) return { file: bin, args, shell: false }
  return { file: windowsShellCommand(bin, args), args: [], shell: true }
}

export function kimiVersionSupported(output) {
  const match = /(\d+)\.(\d+)\.(\d+)/u.exec(String(output ?? ''))
  if (!match) return false
  const version = match.slice(1, 4).map(Number)
  const index = version.findIndex((part, position) => part !== MIN_KIMI_VERSION[position])
  return index < 0 || version[index] > MIN_KIMI_VERSION[index]
}

// Why Kimi cannot run here, or null. The CLI has no login check of its own;
// a logged-out round fails and says so.
export function checkKimi() {
  const bin = resolveKimiBin()
  const { file, args, shell } = command(bin, ['--version'])
  const result = spawnSync(file, args, { encoding: 'utf8', shell, windowsHide: true, timeout: 30_000 })
  if (result.status !== 0) return `无法运行 ${bin} --version：先安装 Kimi Code CLI（npm install -g @moonshot-ai/kimi-code），或用 KIMI_BIN 指定路径`
  if (!kimiVersionSupported(result.stdout)) return `Kimi Code CLI 版本过低（${result.stdout.trim()}），需要 ${MIN_KIMI_VERSION.join('.')} 或更高：kimi upgrade`
  return null
}

// What the round is told about its answer, after the caller's prompt.
export function answerSection(decisionFile, nexts) {
  return [
    '## Your answer',
    '',
    `Finish by writing your answer as one JSON object to \`${decisionFile}\` with your file-writing tool (create or overwrite it; nothing else goes into that file). The wrapper reads only this file: an answer that is not in it does not count. The object has exactly these keys:`,
    '',
    `- \`next\`: one of ${nexts.map(next => `\`${next}\``).join(', ')}`,
    '- `rootCause`: the root cause in one line (Simplified Chinese)',
    '- `summary`: what you found and did (Simplified Chinese)',
    '- `actionsTaken`: array of strings, what you did, one sentence each (Simplified Chinese)',
    '- `userActions`: array of strings, what the user has to do, one sentence each (Simplified Chinese); `[]` when nothing',
    '- `tradeoffs`: only when the task above says autopilot is on: array of { point, choice, reason } objects with non-empty strings (Simplified Chinese), one per stuck point you settled by choosing; `[]` when none',
    '',
    'Write the file last, after every other change, then reply with one short line.',
    '',
  ].join('\n')
}

// The session id from `kimi -p --output-format stream-json` output.
export function sessionIdOf(stdout) {
  let id = null
  for (const line of String(stdout).split(/\r?\n/u)) {
    if (!line.startsWith('{')) continue
    try {
      const event = JSON.parse(line)
      if (event.session_id) id = event.session_id
    } catch { /* not an event */ }
  }
  return id
}

// The last assistant text of a stream-json round, to explain a missing answer.
export function lastReplyOf(stdout) {
  let reply = ''
  for (const line of String(stdout).split(/\r?\n/u)) {
    if (!line.startsWith('{')) continue
    try {
      const event = JSON.parse(line)
      if (event.role === 'assistant' && typeof event.content === 'string' && event.content.trim()) reply = event.content.trim()
    } catch { /* not an event */ }
  }
  return reply
}

export function readDecision(decisionFile, nexts) {
  if (!existsSync(decisionFile)) return { error: `Kimi 没有写结论文件 ${decisionFile}` }
  let value
  try { value = JSON.parse(readFileSync(decisionFile, 'utf8')) } catch (error) { return { error: `Kimi 的结论文件不是 JSON：${error.message}` } }
  const problem = validateDecision(value, nexts)
  return problem ? { error: `Kimi 的结论格式不对：${problem}` } : { decision: value }
}

// The newest session of `cwd` created since `since`: the id when the round
// ended before printing it (a timeout, say).
function newestSession(cwd, since) {
  const { file, args, shell } = command(resolveKimiBin(), ['session', 'list', '--json', '--cwd', cwd, '--limit', '5'])
  const result = spawnSync(file, args, { encoding: 'utf8', shell, windowsHide: true, timeout: 30_000 })
  try {
    return JSON.parse(result.stdout).filter(item => item.createdAt >= since - 5_000).sort((left, right) => right.createdAt - left.createdAt)[0]?.id ?? null
  } catch {
    return null
  }
}

export function kimiArgs({ promptFile, sessionId, resume, addDirs = [] }) {
  return [
    '-p', `Read the file ${promptFile} in full and carry out the task it describes.`,
    '--output-format', 'stream-json',
    ...(resume ? ['--session', sessionId] : []),
    ...addDirs.flatMap(dir => ['--add-dir', dir]),
  ]
}

// One headless round in `cwd`, the same contract as claude.mjs's runClaude:
// resolves { started, logFile, sessionId?, decision?, error? }. `sessionId` is
// only used with `resume`; a new round gets its id from Kimi. The prompt and
// the answer go next to `logFile` (.prompt.md, .decision.json).
export function runKimi({ prompt, sessionId, resume, addDirs = [], timeoutMs, cwd, logFile, nexts, onChild = () => {} }) {
  mkdirSync(dirname(logFile), { recursive: true })
  const base = logFile.replace(/\.log$/u, '')
  const promptFile = `${base}.prompt.md`
  const decisionFile = `${base}.decision.json`
  rmSync(decisionFile, { force: true })
  writeFileSync(promptFile, `${prompt.trimEnd()}\n\n${answerSection(decisionFile, nexts)}`)
  writeFileSync(logFile, `# kimi ${resume ? `--session ${sessionId}` : '(new session)'}\n\nPrompt: ${promptFile}\n\n## stderr\n\n`)
  const bin = resolveKimiBin()
  process.stdout.write(`Kimi 日志：${logFile}（最长 ${formatDuration(timeoutMs)}）\n`)
  const startedAt = Date.now()
  return new Promise(resolvePromise => {
    let stdout = ''
    let started = false
    let timedOut = false
    let settled = false
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolvePromise({ started, logFile, ...result }) } }
    const { file, args, shell } = command(bin, kimiArgs({ promptFile, sessionId, resume, addDirs }))
    // Unix: its own process group, so killTree can signal the whole group.
    const child = spawn(file, args, { cwd, shell, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32', env: process.env })
    child.on('spawn', () => { started = true })
    onChild(child)
    const timer = setTimeout(() => { timedOut = true; void killTree(child.pid) }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { process.stderr.write(chunk); appendFileSync(logFile, chunk) })
    child.on('close', code => {
      appendFileSync(logFile, `\n## stdout (exit ${code})\n\n${stdout}\n`)
      const id = sessionIdOf(stdout) ?? (resume ? sessionId : (started ? newestSession(cwd, startedAt) : null))
      if (timedOut) return finish({ sessionId: id, error: `超过 ${formatDuration(timeoutMs)} 没有结束，已终止` })
      const answer = readDecision(decisionFile, nexts)
      if (answer.decision) return finish({ sessionId: id, decision: answer.decision })
      const reply = lastReplyOf(stdout)
      const exit = code === 0 ? '' : `（kimi 以退出码 ${code} 结束）`
      finish({ sessionId: id, error: `${answer.error}${exit}${reply ? `；最后的回复：${reply.slice(0, 300)}` : ''}` })
    })
    child.on('error', error => finish({ error: `无法启动 kimi（${bin}）：${error.message}` }))
  })
}

// ---- handing over -------------------------------------------------------------

// Always possible: Remote Control does not need this terminal.
export const canHandover = () => true

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

// The Remote Control instance of this machine (the CLI's `kimi rc` or the
// desktop app's), from its lock file: { pid, url, … } or null.
export function remoteControlInfo({ home = kimiHome(), isAlive = alive } = {}) {
  try {
    const info = JSON.parse(readFileSync(join(home, 'server', 'rc.json'), 'utf8'))
    return info.url && isAlive(info.pid) ? info : null
  } catch {
    return null
  }
}

// Starts `kimi rc` in the background unless an instance runs already. It
// outlives this process: that is the point, the user takes over later.
// Resolves { url, started } or { error }.
export async function ensureRemoteControl({ cwd, logFile, waitMs = 60_000 }) {
  const running = remoteControlInfo()
  if (running) return { url: running.url, started: false }
  mkdirSync(dirname(logFile), { recursive: true })
  const fd = openSync(logFile, 'a')
  const { file, args, shell } = command(resolveKimiBin(), ['rc', '--no-open'])
  let exited = null
  try {
    const child = spawn(file, args, { cwd, shell, detached: true, stdio: ['ignore', fd, fd], windowsHide: true, env: process.env })
    child.on('exit', code => { exited = code ?? 1 })
    child.on('error', error => { exited = error.message })
    child.unref()
  } finally {
    closeSync(fd)
  }
  for (const deadline = Date.now() + waitMs; Date.now() < deadline;) {
    await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
    const info = remoteControlInfo()
    if (info) return { url: info.url, started: true }
    if (exited !== null) break
  }
  const output = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split(/\r?\n/u).slice(-5).join(' / ') : ''
  return { error: `Remote Control 没有启动${output ? `：${output.slice(0, 300)}` : ''}（日志 ${logFile}）。Remote Control 需要 Kimi 付费会员。` }
}

// Sent to the session before the user arrives, so its last message is what
// they have to decide rather than the wrapper's instructions.
export const HANDOVER_PROMPT = [
  '我稍后会在手机或电脑上接手这个会话。请先用简体中文简短交代：',
  '1. 需要我决定或处理的问题，每项写清选项、各自的后果和你的建议；',
  '2. 你已经做了什么（一两句）。',
  '直接按你刚才的结论回答，不要重新调查，也不要修改任何文件，等我答复后再动手。',
].join('\n')

// Before the failure mail: Remote Control up, its link on the session.
export async function prepareHandover(session, cwd, logsDir) {
  const remote = await ensureRemoteControl({ cwd, logFile: join(logsDir, 'kimi-rc.log') })
  if (remote.url) session.remoteUrl = remote.url
  else session.remoteError = remote.error
  return session
}

// After the mail: one headless round that writes the summary into the
// session, printed here too. Resolves its exit code.
export function handover(session, cwd) {
  process.stdout.write([
    '',
    `接管：Kimi 会话 ${session.id}，先让它整理需要你决定的事……`,
    '',
  ].join('\n'))
  return new Promise(resolvePromise => {
    const bin = resolveKimiBin()
    // Not on Windows through cmd.exe: the prompt has line breaks. The summary is
    // a convenience, the session is there either way.
    if (process.platform === 'win32' && !/\.exe$/iu.test(bin)) { printTakeover(session, cwd); resolvePromise(0); return }
    const child = spawn(bin, ['-p', HANDOVER_PROMPT, '--session', session.id], { cwd, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true })
    const timer = setTimeout(() => { void killTree(child.pid) }, 10 * 60_000)
    child.on('close', code => { clearTimeout(timer); printTakeover(session, cwd); resolvePromise(code ?? 1) })
    child.on('error', error => { clearTimeout(timer); process.stderr.write(`无法启动 kimi：${error.message}\n`); printTakeover(session, cwd); resolvePromise(1) })
  })
}

function printTakeover(session, cwd) {
  process.stdout.write(`\n${sessionLines({ session, handedOver: true, cwd }).join('\n')}\n`)
}

// The lines a failure mail ends with: how to open the session, on the phone or here.
export function sessionLines({ session, handedOver, cwd }) {
  const lines = [`接管 Kimi 会话（会话 ID ${session.id}）：`]
  if (session.remoteUrl) {
    lines.push(`  手机：打开 ${session.remoteUrl}，登录同一个 Kimi 账号，选这台电脑，在会话列表里找这个会话（工作目录 ${cwd}）。${handedOver ? '会话最后一条消息是需要你决定的事项。' : ''}电脑关机、休眠或断网时连不上。`)
  } else {
    if (session.remoteError) lines.push(`  ${session.remoteError}`)
    lines.push('  手机：先在电脑上运行 kimi rc，用手机打开它打印的链接，登录同一个 Kimi 账号，在会话列表里找这个会话。')
  }
  lines.push(`  电脑：在 ${cwd} 运行 kimi -r ${session.id}，或在 Kimi Code 桌面版的会话列表里打开它。`)
  lines.push('  同一个会话一次只在一处操作，换设备前先关掉另一处打开的它。')
  return lines
}

export const resumeCommand = session => `kimi -r ${session.id}`
