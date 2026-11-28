// opencode-workflows-init: sets a repository up without touching what is already there.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { BEGIN, END, applyPlan, mergeAgentsBlock, mergeGitignore, mergeOpencodeConfig, parseArgs, planInit } from '../src/init.mjs'

const script = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'src', 'init.mjs')

function tempRepo() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'workflows-init-')))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  return dir
}

function tempHome(withReviewModel) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'workflows-home-')))
  if (withReviewModel) {
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true })
    writeFileSync(join(home, '.config', 'opencode', 'review-model'), 'openai/example\n')
  }
  return home
}

const options = (extra = {}) => ({ apply: false, force: false, updateAgents: false, dir: null, help: false, ...extra })

test('arguments: flags, --dir and unknown arguments', () => {
  assert.deepEqual(parseArgs([]), options())
  assert.equal(parseArgs(['--apply', '--force', '--update-agents']).force, true)
  assert.equal(parseArgs(['--dir', 'x']).dir, resolve('x'))
  assert.throws(() => parseArgs(['--nope']), /未知参数：--nope/u)
})

test('AGENTS.md block: appended, replaced in place, repeatable, unpaired markers refused', () => {
  assert.equal(mergeAgentsBlock('', 'body\n'), `${BEGIN}\nbody\n${END}\n`)
  const own = '# Mine\n\nown rules\n'
  const appended = mergeAgentsBlock(own, 'one')
  assert.ok(appended.startsWith(`${own}\n${BEGIN}`))
  const after = `${appended}\ntext after the block\n`
  const replaced = mergeAgentsBlock(after, 'two')
  assert.ok(replaced.startsWith(own), 'text before the block is kept')
  assert.ok(replaced.endsWith('\ntext after the block\n'), 'text after the block is kept')
  assert.match(replaced, /two/u)
  assert.doesNotMatch(replaced, /one/u)
  assert.equal(mergeAgentsBlock(replaced, 'two'), replaced, 'the same body changes nothing')
  assert.throws(() => mergeAgentsBlock(`${BEGIN}\nonly the start\n`, 'x'), /不成对/u)
  assert.throws(() => mergeAgentsBlock(`${END}\n${BEGIN}\n`, 'x'), /不成对/u)
})

test('.gitignore: only the missing log directories are added, line endings kept', () => {
  assert.equal(mergeGitignore('.milestone-logs/\n.plan-refine-logs/\n'), null)
  assert.equal(mergeGitignore('node_modules/\n'), 'node_modules/\n.milestone-logs/\n.plan-refine-logs/\n')
  assert.equal(mergeGitignore('node_modules/'), 'node_modules/\n.milestone-logs/\n.plan-refine-logs/\n')
  assert.equal(mergeGitignore('a\r\n.milestone-logs/\r\n'), 'a\r\n.milestone-logs/\r\n.plan-refine-logs/\r\n')
  assert.equal(mergeGitignore(''), '.milestone-logs/\n.plan-refine-logs/\n')
})

test('opencode.jsonc: missing agents entries are added, existing ones kept, non-JSON left alone', () => {
  const template = JSON.stringify({ agents: { reviewer: { model: 'r' }, 'plan-reviewer': { model: 'p' } } })
  const existing = JSON.stringify({ theme: 'dark', agents: { reviewer: { model: 'mine' } } })
  const merged = JSON.parse(mergeOpencodeConfig(existing, template).text)
  assert.equal(merged.theme, 'dark')
  assert.equal(merged.agents.reviewer.model, 'mine')
  assert.equal(merged.agents['plan-reviewer'].model, 'p')
  const complete = JSON.stringify({ agents: { reviewer: {}, 'plan-reviewer': {} } })
  assert.equal(mergeOpencodeConfig(complete, template).text, complete, 'nothing missing, nothing rewritten')
  assert.equal(mergeOpencodeConfig('{ // comment\n}', template).text, null)
})

