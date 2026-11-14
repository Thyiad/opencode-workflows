// Which coding agent the unattended commands hand a failure to (the "fixer"):
// Kimi Code (kimi.mjs, the default) or Claude Code (claude.mjs). Both run one
// headless round that ends in the same structured decision, and both hand the
// session over to the user afterwards; they differ in how.
//
// Chosen with --fixer kimi|claude, else OPENCODE_WORKFLOWS_FIXER, else kimi.
import * as claude from './claude.mjs'
import * as kimi from './kimi.mjs'

export const FIXER_IDS = ['kimi', 'claude']
export const DEFAULT_FIXER = 'kimi'

export function fixerId(value = process.env.OPENCODE_WORKFLOWS_FIXER || DEFAULT_FIXER) {
  const id = String(value).trim().toLowerCase()
  if (!FIXER_IDS.includes(id)) throw new Error(`--fixer 只能是 ${FIXER_IDS.join(' 或 ')}（收到：${value}）`)
  return id
}

const FIXERS = {
  claude: {
    id: 'claude',
    name: 'Claude',
    product: 'Claude Code（claude -p）',
    // Where the prompt tells the agent the user takes over.
    takeoverWhere: 'from this computer or the Claude app',
    check: claude.checkClaude,
    run: claude.runClaude,
    canHandover: claude.canHandover,
    // The session takes over this terminal, Ctrl+C included.
    interactiveHandover: true,
    prepareHandover: async session => session,
    handover: claude.handover,
    sessionLines: claude.sessionLines,
    resumeCommand: session => `claude --resume ${session.id} --remote-control "${session.title}"`,
    handoverHelp: '在终端里用 Remote Control 打开那个 Claude 会话，电脑上直接接手，或在手机 Claude App → Code 里接手',
  },
  kimi: {
    id: 'kimi',
    name: 'Kimi',
    product: 'Kimi Code（kimi -p）',
    takeoverWhere: 'from this computer or from their phone through Kimi Code Remote Control',
    check: kimi.checkKimi,
    run: kimi.runKimi,
    canHandover: kimi.canHandover,
    interactiveHandover: false,
    prepareHandover: kimi.prepareHandover,
    handover: kimi.handover,
    sessionLines: kimi.sessionLines,
    resumeCommand: kimi.resumeCommand,
    handoverHelp: '确保 Kimi Remote Control（kimi rc）在后台运行，邮件里附手机链接；手机浏览器或电脑上（kimi -r <会话>、Kimi Code 桌面版）接手',
  },
}

export const fixerFor = id => FIXERS[fixerId(id)]
