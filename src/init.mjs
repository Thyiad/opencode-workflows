#!/usr/bin/env node
// opencode-workflows-init: sets the current git repository up for these commands.
//
// Without --apply it only prints what it would do. It copies examples/.opencode
// (existing files are kept unless --force), adds the run-log directories to
// .gitignore, and writes the "milestone autopilot" block into AGENTS.md between
// two markers: running it again replaces only what is between the markers.
// It never commits.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain, repoRootOf } from './config.mjs'

export const EXAMPLES = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples')
export const AGENTS_BLOCK_FILE = join(EXAMPLES, 'AGENTS.workflows.md')
export const BEGIN = '<!-- opencode-workflows:begin -->'
export const END = '<!-- opencode-workflows:end -->'
export const IGNORE_LINES = ['.milestone-logs/', '.plan-refine-logs/']

export const USAGE = `用法：opencode-workflows-init [--apply] [--force] [--update-agents] [--dir <目录>]

让一个仓库接入 opencode-workflows：复制 examples/.opencode、补 .gitignore、写 AGENTS.md 里的「里程碑自动推进」区块。
不带 --apply 时只列出要做的改动。不会提交。

  --apply          真正写文件
  --force          examples/.opencode 里已存在的文件也覆盖（默认保留；workflows.json 是仓库自己的设置，永远不覆盖）
  --update-agents  只更新 AGENTS.md 区块，不动别的文件
  --dir <目录>     指定仓库（默认当前目录所在的 git 仓库）
  -h, --help       显示本说明
`

export function parseArgs(argv) {
  const options = { apply: false, force: false, updateAgents: false, dir: null, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--apply') options.apply = true
    else if (arg === '--force') options.force = true
    else if (arg === '--update-agents') options.updateAgents = true
    else if (arg === '--dir' && argv[index + 1]) options.dir = resolve(argv[++index])
    else if (arg === '-h' || arg === '--help') options.help = true
    else throw new Error(`未知参数：${arg}\n\n${USAGE}`)
  }
  return options
}

// The text with the block between the markers replaced, or appended when there
// are no markers yet. Unpaired markers are left for a human to sort out.
export function mergeAgentsBlock(text, body) {
  const block = `${BEGIN}\n${body.trim()}\n${END}`
  const start = text.indexOf(BEGIN)
  const end = text.indexOf(END)
  if (start === -1 && end === -1) return `${text.trim() === '' ? '' : `${text.trimEnd()}\n\n`}${block}\n`
  if (start === -1 || end < start) throw new Error('AGENTS.md 里的 opencode-workflows 标记不成对，请手动处理后重试')
  return `${text.slice(0, start)}${block}${text.slice(end + END.length)}`
}

// The .gitignore text with the missing log directories added; null when nothing is missing.
export function mergeGitignore(text) {
  const present = new Set(text.split('\n').map(line => line.trim()))
  const missing = IGNORE_LINES.filter(line => !present.has(line))
  if (missing.length === 0) return null
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const base = text === '' || text.endsWith('\n') ? text : text + eol
  return `${base}${missing.join(eol)}${eol}`
}

function walk(dir) {
  const files = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files.push(...walk(path))
    else files.push(path)
  }
  return files
}

// opencode.jsonc of the repository with the template's missing `agents` entries
// added; `text: null` when either side is not plain JSON (then a human merges).
export function mergeOpencodeConfig(existingText, templateText) {
  let existing
  let template
  try { existing = JSON.parse(existingText); template = JSON.parse(templateText) } catch { return { text: null } }
  const agents = { ...(existing.agents ?? {}) }
  let changed = false
  for (const [name, value] of Object.entries(template.agents ?? {})) {
    if (!(name in agents)) { agents[name] = value; changed = true }
  }
  if (!changed) return { text: existingText }
  return { text: `${JSON.stringify({ ...existing, agents }, null, 2)}\n` }
}