test('plan: a fresh repository gets the template, the log directories and the AGENTS.md block', () => {
  const repo = tempRepo()
  const home = tempHome(true)
  try {
    const { actions, warnings } = planInit(repo, options(), home)
    const labels = actions.filter(action => action.kind === 'write').map(action => action.label.replaceAll('\\', '/'))
    for (const expected of ['.opencode/commands/auto-milestones.md', '.opencode/commands/implement-plan.md', '.opencode/agents/implementer.md', '.opencode/workflows.json', '.opencode/opencode.jsonc', '.gitignore', 'AGENTS.md']) {
      assert.ok(labels.includes(expected), expected)
    }
    assert.deepEqual(warnings, [])
    assert.equal(existsSync(join(repo, '.opencode')), false, 'planning writes nothing')
    assert.ok(planInit(repo, options(), tempHome(false)).warnings.some(warning => warning.includes('review-model')))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('apply: existing files are kept without --force and replaced with it; a second run writes nothing', () => {
  const repo = tempRepo()
  const home = tempHome(true)
  try {
    mkdirSync(join(repo, '.opencode'), { recursive: true })
    writeFileSync(join(repo, '.opencode', 'workflows.json'), '{ "name": "MINE" }\n')
    writeFileSync(join(repo, 'AGENTS.md'), '# Mine\n')
    assert.ok(applyPlan(planInit(repo, options(), home).actions) > 0)
    assert.equal(readFileSync(join(repo, '.opencode', 'workflows.json'), 'utf8'), '{ "name": "MINE" }\n', 'an existing file is kept')
    assert.ok(readFileSync(join(repo, 'AGENTS.md'), 'utf8').startsWith('# Mine\n'))
    assert.equal(applyPlan(planInit(repo, options(), home).actions), 0, 'the second run changes nothing')
    const implementer = join(repo, '.opencode', 'agents', 'implementer.md')
    writeFileSync(implementer, 'customized\n')
    const forced = planInit(repo, options({ force: true }), home)
    assert.ok(forced.actions.some(action => action.kind === 'skip' && action.label.replaceAll('\\', '/') === '.opencode/workflows.json'), 'workflows.json is never a write, even with --force')
    applyPlan(forced.actions)
    assert.equal(readFileSync(join(repo, '.opencode', 'workflows.json'), 'utf8'), '{ "name": "MINE" }\n', '--force never overwrites the repository settings')
    assert.match(readFileSync(implementer, 'utf8'), /Implement an approved milestone plan/u, '--force restores the other template files')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('--update-agents only touches AGENTS.md and replaces just the block', () => {
  const repo = tempRepo()
  const home = tempHome(true)
  try {
    writeFileSync(join(repo, 'AGENTS.md'), `# Mine\n\n${BEGIN}\nstale block\n${END}\n\nown tail\n`)
    const { actions } = planInit(repo, options({ updateAgents: true }), home)
    assert.deepEqual(actions.map(action => action.label), ['AGENTS.md'])
    applyPlan(actions)
    const text = readFileSync(join(repo, 'AGENTS.md'), 'utf8')
    assert.ok(text.startsWith('# Mine\n\n'))
    assert.ok(text.endsWith('\n\nown tail\n'))
    assert.doesNotMatch(text, /stale block/u)
    assert.match(text, /里程碑自动推进/u, 'written as UTF-8')
    assert.equal(existsSync(join(repo, '.opencode')), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('the command previews by default and writes only with --apply', () => {
  const repo = tempRepo()
  try {
    const run = (...args) => spawnSync(process.execPath, [script, '--dir', repo, ...args], { encoding: 'utf8', env: { ...process.env, HOME: repo, USERPROFILE: repo } })
    const preview = run()
    assert.equal(preview.status, 0, preview.stderr)
    assert.match(preview.stdout, /这只是预览/u)
    assert.equal(existsSync(join(repo, 'AGENTS.md')), false)
    const applied = run('--apply')
    assert.equal(applied.status, 0, applied.stderr)
    assert.match(applied.stdout, /没有提交/u)
    assert.equal(existsSync(join(repo, '.opencode', 'commands', 'auto-milestones.md')), true)
    assert.match(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), /里程碑自动推进/u)
    assert.match(run('--apply').stdout, /已写入 0 个文件/u)
    assert.notEqual(spawnSync(process.execPath, [script, '--dir', tmpdir(), '--apply'], { encoding: 'utf8' }).status, 0, 'not a repository root')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
