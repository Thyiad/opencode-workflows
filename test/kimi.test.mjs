import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_FIXER, fixerFor, fixerId } from '../src/fixer.mjs'
import {
  answerSection, kimiArgs, kimiVersionSupported, lastReplyOf, readDecision, remoteControlInfo, resumeCommand, sessionIdOf, sessionLines,
} from '../src/kimi.mjs'

const NEXTS = ['rerun', 'give-up']
const answer = next => ({ next, rootCause: '根因', summary: '经过', actionsTaken: ['做了一件事'], userActions: [] })

// What `kimi -p … --output-format stream-json` prints, trimmed.
const STREAM = [
  '{"role":"meta","type":"system.version","version":"2.6.2"}',
  '{"role":"assistant","content":"","tool_calls":[{"type":"function","id":"t1","function":{"name":"WriteFile","arguments":"{}"}}]}',
  '{"role":"tool","tool_call_id":"t1","content":"ok"}',
  '{"role":"meta","type":"turn.step.retrying","attempt":1}',
  '{"role":"assistant","content":"结论已写入。"}',
  '{"role":"meta","type":"session.resume_hint","session_id":"session_abc","command":"kimi -r session_abc"}',
  '',
].join('\n')

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'kimi-test-'))
}

test('the fixer: kimi by default, claude on request, anything else refused', () => {
  assert.equal(DEFAULT_FIXER, 'kimi')
  assert.equal(fixerId(undefined), 'kimi')
  assert.equal(fixerId(' Claude '), 'claude')
  assert.throws(() => fixerId('codex'), /--fixer 只能是 kimi 或 claude（收到：codex）/u)
  const kimi = fixerFor('kimi')
  assert.equal(kimi.name, 'Kimi')
  assert.equal(kimi.interactiveHandover, false)
  assert.equal(kimi.canHandover(), true)
  const claude = fixerFor('claude')
  assert.equal(claude.interactiveHandover, true)
  assert.equal(claude.resumeCommand({ id: 's-1', title: 'M1 待处理' }), 'claude --resume s-1 --remote-control "M1 待处理"')
})

test('kimi version: 2.6.0 or later', () => {
  assert.equal(kimiVersionSupported('2.6.2'), true)
  assert.equal(kimiVersionSupported('kimi, version 3.0.0'), true)
  assert.equal(kimiVersionSupported('2.5.9'), false)
  assert.equal(kimiVersionSupported(''), false)
})

test('kimi arguments: a short -p pointing to the prompt file, stream-json, --session only to resume', () => {
  assert.deepEqual(kimiArgs({ promptFile: '/logs/x.prompt.md', sessionId: 'ignored', resume: false }),
    ['-p', 'Read the file /logs/x.prompt.md in full and carry out the task it describes.', '--output-format', 'stream-json'])
  assert.deepEqual(kimiArgs({ promptFile: '/p.md', sessionId: 'session_abc', resume: true, addDirs: ['/other'] }).slice(3),
    ['stream-json', '--session', 'session_abc', '--add-dir', '/other'])
})

test('the answer section names the file and the allowed values', () => {
  const text = answerSection('/logs/x.decision.json', NEXTS)
  assert.match(text, /JSON object to `\/logs\/x\.decision\.json`/u)
  assert.match(text, /`next`: one of `rerun`, `give-up`/u)
})

test('stream-json output: the session id and the last reply, other lines ignored', () => {
  assert.equal(sessionIdOf(STREAM), 'session_abc')
  assert.equal(lastReplyOf(STREAM), '结论已写入。')
  assert.equal(sessionIdOf('not json\n{broken'), null)
  assert.equal(lastReplyOf(''), '')
})

test('the decision file: missing, not JSON, malformed, or a valid answer', () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'x.decision.json')
    assert.match(readDecision(file, NEXTS).error, /没有写结论文件/u)
    writeFileSync(file, '{')
    assert.match(readDecision(file, NEXTS).error, /不是 JSON/u)
    writeFileSync(file, JSON.stringify(answer('accept')))
    assert.match(readDecision(file, NEXTS).error, /结论格式不对/u)
    writeFileSync(file, JSON.stringify(answer('give-up')))
    assert.deepEqual(readDecision(file, NEXTS), { decision: answer('give-up') })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Remote Control: the lock file counts only while its process lives', () => {
  const home = tempDir()
  try {
    assert.equal(remoteControlInfo({ home, isAlive: () => true }), null)
    mkdirSync(join(home, 'server'))
    writeFileSync(join(home, 'server', 'rc.json'), JSON.stringify({ pid: 42, url: 'https://code-rc.kimi.com/devices/d/' }))
    assert.equal(remoteControlInfo({ home, isAlive: pid => pid === 42 }).url, 'https://code-rc.kimi.com/devices/d/')
    assert.equal(remoteControlInfo({ home, isAlive: () => false }), null)
    writeFileSync(join(home, 'server', 'rc.json'), '{')
    assert.equal(remoteControlInfo({ home, isAlive: () => true }), null)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('takeover lines: the phone link when Remote Control runs, how to start it when not', () => {
  const linked = sessionLines({ session: { id: 'session_abc', remoteUrl: 'https://rc/x' }, handedOver: true, cwd: '/repo' }).join('\n')
  assert.match(linked, /接管 Kimi 会话（会话 ID session_abc）/u)
  assert.match(linked, /手机：打开 https:\/\/rc\/x[\s\S]*最后一条消息是需要你决定的事项/u)
  assert.match(linked, /电脑：在 \/repo 运行 kimi -r session_abc/u)
  const unlinked = sessionLines({ session: { id: 'session_abc', remoteError: 'Remote Control 没有启动' }, handedOver: false, cwd: '/repo' }).join('\n')
  assert.match(unlinked, /Remote Control 没有启动\n {2}手机：先在电脑上运行 kimi rc/u)
  assert.doesNotMatch(unlinked, /最后一条消息/u)
  assert.equal(resumeCommand({ id: 'session_abc' }), 'kimi -r session_abc')
})
