import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  agyArgs, checkAgy, ensureRemoteControl, handoverArgs, MAX_INLINE_PROMPT_CHARS, parseAgyOutput,
  parseRemoteControlStatus, prepareAgyPrompt, prepareHandover, resolveAgyBin, sessionLines, validateAgyEffort,
} from '../src/agy.mjs'

test('resolveAgyBin honors AGY_BIN, finds agy.exe or agy.cmd shim on Windows, and returns agy on Unix', () => {
  assert.equal(resolveAgyBin({ env: { AGY_BIN: '/custom/agy' }, platform: 'win32' }), '/custom/agy')
  assert.equal(resolveAgyBin({ env: {}, platform: 'linux' }), 'agy')
  assert.equal(
    resolveAgyBin({
      env: { PATH: 'C:\\bin;C:\\tools' }, platform: 'win32',
      exists: path => path === join('C:\\tools', 'agy.exe'),
    }),
    join('C:\\tools', 'agy.exe'),
  )
  assert.equal(
    resolveAgyBin({
      env: { PATH: 'C:\\shims' }, platform: 'win32',
      exists: path => path === join('C:\\shims', 'agy.cmd') || path === join('C:\\shims', 'bin\\agy.exe'),
      read: () => '@echo off\r\n"%~dp0\\bin\\agy.exe" %*\r\n',
    }),
    join('C:\\shims', 'bin\\agy.exe'),
  )
  assert.throws(() => resolveAgyBin({ env: { PATH: 'C:\\empty' }, platform: 'win32', exists: () => false }), /找不到 agy\.exe/u)
})

test('validateAgyEffort accepts valid efforts and rejects invalid ones', () => {
  assert.equal(validateAgyEffort(null), null)
  assert.equal(validateAgyEffort(''), null)
  assert.equal(validateAgyEffort('XHIGH'), 'xhigh')
  assert.throws(() => validateAgyEffort('turbo', 'AGY_EFFORT'), /AGY_EFFORT 只能是/u)
})

test('checkAgy checks version and login status via agy usage', () => {
  assert.equal(checkAgy({ env: { AGY_BIN: 'agy' }, platform: 'linux', spawner: () => ({ status: 0, stdout: '1.5.25' }) }), null)
  assert.match(
    checkAgy({ env: { AGY_BIN: 'agy' }, platform: 'linux', spawner: (_b, args) => ({ status: args[0] === '--version' ? 1 : 0 }) }),
    /无法运行/u,
  )
  assert.match(
    checkAgy({ env: { AGY_BIN: 'agy' }, platform: 'linux', spawner: (_b, args) => ({ status: args[0] === 'usage' ? 1 : 0 }) }),
    /尚未登录/u,
  )
})

test('agyArgs always places -p <prompt> last and supports model, effort, schema, resume and addDirs', () => {
  const args = agyArgs({
    prompt: 'hello world',
    sessionId: 'conv-1',
    resume: true,
    model: 'gemini-4-neon-xhigh',
    effort: 'high',
    addDirs: ['/extra/a', '/extra/b'],
    schema: { type: 'object' },
  })
  assert.deepEqual(args.slice(-2), ['-p', 'hello world'])
  assert.ok(args.includes('--output-format'))
  assert.ok(args.includes('--disable-slash-commands'))
  assert.ok(args.includes('--dangerously-skip-permissions'))
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon-xhigh')
  assert.equal(args[args.indexOf('--effort') + 1], 'high')
  assert.equal(args[args.indexOf('-r') + 1], 'conv-1')
  assert.equal(args[args.indexOf('--json-schema') + 1], '{"type":"object"}')
  assert.deepEqual(args.filter((item, i) => args[i - 1] === '--add-dir'), ['/extra/a', '/extra/b'])
})

