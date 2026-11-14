// A stand-in for the shared OpenCode service, for the tests: the routes
// fallback.mjs uses, with Basic authentication, server-made session IDs, turns
// that run until a scripted `onPrompt` ends, interrupts, permission requests,
// forms and shell commands. Nothing here talks to a model or a real service.
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

export const DEFAULT_MODELS = [
  { providerID: 'gogogo', id: 'claude-opus-5-5' },
  { providerID: 'gogogo', id: 'claude-sonnet-5-5' },
  { providerID: 'off', id: 'disabled-model', enabled: false },
]

const sleep = ms => new Promise(done => setTimeout(done, ms))

// onPrompt({ session, text, turn, fake }) runs one turn; it may return
// { outcome, error, reply }, and throw for a failed turn. `turn.aborted` is set
// by an interrupt. The `fake` helpers let a turn hang, ask, start shells, …
export async function startFakeOpenCode({ password = 'test-password', version = '2.2.7', pid = 4242, models = DEFAULT_MODELS, onPrompt = async () => ({}) } = {}) {
  const state = { sessions: new Map(), requests: [], replies: [], cancelledForms: [], shells: [], next: 0, deletedSessions: [] }
  const view = session => ({
    id: session.id, title: session.title, model: session.model, agent: session.agent, metadata: session.metadata,
    permissions: session.permissions, time: { ...session.time }, ...(session.outcome ? { outcome: session.outcome } : {}),
  })
  const finishTurn = (session, outcome, error = null) => {
    session.active = false
    session.outcome = outcome
    session.time.idle = Date.now()
    session.time.updated = Date.now()
    session.messages.push({ id: `msg_idle_${session.messages.length}`, type: 'idle', outcome, time: { created: Date.now() }, ...(error ? { error: { type: 'error', message: error } } : {}) })
  }
  const fake = {
    state,
    // Until an interrupt: a command that never ends.
    hang: async turn => { while (!turn.aborted) await sleep(10) },
    shell: (session, command) => {
      const shell = { id: `sh_${state.shells.length + 1}`, status: 'running', command, cwd: session.directory, metadata: { sessionID: session.id }, time: { started: Date.now() } }
      state.shells.push(shell)
      return shell
    },
    ask: async (session, action, resources) => {
      const request = { id: `per_${session.pending.length + state.replies.length + 1}`, sessionID: session.id, action, resources }
      session.pending.push(request)
      while (session.pending.includes(request)) await sleep(10)
      return state.replies.find(reply => reply.id === request.id)?.decision
    },
    question: async (session, title) => {
      const form = { id: `frm_${session.forms.length + state.cancelledForms.length + 1}`, sessionID: session.id, title, fields: [{}] }
      session.forms.push(form)
      while (session.forms.includes(form)) await sleep(10)
      return 'cancelled'
    },
    assistant: (session, message) => session.messages.push({ id: `msg_a_${session.messages.length}`, type: 'assistant', content: [], time: { created: Date.now() }, ...message }),
  }
  const send = (response, status, body) => {
    response.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' })
    response.end(body === undefined ? undefined : JSON.stringify(body))
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fake')
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = raw ? JSON.parse(raw) : undefined
    state.requests.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, authorization: request.headers.authorization ?? null })
    if (request.headers.authorization !== `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`) return send(response, 401, { _tag: 'UnauthorizedError', message: 'Unauthorized' })
    const route = (method, pattern) => request.method === method && pattern.exec(url.pathname)
    let match
    if (route('GET', /^\/api\/info$/u)) return send(response, 200, { version, pid, urls: [] })
    if (route('GET', /^\/api\/model$/u)) {
      return send(response, 200, { location: { directory: url.searchParams.get('location[directory]') }, data: models.map(model => ({ ...model, modelID: model.id, enabled: model.enabled ?? true })) })
    }
    if (route('GET', /^\/api\/session\/active$/u)) {
      return send(response, 200, { data: Object.fromEntries([...state.sessions.values()].filter(session => session.active).map(session => [session.id, { type: 'running' }])) })
    }
    if (route('POST', /^\/api\/session$/u)) {
      state.next += 1
      const session = {
        id: `ses_fake${String(state.next).padStart(4, '0')}${Math.random().toString(36).slice(2, 8)}`, title: body.title, model: body.model, agent: body.agent ?? 'build',
        metadata: body.metadata ?? {}, permissions: body.permissions ?? [], directory: body.location?.directory, environment: null,
        time: { created: Date.now(), updated: Date.now() }, active: false, outcome: null, messages: [], prompts: [], pending: [], forms: [], stubborn: false, turn: null,
      }
      state.sessions.set(session.id, session)
      return send(response, 200, { data: view(session) })
    }
    if (route('GET', /^\/api\/shell$/u)) {
      // A service that cannot list commands: nobody can confirm a session stopped.
      if (state.failShellList) return send(response, 500, { _tag: 'UnknownError', message: 'shell list unavailable' })
      const directory = url.searchParams.get('location[directory]')
      return send(response, 200, { location: { directory }, data: state.shells.filter(shell => shell.status === 'running' && shell.cwd === directory) })
    }
    if ((match = route('DELETE', /^\/api\/shell\/([^/]+)$/u))) {
      const shell = state.shells.find(item => item.id === match[1])
      if (shell && !shell.stubborn) shell.status = 'killed'
      return send(response, 204)
    }
    if (!(match = /^\/api\/session\/(ses[^/]+)(\/.*)?$/u.exec(url.pathname))) return send(response, 404, { message: 'no route' })
    const session = state.sessions.get(match[1])
    if (!session) return send(response, 404, { _tag: 'SessionNotFoundError', sessionID: match[1], message: `Session not found: ${match[1]}` })
    const rest = match[2] ?? ''
    const is = (method, path) => request.method === method && (typeof path === 'string' ? rest === path : path.test(rest))
    if (is('GET', '')) return send(response, 200, { data: view(session) })
    if (is('PATCH', '')) {
      if (body.permissions !== undefined) session.permissions = body.permissions
      if (body.title !== undefined) session.title = body.title
      return send(response, 204)
    }
    if (is('DELETE', '')) { state.deletedSessions.push(session.id); state.sessions.delete(session.id); return send(response, 204) }
    if (is('PUT', '/environment')) { session.environment = body.variables; return send(response, 204) }
    if (is('POST', '/prompt')) {
      if (session.active) return send(response, 409, { _tag: 'ConflictError', message: 'busy' })
      const admitted = Date.now()
      session.prompts.push(body.text)
      session.active = true
      session.time.busy = admitted
      const turn = { aborted: false }
      session.turn = turn
      setImmediate(async () => {
        let outcome = 'succeeded'
        let error = null
        try {
          const result = await onPrompt({ session, text: body.text, turn, fake }) ?? {}
          if (result.reply) fake.assistant(session, { content: [{ type: 'text', text: result.reply }] })
          outcome = result.outcome ?? outcome
          error = result.error ?? null
        } catch (failure) {
          outcome = 'failed'
          error = failure.message
        }
        if (!turn.aborted) finishTurn(session, outcome, error)
      })
      return send(response, 200, { data: { id: `msg_u${session.prompts.length}`, sessionID: session.id, time: { created: admitted }, type: 'user', payload: { text: body.text }, delivery: 'queue' } })
    }
    if (is('POST', '/interrupt')) {
      if (!session.active) return send(response, 200, { interrupted: false })
      if (!session.stubborn) {
        session.turn.aborted = true
        for (const shell of state.shells) if (shell.metadata.sessionID === session.id && shell.status === 'running' && !shell.stubborn) shell.status = 'killed'
        finishTurn(session, 'interrupted')
      }
      return send(response, 200, { interrupted: true })
    }
    if (is('GET', '/permission')) return send(response, 200, { data: session.pending })
    if ((match = is('POST', /^\/permission\/([^/]+)\/reply$/u) && /^\/permission\/([^/]+)\/reply$/u.exec(rest))) {
      state.replies.push({ id: match[1], ...body })
      session.pending = session.pending.filter(item => item.id !== match[1])
      return send(response, 204)
    }
    if (is('GET', '/form')) return send(response, 200, { data: session.forms })
    if ((match = is('DELETE', /^\/form\/([^/]+)$/u) && /^\/form\/([^/]+)$/u.exec(rest))) {
      state.cancelledForms.push({ id: match[1], message: url.searchParams.get('message') })
      session.forms = session.forms.filter(item => item.id !== match[1])
      return send(response, 204)
    }
    if (is('GET', '/message')) {
      const type = url.searchParams.get('type')
      let items = session.messages.filter(item => !type || item.type === type)
      if (url.searchParams.get('order') === 'desc') items = items.toReversed()
      return send(response, 200, { data: items.slice(0, Number(url.searchParams.get('limit') ?? 50)) })
    }
    return send(response, 404, { message: `no route ${request.method} ${rest}` })
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${server.address().port}`
  return {
    url, password, pid, version, state, fake,
    session: id => state.sessions.get(id),
    close: () => new Promise(done => {
      // Turns still hanging or asking end with the service.
      for (const session of state.sessions.values()) {
        if (session.turn) session.turn.aborted = true
        session.pending = []
        session.forms = []
      }
      server.closeAllConnections?.()
      server.close(() => done())
    }),
  }
}

// The registration the desktop app writes for its background service, under
// <stateHome>/opencode/service.json (XDG_STATE_HOME).
export function writeRegistration(stateHome, { url, password, pid, version = '2.2.7' }) {
  mkdirSync(join(stateHome, 'opencode'), { recursive: true })
  writeFileSync(join(stateHome, 'opencode', 'service.json'), JSON.stringify({ id: 'test', version, url, pid, password }))
}

// What a fallback prompt asks for: the answer file and its nonce.
export function answerOf(text) {
  const file = /write exactly one JSON object to `([^`]+)`/u.exec(text)?.[1] ?? null
  const nonce = /`nonce` is exactly `([^`]+)`/u.exec(text)?.[1] ?? null
  return { file, nonce }
}

export function writeAnswer(text, decision) {
  const { file, nonce } = answerOf(text)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify({ nonce, ...decision }))
  return file
}
