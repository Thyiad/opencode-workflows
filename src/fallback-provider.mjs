// Who takes over when an unattended run needs help (a failed milestone, a
// plan review that did not end cleanly, a plan to draft): one of
//
//   opencode   a session on the user's OpenCode service (fallback.mjs), the default
//   claude     a headless Claude Code round, `claude -p` (claude.mjs)
//   kimi       a headless Kimi Code round, `kimi -p` (kimi.mjs)
//   agy        a headless Antigravity CLI round, `agy -p` (agy.mjs)
//
// chosen by the user, not by the repository: --fallback-provider, else
// OPENCODE_WORKFLOWS_FALLBACK_PROVIDER, else FALLBACK_PROVIDER in
// ~/.opencode-workflows/config.env, else opencode (fallbackSettings()).
//
// Every provider looks the same to the loops in refine-plan.mjs,
// run-milestones-auto.mjs and auto-milestones.mjs:
//
//   problem                 why it cannot run here (not installed, no service, no model), or null
//   label, describe         how the logs and the mails name it
//   prompt                  { where, takeoverWhere, sessionNote, enforced, answer({ slot, nexts, tradeoffs }) }:
//                           the parts of the prompts that differ
//   runRound(request)       one round, resolving what fallback.mjs's runRound() does:
//                           { started, session, decision?, error?, stopped, stopDetail?, logFile }
//   handover(request)       before the mail, once the automatic work stopped: { summary, error, stopped, title }
//   afterMail(session, cwd) after the mail: what only happens then (Claude reopens the
//                           session in this terminal, Kimi writes its summary into the session)
//   sessionLines(args)      the mail's lines on how to take the session over
//
// OpenCode enforces the session's permissions (only the documents in scope, no
// git writes); Claude and Kimi do not, so only the wrapper's own checks after
// each round (files outside the scope, a moved HEAD) hold there: `enforced` is
// false and the prompts say so.
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import * as agy from './agy.mjs'
import * as claude from './claude.mjs'
import {
  SESSION_NOTE, answerSection, handover as opencodeHandover, modelLabel, prepareFallback, runRound as opencodeRound, serverLabel,
  sessionLines as opencodeSessionLines,
} from './fallback.mjs'
import * as kimi from './kimi.mjs'
import { killTree } from './run-milestones.mjs'

// What a headless CLI session is told about how it runs; the OpenCode one gets SESSION_NOTE.
export const HEADLESS_NOTE = [
  '## How this session runs',
  '',
  '- Nobody is watching this turn and nobody will answer questions. If you need something only the user can do or allow, say so in `userActions` and choose `give-up`.',
  '- Do not start commands in the background, and do not end your turn while a command you started is still running: when your turn ends, the round ends, and the wrapper stops whatever is left.',
  '- The wrapper runs everything else: never run opencode or the workflow commands (refine-plan, refine-and-run, run-milestones, run-milestones-auto, run-gated-stages, auto-milestones).',
  '- Later rounds of this task, and the user taking over afterwards, continue this very session.',
  '',
].join('\n')

// Claude answers through the run's JSON schema; this says what goes in it.
export function schemaAnswer({ nexts, tradeoffs = false }) {
  return [
    '## Your answer',
    '',
    `End with your structured answer (the JSON schema of this run): \`next\` is one of ${nexts.map(next => `\`${next}\``).join(', ')}. Write \`rootCause\` (one line), \`summary\`, \`actionsTaken\`${tradeoffs ? ', `userActions` and `tradeoffs` (every trade-off you settled as { point, choice, reason }, an empty array when none)' : ' and `userActions`'} in Simplified Chinese.`,
    '',
  ].join('\n')
}

export const PROMPTS = {
  opencode: {
    where: 'This is a fallback session on the user\'s OpenCode service, with nobody watching.',
    takeoverWhere: 'from the paired phone or the desktop',
    sessionNote: SESSION_NOTE,
    enforced: true,
    answer: ({ slot, nexts, tradeoffs = false }) => answerSection({ file: slot.file, nonce: slot.nonce, nexts, tradeoffs }),
  },
  claude: {
    where: 'This is a headless Claude Code session (`claude -p`), with nobody watching.',
    takeoverWhere: 'from this computer or the Claude app',
    sessionNote: HEADLESS_NOTE,
    enforced: false,
    answer: schemaAnswer,
  },
  kimi: {
    where: 'This is a headless Kimi Code session (`kimi -p`), with nobody watching.',
    takeoverWhere: 'from this computer or from their phone through Kimi Code Remote Control',
    sessionNote: HEADLESS_NOTE,
    enforced: false,
    // runKimi() appends its own "## Your answer": the file and its keys.
    answer: () => '',
  },
  agy: {
    where: 'This is a headless Antigravity CLI session (`agy -p`), with nobody watching.',
    takeoverWhere: 'from this computer (`agy -r`) or via Antigravity Remote Control (https://antigravity.google.com)',
    sessionNote: HEADLESS_NOTE,
    enforced: false,
    answer: schemaAnswer,
  },
}

export const LABELS = { opencode: 'OpenCode 兜底会话', claude: 'Claude 兜底会话', kimi: 'Kimi 兜底会话', agy: 'Antigravity 兜底会话' }