test('prepareAgyPrompt keeps short prompts inline and stages large prompts to a file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-prompt-'))
  try {
    const logFile = join(dir, 'turn.log')
    const short = prepareAgyPrompt('short prompt', logFile)
    assert.equal(short.promptArg, 'short prompt')
    assert.equal(short.promptFile, null)
    assert.deepEqual(short.extraAddDirs, [])

    const bigText = 'x'.repeat(MAX_INLINE_PROMPT_CHARS + 100)
    const staged = prepareAgyPrompt(bigText, logFile)
    assert.ok(staged.promptFile && existsSync(staged.promptFile))
    assert.equal(readFileSync(staged.promptFile, 'utf8'), bigText)
    assert.match(staged.promptArg, /turn\.log\.prompt\.md/u)
    assert.deepEqual(staged.extraAddDirs, [dir])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseAgyOutput handles free-form response, structured decision, JSON-in-response fallback, and errors', () => {
  const free = parseAgyOutput(JSON.stringify({ conversation_id: 'c1', status: 'SUCCESS', response: 'APPROVED\n\nAll good.\n' }))
  assert.equal(free.error, undefined)
  assert.equal(free.sessionId, 'c1')
  assert.match(free.response, /^APPROVED/u)

  const validDecision = { next: 'rerun', rootCause: '原因', summary: '总结', actionsTaken: ['修了'], userActions: [] }
  const structured = parseAgyOutput(
    JSON.stringify({ conversation_id: 'c2', status: 'SUCCESS', response: '{}', structured_output: validDecision }),
    { nexts: ['rerun', 'give-up'] },
  )
  assert.equal(structured.error, undefined)
  assert.equal(structured.sessionId, 'c2')
  assert.deepEqual(structured.decision, validDecision)

  const fenced = parseAgyOutput(
    JSON.stringify({ conversation_id: 'c3', status: 'SUCCESS', response: `\`\`\`json\n${JSON.stringify(validDecision)}\n\`\`\`` }),
    { nexts: ['rerun', 'give-up'] },
  )
  assert.equal(fenced.error, undefined)
  assert.deepEqual(fenced.decision, validDecision)

  const errStatus = parseAgyOutput(JSON.stringify({ conversation_id: '', status: 'ERROR', error: 'quota exceeded' }))
  assert.match(errStatus.error, /quota exceeded/u)

  const badNext = parseAgyOutput(
    JSON.stringify({ conversation_id: 'c4', status: 'SUCCESS', structured_output: { ...validDecision, next: 'unknown' } }),
    { nexts: ['rerun', 'give-up'] },
  )
  assert.match(badNext.error, /结论格式不对/u)

  const garbage = parseAgyOutput('not json at all')
  assert.match(garbage.error, /没有输出可解析的 JSON/u)
})

test('parseRemoteControlStatus and ensureRemoteControl handle Windows daemon output and auto-start', async () => {
  const runningOut = [
    'TaskName:                             \\AntigravityCliDaemon',
    'Status:                               Running',
    'Last Run Time:                        2026/12/7 12:18:33',
    'Instance name: desktop-pc-void-axis (find it at https://antigravity.google.com)',
  ].join('\n')
  assert.deepEqual(parseRemoteControlStatus(runningOut), {
    running: true,
    instanceName: 'desktop-pc-void-axis',
    url: 'https://antigravity.google.com',
  })

  const stoppedOut = [
    'Daemon status: not registered',
    'Instance name: not assigned yet; the daemon generates one on its first start.',
  ].join('\n')
  assert.deepEqual(parseRemoteControlStatus(stoppedOut), {
    running: false,
    instanceName: null,
    url: null,
  })

  // Already running: does not invoke `start`
  const calls1 = []
  const already = ensureRemoteControl({
    env: { AGY_BIN: 'agy' }, platform: 'linux',
    spawner: (_b, args) => { calls1.push(args); return { status: 0, stdout: runningOut, stderr: '' } },
  })
  assert.equal(already.running, true)
  assert.equal(already.started, false)
  assert.equal(already.instanceName, 'desktop-pc-void-axis')
  assert.deepEqual(calls1, [['remote-control', 'status']])

  // Not running -> starts daemon -> re-checks status
  let started = false
  const autoStarted = ensureRemoteControl({
    env: { AGY_BIN: 'agy' }, platform: 'linux',
    spawner: (_b, args) => {
      if (args[1] === 'start') { started = true; return { status: 0, stdout: 'started', stderr: '' } }
      return { status: 0, stdout: started ? runningOut : stoppedOut, stderr: '' }
    },
  })
  assert.equal(autoStarted.running, true)
  assert.equal(autoStarted.started, true)
  assert.equal(autoStarted.instanceName, 'desktop-pc-void-axis')

  const session = { id: 'conv-42', directory: '/repo' }
  await prepareHandover(session, {
    env: { AGY_BIN: 'agy' }, platform: 'linux',
    spawner: () => ({ status: 0, stdout: runningOut, stderr: '' }),
  })
  assert.equal(session.remoteInstance, 'desktop-pc-void-axis')
  assert.equal(session.remoteUrl, 'https://antigravity.google.com')
})

test('handoverArgs and sessionLines format headless summary and remote-control takeover details', () => {
  const args = handoverArgs({ id: 'conv-42', title: 'M12' }, { model: 'gemini-4-carbon-high' })
  assert.ok(args.includes('-r'))
  assert.equal(args[args.indexOf('-r') + 1], 'conv-42')
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-carbon-high')
  assert.equal(args.at(-2), '-p')

  const withRemote = sessionLines({
    session: { id: 'conv-42', remoteInstance: 'desktop-pc-void-axis', remoteUrl: 'https://antigravity.google.com' },
    handedOver: true,
    cwd: '/repo',
  })
  assert.ok(withRemote.some(line => line.includes('desktop-pc-void-axis') && line.includes('https://antigravity.google.com')))
  assert.ok(withRemote.some(line => line.includes('agy -r conv-42')))

  const withoutRemote = sessionLines({ session: { id: 'conv-42', remoteError: '启动失败' }, handedOver: false, cwd: '/repo' })
  assert.ok(withoutRemote.some(line => line.includes('agy remote-control start')))
})
