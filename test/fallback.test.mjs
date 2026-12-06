import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_FALLBACK_MODEL, FALLBACK_PROVIDERS, SUMMARY_RULES, apiClient, connect, decisionSlot, fallbackSettings, handover, humanRules, modelProblem, parseModel,
  prepareFallback, providerId, recordSession, runRound, sessionEnvironment, sessionLines, sessionTitle, stopSession, unattendedRules, validateDecision,
} from '../src/fallback.mjs'
import { answerOf, startFakeOpenCode, writeAnswer, writeRegistration } from './fake-opencode-server.mjs'

const NEXTS = ['accept', 'review', 'resume', 'give-up']
const TIMING = { pollMs: 15, cancelWaitMs: 1_000 }
const decision = (next, extra = {}) => ({ next, rootCause: `根因-${next}`, summary: `经过-${next}`, actionsTaken: ['做了'], userActions: [], ...extra })
const MODEL = parseModel(DEFAULT_FALLBACK_MODEL)

function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fallback-')))
  mkdirSync(join(dir, 'repo'))
  return { dir, repo: join(dir, 'repo'), state: join(dir, 'state'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

// A connected client and the arguments of one round in `repo`.
async function setUp(onPrompt, options = {}) {
  const fake = await startFakeOpenCode({ onPrompt, ...options })
  const space = scratch()
  const endpoint = await connect({ server: { url: fake.url, source: 'test' }, env: { OPENCODE_PASSWORD: fake.password }, file: join(space.state, 'none.json') })
  const api = apiClient(endpoint)
  const round = (overrides = {}) => {
    const slot = overrides.slot ?? decisionSlot(join(space.repo, '.milestone-logs', 'fallback', 'run-1', overrides.task ?? '22-x'), overrides.number ?? 1)
    return {
      api, slot, nexts: NEXTS, timeoutMs: 5_000, timing: TIMING, echo: null,
      logFile: join(space.repo, '.milestone-logs', `fallback-${overrides.task ?? '22-x'}-${overrides.number ?? 1}.log`),
      prompt: `fix it\n\nwrite exactly one JSON object to \`${slot.file}\` with the write tool\n\`nonce\` is exactly \`${slot.nonce}\`.`,
      create: {
        title: 'HARNESS · M22 实现失败兜底 · 11-15 09:30', directory: space.repo, model: MODEL, agent: null,
        metadata: { source: 'opencode-workflows' }, permissions: unattendedRules({ directory: space.repo, protect: ['specs/**/plan.md'] }),
        environment: { PATH: '/usr/bin', HARNESS_DB: 'secret-db' },
      },
      ...overrides,
    }
  }
  return { fake, space, endpoint, api, round, done: async () => { await fake.close(); space.cleanup() } }
}

// ---- settings ----------------------------------------------------------------

test('the model: --fallback-model, then the environment, then config.env, then the default', () => {
  const user = { FALLBACK_MODEL: 'user/model-a', FALLBACK_AGENT: 'build' }
  const env = { OPENCODE_WORKFLOWS_FALLBACK_MODEL: 'env/model-b' }
  assert.deepEqual(fallbackSettings({ flags: { model: 'flag/model-c#high' }, env, user }).model, { providerID: 'flag', id: 'model-c', variant: 'high' })
  assert.equal(fallbackSettings({ flags: { model: 'flag/model-c' }, env, user }).modelSource, '--fallback-model')
  assert.deepEqual(fallbackSettings({ env, user }).model, { providerID: 'env', id: 'model-b' })
  assert.match(fallbackSettings({ env, user }).modelSource, /OPENCODE_WORKFLOWS_FALLBACK_MODEL/u)
  assert.deepEqual(fallbackSettings({ env: {}, user }).model, { providerID: 'user', id: 'model-a' })
  assert.equal(fallbackSettings({ env: {}, user }).modelSource, 'config.env 的 FALLBACK_MODEL')
  assert.equal(fallbackSettings({ env: {}, user }).agent, 'build')
  const defaults = fallbackSettings({ env: {}, user: {} })
  assert.deepEqual(defaults.model, { providerID: 'gogogo', id: 'claude-opus-5-5' })
  assert.equal(defaults.modelSource, '默认值')
  assert.equal(defaults.agent, null)
  assert.equal(defaults.server, null)
  // A model id may hold slashes: the provider is the first part.
  assert.deepEqual(parseModel('openrouter/anthropic/claude'), { providerID: 'openrouter', id: 'anthropic/claude' })
  assert.throws(() => fallbackSettings({ flags: { model: 'no-provider' }, env: {} }), /provider\/model/u)
})

test('who falls back: --fallback-provider, then the environment, then config.env, else opencode', () => {
  assert.deepEqual(FALLBACK_PROVIDERS, ['opencode', 'claude', 'kimi', 'agy'])
  const defaults = fallbackSettings({ env: {}, user: {} })
  assert.deepEqual([defaults.provider, defaults.providerSource], ['opencode', '默认值'])
  assert.deepEqual([fallbackSettings({ env: {}, user: { FALLBACK_PROVIDER: ' Kimi ' } }).provider], ['kimi'])
  assert.equal(fallbackSettings({ env: { OPENCODE_WORKFLOWS_FIXER: 'claude' }, user: { FALLBACK_PROVIDER: 'kimi' } }).provider, 'claude', 'the kimi branch\'s variable still works')
  assert.equal(fallbackSettings({ env: { OPENCODE_WORKFLOWS_FALLBACK_PROVIDER: 'kimi', OPENCODE_WORKFLOWS_FIXER: 'claude' } }).provider, 'kimi')
  const flagged = fallbackSettings({ flags: { provider: 'claude' }, env: { OPENCODE_WORKFLOWS_FALLBACK_PROVIDER: 'kimi' } })
  assert.deepEqual([flagged.provider, flagged.providerSource], ['claude', '--fallback-provider'])
  assert.throws(() => fallbackSettings({ env: {}, user: { FALLBACK_PROVIDER: 'codex' } }), /config\.env 的 FALLBACK_PROVIDER：兜底只能是 opencode、claude、kimi、agy（收到：codex）/u)
  assert.equal(providerId('OpenCode'), 'opencode')
})

test('the service: --opencode-server, then OPENCODE_WORKFLOWS_SERVER, then config.env, else the registered background service', () => {
  const env = { OPENCODE_WORKFLOWS_SERVER: 'http://127.0.0.1:2' }
  assert.deepEqual(fallbackSettings({ flags: { server: 'http://127.0.0.1:1' }, env }).server, { url: 'http://127.0.0.1:1', source: '--opencode-server' })
  assert.match(fallbackSettings({ env }).server.source, /OPENCODE_WORKFLOWS_SERVER/u)
  assert.deepEqual(fallbackSettings({ env: {}, user: { OPENCODE_SERVER: 'http://127.0.0.1:3' } }).server, { url: 'http://127.0.0.1:3', source: 'config.env 的 OPENCODE_SERVER' })
  assert.equal(fallbackSettings({ env: {} }).server, null)
})

test('connect: the registered background service with its password, never another one', async () => {
  const fake = await startFakeOpenCode({ password: 'registered-secret' })
  const space = scratch()
  try {
    const file = join(space.state, 'opencode', 'service.json')
    await assert.rejects(connect({ env: {}, file }), /找不到 OpenCode 后台服务的登记[\s\S]*打开 OpenCode 桌面端/u)
    writeRegistration(space.state, { url: fake.url, password: fake.password, pid: fake.pid })
    const endpoint = await connect({ env: { XDG_STATE_HOME: space.state } })
    assert.equal(endpoint.url, fake.url)
    assert.equal(endpoint.version, '2.2.7')
    assert.equal(endpoint.explicit, false)
    assert.equal(fake.state.requests.at(-1).authorization, `Basic ${Buffer.from('opencode:registered-secret').toString('base64')}`)
    // A registration that no longer matches the answering process is not trusted.
    writeRegistration(space.state, { url: fake.url, password: fake.password, pid: 1 })
    await assert.rejects(connect({ env: { XDG_STATE_HOME: space.state } }), /不是正在 .* 应答的进程/u)
    // Naming the registered service explicitly reuses its password.
    const named = await connect({ server: { url: `${fake.url}/`, source: '--opencode-server' }, env: { XDG_STATE_HOME: space.state } })
    assert.equal(named.explicit, true)
    writeRegistration(space.state, { url: 'http://127.0.0.1:9', password: 'other', pid: 1 })
    await assert.rejects(connect({ server: { url: fake.url, source: '--opencode-server' }, env: { XDG_STATE_HOME: space.state } }), /拒绝了认证[\s\S]*OPENCODE_PASSWORD/u)
    assert.ok(await connect({ server: { url: fake.url, source: 'x' }, env: { XDG_STATE_HOME: space.state, OPENCODE_SERVER_PASSWORD: 'registered-secret' } }))
    await assert.rejects(connect({ server: { url: 'http://opencode:pw@127.0.0.1:1', source: 'x' }, env: {} }), /不要把密码写进/u)
    await assert.rejects(connect({ server: { url: 'http://127.0.0.1:1', source: '--opencode-server' }, env: {} }), /连不上 OpenCode 服务 http:\/\/127\.0\.0\.1:1/u)
  } finally {
    await fake.close()
    space.cleanup()
  }
})

test('connect refuses a service older than the API it needs; the model must exist and be enabled', async () => {
  const old = await startFakeOpenCode({ version: '2.0.18' })
  const fake = await startFakeOpenCode()
  try {
    await assert.rejects(connect({ server: { url: old.url, source: 'x' }, env: { OPENCODE_PASSWORD: old.password } }), /版本 2\.0\.18 太旧/u)
    const api = apiClient(await connect({ server: { url: fake.url, source: 'x' }, env: { OPENCODE_PASSWORD: fake.password } }))
    assert.equal(await modelProblem(api, MODEL, '/repo'), null)
    assert.equal(fake.state.requests.at(-1).query['location[directory]'], '/repo')
    assert.match(await modelProblem(api, parseModel('gogogo/nope'), '/repo'), /没有模型 gogogo\/nope/u)
    assert.match(await modelProblem(api, parseModel('off/disabled-model'), '/repo'), /被禁用/u)
    const prepared = await prepareFallback({ settings: { model: parseModel('gogogo/nope'), server: { url: fake.url, source: 'x' } }, directory: '/repo', env: { OPENCODE_PASSWORD: fake.password } })
    assert.match(prepared.problem, /没有模型/u)
    const unreachable = await prepareFallback({ settings: { model: MODEL, server: { url: 'http://127.0.0.1:1', source: 'x' } }, directory: '/repo', env: {} })
    assert.match(unreachable.problem, /连不上/u)
  } finally {
    await old.close()
    await fake.close()
  }
})

// ---- rules -------------------------------------------------------------------

test('permissions: denials while unattended, asks for the user, nothing at all for the summary', () => {
  const work = join(tmpdir(), 'work').split(sep).join('/')
  const directory = `${work}/app`
  const rules = unattendedRules({ directory, protect: ['specs/**/plan.md', '../lib/docs/API.md'] })
  const has = (action, resource, effect) => rules.some(rule => rule.action === action && rule.resource === resource && rule.effect === effect)
  assert.ok(has('question', '*', 'deny'))
  assert.ok(has('subagent', '*', 'deny'), 'no subagent while unattended: its session would not be followed or stopped')
  assert.ok(has('shell', 'git commit *', 'deny') && has('shell', 'git push *', 'deny') && has('shell', 'git reset *', 'deny'))
  assert.ok(has('shell', 'run-milestones-auto *', 'deny') && has('shell', 'opencode *', 'deny'), 'no recursion into the workflows')
  assert.ok(has('edit', 'specs/*/plan.md', 'deny') && has('edit', `${directory}/specs/*/plan.md`, 'deny'))
  assert.ok(has('edit', `${work}/lib/docs/API.md`, 'deny'))
  assert.ok(!rules.some(rule => rule.action === '*' || rule.effect === 'allow'), 'nothing is allowed beyond the agent\'s own rules')
  const scoped = unattendedRules({ directory, editable: ['specs/35-foo/plan.md'], answerDir: `${directory}/.plan-refine-logs/fallback/run/35-foo` })
  assert.deepEqual(scoped.filter(rule => rule.action === 'edit').map(rule => `${rule.effect} ${rule.resource}`).slice(0, 3),
    ['deny *', 'allow specs/35-foo/plan.md', `allow ${directory}/specs/35-foo/plan.md`])
  assert.ok(scoped.some(rule => rule.resource === '.plan-refine-logs/fallback/run/35-foo/*' && rule.effect === 'allow'))
  const human = humanRules({ directory, protect: ['specs/**/plan.md'] })
  assert.ok(human.every(rule => rule.effect === 'ask'))
  assert.ok(!human.some(rule => rule.action === 'question' || rule.action === 'subagent'), 'handed over: questions and subagents follow the agent\'s own rules again')
  assert.ok(scoped.some(rule => rule.action === 'subagent' && rule.effect === 'deny'))
  assert.ok(!humanRules({ directory, editable: ['specs/35-foo/plan.md'] }).some(rule => rule.action === 'subagent'))
  assert.deepEqual(SUMMARY_RULES, [{ action: '*', resource: '*', effect: 'deny' }])
})

test('the session environment carries PATH and the declared variables only', () => {
  assert.deepEqual(sessionEnvironment(['DB_URL', 'MISSING'], { PATH: '/bin', DB_URL: 'x', SMTP_PASS: 'never', OPENCODE_PASSWORD: 'never' }), { PATH: '/bin', DB_URL: 'x' })
  assert.deepEqual(sessionEnvironment([], { Path: 'C:\\bin' }), { Path: 'C:\\bin' })
})

test('the decision: the round\'s nonce, a known next, the text fields and nothing else', () => {
  const value = { nonce: 'n1', ...decision('review') }
  assert.equal(validateDecision(value, NEXTS, 'n1'), null)
  assert.match(validateDecision(value, NEXTS, 'n2'), /nonce/u)
  assert.match(validateDecision({ ...value, next: 'merge' }, NEXTS, 'n1'), /next 不是/u)
  assert.match(validateDecision({ ...value, rootCause: ' ' }, NEXTS, 'n1'), /rootCause 为空/u)
  assert.match(validateDecision({ ...value, userActions: 'x' }, NEXTS, 'n1'), /userActions/u)
  assert.match(validateDecision({ ...value, extra: 1 }, NEXTS, 'n1'), /多出了字段/u)
  assert.match(validateDecision([], NEXTS, 'n1'), /不是一个 JSON 对象/u)
  const slots = [decisionSlot('/logs/run-1/22-x', 1), decisionSlot('/logs/run-1/22-x', 2)]
  assert.notEqual(slots[0].file, slots[1].file)
  assert.notEqual(slots[0].nonce, slots[1].nonce)
  assert.match(sessionTitle({ repo: 'HARNESS', label: 'M22', purpose: '实现失败兜底', date: new Date(2026, 10, 15, 9, 5) }), /^HARNESS · M22 实现失败兜底 · 11-15 09:05$/u)
})

// ---- rounds against the fake service --------------------------------------------

test('a round creates the session on the service, keeps its real ID at once and reads the decision', async () => {
  const seen = []
  const { fake, api, round, space, done } = await setUp(async ({ session, text }) => {
    seen.push(session.id)
    writeAnswer(text, decision('review'))
    return { reply: '已修复并写好结论。' }
  })
  try {
    const kept = []
    const args = round({ onSession: session => kept.push({ ...session }) })
    const result = await runRound(args)
    assert.equal(result.error, undefined, result.error)
    assert.equal(result.started, true)
    assert.equal(result.stopped, true)
    assert.deepEqual(result.decision, decision('review'))
    // The ID is the one the service made, not one this side guessed.
    assert.match(result.session.id, /^ses_fake/u)
    assert.deepEqual(kept.map(item => item.id), [result.session.id])
    assert.deepEqual(seen, [result.session.id])
    const created = fake.session(result.session.id)
    assert.equal(created.title, 'HARNESS · M22 实现失败兜底 · 11-15 09:30')
    assert.equal(created.directory, space.repo)
    assert.deepEqual(created.model, MODEL)
    assert.ok(created.permissions.some(rule => rule.action === 'question' && rule.effect === 'deny'))
    assert.deepEqual(created.environment, { PATH: '/usr/bin', HARNESS_DB: 'secret-db' })
    const log = readFileSync(args.logFile, 'utf8')
    assert.match(log, /已修复并写好结论/u)
    assert.doesNotMatch(log, /secret-db|test-password/u, 'neither variable values nor the password reach the log')
    // A later round continues the same session.
    const second = round({ number: 2, session: result.session })
    const again = await runRound(second)
    assert.equal(again.session.id, result.session.id)
    assert.equal(fake.state.sessions.size, 1)
    assert.equal(fake.session(result.session.id).prompts.length, 2)
    assert.deepEqual(again.decision, decision('review'))
    assert.equal(fake.state.deletedSessions.length, 0)
  } finally {
    await done()
  }
})

test('two tasks at once get two sessions and never read each other\'s answers', async () => {
  const { fake, round, api, done } = await setUp(async ({ text }) => {
    await new Promise(resolve => setTimeout(resolve, 30))
    writeAnswer(text, decision(/22-x/u.test(answerOf(text).file) ? 'review' : 'give-up'))
    return {}
  })
  try {
    const [first, second] = await Promise.all([runRound(round({ task: '22-x' })), runRound(round({ task: '23-y' }))])
    assert.notEqual(first.session.id, second.session.id)
    assert.equal(first.decision.next, 'review')
    assert.equal(second.decision.next, 'give-up')
    assert.equal(fake.state.sessions.size, 2)
  } finally {
    await done()
  }
})

test('no usable answer is never a decision: missing, malformed, stale, a failed turn, no session', async () => {
  let mode = 'missing'
  const { round, fake, done } = await setUp(async ({ text, session, fake: helpers }) => {
    const { file } = answerOf(text)
    if (mode === 'malformed') writeFileSync(file, '{ nope')
    if (mode === 'stale') writeFileSync(file, JSON.stringify({ nonce: 'an-older-round', ...decision('accept') }))
    if (mode === 'failed') {
      writeAnswer(text, decision('accept'))
      throw new Error('provider returned 401')
    }
    return {}
  })
  try {
    let result = await runRound(round())
    assert.match(result.error, /没有写出结论文件/u)
    assert.ok(result.session.id, 'the session is still kept for the user')
    mode = 'malformed'
    result = await runRound(round({ number: 2 }))
    assert.match(result.error, /不是合法的 JSON/u)
    mode = 'stale'
    result = await runRound(round({ number: 3 }))
    assert.match(result.error, /nonce/u)
    mode = 'failed'
    result = await runRound(round({ number: 4 }))
    assert.match(result.error, /以失败结束：provider returned 401/u)
    assert.equal(result.decision, undefined)
    // A file left over from before the round does not count either: it is removed first.
    mode = 'missing'
    const slot = decisionSlot(join(fake.state.sessions.values().next().value.directory, 'answers'), 9)
    mkdirSync(join(slot.file, '..'), { recursive: true })
    writeFileSync(slot.file, JSON.stringify({ nonce: slot.nonce, ...decision('accept') }))
    result = await runRound(round({ slot }))
    assert.match(result.error, /没有写出结论文件/u)
  } finally {
    await done()
  }
  const broken = await setUp(async () => ({}), { models: [] })
  try {
    const failing = broken.round({ api: async (method, path) => { if (method === 'POST' && path === '/api/session') throw new Error('POST /api/session 返回 500：boom'); return broken.api(method, path) } })
    const result = await runRound(failing)
    assert.equal(result.started, false)
    assert.equal(result.session, null)
    assert.match(result.error, /没能在 OpenCode 服务上创建兜底会话：.*boom/u)
  } finally {
    await broken.done()
  }
})

test('a timeout cancels only this session\'s execution, confirms it, and keeps the session and the others', async () => {
  const { fake, round, done } = await setUp(async ({ session, turn, fake: helpers, text }) => {
    if (/other task/u.test(text)) { await helpers.hang(turn); return {} }
    helpers.shell(session, 'pnpm test --watch')
    await helpers.hang(turn)
    writeAnswer(text, decision('accept'))
    return {}
  })
  try {
    // Another task's session on the same service, busy the whole time.
    const other = runRound({ ...round({ task: '23-y' }), prompt: 'other task', timeoutMs: 60_000 })
    await new Promise(resolve => setTimeout(resolve, 50))
    const result = await runRound(round({ timeoutMs: 200 }))
    assert.match(result.error, /超过 .* 没有结束，已取消这次自动执行（已确认停止，会话和历史保留）/u)
    assert.equal(result.stopped, true)
    assert.equal(result.decision, undefined)
    const stopped = fake.session(result.session.id)
    assert.equal(stopped.active, false)
    assert.equal(stopped.outcome, 'interrupted')
    assert.ok(fake.state.shells.filter(shell => shell.metadata.sessionID === result.session.id).every(shell => shell.status !== 'running'), 'its command is gone')
    assert.equal(fake.state.deletedSessions.length, 0, 'the session and its history stay')
    const busy = [...fake.state.sessions.values()].find(session => session.id !== result.session.id)
    assert.equal(busy.active, true, 'the other session was not touched')
    assert.equal(fake.state.requests.filter(request => request.path.endsWith('/interrupt')).every(request => request.path.includes(result.session.id)), true)
    await stopSession(apiClient({ url: fake.url, headers: { authorization: `Basic ${Buffer.from(`opencode:${fake.password}`).toString('base64')}` } }), { id: busy.id, directory: busy.directory })
    await other
  } finally {
    await done()
  }
})

test('Ctrl+C (the abort signal) cancels the round the same way', async () => {
  const { fake, round, done } = await setUp(async ({ turn, fake: helpers }) => { await helpers.hang(turn); return {} })
  try {
    const controller = new AbortController()
    const pending = runRound(round({ signal: controller.signal }))
    await new Promise(resolve => setTimeout(resolve, 60))
    controller.abort()
    const result = await pending
    assert.match(result.error, /收到中断信号，已取消这次自动执行/u)
    assert.equal(result.stopped, true)
    assert.equal(fake.session(result.session.id).outcome, 'interrupted')
  } finally {
    await done()
  }
})

test('a stop that cannot be confirmed is reported as such, never as stopped', async () => {
  const { fake, round, done } = await setUp(async ({ session, turn, fake: helpers }) => {
    session.stubborn = true
    await helpers.hang(turn)
    return {}
  })
  try {
    const result = await runRound(round({ timeoutMs: 100 }))
    assert.equal(result.stopped, false)
    assert.match(result.error, /没能确认它已停止/u)
    assert.equal(fake.session(result.session.id).active, true)
  } finally {
    for (const session of fake.state.sessions.values()) { session.stubborn = false; session.turn.aborted = true; session.active = false }
    await done()
  }
})

test('a command left running in the background after the turn is ended before the round counts', async () => {
  const { fake, round, done } = await setUp(async ({ session, text, fake: helpers }) => {
    helpers.shell(session, 'node server.js')
    writeAnswer(text, decision('review'))
    return {}
  })
  try {
    const result = await runRound(round())
    assert.equal(result.error, undefined)
    assert.equal(result.stopped, true)
    assert.ok(fake.state.requests.some(request => request.method === 'DELETE' && request.path.startsWith('/api/shell/')))
  } finally {
    await done()
  }
  const stubborn = await setUp(async ({ session, text, fake: helpers }) => {
    helpers.shell(session, 'node server.js').stubborn = true
    writeAnswer(text, decision('review'))
    return {}
  })
  try {
    const result = await runRound(stubborn.round())
    assert.equal(result.stopped, false)
    assert.match(result.error, /没能确认它启动的命令都已停止[\s\S]*node server\.js/u)
    assert.equal(result.decision, undefined, 'a decision does not count while something may still write files')
  } finally {
    for (const shell of stubborn.fake.state.shells) shell.status = 'killed'
    await stubborn.done()
  }
})

test('nobody answers while unattended: permission requests are rejected and questions cancelled', async () => {
  const outcomes = {}
  const { fake, round, done } = await setUp(async ({ session, text, fake: helpers }) => {
    outcomes.permission = await helpers.ask(session, 'shell', ['sudo rm -rf /tmp/x'])
    outcomes.question = await helpers.question(session, '要不要保留旧接口？')
    writeAnswer(text, decision('give-up', { userActions: ['决定是否保留旧接口'] }))
    return {}
  })
  try {
    const args = round()
    const result = await runRound(args)
    assert.equal(result.decision.next, 'give-up')
    assert.equal(outcomes.permission, 'reject')
    assert.match(fake.state.replies[0].message, /Nobody is watching/u)
    assert.equal(fake.state.cancelledForms.length, 1)
    assert.match(readFileSync(args.logFile, 'utf8'), /自动拒绝了一个权限请求[\s\S]*sudo rm -rf[\s\S]*自动取消了一个提问/u)
  } finally {
    await done()
  }
})

test('a model that keeps failing ends the round early instead of waiting out the timeout', async () => {
  const { fake, round, done } = await setUp(async ({ session, turn, fake: helpers }) => {
    helpers.assistant(session, { retry: { attempt: 5, at: Date.now(), error: { type: 'provider', message: '503 upstream unavailable' } } })
    await helpers.hang(turn)
    return {}
  })
  try {
    const started = Date.now()
    const result = await runRound(round({ timeoutMs: 30_000 }))
    assert.ok(Date.now() - started < 10_000)
    assert.match(result.error, /模型请求反复失败（重试 5 次：503 upstream unavailable）/u)
    assert.equal(result.stopped, true)
  } finally {
    await done()
  }
})

test('a lost connection to the service ends the round as unconfirmed', async () => {
  const { fake, round, done } = await setUp(async ({ turn, fake: helpers }) => { await helpers.hang(turn); return {} })
  try {
    const pending = runRound(round({ timeoutMs: 30_000, timing: { pollMs: 10, cancelWaitMs: 200 } }))
    await new Promise(resolve => setTimeout(resolve, 80))
    await fake.close()
    const result = await pending
    assert.match(result.error, /和 OpenCode 服务的连接中断/u)
    assert.equal(result.stopped, false)
  } finally {
    await done().catch(() => {})
  }
})

// ---- handing over --------------------------------------------------------------

test('the handover: read-only summary turn first, then the user\'s rules and a marked title', async () => {
  const permissionsDuringSummary = []
  const { fake, round, space, done } = await setUp(async ({ session, text }) => {
    if (text.startsWith('自动处理到此结束')) {
      permissionsDuringSummary.push(...session.permissions)
      return { reply: '1. 要不要保留旧接口：保留（兼容）/ 删除（少维护）；建议删除。\n2. 已补全说明。\n3. 运行 run-milestones-auto --only 22' }
    }
    writeAnswer(text, decision('give-up'))
    return {}
  })
  try {
    const first = await runRound(round())
    const logFile = join(space.repo, '.milestone-logs', 'handover.log')
    const result = await handover({
      api: apiClient({ url: fake.url, headers: { authorization: `Basic ${Buffer.from(`opencode:${fake.password}`).toString('base64')}` } }),
      session: first.session, continueCommand: 'run-milestones-auto --only 22', timeoutMs: 5_000, logFile, echo: null, timing: TIMING,
      rules: humanRules({ directory: space.repo, protect: ['specs/**/plan.md'] }),
    })
    assert.equal(result.error, null)
    assert.equal(result.stopped, true)
    assert.match(result.summary, /要不要保留旧接口/u)
    assert.deepEqual(permissionsDuringSummary, SUMMARY_RULES)
    const session = fake.session(first.session.id)
    assert.match(session.prompts.at(-1), /run-milestones-auto --only 22/u)
    assert.ok(session.permissions.every(rule => rule.effect === 'ask'))
    assert.equal(session.title, 'HARNESS · M22 实现失败兜底 · 11-15 09:30 · 待你处理')
    assert.equal(result.title, session.title)
    const lines = sessionLines({ session: { ...first.session, stopped: true }, endpoint: { url: fake.url, version: '2.2.7', explicit: false }, handedOver: result }).join('\n')
    assert.match(lines, /「HARNESS · M22 实现失败兜底 · 11-15 09:30 · 待你处理」/u)
    assert.match(lines, new RegExp(`会话 ID：${first.session.id}`, 'u'))
    assert.ok(lines.includes(`项目目录：${space.repo}\n`))
    assert.match(lines, /手机：在已配对的 OpenCode App 里打开项目/u)
    assert.match(lines, new RegExp(`opencode --session ${first.session.id} `, 'u'))
    assert.match(lines, /会话整理的待决事项：\n {2}1\. 要不要保留旧接口/u)
    assert.doesNotMatch(lines, /http[^\s]*\/session\/|pair|test-password/u, 'no made-up deep link, no pairing link, no password')
  } finally {
    await done()
  }
})

test('a summary turn that cannot be stopped keeps every tool denied and is never handed over', async () => {
  const { fake, round, space, done } = await setUp(async ({ session, text, turn, fake: helpers }) => {
    if (text.startsWith('自动处理到此结束')) {
      session.stubborn = true
      await helpers.hang(turn)
      return {}
    }
    writeAnswer(text, decision('give-up'))
    return {}
  })
  try {
    const first = await runRound(round())
    const result = await handover({
      api: apiClient({ url: fake.url, headers: { authorization: `Basic ${Buffer.from(`opencode:${fake.password}`).toString('base64')}` } }),
      session: first.session, continueCommand: 'run-milestones-auto --only 22', timeoutMs: 100, echo: null, timing: TIMING,
      logFile: join(space.repo, '.milestone-logs', 'handover.log'), rules: humanRules({ directory: space.repo, protect: ['specs/**/plan.md'] }),
    })
    assert.equal(result.stopped, false)
    assert.match(result.error, /没能确认它已停止/u)
    const session = fake.session(first.session.id)
    assert.deepEqual(session.permissions, SUMMARY_RULES, 'still all denied, not the user\'s rules')
    assert.doesNotMatch(session.title, /待你处理/u)
    assert.equal(result.title, first.session.title)
  } finally {
    for (const session of fake.state.sessions.values()) { session.stubborn = false; if (session.turn) session.turn.aborted = true; session.active = false }
    await done()
  }
})

test('the takeover lines: an explicit server, --no-handover, and a session that may still run', () => {
  const session = { id: 'ses_abc', title: 'APP · M35 plan 评审兜底 · 11-15 09:30', directory: '/work/my app' }
  const explicit = sessionLines({ session, endpoint: { url: 'http://10.0.0.2:4096', version: '2.2.7', explicit: true, source: '--opencode-server' } }).join('\n')
  assert.match(explicit, /opencode --server http:\/\/10\.0\.0\.2:4096 --session ses_abc "\/work\/my app"/u)
  assert.match(sessionLines({ session: { ...session, stopped: true }, noHandover: true }).join('\n'), /--no-handover：没有让会话整理交接摘要/u)
  assert.match(sessionLines({ session: { ...session, stopped: false } }).join('\n'), /没能确认它的自动执行已经停止：先在 OpenCode 里打开这个会话，停止/u)
})

test('every created session is recorded with its ID, and no secret', () => {
  const space = scratch()
  try {
    const file = join(space.repo, '.milestone-logs', 'fallback-sessions.jsonl')
    recordSession(file, { sessionId: 'ses_1', title: 't', server: 'http://127.0.0.1:1' })
    recordSession(file, { sessionId: 'ses_2', title: 't2', server: 'http://127.0.0.1:1' })
    const lines = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(lines.map(line => line.sessionId), ['ses_1', 'ses_2'])
    assert.ok(existsSync(file))
  } finally {
    space.cleanup()
  }
})