// How to reopen a session by hand, and where the user takes it over.
export const RESUME = {
  opencode: session => `opencode --session ${session.id} ${session.directory}`,
  claude: session => `claude --resume ${session.id}`,
  kimi: session => `kimi -r ${session.id}`,
  agy: session => `agy -r ${session.id}`,
}
export const TAKEOVER_HINTS = {
  opencode: '在已配对的手机 OpenCode App 或电脑上的 OpenCode 打开对应项目，在会话列表里按标题找；终端里也可以 opencode --session <会话 ID> <项目目录>。',
  claude: '在对应的项目目录里运行 claude --resume <会话 ID>；要在手机 Claude App → Code 里接手，先在电脑上加 --remote-control 打开它。',
  kimi: '电脑上在对应的项目目录里运行 kimi -r <会话 ID>，或在 Kimi Code 桌面版的会话列表里打开；手机上先在电脑上运行 kimi rc，再打开它给出的链接。',
  agy: '手机或网页打开 https://antigravity.google.com（登录同一 Google 账号，通过 agy remote-control 后台服务接管）；电脑上也可在对应项目目录运行 agy -r <会话 ID>。',
}

// One headless CLI round behind runRound()'s contract. The first round starts a
// session (Claude takes the ID we give it, Kimi reports its own), later rounds
// resume it; an aborted signal ends the process tree.
export async function cliRound(run, { prompt, session = null, nexts, timeoutMs, logFile, signal = null, create = {}, onSession = () => {}, ownIds = true }) {
  const resume = Boolean(session?.id)
  const sessionId = session?.id ?? (ownIds ? randomUUID() : null)
  const directory = create.directory ?? session?.directory
  let child = null
  const abort = () => { if (child) void killTree(child.pid) }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const result = await run({
      prompt, sessionId, resume, name: create.title ?? session?.title, cwd: directory, addDirs: create.addDirs ?? [], nexts, timeoutMs, logFile,
      onChild: started => { child = started },
    })
    const id = result.sessionId ?? sessionId
    const current = result.started && id ? { ...(session ?? {}), id, title: session?.title ?? create.title, directory, started: true } : session
    if (current && !session) onSession(current)
    const base = { started: Boolean(result.started), session: current, stopped: true, stopDetail: null, logFile: result.logFile ?? logFile }
    if (signal?.aborted) return { ...base, error: '已取消' }
    return result.error ? { ...base, error: result.error } : { ...base, decision: result.decision }
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

const base = id => ({ id, label: LABELS[id], prompt: PROMPTS[id], resumeCommand: RESUME[id], takeoverHint: TAKEOVER_HINTS[id] })

// The provider `settings.provider` names, checked: `problem` says why it cannot
// run here. `directory` is the repository the sessions work in.
export async function prepareProvider({ settings, directory, check = {} }) {
  const id = settings.provider
  if (id === 'claude' || id === 'kimi' || id === 'agy') {
    const cli = id === 'claude' ? claude : id === 'kimi' ? kimi : agy
    const checker = id === 'claude' ? claude.checkClaude : id === 'kimi' ? kimi.checkKimi : agy.checkAgy
    const problem = (check[id] ?? checker)()
    const run = id === 'claude'
      ? claude.runClaude
      : id === 'kimi'
        ? kimi.runKimi
        : request => agy.runAgyDecision({ ...request, model: settings.agyModel ?? null, effort: settings.agyEffort ?? null })
    const describe = id === 'claude'
      ? 'Claude Code（claude -p）'
      : id === 'kimi'
        ? 'Kimi Code（kimi -p）'
        : `Antigravity CLI（agy -p${settings.agyModel ? `，模型 ${settings.agyModel}` : ''}）`
    return {
      ...base(id), problem: problem ?? null, endpoint: null, settings,
      describe,
      runRound: request => cliRound(run, { ...request, ownIds: id === 'claude' }),
      // Nothing to summarise before the mail: Claude reopens the session after it;
      // Kimi and agy bring their background Remote Control daemon up so the mail
      // can carry the machine/web link, then write the summary headless after it.
      handover: async ({ session, logFile }) => {
        if (id === 'kimi') await kimi.prepareHandover(session, session.directory, dirname(logFile))
        if (id === 'agy') await agy.prepareHandover(session)
        return { summary: null, error: null, stopped: true, title: session.title }
      },
      afterMail: (session, cwd) => {
        if (id === 'agy') return agy.handover(session, cwd ?? session.directory, { model: settings.agyModel ?? null, effort: settings.agyEffort ?? null })
        return id === 'kimi' || cli.canHandover() ? cli.handover(session, cwd ?? session.directory) : Promise.resolve(0)
      },
      sessionLines: ({ session, handedOver = null }) => cli.sessionLines({
        session, cwd: session.directory, handedOver: Boolean(handedOver) && (id === 'kimi' || id === 'agy' || cli.canHandover()),
      }),
    }
  }
  const fallback = await prepareFallback({ settings, directory })
  const { endpoint = null, api = null } = fallback
  return {
    ...base('opencode'), problem: fallback.problem ?? null, endpoint, api, settings,
    describe: endpoint ? `${serverLabel(endpoint)}；模型 ${modelLabel(settings.model)}（${settings.modelSource}）` : 'OpenCode 服务',
    runRound: request => opencodeRound({ api, ...request }),
    handover: request => opencodeHandover({ api, ...request }),
    afterMail: async () => 0,
    sessionLines: args => opencodeSessionLines({ endpoint, ...args }),
  }
}
