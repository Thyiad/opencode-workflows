import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_PLAN_SIZE, isMain, loadConfig, missingEnv, repoRootOf } from '../src/config.mjs'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'workflows-config-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  return realpathSync.native(dir)
}

test('the repository is the git top level of the current directory', () => {
  const repo = tempRepo()
  try {
    mkdirSync(join(repo, 'specs/01-x'), { recursive: true })
    assert.equal(repoRootOf(join(repo, 'specs/01-x')), repo)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('settings: defaults without a file, values and validation with one', () => {
  const repo = tempRepo()
  try {
    const defaults = loadConfig(repo)
    assert.equal(defaults.name, basename(repo))
    assert.equal(defaults.commitScope, null)
    assert.deepEqual([defaults.requiredEnv, defaults.protectedDocs, defaults.machineNotes], [{}, [], []])
    assert.equal(defaults.pipelinesDir, join(repo, 'scripts', 'pipelines'))

    mkdirSync(join(repo, '.opencode'))
    writeFileSync(join(repo, '.opencode/workflows.json'), JSON.stringify({
      name: 'HARNESS', commitScope: 'asset', requiredEnv: { DB_URL: '测试库' }, protectedDocs: ['docs/API.md'], machineNotes: ['慢'], pipelinesDir: 'ops/pipelines',
    }))
    const config = loadConfig(repo)
    assert.equal(config.name, 'HARNESS')
    assert.equal(config.commitScope, 'asset')
    assert.equal(config.pipelinesDir, join(repo, 'ops/pipelines'))
    assert.deepEqual(missingEnv(config, {}), ['DB_URL（测试库）'])
    assert.deepEqual(missingEnv(config, { DB_URL: 'x' }), [])

    for (const commitScope of ['', 'M05', 'asset\nfix', 'asset): broken', null, 5]) {
      writeFileSync(join(repo, '.opencode/workflows.json'), JSON.stringify({ commitScope }))
      assert.throws(() => loadConfig(repo), /commitScope 必须是/u)
    }

    writeFileSync(join(repo, '.opencode/workflows.json'), JSON.stringify({ requiredEnv: ['DB_URL'], machineNotes: 'x' }))
    assert.throws(() => loadConfig(repo), /requiredEnv 必须是 \{ 变量名: 说明 \}；machineNotes 必须是字符串数组/u)
    writeFileSync(join(repo, '.opencode/workflows.json'), '{ nope')
    assert.throws(() => loadConfig(repo), /不是合法的 JSON/u)

    // The fallback session's model and agent; the model is checked for its shape only here.
    assert.deepEqual(defaults.fallback, { model: null, agent: null })
    writeFileSync(join(repo, '.opencode/workflows.json'), JSON.stringify({ fallback: { model: 'gogogo/claude-opus-5-5', agent: 'build' } }))
    assert.deepEqual(loadConfig(repo).fallback, { model: 'gogogo/claude-opus-5-5', agent: 'build' })
    for (const [fallback, message] of [
      [{ model: 'claude-opus-5-5' }, /fallback\.model 必须写成 provider\/model/u],
      [{ agent: '' }, /fallback\.agent 必须是非空字符串/u],
      [{ server: 'http://x' }, /fallback 只认 model、agent（多出：server）/u],
      ['gogogo/x', /fallback 必须是对象/u],
    ]) {
      writeFileSync(join(repo, '.opencode/workflows.json'), JSON.stringify({ fallback }))
      assert.throws(() => loadConfig(repo), message)
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('a command started through an npm link symlink still runs its main', { skip: process.platform === 'win32' ? 'npm uses .cmd shims on Windows' : false }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'workflows-link-'))
  try {
    const link = join(dir, 'refine-plan')
    symlinkSync(join(packageRoot, 'src', 'refine-plan.mjs'), link)
    assert.equal(isMain(pathToFileURL(join(packageRoot, 'src', 'refine-plan.mjs')).href, link), true)
    assert.equal(isMain(pathToFileURL(join(packageRoot, 'src', 'run-milestones.mjs')).href, link), false)
    const help = spawnSync(process.execPath, [link, '--help'], { encoding: 'utf8' })
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /^用法：refine-plan /u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('run-milestones works on the repository of the current directory', () => {
  const repo = tempRepo()
  try {
    mkdirSync(join(repo, 'specs/01-first'), { recursive: true })
    mkdirSync(join(repo, 'specs/oauth-old'), { recursive: true })
    writeFileSync(join(repo, 'specs/01-first/plan.md'), '# M1：第一个\n\n## 验收命令\n\n```bash\nnode --version\n```\n')
    writeFileSync(join(repo, 'specs/oauth-old/plan.md'), '# 没有编号\n')
    execFileSync('git', ['checkout', '-q', '-b', 'feat/x'], { cwd: repo })
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo })
    const result = spawnSync(process.execPath, [join(packageRoot, 'src', 'run-milestones.mjs'), '--dry-run'], { cwd: join(repo, 'specs'), encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /01-first {2}· 待执行/u)
    assert.doesNotMatch(result.stdout, /oauth-old/u)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('settings: planSize has the 35000 / 50000 defaults, takes overrides and rejects nonsense', () => {
  const repo = tempRepo()
  const write = value => writeFileSync(join(repo, '.opencode/workflows.json'), JSON.stringify(value))
  try {
    assert.deepEqual(loadConfig(repo).planSize, { warnBytes: 35_000, maxBytes: 50_000 })
    assert.deepEqual(DEFAULT_PLAN_SIZE, { warnBytes: 35_000, maxBytes: 50_000 })
    mkdirSync(join(repo, '.opencode'))
    write({ planSize: { maxBytes: 60_000 } })
    assert.deepEqual(loadConfig(repo).planSize, { warnBytes: 35_000, maxBytes: 60_000 }, 'one line overridden, the other kept')
    write({ planSize: { warnBytes: 0, maxBytes: 0 } })
    assert.deepEqual(loadConfig(repo).planSize, { warnBytes: 0, maxBytes: 0 }, '0 = no limit')
    write({ planSize: { warnBytes: 40_000, maxBytes: 30_000 } })
    assert.throws(() => loadConfig(repo), /planSize\.warnBytes 不能大于 planSize\.maxBytes/u)
    write({ planSize: { maxBytes: -1 } })
    assert.throws(() => loadConfig(repo), /planSize\.maxBytes 必须是非负整数/u)
    write({ planSize: { maxBytes: '50KB' } })
    assert.throws(() => loadConfig(repo), /planSize\.maxBytes 必须是非负整数/u)
    write({ planSize: { max: 1 } })
    assert.throws(() => loadConfig(repo), /planSize 只认 warnBytes、maxBytes（多出：max）/u)
    write({ planSize: [] })
    assert.throws(() => loadConfig(repo), /planSize 必须是对象/u)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})