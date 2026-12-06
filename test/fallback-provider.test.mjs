import assert from 'node:assert/strict'
import test from 'node:test'
import { SESSION_NOTE } from '../src/fallback.mjs'
import { HEADLESS_NOTE, LABELS, PROMPTS, cliRound, prepareProvider, schemaAnswer } from '../src/fallback-provider.mjs'

const NEXTS = ['rerun', 'give-up']
const decision = { next: 'rerun', rootCause: '根因', summary: '经过', actionsTaken: [], userActions: [] }
const settings = provider => ({ provider, providerSource: '默认值', model: { providerID: 'p', id: 'm' }, modelSource: '默认值', agent: null, server: null })

test('the prompt parts: OpenCode keeps its wording and its answer file, the CLIs say they are headless and unguarded', () => {
  assert.deepEqual(Object.keys(PROMPTS), ['opencode', 'claude', 'kimi', 'agy'])
  assert.equal(PROMPTS.opencode.where, 'This is a fallback session on the user\'s OpenCode service, with nobody watching.')
  assert.equal(PROMPTS.opencode.takeoverWhere, 'from the paired phone or the desktop')
  assert.equal(PROMPTS.opencode.sessionNote, SESSION_NOTE)
  assert.equal(PROMPTS.opencode.enforced, true)
  assert.match(PROMPTS.opencode.answer({ slot: { file: '/r/a.json', nonce: 'n1' }, nexts: NEXTS }), /write exactly one JSON object to `\/r\/a\.json`[\s\S]*`nonce` is exactly `n1`/u)
  for (const id of ['claude', 'kimi', 'agy']) {
    assert.equal(PROMPTS[id].sessionNote, HEADLESS_NOTE)
    assert.equal(PROMPTS[id].enforced, false)
    assert.match(PROMPTS[id].where, /headless/u)
  }
  assert.doesNotMatch(HEADLESS_NOTE, /question tool/u, 'only OpenCode disables the question tool')
  assert.match(HEADLESS_NOTE, /auto-milestones/u)
  assert.match(PROMPTS.claude.answer({ nexts: NEXTS }), /JSON schema[\s\S]*`rerun`, `give-up`/u)
  assert.doesNotMatch(schemaAnswer({ nexts: NEXTS }), /tradeoffs/u)
  assert.match(schemaAnswer({ nexts: NEXTS, tradeoffs: true }), /`tradeoffs`/u)
  assert.equal(PROMPTS.kimi.answer({ nexts: NEXTS }), '', 'runKimi appends its own answer section')
  assert.deepEqual(LABELS, { opencode: 'OpenCode 兜底会话', claude: 'Claude 兜底会话', kimi: 'Kimi 兜底会话', agy: 'Antigravity 兜底会话' })
})

test('a CLI round: a new session first, resumed afterwards, the shape of runRound()', async () => {
  const calls = []
  const run = async request => { calls.push(request); return { started: true, sessionId: request.sessionId, decision, logFile: request.logFile } }
  const created = []
  const first = await cliRound(run, { prompt: 'p1', nexts: NEXTS, timeoutMs: 1000, logFile: '/l/1.log', create: { title: 'M22 修复', directory: '/repo', addDirs: ['/other'] }, onSession: session => created.push(session) })
  assert.equal(first.started, true)
  assert.equal(first.stopped, true, 'a CLI round has ended when it resolves')
  assert.deepEqual(first.decision, decision)
  assert.equal(first.session.title, 'M22 修复')
  assert.equal(first.session.directory, '/repo')
  assert.match(first.session.id, /^[0-9a-f-]{36}$/u)
  assert.equal(calls[0].resume, false)
  assert.equal(calls[0].cwd, '/repo')
  assert.deepEqual(calls[0].addDirs, ['/other'])
  assert.deepEqual(created, [first.session])
  const second = await cliRound(run, { prompt: 'p2', session: first.session, nexts: NEXTS, timeoutMs: 1000, logFile: '/l/2.log', onSession: session => created.push(session) })
  assert.equal(calls[1].resume, true)
  assert.equal(calls[1].sessionId, first.session.id)
  assert.equal(second.session.id, first.session.id)
  assert.equal(created.length, 1, 'onSession only for a new session')
})

test('a Kimi round reports its own session ID; failures and cancellation come back as errors', async () => {
  const kimi = await cliRound(async request => ({ started: true, sessionId: request.sessionId ?? 'session_abc', decision }), { prompt: 'p', nexts: NEXTS, timeoutMs: 1, logFile: '/l', create: { title: 't', directory: '/r' }, ownIds: false })
  assert.equal(kimi.session.id, 'session_abc')
  const failed = await cliRound(async () => ({ started: true, sessionId: 's', error: 'claude 以退出码 1 结束' }), { prompt: 'p', nexts: NEXTS, timeoutMs: 1, logFile: '/l', create: { directory: '/r' } })
  assert.equal(failed.error, 'claude 以退出码 1 结束')
  assert.equal(failed.decision, undefined)
  const never = await cliRound(async () => ({ started: false, error: '无法启动 claude' }), { prompt: 'p', nexts: NEXTS, timeoutMs: 1, logFile: '/l', create: { directory: '/r' } })
  assert.deepEqual([never.started, never.session, never.error], [false, null, '无法启动 claude'])
  const controller = new AbortController()
  const cancelled = await cliRound(async ({ onChild }) => { onChild({ pid: -1 }); controller.abort(); return { started: true, sessionId: 's', decision } }, { prompt: 'p', nexts: NEXTS, timeoutMs: 1, logFile: '/l', create: { directory: '/r' }, signal: controller.signal })
  assert.equal(cancelled.error, '已取消')
})

test('Claude and Kimi: their check decides, the handover before the mail changes nothing', async () => {
  const claude = await prepareProvider({ settings: settings('claude'), directory: '/repo', check: { claude: () => 'Claude Code 没有登录' } })
  assert.deepEqual([claude.id, claude.label, claude.problem], ['claude', 'Claude 兜底会话', 'Claude Code 没有登录'])
  assert.equal(claude.prompt, PROMPTS.claude)
  const ready = await prepareProvider({ settings: settings('claude'), directory: '/repo', check: { claude: () => null } })
  assert.equal(ready.problem, null)
  const session = { id: 's-1', title: 'M22 修复', directory: '/repo' }
  assert.deepEqual(await ready.handover({ session, logFile: '/repo/.milestone-logs/h.log' }), { summary: null, error: null, stopped: true, title: 'M22 修复' })
  assert.match(ready.sessionLines({ session }).join('\n'), /claude --resume s-1/u)
  const kimi = await prepareProvider({ settings: settings('kimi'), directory: '/repo', check: { kimi: () => null } })
  assert.deepEqual([kimi.id, kimi.problem, kimi.describe], ['kimi', null, 'Kimi Code（kimi -p）'])
  assert.match(kimi.sessionLines({ session, handedOver: { stopped: true } }).join('\n'), /kimi -r s-1/u)
})