// What init would do: `actions` are { kind: 'write' | 'skip', path, label, text?, note }, `warnings` are for the user.
export function planInit(repo, options, home = homedir()) {
  const actions = []
  const warnings = []
  const readText = path => (existsSync(path) ? readFileSync(path, 'utf8') : '')
  if (!options.updateAgents) {
    const source = join(EXAMPLES, '.opencode')
    for (const file of walk(source)) {
      const rel = relative(source, file)
      const target = join(repo, '.opencode', rel)
      const label = join('.opencode', rel)
      const template = readFileSync(file, 'utf8')
      if (!existsSync(target)) { actions.push({ kind: 'write', path: target, label, text: template, note: '新建' }); continue }
      const current = readFileSync(target, 'utf8')
      if (rel === 'opencode.jsonc') {
        const merged = mergeOpencodeConfig(current, template)
        if (merged.text === null) warnings.push(`${label} 不是纯 JSON，没有合并；请对照 examples/.opencode/opencode.jsonc 手动补上 reviewer、plan-reviewer 的 model`)
        else if (merged.text !== current) actions.push({ kind: 'write', path: target, label, text: merged.text, note: '补上缺的 agents 项' })
        else actions.push({ kind: 'skip', path: target, label, note: '已有，不变' })
      } else if (rel === 'workflows.json') actions.push({ kind: 'skip', path: target, label, note: '仓库自己的设置，始终保留（--force 也不覆盖）' })
      else if (options.force && current !== template) actions.push({ kind: 'write', path: target, label, text: template, note: '覆盖（--force）' })
      else actions.push({ kind: 'skip', path: target, label, note: '已存在，保留' })
    }
    const ignorePath = join(repo, '.gitignore')
    const ignored = mergeGitignore(readText(ignorePath))
    if (ignored !== null) actions.push({ kind: 'write', path: ignorePath, label: '.gitignore', text: ignored, note: '补上运行记录目录' })
    if (!existsSync(join(home, '.config', 'opencode', 'review-model'))) {
      warnings.push('没有找到 ~/.config/opencode/review-model：新建这个文件，只写一行评审模型，例如 openai/gpt-6.2-sol#xhigh，评审 agent 才有模型可用')
    }
  }
  const agentsPath = join(repo, 'AGENTS.md')
  const agentsText = readText(agentsPath)
  const merged = mergeAgentsBlock(agentsText, readFileSync(AGENTS_BLOCK_FILE, 'utf8'))
  if (merged !== agentsText) actions.push({ kind: 'write', path: agentsPath, label: 'AGENTS.md', text: merged, note: agentsText.includes(BEGIN) ? '更新「里程碑自动推进」区块' : '追加「里程碑自动推进」区块' })
  else actions.push({ kind: 'skip', path: agentsPath, label: 'AGENTS.md', note: '区块已是最新' })
  return { actions, warnings }
}

export function applyPlan(actions) {
  let written = 0
  for (const action of actions) {
    if (action.kind !== 'write') continue
    mkdirSync(dirname(action.path), { recursive: true })
    writeFileSync(action.path, action.text)
    written += 1
  }
  return written
}

export function describePlan({ actions, warnings }, apply) {
  const lines = actions.map(action => `  ${action.kind === 'write' ? (apply ? '✓' : '+') : '·'} ${action.label}（${action.note}）`)
  for (const warning of warnings) lines.push(`  ! ${warning}`)
  return lines.join('\n')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) { process.stdout.write(USAGE); return }
  const repo = options.dir ?? repoRootOf()
  if (!existsSync(join(repo, '.git'))) throw new Error(`${repo} 不是 git 仓库的根目录`)
  const plan = planInit(repo, options)
  process.stdout.write(`仓库：${repo}\n${describePlan(plan, options.apply)}\n`)
  if (!options.apply) {
    process.stdout.write('\n这只是预览，没有写任何文件；确认后加 --apply。\n')
    return
  }
  const written = applyPlan(plan.actions)
  process.stdout.write(`\n已写入 ${written} 个文件，没有提交。请检查 git diff 后自己提交。\n`)
  process.stdout.write('接着在 opencode 里运行 /setup-workflows，让 AI 按这个仓库的实际情况填写 .opencode/workflows.json、调整 agent 权限和 AGENTS.md；也可以手动填写 requiredEnv、protectedDocs 和 machineNotes。\n')
}

if (isMain(import.meta.url)) {
  main().catch(error => { process.stderr.write(`✗ ${error.message}\n`); process.exit(1) })
}
