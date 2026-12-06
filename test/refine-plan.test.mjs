import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  EXIT_CODES, acceptanceCheck, auditRun, baselineDiff, batchMail, blockingIssueIds, changedPaths, checkRound, collectDecisions, diffStat,
  displaySpec, documentsInScope, fenced, finishRun, fixPrompt, followUpPrompt, locate, mailFor,
  outcomeOf, outsideScope, parseArgs, parseVerdict, pendingKind, readRounds, refinableSpecs, refineCommand, refineSpec, renderReport, repoPath, resultsRecord, runDirsSince,
  fallbackReportSection, refineEntries, reviewedRecord, section, startRun, worstResult, worktreeSnapshot,
  DEFAULT_MAX_TOTAL_ROUNDS, convergenceProblem, convergenceStop, historyLines, markFresh, reviewHistory,
  DEFAULT_MAX_GROWTH, MIN_GROWTH_BYTES, continuedIssues, growthProblem, repeatedBlocking, stopReasons, unattendedNote,
  DEFAULT_MAX_ROUNDS, planSizeProblem, planSizeText, autopilotSection,
} from '../src/refine-plan.mjs'
import { startFakeOpenCode, writeAnswer } from './fake-opencode-server.mjs'
import { repoRootOf } from '../src/config.mjs'
import { splitFrontmatter } from '../src/run-milestones.mjs'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REFINE_PLAN = join(packageRoot, 'src', 'refine-plan.mjs')
// The template every repository copies its .opencode from.
const EXAMPLES = join(packageRoot, 'examples')

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'refine-plan-'))
  execFileSync('git', ['init', '-q', '-b', 'feat/test'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir })
  return dir
}

const PLAN = [
  '# M99：示例',
  '',
  '## 目标',
  '',
  '做一件事。',
  '',
  '## 验收命令',
  '',
  '```bash',
  'node --version',
  '```',
  '',
].join('\n')

test('arguments: one milestone directory, rounds, extra documents', () => {
  const options = parseArgs(['specs/35-foo', '--max-rounds', '3', '--also', 'docs/A.md,docs/B.md', '--also', 'docs/C.md'])
  assert.equal(options.spec, 'specs/35-foo')
  assert.equal(options.maxRounds, 3)
  assert.deepEqual(options.also, ['docs/A.md', 'docs/B.md', 'docs/C.md'])
  assert.equal(parseArgs(['--help']).help, true)
  assert.throws(() => parseArgs([]), /缺少里程碑目录/u)
  assert.throws(() => parseArgs(['a', 'b']), /只能给一个/u)
  assert.throws(() => parseArgs(['a', '--max-rounds', '0']), /正整数/u)
  assert.throws(() => parseArgs(['a', '--max-rounds']), /需要一个值/u)
  assert.throws(() => parseArgs(['a', '--bogus']), /未知参数/u)
  assert.equal(parseArgs(['--start', 'specs/35-foo', '--max-rounds', '2']).start, true)
  assert.equal(parseArgs(['--finish', '.plan-refine-logs/r']).finish, '.plan-refine-logs/r')
  assert.equal(parseArgs(['--check', '.plan-refine-logs/r']).check, '.plan-refine-logs/r')
  assert.throws(() => parseArgs(['--finish', 'r', 'specs/35-foo']), /只需要记录目录/u)
  assert.throws(() => parseArgs(['--check', 'r', 'specs/35-foo']), /只需要记录目录/u)
  assert.throws(() => parseArgs(['--start', '--check', 'r', 'specs/35-foo']), /只能用一个/u)
  assert.equal(parseArgs(['a', '--agent-timeout-hours', '2']).agentTimeoutHours, 2)
  assert.match(parseArgs(['a', '--notify-config', 'x.env']).notifyConfig, /x\.env$/u)
})

test('arguments: a batch selects several specs with --only, --from and --to', () => {
  const batch = parseArgs(['--only', '35,36', '--max-rounds', '3'])
  assert.equal(batch.spec, null, 'a batch takes no milestone directory')
  assert.equal(batch.only, '35,36')
  assert.equal(batch.maxRounds, 3)
  assert.equal(parseArgs(['--from', '35', '--to', '37']).from, '35')
  assert.equal(parseArgs(['--only', '35-37,40']).only, '35-37,40')
  assert.throws(() => parseArgs(['--only', '35', 'specs/36-foo']), /不要再给里程碑目录/u)
  assert.throws(() => parseArgs(['--only', '35', '--start']), /不能和 --start\/--check\/--finish/u)
  assert.throws(() => parseArgs(['--only', '35', '--finish', 'r']), /不能和 --start\/--check\/--finish/u)
  assert.throws(() => parseArgs(['--from', '3']), /两位或以上/u)
  assert.throws(() => parseArgs(['--only', 'foo']), /两位或以上/u)
  assert.throws(() => parseArgs(['--from', '37', '--to', '35']), /不能大于/u)
  assert.equal(parseArgs(['--only', '35', '--dry-run']).dryRun, true)
})

test('a batch lists numbered specs in order, skips implemented ones and needs plan.md', () => {
  const dir = tempRepo()
  try {
    for (const name of ['35-foo', '36-bar', '37-done']) {
      mkdirSync(join(dir, 'specs', name), { recursive: true })
      writeFileSync(join(dir, 'specs', name, 'plan.md'), PLAN)
    }
    writeFileSync(join(dir, 'specs/37-done/STATUS'), 'APPROVED\n')
    mkdirSync(join(dir, 'specs/38-empty'), { recursive: true })
    const picked = refinableSpecs({ only: '35-37', from: null, to: null }, join(dir, 'specs'))
    assert.deepEqual(picked.specs.map(item => item.rel), ['specs/35-foo', 'specs/36-bar'])
    assert.deepEqual(picked.skipped, ['specs/37-done'])
    assert.deepEqual(refinableSpecs({ only: null, from: '35', to: '36' }, join(dir, 'specs')).specs.map(item => item.rel), ['specs/35-foo', 'specs/36-bar'])
    assert.throws(() => refinableSpecs({ only: '38', from: null, to: null }, join(dir, 'specs')), /找不到 specs\/38-empty\/plan\.md/u)
    assert.deepEqual(refinableSpecs({ only: '35', from: null, to: null }, join(dir, 'no-specs')), { specs: [], skipped: [] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('repository paths stay inside the repository', () => {
  assert.equal(repoPath('specs/35-foo/', '/repo'), 'specs/35-foo')
  assert.equal(repoPath('/repo/docs/A.md', '/repo'), 'docs/A.md')
  assert.equal(repoPath('../other', '/repo'), null)
  assert.equal(repoPath('.', '/repo'), null)
})

test('the batch mail sums the outcomes, the decisions and the time', () => {
  const mail = batchMail([
    { shown: 'specs/35-foo', result: 'approved', outcome: '第 2 轮评审通过', problems: [], reportFile: 'specs/35-foo/refine-report.md', durationMs: 65_000, decisions: [] },
    { shown: 'specs/36-bar', result: 'failed', outcome: '运行检查未通过', problems: ['改动了范围以外的文件：code.js'], reportFile: 'specs/36-bar/refine-report.md', durationMs: 55_000, decisions: [{ source: 'x', text: 'y' }] },
  ], '[REPO]')
  assert.match(mail.subject, /^\[REPO\] ❌ plan 评审 2 个：通过 1、失败 1$/u)
  assert.match(mail.text, /总用时：2 分 0 秒/u)
  assert.match(mail.text, /需要你决定的问题：1 个/u)
  assert.match(mail.text, /✅ specs\/35-foo：第 2 轮评审通过[\s\S]*改动说明：specs\/35-foo\/refine-report\.md/u)
  assert.match(mail.text, /❌ specs\/36-bar：运行检查未通过[\s\S]*改动了范围以外的文件：code\.js/u)
  assert.match(batchMail([{ shown: 'specs/x', result: 'unresolved', outcome: '达到 5 轮上限', problems: [], reportFile: null, durationMs: 1000, decisions: [] }], '').subject,
    /^⚠️ plan 评审 1 个：未解决 1$/u)
})

test('the verdict is the first non-empty line only', () => {
  assert.equal(parseVerdict('\nAPPROVED\n\n理由'), 'APPROVED')
  assert.equal(parseVerdict('**CHANGES_REQUESTED**\n## 阻塞问题'), 'CHANGES_REQUESTED')
  assert.equal(parseVerdict('`APPROVED`'), 'APPROVED')
  assert.equal(parseVerdict('我先看一下。\nAPPROVED'), null)
  assert.equal(parseVerdict('APPROVED WITH CHANGES'), null)
  assert.equal(parseVerdict(''), null)
})

test('blocking issue IDs come from the blocking section of this round', () => {
  const review = [
    'CHANGES_REQUESTED',
    '## 阻塞问题',
    '### R2-1：路径不对',
    '见 R1-3。',
    '### R2-2：命令不存在',
    '重复提到 R2-1',
    '## 需人工决定',
    '### R2-3：要不要做',
  ].join('\n')
  assert.deepEqual(blockingIssueIds(review, 2), ['R2-1', 'R2-2'])
  assert.equal(section(review, '需人工决定'), '### R2-3：要不要做')
  assert.equal(section(review, '非阻塞建议'), '')
})

test('the scope check notices edits to already modified files and anything outside the documents', () => {
  const dir = tempRepo()
  try {
    mkdirSync(join(dir, 'specs/35-foo'), { recursive: true })
    writeFileSync(join(dir, 'specs/35-foo/plan.md'), PLAN)
    writeFileSync(join(dir, 'specs/35-foo/notes.md'), 'notes\n')
    writeFileSync(join(dir, 'specs/35-foo/STATUS'), 'APPROVED\n')
    writeFileSync(join(dir, 'specs/35-foo/refine-report.md'), 'old report\n')
    writeFileSync(join(dir, 'code.js'), 'one\n')
    execFileSync('git', ['add', '.'], { cwd: dir })
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir })
    // Only plan.md by default: notes, snapshots and the like stay read-only unless named with --also.
    assert.deepEqual(documentsInScope('specs/35-foo'), ['specs/35-foo/plan.md'])
    assert.deepEqual(documentsInScope('specs/35-foo', ['specs/35-foo/notes.md', 'specs/35-foo/plan.md']), ['specs/35-foo/plan.md', 'specs/35-foo/notes.md'])

    writeFileSync(join(dir, 'specs/35-foo/plan.md'), `${PLAN}draft\n`)
    const before = worktreeSnapshot(dir)
    writeFileSync(join(dir, 'specs/35-foo/plan.md'), `${PLAN}draft, edited\n`)
    writeFileSync(join(dir, 'code.js'), 'two\n')
    writeFileSync(join(dir, 'new.txt'), 'new\n')
    const changed = changedPaths(before, worktreeSnapshot(dir))
    assert.deepEqual(changed, ['code.js', 'new.txt', 'specs/35-foo/plan.md'])
    assert.deepEqual(outsideScope(changed, ['specs/35-foo/plan.md']), ['code.js', 'new.txt'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the baseline diff shows repository paths on both sides', () => {
  const dir = tempRepo()
  try {
    mkdirSync(join(dir, 'specs/35-foo'), { recursive: true })
    writeFileSync(join(dir, 'specs/35-foo/plan.md'), 'line one\nline two\n')
    writeFileSync(join(dir, 'specs/35-foo/same.md'), 'same\n')
    const runDir = join(dir, '.plan-refine-logs/run')
    for (const name of ['plan.md', 'same.md']) {
      mkdirSync(join(runDir, 'baseline/specs/35-foo'), { recursive: true })
      copyFileSync(join(dir, 'specs/35-foo', name), join(runDir, 'baseline/specs/35-foo', name))
    }
    writeFileSync(join(dir, 'specs/35-foo/plan.md'), 'line one\nline 2\nline three\n')
    const diff = baselineDiff({ runDir, documents: ['specs/35-foo/plan.md', 'specs/35-foo/same.md'], cwd: dir })
    assert.match(diff, /^diff --git a\/specs\/35-foo\/plan\.md b\/specs\/35-foo\/plan\.md$/mu)
    assert.match(diff, /^--- a\/specs\/35-foo\/plan\.md$/mu)
    assert.doesNotMatch(diff, /baseline|same\.md/u)
    assert.deepEqual([...diffStat(diff)], [['specs/35-foo/plan.md', { added: 2, removed: 1 }]])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a diff of Markdown with its own code blocks stays inside one fence', () => {
  const diff = ' ```bash\n-node a\n+node b\n ```\n ~~~ tilde\n'
  const block = fenced(diff, 'diff')
  assert.ok(block.startsWith('~~~~ '.trim()))
  const fence = block.split('\n')[0].replace('diff', '')
  assert.equal(fence, '~~~~')
  assert.ok(block.endsWith(`\n${fence}`))
})

test('the acceptance block is checked the way the milestone runner parses it', () => {
  assert.equal(acceptanceCheck(PLAN).ok, true)
  assert.match(acceptanceCheck(PLAN).text, /node --version/u)
  const broken = acceptanceCheck('# M99：示例\n\n## 验收命令\n\n```bash\nexport A=1\nnode a\n```\n')
  assert.equal(broken.ok, false)
  assert.match(broken.text, /阻塞/u)
})

test('the report lists rounds, changed documents, unresolved issues and the diff', () => {
  const report = renderReport({
    title: 'M99：示例', date: '2026/10/5 10:00:00', reviewerModels: ['openai/gpt-6-sol#xhigh'], editorModel: 'deepseek/deepseek-flash#max',
    runDir: '.plan-refine-logs/r', outcome: '达到 2 轮上限', durationMs: 65_000,
    rounds: [
      { round: 1, model: 'openai/gpt-6-sol#xhigh', verdict: 'CHANGES_REQUESTED', issues: ['R1-1', 'R1-2'], responseFile: 'x' },
      { round: 2, model: 'openai/gpt-6-sol#xhigh', verdict: 'CHANGES_REQUESTED', issues: ['R2-1'], responseFile: null },
    ],
    body: '## 概要\n\n改了验收命令。', unresolved: '## 阻塞问题\n\n### R2-1：还有问题',
    diff: 'diff --git a/specs/x/plan.md b/specs/x/plan.md\n--- a/specs/x/plan.md\n+++ b/specs/x/plan.md\n@@ -1 +1 @@\n-a\n+b\n',
  })
  assert.match(report, /^# M99：示例：plan 自动评审与修改记录/u)
  assert.match(report, /不是需求/u)
  assert.match(report, /`specs\/x\/plan\.md`（\+1 \/ -1）/u)
  assert.match(report, /\| 1 \| `openai\/gpt-6-sol#xhigh` \| CHANGES_REQUESTED \| R1-1、R1-2 \| 已回应 \|/u)
  assert.match(report, /## 仍未解决的阻塞问题/u)
  assert.match(report, /~~~~diff\n/u)
  assert.match(report, /1 分 5 秒/u)
})

test('the example agents and command: editor drives, reviewer stays read-only', () => {
  const read = path => readFileSync(join(EXAMPLES, path), 'utf8')
  const command = splitFrontmatter(read('.opencode/commands/refine-plan.md'))
  assert.equal(command.fields.agent, 'plan-editor')
  for (const step of ['--start', '--check', '--finish']) assert.ok(command.body.includes(`refine-plan ${step}`), step)
  assert.doesNotMatch(command.body, /scripts\/refine-plan|node [^\n]*refine-plan/u, 'the command calls the global command, not a path')
  assert.match(command.body, /\$ARGUMENTS/u)

  const editor = read('.opencode/agents/plan-editor.md')
  assert.equal(splitFrontmatter(editor).fields.mode, 'primary')
  assert.ok(editor.includes('action: subagent, resource: plan-reviewer, effect: allow'))
  for (const step of ['--start', '--check', '--finish']) assert.ok(editor.includes(`"refine-plan ${step} *"`), step)

  const reviewer = read('.opencode/agents/plan-reviewer.md')
  assert.ok(['subagent', 'all'].includes(splitFrontmatter(reviewer).fields.mode))
  assert.doesNotMatch(reviewer, /action: (edit|subagent)[^\n]*effect: allow/u, 'the reviewer stays read-only')
})

const MODELS = { 'plan-editor': 'e/m#y', 'plan-reviewer': 'r/m#x', 'plan-reviewer-fallback': 'f/m#z' }

// A temporary repository with specs/35-foo/plan.md and a started run.
function startedRepo({ maxRounds = 2, plan = PLAN } = {}) {
  const dir = tempRepo()
  mkdirSync(join(dir, 'specs/35-foo'), { recursive: true })
  writeFileSync(join(dir, 'specs/35-foo/plan.md'), plan)
  writeFileSync(join(dir, '.gitignore'), '.plan-refine-logs/\ndocs/ignored/\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir })
  const runDir = startRun({ spec: 'specs/35-foo', documents: ['specs/35-foo/plan.md'], title: 'M99：示例', models: MODELS,
    maxRounds, cwd: dir, now: new Date('2026-10-05T01:00:00Z') })
  // One round the way the command does it: --check, then the saved review.
  const round = (review, { response = null, edit = null } = {}) => {
    const { round: n } = checkRound(runDir, dir)
    writeFileSync(join(runDir, `round-${n}-review.md`), review)
    if (edit) writeFileSync(join(dir, 'specs/35-foo/plan.md'), edit)
    if (response) writeFileSync(join(runDir, `round-${n}-response.md`), response)
  }
  return { dir, runDir, round }
}

test('record selection excludes previous runs in the same second but keeps every new start', () => {
  const { dir, runDir } = startedRepo()
  try {
    const since = new Date('2026-10-05T01:00:00Z')
    const previousNames = new Set([basename(runDir)])
    const start = milliseconds => startRun({ spec: 'specs/35-foo', documents: ['specs/35-foo/plan.md'], title: 'M99：示例',
      models: MODELS, maxRounds: 2, cwd: dir, now: new Date(since.getTime() + milliseconds) })
    const second = start(250)
    assert.deepEqual(runDirsSince('specs/35-foo', since, dir, previousNames), [second])
    const third = start(500)
    assert.deepEqual(runDirsSince('specs/35-foo', since, dir, previousNames), [third, second])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the command steps: --start, --check per round, --finish writes the report from the records', () => {
  const { dir, runDir, round } = startedRepo()
  try {
    assert.equal(readFileSync(join(runDir, 'baseline/specs/35-foo/plan.md'), 'utf8'), PLAN)
    assert.ok(existsSync(join(runDir, 'worktree.json')))
    assert.deepEqual(runDirsSince('specs/35-foo', new Date('2026-10-05T01:00:00Z'), dir), [runDir])
    assert.deepEqual(runDirsSince('specs/35-foo', new Date('2026-10-05T01:00:01Z'), dir), [])
    assert.throws(() => finishRun(runDir, { cwd: dir }), /还没有任何一轮评审记录/u)

    round('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1：缺一句\n', { edit: `${PLAN}补一句。\n`,
      response: '## 处理结果\n\n### R1-1：缺一句\n- 结论：已修改\n\n### R1-2：要不要做\n- 结论：需人工决定\n- 理由：这是产品决定\n' })
    round('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R2-1：还缺\n\n## 需人工决定\n\n### R2-2：要不要做\n')
    // Older runs recorded which reviewer produced each verdict.
    writeFileSync(join(runDir, 'round-2-reviewer'), 'plan-reviewer-fallback\n')
    writeFileSync(join(runDir, 'report-body.md'), '## 概要\n\n补了一句。\n')
    const rounds = readRounds(runDir, dir)
    assert.deepEqual(rounds.map(item => [item.round, item.verdict, item.issues, Boolean(item.responseFile), item.model, Boolean(item.documents)]),
      [[1, 'CHANGES_REQUESTED', ['R1-1'], true, 'r/m#x', true], [2, 'CHANGES_REQUESTED', ['R2-1'], false, 'f/m#z', true]])
    assert.notDeepEqual(rounds[0].documents, rounds[1].documents, 'round 2 saw the edited plan')
    assert.equal(outcomeOf(rounds, 2), '达到 2 轮上限，仍有 1 个阻塞问题未解决')
    assert.equal(outcomeOf(rounds, 5), '停在第 2 轮，仍有 1 个阻塞问题未解决')
    assert.match(outcomeOf(rounds.slice(0, 1), 5), /没有再评审/u)
    assert.deepEqual(collectDecisions(rounds).map(item => item.source), ['第 1 轮修改方', '第 2 轮评审'])

    const result = finishRun(runDir, { cwd: dir, now: new Date('2026-10-05T01:02:00Z') })
    assert.deepEqual(result.problems, [])
    assert.equal(result.outcome, '达到 2 轮上限，仍有 1 个阻塞问题未解决')
    assert.equal(result.reportFile, 'specs/35-foo/refine-report.md')
    const report = readFileSync(join(dir, result.reportFile), 'utf8')
    assert.match(report, /补了一句。/u)
    assert.match(report, /## 需人工决定的问题（各轮原文汇总）[\s\S]*第 1 轮修改方[\s\S]*R1-2[\s\S]*第 2 轮评审[\s\S]*R2-2/u)
    assert.match(report, /## 仍未解决的阻塞问题[\s\S]*R2-1/u)
    assert.match(report, /\+补一句。/u)
    assert.match(report, /2 分 0 秒/u)
    assert.match(report, /评审：`r\/m#x`、`f\/m#z`；修改：`e\/m#y`/u)
    assert.doesNotMatch(report, /运行检查发现的问题/u)

    const mail = mailFor({ title: 'M99：示例', spec: 'specs/35-foo', result: 'unresolved', outcome: result.outcome, reportFile: result.reportFile,
      runDir: '.plan-refine-logs/r', logFile: '.plan-refine-logs/r.runner.log', durationMs: 120_000, rounds: result.rounds, decisions: result.decisions })
    assert.match(mail.subject, /^⚠️ plan 评审 M99：示例：达到 2 轮上限/u)
    assert.match(mail.text, /需要你决定的问题：2 个/u)
    assert.match(mail.text, /git diff -- specs\/35-foo/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The four gaps found in review, each reproduced and caught by the final check.
test('an approval counts only for the version it saw: editing afterwards is caught', () => {
  const { dir, runDir, round } = startedRepo()
  try {
    round('APPROVED\n')
    writeFileSync(join(dir, 'specs/35-foo/plan.md'), '# M99：示例\n\n改坏了，验收命令也删了。\n')
    const result = finishRun(runDir, { cwd: dir })
    assert.equal(result.approved, false)
    assert.equal(result.verdict, 'APPROVED')
    assert.match(result.problems.join('\n'), /第 1 轮评审之后又改了文档，当前内容没有经过评审：specs\/35-foo\/plan\.md/u)
    assert.match(result.problems.join('\n'), /验收命令无法使用/u)
    assert.match(result.outcome, /^运行检查未通过（评审记录：第 1 轮评审通过）/u)
    const report = readFileSync(join(dir, result.reportFile), 'utf8')
    assert.match(report, /## 运行检查发现的问题/u)
    assert.equal(reviewedRecord(report), null, 'no approved version to record')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('需人工决定 items reach the report when round 1 approves without any edit', () => {
  const { dir, runDir, round } = startedRepo()
  try {
    round('APPROVED\n\n## 需人工决定\n\n### R1-1：问候语用哪种措辞\n- 建议：你好，名字\n')
    const result = finishRun(runDir, { cwd: dir })
    assert.equal(result.approved, true)
    const report = readFileSync(join(dir, result.reportFile), 'utf8')
    assert.match(report, /第一轮评审即通过/u)
    assert.match(report, /## 需人工决定的问题（各轮原文汇总）[\s\S]*R1-1：问候语用哪种措辞/u)
    // The approved version and the decision gate, for refine-and-run to tell a later edit from it.
    const documents = { 'specs/35-foo/plan.md': createHash('sha1').update(PLAN).digest('hex') }
    assert.deepEqual(reviewedRecord(report), { documents, decisions: 1, accepted: false })
    finishRun(runDir, { cwd: dir, acceptDecisions: true })
    assert.deepEqual(reviewedRecord(readFileSync(join(dir, result.reportFile), 'utf8')), { documents, decisions: 1, accepted: true })
    assert.equal(reviewedRecord('<!-- refine-plan reviewed: {"specs/35-foo/plan.md":"a"} -->'), null, 'an incomplete record counts for nothing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--finish alone (the interactive entry) checks the scope since --start, ignored files included', () => {
  const { dir, runDir, round } = startedRepo()
  try {
    round('APPROVED\n')
    mkdirSync(join(dir, 'docs/ignored'), { recursive: true })
    writeFileSync(join(dir, 'docs/ignored/notes.md'), 'written by the editor\n')
    writeFileSync(join(dir, 'code.js'), 'stray\n')
    const result = finishRun(runDir, { cwd: dir })
    assert.equal(result.approved, false)
    assert.deepEqual(result.problems, ['改动了范围以外的文件：code.js、docs/ignored/notes.md'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// OPOC M04: a run stalled for 17 hours, finished after a later run had been
// approved and committed, and replaced that report with its stale failure.
test('a stalled run that finishes late does not overwrite the report of a newer run', () => {
  const { dir, runDir: stale, round } = startedRepo()
  try {
    round('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1：缺一句\n')
    const newer = startRun({ spec: 'specs/35-foo', documents: ['specs/35-foo/plan.md'], title: 'M99：示例', models: MODELS,
      maxRounds: 2, cwd: dir, now: new Date('2026-10-05T01:30:00Z') })
    checkRound(newer, dir)
    writeFileSync(join(newer, 'round-1-review.md'), 'APPROVED\n')
    const approved = finishRun(newer, { cwd: dir })
    assert.equal(approved.approved, true)
    const reportFile = join(dir, approved.reportFile)
    const newerReport = readFileSync(reportFile, 'utf8')

    const late = finishRun(stale, { cwd: dir })
    assert.equal(late.approved, false)
    assert.match(late.problems.join('\n'), /refine-report\.md 已由更晚开始的运行（\.plan-refine-logs\/35-foo-[^）]+）生成/u)
    assert.equal(readFileSync(reportFile, 'utf8'), newerReport, 'the newer report stays in place')

    // The run that wrote the report may regenerate it.
    assert.deepEqual(finishRun(newer, { cwd: dir }).problems, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the final check: missing --check, missing or extra rounds, reviews without a verdict', () => {
  const { dir, runDir, round } = startedRepo()
  try {
    assert.deepEqual(auditRun(runDir, { cwd: dir }), ['一轮评审记录也没有'])
    round('CHANGES_REQUESTED\n')
    writeFileSync(join(runDir, 'round-2-review.md'), 'LGTM\n')
    assert.deepEqual(auditRun(runDir, { cwd: dir }), [
      '第 2 轮评审记录的第一行不是 APPROVED 或 CHANGES_REQUESTED',
      '第 2 轮评审前没有执行 --check，不知道评审的是哪个版本',
    ])
    writeFileSync(join(runDir, 'round-4-review.md'), 'APPROVED\n')
    assert.match(auditRun(runDir, { cwd: dir }).join('\n'), /评审了 3 轮，超过上限 2[\s\S]*缺少第 3 轮/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- the guards of --check ------------------------------------------------------

const PLAN_BYTES = Buffer.byteLength(PLAN)
const PLAN_PATH = 'specs/35-foo/plan.md'
// A plan of 4000 bytes: growing by a quarter is more than MIN_GROWTH_BYTES.
const BIG = `${PLAN}${'y'.repeat(4000 - PLAN_BYTES)}`
const checkCli = runDir => spawnSync(process.execPath, [REFINE_PLAN, '--check', runDir], { cwd: dirname(dirname(runDir)), encoding: 'utf8' })

// OPOC-DSH M67: the editor ran --check again without saving the review, so
// every round was recorded as round 1 and nobody noticed until --finish.
test('--check refuses to start a round while the review of the round it checked last is not saved', () => {
  const { dir, runDir } = startedRepo({ maxRounds: 5 })
  try {
    const first = checkRound(runDir, dir)
    assert.equal(first.round, 1, 'round 1 needs no earlier review')
    assert.equal(first.stopped, null)
    assert.equal(first.check.ok, true)
    const hash = createHash('sha1').update(PLAN).digest('hex')
    assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'round-1-documents.json'), 'utf8')),
      { documents: { 'specs/35-foo/plan.md': hash }, bytes: { 'specs/35-foo/plan.md': PLAN_BYTES } })
    const before = readFileSync(join(runDir, 'round-1-documents.json'), 'utf8')

    writeFileSync(join(dir, 'specs/35-foo/plan.md'), `${PLAN}改一句。\n`)
    assert.throws(() => checkRound(runDir, dir), /第 1 轮已经执行过 --check，但这一轮的评审没有保存（\.plan-refine-logs\/35-foo-[^/]+\/round-1-review\.md 不存在）[\s\S]*原样保存[\s\S]*这次什么也没有记录/u)
    const cli = checkCli(runDir)
    assert.equal(cli.status, 1, cli.stdout + cli.stderr)
    assert.match(cli.stderr, /这一轮的评审没有保存/u)
    assert.equal(readFileSync(join(runDir, 'round-1-documents.json'), 'utf8'), before, 'nothing recorded')
    assert.deepEqual(readdirSync(runDir).filter(name => name.startsWith('round-') || name === 'stopped.json'), ['round-1-documents.json'])

    // The normal path: the review saved, then the next --check.
    writeFileSync(join(runDir, 'round-1-review.md'), 'CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1：缺一句\n')
    const ok = checkCli(runDir)
    assert.equal(ok.status, 0, ok.stdout + ok.stderr)
    assert.match(ok.stdout, /第 2 轮评审前的文档版本已记录/u)
    assert.ok(existsSync(join(runDir, 'round-2-documents.json')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--check measures the documents itself and stops a run whose documents keep growing', () => {
  const { dir, runDir, round } = startedRepo({ maxRounds: 5, plan: BIG })
  try {
    const quarter = `${BIG}${'x'.repeat(1000)}`
    const half = `${BIG}${'x'.repeat(2000)}`
    round('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1：缺一句\n', { edit: quarter, response: '## 处理结果\n\n### R1-1：缺一句\n- 结论：已修改\n' })
    // Up to the limit is fine: round 2 is recorded with the size it measured.
    round('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R2-1：还缺一句\n', { edit: half, response: '## 处理结果\n\n### R2-1：还缺一句\n- 结论：已修改\n' })
    assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'round-2-documents.json'), 'utf8')).bytes, { [PLAN_PATH]: Buffer.byteLength(quarter) })
    assert.deepEqual(readRounds(runDir, dir).map(item => item.bytes[PLAN_PATH]), [4000, 5000])

    const cli = checkCli(runDir)
    assert.equal(cli.status, 3, cli.stdout + cli.stderr)
    assert.match(cli.stdout, /■ 评审不收敛，在第 3 轮评审前停止：/u)
    assert.match(cli.stdout, new RegExp(`\`specs/35-foo/plan\\.md\` 从 4000 字节 增长到 ${Buffer.byteLength(half)} 字节（\\+50%），超过 --max-growth 25%`, 'u'))
    assert.match(cli.stdout, /不要再修改范围内的文档，也不要再调用评审员：直接执行第 3 步（Finish）[\s\S]*refine-plan --finish/u)
    assert.ok(!existsSync(join(runDir, 'round-3-documents.json')), 'the stopped round is not recorded')
    assert.ok(existsSync(join(runDir, 'stopped.json')))
    // Asking again gives the same answer and records nothing.
    const again = checkRound(runDir, dir)
    assert.equal(again.round, 3)
    assert.match(again.stopped.reasons[0], /\+50%/u)
    assert.ok(!existsSync(join(runDir, 'round-3-documents.json')))

    writeFileSync(join(runDir, 'report-body.md'), '## 概要\n\n越改越长。\n')
    const result = finishRun(runDir, { cwd: dir, now: new Date('2026-10-05T01:02:00Z') })
    assert.equal(result.approved, false)
    assert.deepEqual(result.problems, [], 'the unreviewed edits of round 2 are explained by the stop')
    assert.match(result.outcome, /^评审不收敛，在第 3 轮评审前停止（第 2 轮评审后的修改未经复核）：`specs\/35-foo\/plan\.md` 从/u)
    assert.match(result.stalled, /超过 --max-growth 25%/u)
    const text = readFileSync(join(dir, result.reportFile), 'utf8')
    assert.ok(text.includes(`| 文档规模 | \`specs/35-foo/plan.md\`：评审前 4000 → 第 1 轮 4000 → 第 2 轮 ${Buffer.byteLength(quarter)} → 现在 ${Buffer.byteLength(half)} 字节（+50%） |`), text)
    assert.equal(reviewedRecord(text), null)

    writeFileSync(join(dir, 'specs/35-foo/plan.md'), `${half}停下以后又改。\n`)
    assert.match(finishRun(runDir, { cwd: dir }).problems.join('\n'), /--check 在第 3 轮评审前停止之后又改了文档：specs\/35-foo\/plan\.md/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the growth limit: one check for each document over the oldest baseline since the last approval, --max-growth (0 = no limit)', () => {
  const at = (size, other) => ({ bytes: { [PLAN_PATH]: size, ...(other ? { 'docs/A.md': other } : {}) } })
  const grow = (history, bytes, extra = {}) => stopReasons({ round: 2, rounds: [], history, bytes, ...extra })
  assert.deepEqual(stopReasons({ round: 1, rounds: [], history: [at(4000)], bytes: { [PLAN_PATH]: 9000 } }), [], 'growth alone does not stop round 1')
  assert.deepEqual(grow([at(4000)], { [PLAN_PATH]: 5000 }), [])
  assert.match(grow([at(4000)], { [PLAN_PATH]: 5200 })[0], /^`specs\/35-foo\/plan\.md` 从 4000 字节 增长到 5200 字节（\+30%），超过 --max-growth 25%/u)
  assert.deepEqual(grow([at(4000)], { [PLAN_PATH]: 5200 }, { maxGrowth: 40 }), [])
  assert.deepEqual(grow([at(4000)], { [PLAN_PATH]: 9000 }, { maxGrowth: 0 }), [])
  assert.deepEqual(grow([{ bytes: { [PLAN_PATH]: 0 } }], { [PLAN_PATH]: 9000 }), [], 'nothing to compare with')
  // A short document may gain a few lines; only MIN_GROWTH_BYTES and more counts.
  assert.equal(MIN_GROWTH_BYTES, 1024)
  assert.deepEqual(grow([at(100)], { [PLAN_PATH]: 1100 }), [])
  assert.equal(grow([at(100)], { [PLAN_PATH]: 1124 }).length, 1)
  // Each document on its own: a big unchanged one does not hide a plan that keeps growing.
  assert.equal(grow([at(4000, 100_000)], { [PLAN_PATH]: 5200, 'docs/A.md': 100_000 }).length, 1)
  // The oldest baseline counts: this run's own baseline (the last) only grew 8%.
  assert.equal(grow([at(4000), at(4800)], { [PLAN_PATH]: 5200 }).length, 1)
  assert.match(growthProblem([at(4000), at(4800)], { [PLAN_PATH]: 5200 }), /从 4000 字节 增长到 5200 字节（\+30%）/u)

  const { dir, runDir, round } = startedRepo({ maxRounds: 5 })
  try {
    assert.equal(JSON.parse(readFileSync(join(runDir, 'meta.json'), 'utf8')).maxGrowth, DEFAULT_MAX_GROWTH)
    const unlimited = startRun({ spec: 'specs/35-foo', documents: ['specs/35-foo/plan.md'], title: 'M99：示例', models: MODELS,
      maxRounds: 5, maxGrowth: 0, cwd: dir, now: new Date('2026-10-05T02:00:00Z') })
    checkRound(unlimited, dir)
    writeFileSync(join(unlimited, 'round-1-review.md'), 'CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1：缺一句\n')
    writeFileSync(join(dir, 'specs/35-foo/plan.md'), `${PLAN}${'x'.repeat(5000)}`)
    assert.equal(checkRound(unlimited, dir).stopped, null)
    // An older run without maxGrowth in meta.json gets the default.
    round('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1：缺一句\n')
    const meta = JSON.parse(readFileSync(join(runDir, 'meta.json'), 'utf8'))
    delete meta.maxGrowth
    writeFileSync(join(runDir, 'meta.json'), JSON.stringify(meta))
    assert.match(checkRound(runDir, dir).stopped.reasons[0], /超过 --max-growth 25%/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--check counts the growth from the first run since the last approval, not from this run\'s own baseline', () => {
  const dir = tempRepo()
  try {
    mkdirSync(join(dir, 'specs/35-foo'), { recursive: true })
    writeFileSync(join(dir, '.gitignore'), '.plan-refine-logs/\n')
    // An earlier run that did not approve, from a 4000-byte plan.
    writeRun(dir, { startedAt: '2026-10-05T00:00:00.000Z', reviews: [blocked(1, 3)], planBytes: 4000 })
    writeFileSync(join(dir, 'specs/35-foo/plan.md'), `${PLAN}${'x'.repeat(4800 - PLAN_BYTES)}`)
    const runDir = startRun({ spec: 'specs/35-foo', documents: [PLAN_PATH], title: 'M99：示例', models: MODELS,
      maxRounds: 5, cwd: dir, now: new Date('2026-10-05T01:00:00Z') })
    assert.equal(checkRound(runDir, dir).stopped, null)
    writeFileSync(join(runDir, 'round-1-review.md'), blocked(1, 2))
    writeFileSync(join(dir, 'specs/35-foo/plan.md'), `${PLAN}${'x'.repeat(5200 - PLAN_BYTES)}`)
    // +8% in this run, +30% since the first run.
    assert.match(checkRound(runDir, dir).stopped.reasons[0], /`specs\/35-foo\/plan\.md` 从 4000 字节 增长到 5200 字节（\+30%），超过 --max-growth 25%（自上次通过或 --fresh 以来）/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('continued issues are read from the marker right after the issue number in the blocking section only', () => {
  const review = [
    'CHANGES_REQUESTED',
    '',
    '## 阻塞问题',
    '',
    '### R3-1 [延续 R2-1] 幂等重放规则仍不一致',
    '- 问题：R2-1 仍未闭合，和 R1-4 也有关。',
    '### **R3-2** 【延续 R2-2、R1-1】 成员建档',
    '### R3-3：[延续：R2-3]',
    '### R3-4 新问题',
    '- 问题：延续 R2-4 的思路，但这是新问题。',
    '### R3-5 幂等 [延续 R2-5]',
    '',
    '## 需人工决定',
    '',
    '### R3-6 [需人工决定] [延续 R2-6]',
  ].join('\n')
  assert.deepEqual([...continuedIssues(review, 3)], [['R3-1', ['R2-1']], ['R3-2', ['R2-2', 'R1-1']], ['R3-3', ['R2-3']]])
  assert.deepEqual([...continuedIssues(review, 4)], [], 'only this round\'s issues')

  const rounds = [
    { round: 2, issues: ['R2-1', 'R2-2'], text: '' },
    { round: 3, issues: ['R3-1', 'R3-2', 'R3-3'], text: review },
  ]
  assert.deepEqual(repeatedBlocking(rounds), [{ issue: 'R3-1', continues: ['R2-1'] }, { issue: 'R3-2', continues: ['R2-2'] }])
  assert.deepEqual(repeatedBlocking([{ ...rounds[0], issues: ['R2-9'] }, rounds[1]]), [], 'the earlier issue did not block (需人工决定, say)')
  assert.deepEqual(repeatedBlocking([{ ...rounds[0], round: 1, issues: ['R2-1'] }, rounds[1]]), [], 'not the round right before')
  assert.deepEqual(repeatedBlocking(rounds.slice(1)), [])
})

test('--check stops a run whose blocking issue continues a blocking issue of the round before', () => {
  const { dir, runDir, round } = startedRepo({ maxRounds: 5 })
  try {
    round('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1 幂等重放\n\n### R1-2 文件错误\n\n## 需人工决定\n\n### R1-3 [需人工决定] 录音\n',
      { edit: `${PLAN}补规则。\n`, response: '## 处理结果\n\n### R1-1\n- 结论：已修改\n' })
    // Continuing an issue that only waited for the user does not count.
    round('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R2-1 新问题\n\n## 需人工决定\n\n### R2-2 [需人工决定] [延续 R1-3] 录音\n',
      { response: '## 处理结果\n\n### R2-1\n- 结论：已修改\n' })
    round('CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R3-1 [延续 R2-1] 新问题只修了一半\n',
      { edit: `${PLAN}再补规则。\n`, response: '## 处理结果\n\n### R3-1\n- 结论：已修改\n' })
    const cli = checkCli(runDir)
    assert.equal(cli.status, 3, cli.stdout + cli.stderr)
    assert.match(cli.stdout, /同一个阻塞问题连续两轮出现：第 3 轮的 R3-1 延续第 2 轮的 R2-1。应当围绕一条简单规则重写这一部分，或者交给用户决定，不要再打补丁/u)
    assert.ok(!existsSync(join(runDir, 'round-4-documents.json')))
    const result = finishRun(runDir, { cwd: dir })
    assert.deepEqual(result.problems, [])
    assert.match(result.outcome, /^评审不收敛，在第 4 轮评审前停止（第 3 轮评审后的修改未经复核）：同一个阻塞问题连续两轮出现/u)
    // A review after the stop is caught.
    writeFileSync(join(runDir, 'round-4-review.md'), 'APPROVED\n')
    const late = finishRun(runDir, { cwd: dir })
    assert.equal(late.approved, false)
    assert.match(late.problems.join('\n'), /--check 在第 4 轮评审前停止之后又评审了/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A stand-in for opencode playing plan-editor under /refine-plan: it runs the
// command's steps the way the agent is told to; FAKE_* switches make it misbehave.
const FAKE_OPENCODE = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
if (args.join(' ') === 'debug agents --standalone') {
  console.log(JSON.stringify([
    { id: 'plan-editor', model: { providerID: 'deepseek', id: 'deepseek-flash', variant: 'max' } },
    { id: 'plan-reviewer', model: { providerID: 'test', id: 'configured-reviewer', variant: 'high' } },
  ]))
  process.exit(0)
}
if (args[0] === '--version') { console.log('2.0.18'); process.exit(0) }
let prompt = ''
process.stdin.on('data', chunk => { prompt += chunk })
process.stdin.on('end', () => {
  const env = process.env
  if (env.FAKE_NO_START) { console.log('nothing to do'); return }
  const argv = /The arguments are: \\x60([^\\x60]*)\\x60/.exec(prompt)[1].split(' ')
  const [spec, max] = [argv[0], Number(argv[1])]
  // The command calls the global \x60refine-plan\x60; here it is the package's file.
  if (!/refine-plan --start/.test(prompt)) throw new Error('the command does not call refine-plan --start')
  const step = (...rest) => execFileSync(process.execPath, [env.FAKE_REFINE_PLAN, ...rest], { encoding: 'utf8' })
  const started = step('--start', spec, '--max-rounds', String(max), ...argv.slice(2))
  console.log(started)
  const run = /记录目录：(\\S+)/.exec(started)[1]
  const rounds = env.FAKE_OVER ? max + 1 : max
  for (let n = 1; n <= rounds; n += 1) {
    if (!env.FAKE_SKIP_CHECK) {
      // Exit code 3: the review does not converge, so the agent goes straight to --finish.
      try { console.log(step('--check', run)) } catch (error) { if (error.status !== 3) throw error; console.log(error.stdout); break }
    }
    const fixedByFallback = require('node:fs').readFileSync(spec + '/plan.md', 'utf8').includes('FALLBACK FIXED')
    const approve = fixedByFallback ? n === 1 : !env.FAKE_LIMIT && !env.FAKE_OVER && n === 2
    const verdict = env.FAKE_BAD_VERDICT ? 'LGTM' : approve ? 'APPROVED' : 'CHANGES_REQUESTED'
    writeFileSync(run + '/round-' + n + '-review.md', verdict + '\\n\\n## 阻塞问题\\n\\n### R' + n + '-1：缺少说明\\n' + (approve ? '\\n## 非阻塞建议\\n\\n- 可以再短一点\\n' : ''))
    if (approve && env.FAKE_EDIT_AFTER) appendFileSync(spec + '/plan.md', '\\n审过之后又改\\n')
    if (approve || env.FAKE_BAD_VERDICT || (n === max && !env.FAKE_OVER)) break
    if (env.FAKE_CRASH) process.exit(2)
    appendFileSync(spec + '/plan.md', '\\nFIXED ' + n + '\\n' + (env.FAKE_GROW ? 'x'.repeat(2000) + '\\n' : ''))
    if (env.FAKE_EDIT_ALSO === spec) appendFileSync('docs/API.md', 'edited for ' + spec + '\\n')
    if (env.FAKE_STRAY) { mkdirSync(require('node:path').dirname(env.FAKE_STRAY), { recursive: true }); appendFileSync(env.FAKE_STRAY, 'stray\\n') }
    writeFileSync(run + '/round-' + n + '-response.md', '## 处理结果\\n\\n### R' + n + '-1\\n- 结论：已修改\\n')
  }
  writeFileSync(run + '/report-body.md', '## 概要\\n\\n补了说明。\\n')
  // --finish exits 1 when its check finds problems; the agent reports them and ends normally.
  try { console.log(step('--finish', run)) } catch (error) { console.log(error.stdout, error.stderr) }
})
`

function fakeRepo() {
  const dir = tempRepo()
  for (const path of ['.opencode/commands/refine-plan.md', '.opencode/agents/plan-editor.md', '.opencode/agents/plan-reviewer.md']) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    copyFileSync(join(EXAMPLES, path), join(dir, path))
  }
  mkdirSync(join(dir, 'specs/35-foo'), { recursive: true })
  writeFileSync(join(dir, 'specs/35-foo/plan.md'), PLAN)
  writeFileSync(join(dir, 'code.js'), 'code\n')
  writeFileSync(join(dir, '.gitignore'), '.plan-refine-logs/\ndocs/ignored/\n')
  writeFileSync(join(dir, 'fake-opencode'), FAKE_OPENCODE)
  chmodSync(join(dir, 'fake-opencode'), 0o755)
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir })
  return dir
}

// Never the real mail settings: a test must not send email. Never the real
// OpenCode service either: no registration (XDG_STATE_HOME is empty), and no
// fallback settings from the user's shell; a test that wants a fallback names
// its fake service.
function runRefine(dir, args, env = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^OPENCODE_(WORKFLOWS_|PASSWORD$|SERVER_PASSWORD$)/u.test(name)))
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [REFINE_PLAN, ...args, '--notify-config', join(dir, 'no-mail.env')], {
      cwd: dir, env: { ...inherited, OPENCODE_BIN: join(dir, 'fake-opencode'), FAKE_REFINE_PLAN: REFINE_PLAN, XDG_STATE_HOME: join(dir, '.no-state'), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out:\n${output}`)) }, 60_000)
    child.on('close', code => { clearTimeout(timer); resolvePromise({ code, output }) })
  })
}

const unix = { skip: process.platform === 'win32' ? 'the fake opencode is a Unix script' : false }
const report = dir => readFileSync(join(dir, 'specs/35-foo/refine-report.md'), 'utf8')

async function withFakeRepo(fn) {
  const dir = fakeRepo()
  try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('end to end: opencode runs /refine-plan, the runner checks it and regenerates the report', unix, () => withFakeRepo(async dir => {
  const { code, output } = await runRefine(dir, ['specs/35-foo'])
  assert.equal(code, 0, output)
  assert.match(output, /✅ plan 评审 M99：示例：第 2 轮评审通过/u)
  assert.match(output, /邮件通知未启用/u)
  assert.match(readFileSync(join(dir, 'specs/35-foo/plan.md'), 'utf8'), /FIXED 1/u)
  assert.match(report(dir), /补了说明。/u)
  assert.match(report(dir), /可以再短一点/u)
  assert.match(report(dir), /\+FIXED 1/u)
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean).sort()
  assert.deepEqual(status, [' M specs/35-foo/plan.md', '?? specs/35-foo/refine-report.md'], 'nothing committed, nothing else touched')
  const logs = readdirSync(join(dir, '.plan-refine-logs'))
  assert.ok(logs.some(name => name.endsWith('.runner.log')))
  const runDir = logs.find(name => !name.endsWith('.log'))
  assert.equal(readFileSync(join(dir, '.plan-refine-logs', runDir, 'baseline/specs/35-foo/plan.md'), 'utf8'), PLAN)
  // The runner log holds the agent's output, here the steps it ran with the runner's round limit.
  assert.match(readFileSync(join(dir, '.plan-refine-logs', logs.find(name => name.endsWith('.runner.log'))), 'utf8'), /最多 3 轮评审/u)
}))

test('end to end: the round limit is reported as unresolved (exit 3)', unix, () => withFakeRepo(async dir => {
  const { code, output } = await runRefine(dir, ['specs/35-foo', '--max-rounds', '3'], { FAKE_LIMIT: '1' })
  assert.equal(code, 3, output)
  assert.match(report(dir), /达到 3 轮上限/u)
  assert.match(report(dir), /## 仍未解决的阻塞问题[\s\S]*R3-1/u)
}))

test('end to end: a plan that keeps growing stops at --check and goes to the user without a fallback (exit 3)', unix, () => withFakeRepo(async dir => {
  const { code, output } = await runRefine(dir, ['specs/35-foo', '--max-rounds', '3'], { FAKE_LIMIT: '1', FAKE_GROW: '1' })
  assert.equal(code, 3, output)
  assert.match(output, /■ 评审不收敛，在第 2 轮评审前停止/u)
  assert.match(output, /说明：.*评审不收敛：`specs\/35-foo\/plan\.md` 从 \d+ 字节 增长到 \d+ 字节/u)
  assert.match(report(dir), /\| 结论 \| 评审不收敛，在第 2 轮评审前停止（第 1 轮评审后的修改未经复核）/u)
  assert.match(report(dir), /\| 文档规模 \| `specs\/35-foo\/plan\.md`：评审前 \d+ → 第 1 轮 \d+ → 现在 \d+ 字节/u)
  assert.match(report(dir), /## 评审不收敛/u)
  assert.doesNotMatch(output, /交给 OpenCode 兜底会话（第/u)
  // The growth limit is passed on to --start; 0 lets the plan grow.
  execFileSync('git', ['checkout', '-q', '--', '.'], { cwd: dir })
  const unlimited = await runRefine(dir, ['specs/35-foo', '--max-rounds', '3', '--max-growth', '0', '--fresh'], { FAKE_LIMIT: '1', FAKE_GROW: '1' })
  assert.equal(unlimited.code, 3, unlimited.output)
  assert.match(report(dir), /达到 3 轮上限/u)
}))

test('end to end: rule breaking is a failed run, with the report still written', unix, async () => {
  const cases = [
    [{ FAKE_STRAY: 'code.js' }, /改动了范围以外的文件：code\.js/u],
    [{ FAKE_OVER: '1' }, /评审了 6 轮，超过上限 5/u],
    [{ FAKE_BAD_VERDICT: '1' }, /第一行不是 APPROVED/u],
    [{ FAKE_CRASH: '1' }, /opencode 以退出码 2 结束/u],
    [{ FAKE_EDIT_AFTER: '1' }, /第 2 轮评审之后又改了文档/u],
    [{ FAKE_SKIP_CHECK: '1' }, /第 1 轮评审前没有执行 --check/u],
    [{ FAKE_STRAY: 'docs/ignored/x.md' }, /改动了范围以外的文件：docs\/ignored\/x\.md/u],
  ]
  for (const [env, problem] of cases) {
    await withFakeRepo(async dir => {
      const { code, output } = await runRefine(dir, ['specs/35-foo'], env)
      assert.equal(code, 1, output)
      assert.match(output, /❌ plan 评审/u)
      assert.match(output, problem)
      assert.ok(existsSync(join(dir, 'specs/35-foo/refine-report.md')), `report for ${JSON.stringify(env)}`)
    })
  }
})

test('end to end: an agent that never started a run fails without a report', unix, () => withFakeRepo(async dir => {
  const { code, output } = await runRefine(dir, ['specs/35-foo'], { FAKE_NO_START: '1' })
  assert.equal(code, 1, output)
  assert.match(output, /没有执行 --start/u)
  assert.ok(!existsSync(join(dir, 'specs/35-foo/refine-report.md')))
}))

test('end to end: the configured reviewer model is named in the report; --also reaches the command', unix, () => withFakeRepo(async dir => {
  mkdirSync(join(dir, 'docs'))
  writeFileSync(join(dir, 'docs/API.md'), '# API\n')
  const { code, output } = await runRefine(dir, ['specs/35-foo', '--also', 'docs/API.md'])
  assert.equal(code, 0, output)
  assert.match(report(dir), /`test\/configured-reviewer#high`/u)
  const runDir = readdirSync(join(dir, '.plan-refine-logs')).find(name => !name.endsWith('.log'))
  assert.ok(existsSync(join(dir, '.plan-refine-logs', runDir, 'baseline/docs/API.md')))
}))

test('end to end: --only reviews several plans one after another', unix, () => withFakeRepo(async dir => {
  mkdirSync(join(dir, 'specs/36-bar'))
  writeFileSync(join(dir, 'specs/36-bar/plan.md'), PLAN.replace('# M99：示例', '# M99：另一个'))
  // Both plans must be tracked before the run to distinguish edits from new reports.
  execFileSync('git', ['add', 'specs/36-bar/plan.md'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'add second plan'], { cwd: dir })
  const { code, output } = await runRefine(dir, ['--only', '35,36'])
  assert.equal(code, 0, output)
  assert.match(output, /批量评审 2 个规格/u)
  assert.match(output, /✅ plan 评审 2 个：通过 2/u)
  for (const spec of ['35-foo', '36-bar']) {
    assert.match(readFileSync(join(dir, 'specs', spec, 'plan.md'), 'utf8'), /FIXED 1/u, spec)
    assert.match(readFileSync(join(dir, 'specs', spec, 'refine-report.md'), 'utf8'), /第 2 轮评审通过/u, spec)
  }
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean).sort()
  assert.deepEqual(status, [
    ' M specs/35-foo/plan.md', ' M specs/36-bar/plan.md',
    '?? specs/35-foo/refine-report.md', '?? specs/36-bar/refine-report.md',
  ], 'each plan edited, each report written, nothing else touched')
}))

test('end to end: a batch skips an already implemented spec', unix, () => withFakeRepo(async dir => {
  mkdirSync(join(dir, 'specs/36-done'))
  writeFileSync(join(dir, 'specs/36-done/plan.md'), PLAN)
  writeFileSync(join(dir, 'specs/36-done/STATUS'), 'APPROVED\n')
  const { code, output } = await runRefine(dir, ['--only', '35,36'])
  assert.equal(code, 0, output)
  assert.match(output, /已实现，跳过：specs\/36-done/u)
  // One spec is left: the mail is the plain single-run one, not a batch summary.
  assert.match(output, /✅ plan 评审 M99：示例：第 2 轮评审通过/u)
  assert.doesNotMatch(output, /批量评审/u)
  assert.ok(existsSync(join(dir, 'specs/35-foo/refine-report.md')))
  assert.ok(!existsSync(join(dir, 'specs/36-done/refine-report.md')))
}))

test('end to end: a batch reports every failure and exits 1', unix, () => withFakeRepo(async dir => {
  mkdirSync(join(dir, 'specs/36-bar'))
  writeFileSync(join(dir, 'specs/36-bar/plan.md'), PLAN)
  const { code, output } = await runRefine(dir, ['--only', '35,36'], { FAKE_STRAY: 'code.js' })
  assert.equal(code, 1, output)
  assert.match(output, /❌ plan 评审 2 个：失败 2/u)
  for (const spec of ['35-foo', '36-bar']) {
    assert.match(readFileSync(join(dir, 'specs', spec, 'refine-report.md'), 'utf8'), /改动了范围以外的文件/u, spec)
  }
}))

test('end to end: a batch --dry-run lists the plans without starting a review', unix, () => withFakeRepo(async dir => {
  mkdirSync(join(dir, 'specs/36-bar'))
  writeFileSync(join(dir, 'specs/36-bar/plan.md'), PLAN)
  const { code, output } = await runRefine(dir, ['--only', '35,36', '--dry-run'])
  assert.equal(code, 0, output)
  assert.match(output, /批量评审 2 个规格/u)
  assert.match(output, /规格：M99：示例（specs\/35-foo）/u)
  assert.match(output, /规格：M99：示例（specs\/36-bar）/u)
  assert.ok(!existsSync(join(dir, 'specs/35-foo/refine-report.md')))
}))

test('a milestone that was already implemented is refused', unix, () => withFakeRepo(async dir => {
  writeFileSync(join(dir, 'specs/35-foo/STATUS'), 'APPROVED\n')
  const { code, output } = await runRefine(dir, ['specs/35-foo'])
  assert.equal(code, 1, output)
  assert.match(output, /已经实现过/u)
}))

test('locate: a plan in another repository, and a placeholder standing for its target', () => {
  const parent = mkdtempSync(join(tmpdir(), 'refine-locate-'))
  try {
    for (const name of ['hub', 'target']) {
      mkdirSync(join(parent, name))
      execFileSync('git', ['init', '-q'], { cwd: join(parent, name) })
    }
    mkdirSync(join(parent, 'target/specs/foo'), { recursive: true })
    writeFileSync(join(parent, 'target/specs/foo/plan.md'), PLAN)
    const target = realpathSync.native(join(parent, 'target'))
    assert.deepEqual(locate('../target/specs/foo', join(parent, 'hub')), { repo: target, spec: 'specs/foo', placeholder: null })
    assert.deepEqual(locate('specs/foo/', target), { repo: target, spec: 'specs/foo', placeholder: null })
    assert.throws(() => locate('specs/missing', target), /找不到 specs\/missing\/plan\.md/u)
    // A placeholder names its target relative to its own repository, wherever
    // the command is started: from that repository, from the target, or from a third one.
    mkdirSync(join(parent, 'hub/specs/35-foo'), { recursive: true })
    writeFileSync(join(parent, 'hub/specs/35-foo/plan.md'), '# M35：占位\n\n<!-- milestone-repo: ../target -->\n<!-- milestone-spec: specs/foo -->\n')
    mkdirSync(join(parent, 'elsewhere/deep/repo'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: join(parent, 'elsewhere/deep/repo') })
    for (const [path, cwd] of [['specs/35-foo', join(parent, 'hub')], ['../hub/specs/35-foo', target], [join(parent, 'hub/specs/35-foo'), join(parent, 'elsewhere/deep/repo')]]) {
      assert.deepEqual(locate(path, cwd), { repo: target, spec: 'specs/foo', placeholder: 'specs/35-foo' }, `${path} from ${cwd}`)
    }
    assert.equal(displaySpec(repoRootOf(), 'specs/35-foo'), 'specs/35-foo')
    // Paths are shown relative to the repository the command runs in (here: where the tests run).
    assert.equal(displaySpec(target, 'specs/foo'), `${relative(repoRootOf(), target).split(sep).join('/')}/specs/foo`)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

// Two repositories side by side: the command runs in `hub`, the plan lives in
// `target`, which has its own .opencode (like OPOC-DSH and OPOC).
function fakeRepos() {
  const hub = fakeRepo()
  const parent = mkdtempSync(join(tmpdir(), 'refine-two-'))
  const hubDir = join(parent, 'hub')
  execFileSync('mv', [hub, hubDir])
  const target = join(parent, 'target')
  mkdirSync(join(target, 'specs/foo'), { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'feat/test'], { cwd: target })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: target })
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: target })
  for (const path of ['.opencode/commands/refine-plan.md', '.opencode/agents/plan-editor.md', '.opencode/agents/plan-reviewer.md']) {
    mkdirSync(dirname(join(target, path)), { recursive: true })
    copyFileSync(join(hubDir, path), join(target, path))
  }
  writeFileSync(join(target, 'specs/foo/plan.md'), PLAN)
  writeFileSync(join(target, 'specs/foo/SNAPSHOT.md'), '# 契约快照\n')
  execFileSync('git', ['add', '.'], { cwd: target })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: target })
  return { parent, hub: hubDir, target }
}

test('end to end: a plan in another repository runs there, with its own .opencode and records', unix, async () => {
  const { parent, hub, target } = fakeRepos()
  try {
    const { code, output } = await runRefine(hub, ['../target/specs/foo'])
    assert.equal(code, 0, output)
    assert.match(output, /规格：M99：示例（\.\.\/target\/specs\/foo）/u)
    assert.match(output, /仓库：.*target（用它自己的 \.opencode）/u)
    assert.match(output, /查看改动：git -C \.\.\/target diff -- specs\/foo/u)
    assert.match(readFileSync(join(target, 'specs/foo/plan.md'), 'utf8'), /FIXED 1/u)
    assert.match(readFileSync(join(target, 'specs/foo/refine-report.md'), 'utf8'), /第 2 轮评审通过/u)
    // The target does not ignore the records; they are still not counted as stray edits.
    assert.ok(existsSync(join(target, '.plan-refine-logs')))
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: hub, encoding: 'utf8' }), '', 'the hub is untouched')

    // A snapshot next to the plan is not in scope unless named with --also.
    execFileSync('git', ['checkout', '-q', '--', '.'], { cwd: target })
    const stray = await runRefine(hub, ['../target/specs/foo'], { FAKE_STRAY: 'specs/foo/SNAPSHOT.md' })
    assert.equal(stray.code, 1, stray.output)
    assert.match(stray.output, /改动了范围以外的文件：specs\/foo\/SNAPSHOT\.md/u)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('end to end: a placeholder refines its target spec', unix, async () => {
  const { parent, hub, target } = fakeRepos()
  try {
    mkdirSync(join(hub, 'specs/36-target'), { recursive: true })
    writeFileSync(join(hub, 'specs/36-target/plan.md'), '# M36：占位\n\n<!-- milestone-repo: ../target -->\n<!-- milestone-spec: specs/foo -->\n')
    const { code, output } = await runRefine(hub, ['specs/36-target'])
    assert.equal(code, 0, output)
    assert.match(output, /（\.\.\/target\/specs\/foo，占位 specs\/36-target）/u)
    assert.ok(existsSync(join(target, 'specs/foo/refine-report.md')))
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

// ---- the fallback session after a run that needs the user -------------------

test('arguments: fallback rounds, model, service, handover, decisions, mail and the continue command', () => {
  const defaults = parseArgs(['specs/35-foo'])
  assert.equal(defaults.fixRounds, 1)
  assert.equal(defaults.fallbackTimeoutMinutes, 60)
  assert.equal(defaults.fallbackModel, null)
  assert.equal(defaults.opencodeServer, null)
  assert.equal(defaults.handover, true)
  assert.equal(defaults.acceptDecisions, false)
  assert.equal(defaults.successMail, true)
  assert.equal(defaults.continueCommand, null)
  const set = parseArgs(['specs/35-foo', '--fix-rounds', '0', '--fallback-timeout-minutes', '5', '--no-handover', '--accept-decisions',
    '--no-success-mail', '--continue-command', 'refine-and-run --only 35', '--fallback-model', 'gogogo/claude-opus-5-5', '--opencode-server', 'http://127.0.0.1:4096'])
  assert.deepEqual([set.fixRounds, set.fallbackTimeoutMinutes, set.handover, set.acceptDecisions, set.successMail, set.continueCommand, set.fallbackModel, set.opencodeServer],
    [0, 5, false, true, false, 'refine-and-run --only 35', 'gogogo/claude-opus-5-5', 'http://127.0.0.1:4096'])
  const old = parseArgs(['specs/35-foo', '--claude-timeout-minutes', '7'])
  assert.equal(old.fallbackTimeoutMinutes, 7)
  assert.match(old.deprecated[0], /--fallback-timeout-minutes/u)
  assert.throws(() => parseArgs(['specs/35-foo', '--fallback-timeout-minutes', '0']), /--fallback-timeout-minutes 需要正数/u)
  assert.throws(() => parseArgs(['specs/35-foo', '--fix-rounds', '-1']), /需要一个值|非负整数/u)
  assert.throws(() => parseArgs(['specs/35-foo', '--fix-rounds', '1.5']), /非负整数/u)
  assert.equal(refineCommand(parseArgs(['specs/35-foo']), 'specs/35-foo'), 'refine-plan specs/35-foo')
  assert.equal(refineCommand(parseArgs(['specs/35-foo', '--max-rounds', '5', '--also', 'docs/A.md']), 'specs/35-foo'),
    'refine-plan specs/35-foo --max-rounds 5 --also docs/A.md')
})

test('what still needs the user: failures, unresolved issues, and decisions unless accepted', () => {
  const decisions = [{ source: '第 1 轮评审', text: '### R1-2：要不要保留旧接口' }]
  assert.equal(pendingKind({ result: 'approved', decisions: [] }), null)
  assert.equal(pendingKind({ result: 'approved', decisions }), 'decisions')
  assert.equal(pendingKind({ result: 'approved', decisions }, true), null)
  assert.equal(pendingKind({ result: 'unresolved', decisions: [] }, true), 'unresolved')
  assert.equal(pendingKind({ result: 'failed', decisions: [] }), 'failed')
  assert.equal(worstResult([{ result: 'approved' }, { result: 'decisions' }]), 'decisions')
  assert.equal(worstResult([{ result: 'decisions' }, { result: 'unresolved' }]), 'unresolved')
  assert.equal(worstResult([{ result: 'unresolved' }, { result: 'failed' }]), 'failed')
  assert.deepEqual(EXIT_CODES, { approved: 0, decisions: 4, unresolved: 3, failed: 1 })
})

const runResult = (result, extra = {}) => ({
  repo: '/repo', spec: 'specs/35-foo', shown: 'specs/35-foo', title: 'M35：示例', result, outcome: `结论-${result}`, problems: [],
  reportFile: 'specs/35-foo/refine-report.md', runDir: `.plan-refine-logs/35-foo-${result}`, logFile: '.plan-refine-logs/35-foo.runner.log',
  durationMs: 60_000, rounds: [{ round: 1 }], decisions: [], paths: { logFile: '/repo/log', runDir: '/repo/run', reportFile: '/repo/specs/35-foo/refine-report.md' },
  ...extra,
})
const fixDecision = (next, extra = {}) => ({
  next, rootCause: `根因-${next}`, summary: `经过-${next}`, actionsTaken: [`做了-${next}`],
  userActions: next === 'give-up' ? ['R1-2：保留旧接口（兼容老客户端）还是删掉（少维护一套）；推荐删掉'] : [], ...extra,
})
const SESSION = { id: 'ses_server1', title: 'REPO · M35 plan 评审兜底 · 11-15 09:30', directory: '/repo' }

// refineSpec with fakes: the runs and the session's answers come from queues;
// an answer's `stray` lists the files it changed outside the documents in
// scope, `commit` moves HEAD.
function refineWorld({ runs, answers = [], fallbackProblem = null, handoverResult = undefined }) {
  const calls = { runs: 0, fallback: [], handover: [], log: '' }
  let clock = 0
  let stray = []
  let head = 'base'
  const deps = {
    fallbackProblem, label: 'M35',
    refineOnce: async () => {
      calls.runs += 1
      const next = runs.shift()
      assert.ok(next, 'unexpected refine run')
      return next
    },
    context: result => ({
      title: result.title, spec: result.spec, repo: result.repo, documents: ['specs/35-foo/plan.md'], outcome: result.outcome, problems: result.problems,
      reportFile: result.paths.reportFile, runDir: result.paths.runDir, logFile: result.paths.logFile,
      continueCommand: 'refine-and-run --only 35', rerunCommand: 'refine-plan specs/35-foo', machineNotes: ['Docker 有时要重启'],
    }),
    decisionSlot: round => ({ file: `/repo/.plan-refine-logs/fallback/run-1/35-foo/round-${round}.json`, nonce: `nonce-${round}` }),
    runFallback: async request => {
      calls.fallback.push(request)
      const answer = answers.shift()
      assert.ok(answer, 'unexpected fallback round')
      stray = answer.stray ?? []
      if (answer.commit) head = 'moved'
      if (answer.started === false) return { started: false, session: null, error: answer.error, stopped: true }
      return { started: true, logFile: '/repo/.plan-refine-logs/fallback-35-foo.log', stopped: true, ...answer, session: request.session ?? { ...SESSION } }
    },
    handover: async session => {
      calls.handover.push({ ...session })
      return handoverResult === undefined ? { summary: 'R1-2：保留还是删掉旧接口？建议删掉。', error: null, stopped: true, title: `${session.title} · 待你处理` } : handoverResult
    },
    snapshot: () => stray.length,
    stray: (before, after) => (after > before ? stray : []),
    head: () => head,
    now: () => (clock += 60_000),
    log: text => { calls.log += text },
  }
  return { deps, calls }
}
const refineOptions = (...extra) => parseArgs(['specs/35-foo', ...extra])

test('a clean approval needs no fallback', async () => {
  const { deps, calls } = refineWorld({ runs: [runResult('approved')] })
  const result = await refineSpec(refineOptions(), deps)
  assert.equal(result.result, 'approved')
  assert.equal(calls.fallback.length, 0)
  assert.deepEqual(result.fallbackRounds, [])
  assert.equal(result.session, null)
})

test('unresolved issues: the session fixes the plan, the review runs again and approves', async () => {
  const { deps, calls } = refineWorld({ runs: [runResult('unresolved'), runResult('approved')], answers: [{ decision: fixDecision('rerun') }] })
  const result = await refineSpec(refineOptions(), deps)
  assert.equal(result.result, 'approved')
  assert.equal(calls.runs, 2, 'a fix is never trusted without a new review')
  const [request] = calls.fallback
  assert.equal(request.session, null)
  assert.deepEqual(request.slot, { file: '/repo/.plan-refine-logs/fallback/run-1/35-foo/round-1.json', nonce: 'nonce-1' })
  assert.match(request.prompt, /# Unattended plan review follow-up: M35：示例/u)
  assert.match(request.prompt, /The round limit was reached with blocking issues left/u)
  assert.match(request.prompt, /refine-plan's verdict: `结论-unresolved`/u)
  assert.match(request.prompt, /the only files anyone may change: `specs\/35-foo\/plan\.md`/u)
  assert.match(request.prompt, /tell them to run `refine-and-run --only 35`/u)
  assert.match(request.prompt, /- Docker 有时要重启/u)
  assert.match(request.prompt, /write exactly one JSON object to `\/repo\/\.plan-refine-logs\/fallback\/run-1\/35-foo\/round-1\.json`[\s\S]*`next` is one of `rerun`, `give-up`/u)
  assert.doesNotMatch(request.prompt, /Claude/u)
  assert.deepEqual(result.earlierRuns, ['.plan-refine-logs/35-foo-unresolved'])
  assert.equal(result.fallbackRounds.length, 1)
  assert.equal(result.fallbackRounds[0].decision.next, 'rerun')
  assert.equal(calls.handover.length, 0, 'approved: nothing to hand over')
  const mail = mailFor({ ...result, spec: result.shown })
  assert.match(mail.subject, /^✅ plan 评审 M35：示例：结论-approved（兜底处理后）$/u)
  assert.match(mail.text, /兜底会话处理了什么：\n {2}第 1 轮 · rerun（重新评审） · 1 分 0 秒\n {4}会话：ses_server1/u)
  assert.doesNotMatch(mail.text, /你需要做的/u)
  const section = fallbackReportSection(result.fallbackRounds, result.earlierRuns, result.session)
  assert.match(section, /## 无人值守兜底会话的处理/u)
  assert.match(section, /OpenCode 兜底会话（ses_server1）处理了 1 轮/u)
  assert.match(section, /`\.plan-refine-logs\/35-foo-unresolved`/u)
  assert.match(section, /根因：根因-rerun/u)
})

test('a decision the session cannot make: it gives up, stops, sums up, and the mail names the session', async () => {
  const decisions = [{ source: '第 1 轮评审', text: '### R1-2：要不要保留旧接口' }]
  const { deps, calls } = refineWorld({ runs: [runResult('approved', { decisions })], answers: [{ decision: fixDecision('give-up') }] })
  const result = await refineSpec(refineOptions(), deps)
  assert.equal(result.result, 'decisions')
  assert.equal(result.outcome, '结论-approved，1 个问题需要你决定')
  assert.equal(calls.runs, 1)
  assert.match(calls.fallback[0].prompt, /items are marked 需人工决定/u)
  assert.match(calls.fallback[0].prompt, /Never make such a decision yourself/u)
  assert.equal(calls.handover.length, 1)
  assert.equal(calls.handover[0].id, 'ses_server1')
  assert.equal(result.session.id, 'ses_server1')
  assert.equal(result.session.title, 'REPO · M35 plan 评审兜底 · 11-15 09:30 · 待你处理')
  const mail = mailFor({ ...result, spec: result.shown, continueCommand: 'refine-and-run --only 35', endpoint: { url: 'http://127.0.0.1:49374', version: '2.2.7', explicit: false } })
  assert.match(mail.subject, /^❓ plan 评审 M35：示例：结论-approved，1 个问题需要你决定$/u)
  assert.match(mail.text, /根因：根因-give-up\n你需要做的：\n {2}1\. R1-2：保留旧接口/u)
  assert.match(mail.text, /兜底会话已经做了：\n {2}第 1 轮 · give-up（交给你）/u)
  assert.match(mail.text, /OpenCode 兜底会话「REPO · M35 plan 评审兜底 · 11-15 09:30 · 待你处理」\n {2}会话 ID：ses_server1\n {2}项目目录：\/repo/u)
  assert.match(mail.text, /会话整理的待决事项：\n {2}R1-2：保留还是删掉旧接口/u)
  assert.match(mail.text, /opencode --session ses_server1 \/repo/u)
  assert.match(mail.text, /处理好后继续：refine-and-run --only 35\n {2}（会重新评审/u)
  assert.doesNotMatch(mail.text, /claude|Remote Control/iu)
})

test('--no-handover keeps the session as it is and says so', async () => {
  const decisions = [{ source: '第 1 轮评审', text: '### R1-2：要不要保留旧接口' }]
  const { deps, calls } = refineWorld({ runs: [runResult('approved', { decisions })], answers: [{ decision: fixDecision('give-up') }] })
  const result = await refineSpec(refineOptions('--no-handover'), deps)
  assert.equal(calls.handover.length, 0)
  assert.equal(result.noHandover, true)
  assert.match(mailFor({ ...result, spec: result.shown }).text, /--no-handover：没有让会话整理交接摘要/u)
})

test('--accept-decisions: an approval with decisions is done, without a fallback', async () => {
  const decisions = [{ source: '第 1 轮评审', text: '### R1-2：要不要保留旧接口' }]
  const { deps, calls } = refineWorld({ runs: [runResult('approved', { decisions })] })
  const result = await refineSpec(refineOptions('--accept-decisions'), deps)
  assert.equal(result.result, 'approved')
  assert.equal(calls.fallback.length, 0)
})

test('the round limit of the fallback: a second failure after a rerun is the user\'s', async () => {
  const { deps, calls } = refineWorld({ runs: [runResult('failed'), runResult('failed')], answers: [{ decision: fixDecision('rerun') }] })
  const result = await refineSpec(refineOptions(), deps)
  assert.equal(result.result, 'failed')
  assert.equal(calls.fallback.length, 1)
  assert.equal(result.stopReason, '兜底会话处理 1 轮后仍然需要你处理。')
  assert.equal(result.session.id, 'ses_server1')
  assert.equal(calls.handover.length, 1)
})

test('a second round continues the same session with the new failure', async () => {
  const { deps, calls } = refineWorld({
    runs: [runResult('failed'), runResult('unresolved'), runResult('approved')],
    answers: [{ decision: fixDecision('rerun') }, { decision: fixDecision('rerun') }],
  })
  const result = await refineSpec(refineOptions('--fix-rounds', '2'), deps)
  assert.equal(result.result, 'approved')
  assert.equal(calls.fallback[1].session.id, 'ses_server1')
  assert.match(calls.fallback[1].prompt, /# Round 2 of 2: the re-run did not end cleanly either/u)
  assert.match(calls.fallback[1].prompt, /ran `refine-plan specs\/35-foo`/u)
  assert.match(calls.fallback[1].prompt, /blocking issues left/u)
  assert.match(calls.fallback[1].prompt, /round-2\.json`[\s\S]*`nonce` is exactly `nonce-2`/u)
  assert.deepEqual(result.earlierRuns, ['.plan-refine-logs/35-foo-failed', '.plan-refine-logs/35-foo-unresolved'])
})

test('changing files outside the documents, or committing, stops the run before another review', async () => {
  let world = refineWorld({ runs: [runResult('unresolved')], answers: [{ decision: fixDecision('rerun'), stray: ['code.js'] }] })
  let result = await refineSpec(refineOptions(), world.deps)
  assert.equal(world.calls.runs, 1)
  assert.equal(result.result, 'unresolved')
  assert.equal(result.stopReason, '兜底会话改动了范围以外的文件：code.js，没有重新评审。')
  world = refineWorld({ runs: [runResult('unresolved')], answers: [{ decision: fixDecision('rerun'), commit: true }] })
  result = await refineSpec(refineOptions(), world.deps)
  assert.equal(world.calls.runs, 1)
  assert.match(result.stopReason, /兜底会话不允许提交，但这一轮里 HEAD 变了/u)
})

test('no fallback: --fix-rounds 0, no service or model, no usable answer, or a stop that cannot be confirmed', async () => {
  let world = refineWorld({ runs: [runResult('unresolved')] })
  let result = await refineSpec(refineOptions('--fix-rounds', '0'), world.deps)
  assert.equal(result.result, 'unresolved')
  assert.equal(result.stopReason, null)
  world = refineWorld({ runs: [runResult('unresolved')], fallbackProblem: '找不到 OpenCode 后台服务的登记' })
  result = await refineSpec(refineOptions(), world.deps)
  assert.equal(result.stopReason, '没有交给 OpenCode 兜底会话：找不到 OpenCode 后台服务的登记')
  assert.equal(result.session, null)
  assert.equal(world.calls.fallback.length, 0)
  world = refineWorld({ runs: [runResult('unresolved')], answers: [{ error: '兜底会话没有写出结论文件 /repo/x.json' }] })
  result = await refineSpec(refineOptions(), world.deps)
  assert.equal(result.stopReason, '兜底会话没有给出可用的结论：兜底会话没有写出结论文件 /repo/x.json')
  assert.equal(world.calls.runs, 1)
  assert.match(mailFor({ ...result, spec: result.shown }).text, /错误：兜底会话没有写出结论文件/u)
  assert.equal(world.calls.handover.length, 1, 'the stopped session is still summed up for the user')
  world = refineWorld({ runs: [runResult('unresolved')], answers: [{ error: '超过 1 分 0 秒 没有结束，已请求取消，但没能确认它已停止', stopped: false }] })
  result = await refineSpec(refineOptions(), world.deps)
  assert.match(result.stopReason, /兜底会话没能确认已停止，没有重新评审/u)
  assert.equal(world.calls.handover.length, 0, 'no summary while it may still be writing')
  assert.match(mailFor({ ...result, spec: result.shown }).text, /没能确认它的自动执行已经停止/u)
})

test('a summary turn that cannot be confirmed stopped marks the session as possibly running', async () => {
  const decisions = [{ source: '第 1 轮评审', text: '### R1-2：要不要保留旧接口' }]
  const { deps } = refineWorld({
    runs: [runResult('approved', { decisions })], answers: [{ decision: fixDecision('give-up') }],
    handoverResult: { summary: null, error: '没能确认交接摘要那一轮已停止：会话仍在执行', stopped: false, title: SESSION.title },
  })
  const result = await refineSpec(refineOptions(), deps)
  assert.equal(result.session.stopped, false)
  assert.notEqual(result.result, 'approved')
  assert.match(result.stopReason, /交接摘要那一轮没能确认已停止，兜底会话 ses_server1 可能还在运行/u)
  assert.match(mailFor({ ...result, spec: result.shown }).text, /没能确认它的自动执行已经停止/u)
})

test('a batch stops at the first session that cannot be confirmed stopped: the next spec never starts', async () => {
  const entry = label => ({ target: { label }, prepared: { label } })
  const started = []
  const log = []
  const { results, halted } = await refineEntries([entry('specs/35-foo'), entry('specs/36-bar'), entry('specs/37-baz')], {
    log: text => log.push(text),
    refineOne: async item => {
      started.push(item.target.label)
      return { ...runResult('unresolved'), label: item.target.label, shown: item.target.label, session: { ...SESSION, stopped: false } }
    },
  })
  assert.deepEqual(started, ['specs/35-foo'], 'neither 36 nor 37 was reviewed')
  assert.deepEqual(halted, { label: 'specs/35-foo', session: { ...SESSION, stopped: false } })
  assert.deepEqual(results.map(result => [result.label, result.result]), [['specs/35-foo', 'unresolved'], ['specs/36-bar', 'failed'], ['specs/37-baz', 'failed']])
  assert.match(results[1].outcome, /未评审：批量评审已中止（specs\/35-foo 的兜底会话 ses_server1 没能确认已停止）/u)
  assert.match(log.join(''), /specs\/35-foo 的兜底会话 ses_server1 没能确认已停止，可能还在运行：中止批量评审/u)
  assert.notEqual(worstResult(results), 'approved')
  assert.deepEqual(resultsRecord(results).map(record => record.result), ['unresolved', 'failed', 'failed'], 'refine-and-run commits none of them')
  const mail = batchMail(results, '', halted)
  assert.match(mail.subject, /^❌ plan 评审 3 个：未解决 1、失败 2$/u)
  assert.match(mail.text, /■ 批量评审已中止：specs\/35-foo 的兜底会话 ses_server1 没能确认已停止，可能还在运行/u)
  assert.match(mail.text, /接管：OpenCode 会话「[^」]+」，会话 ID ses_server1，项目 \/repo（⚠ 没能确认它已停止，先在 OpenCode 里停止它）/u)

  // A stopped session, or none, does not stop the batch.
  const calm = await refineEntries([entry('specs/35-foo'), entry('specs/36-bar')], {
    refineOne: async item => ({ ...runResult('unresolved'), label: item.target.label, session: { ...SESSION, stopped: true } }),
  })
  assert.equal(calm.halted, null)
  assert.deepEqual(calm.results.map(result => result.result), ['unresolved', 'unresolved'])
})

test('the prompts describe a run that never got to a review', () => {
  const context = {
    title: 'M35：示例', spec: 'specs/35-foo', repo: '/repo', documents: ['specs/35-foo/plan.md', 'docs/API.md'], kind: 'failed',
    outcome: '运行没有正常完成，没有评审记录', problems: ['没有执行 --start，找不到这次的记录目录'], reportFile: null, runDir: null, logFile: '/repo/log',
    round: 1, maxRounds: 1, continueCommand: 'refine-plan specs/35-foo', rerunCommand: 'refine-plan specs/35-foo',
    slot: { file: '/repo/.plan-refine-logs/fallback/r/35-foo/round-1.json', nonce: 'n1' },
  }
  const prompt = fixPrompt(context)
  assert.match(prompt, /`specs\/35-foo\/plan\.md`, `docs\/API\.md`/u)
  assert.match(prompt, /- 没有执行 --start/u)
  assert.match(prompt, /No report was written/u)
  assert.match(prompt, /No record directory/u)
  assert.doesNotMatch(prompt, /Known facts about this machine/u)
  assert.match(followUpPrompt({ ...context, round: 2, maxRounds: 2 }), /Round 2 of 2/u)
})

test('the batch mail counts decisions and names each session to take over', () => {
  const mail = batchMail([
    { shown: 'specs/35-foo', repo: '/repo', result: 'approved', outcome: '第 1 轮评审通过', problems: [], reportFile: null, durationMs: 1000, decisions: [] },
    {
      shown: 'specs/36-bar', repo: '/repo', result: 'decisions', outcome: '第 2 轮评审通过，1 个问题需要你决定', problems: [], reportFile: null, durationMs: 1000,
      decisions: [{ source: 'x', text: 'R2-1' }], fallbackRounds: [{ decision: fixDecision('give-up') }],
      session: { id: 'ses_two', title: 'REPO · M36 plan 评审兜底 · 11-15 09:30 · 待你处理', directory: '/repo', stopped: true },
    },
  ], '')
  assert.match(mail.subject, /^❓ plan 评审 2 个：通过 1、待决定 1$/u)
  assert.match(mail.text, /❓ specs\/36-bar：[\s\S]*兜底会话处理 1 轮：根因-give-up[\s\S]*→ R1-2：保留旧接口[\s\S]*接管：OpenCode 会话「REPO · M36 plan 评审兜底 · 11-15 09:30 · 待你处理」，会话 ID ses_two，项目 \/repo/u)
  assert.match(mail.text, /已配对的手机 OpenCode App/u)
})

// The fallback against a fake OpenCode service: mode says what the
// session does to the plan named in its prompt and what it answers.
async function withFakeService(mode, fn) {
  const service = await startFakeOpenCode({
    onPrompt: async ({ text }) => {
      if (text.startsWith('自动处理到此结束')) return { reply: '要你决定：要不要保留旧接口（建议删掉）。处理好后运行 refine-plan。' }
      const plan = /- Plan: `([^`]+)` in `([^`]+)`/u.exec(text)
      const file = plan ? join(plan[2], plan[1]) : null
      if (mode === 'fix') writeFileSync(file, `${readFileSync(file, 'utf8')}\nFALLBACK FIXED\n`)
      if (mode === 'stray') writeFileSync(join(plan[2], 'code.js'), 'stray\n')
      if (mode !== 'silent') {
        writeAnswer(text, {
          next: mode === 'give-up' ? 'give-up' : 'rerun', rootCause: '评审轮次用完', summary: '补了缺少的说明', actionsTaken: ['在 plan.md 补了说明'],
          userActions: mode === 'give-up' ? ['决定要不要保留旧接口'] : [],
        })
      }
      return { reply: '完成。' }
    },
  })
  try {
    await fn(service, ['--opencode-server', service.url], { OPENCODE_PASSWORD: service.password })
  } finally {
    await service.close()
  }
}

test('end to end: the fallback session fixes an unresolved plan and the second review approves it', unix, () => withFakeRepo(dir => withFakeService('fix', async (service, flags, env) => {
  const { code, output } = await runRefine(dir, ['specs/35-foo', '--max-rounds', '2', ...flags], { FAKE_LIMIT: '1', ...env })
  assert.equal(code, 0, output)
  assert.match(output, /兜底会话：http:\/\/127\.0\.0\.1:\d+（OpenCode 2\.2\.7，--opencode-server）；模型 gogogo\/claude-opus-5-5（默认值）/u)
  assert.match(output, /交给 OpenCode 兜底会话（第 1\/1 轮，新会话）/u)
  assert.match(output, /✅ plan 评审 M99：示例：第 1 轮评审通过（兜底处理后）/u)
  assert.match(readFileSync(join(dir, 'specs/35-foo/plan.md'), 'utf8'), /FIXED 1[\s\S]*FALLBACK FIXED/u)
  assert.match(report(dir), /## 无人值守兜底会话的处理[\s\S]*根因：评审轮次用完/u)
  const [session] = service.state.sessions.values()
  assert.equal(service.state.sessions.size, 1)
  assert.equal(session.directory, realpathSync(dir))
  assert.deepEqual(session.model, { providerID: 'gogogo', id: 'claude-opus-5-5' })
  assert.match(session.title, /^refine-plan-[^ ]+ · M35 plan 评审兜底 · \d{2}-\d{2} \d{2}:\d{2}$/u)
  assert.ok(session.permissions.some(rule => rule.action === 'edit' && rule.resource === '*' && rule.effect === 'deny'))
  assert.ok(session.permissions.some(rule => rule.action === 'edit' && rule.resource === 'specs/35-foo/plan.md' && rule.effect === 'allow'))
  const logs = readdirSync(join(dir, '.plan-refine-logs'))
  assert.equal(logs.filter(name => !name.endsWith('.log') && name !== 'fallback' && !name.endsWith('.jsonl')).length, 2, 'two record directories')
  assert.ok(logs.some(name => name.startsWith('fallback-35-foo-')), 'the round is logged')
  const recorded = readFileSync(join(dir, '.plan-refine-logs', 'fallback-sessions.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(recorded.map(line => line.sessionId), [session.id])
  assert.doesNotMatch(readFileSync(join(dir, '.plan-refine-logs', 'fallback-sessions.jsonl'), 'utf8'), new RegExp(service.password, 'u'))
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean).sort()
  assert.deepEqual(status, [' M specs/35-foo/plan.md', '?? specs/35-foo/refine-report.md'], 'the answer files are records, not changes')
})))

test('end to end: the session gives up; it is stopped, sums up, and the output names it without a terminal', unix, () => withFakeRepo(dir => withFakeService('give-up', async (service, flags, env) => {
  const { code, output } = await runRefine(dir, ['specs/35-foo', '--max-rounds', '2', ...flags], { FAKE_LIMIT: '1', ...env })
  assert.equal(code, 3, output)
  const [session] = service.state.sessions.values()
  assert.match(output, /你需要做的：\n {2}1\. 决定要不要保留旧接口/u)
  assert.match(output, new RegExp(`会话 ID：${session.id}`, 'u'))
  assert.match(output, /会话整理的待决事项：\n {2}要你决定：要不要保留旧接口/u)
  assert.match(output, /处理好后继续：refine-plan specs\/35-foo --max-rounds 2/u)
  assert.equal(session.prompts.length, 2, 'the fix round, then the summary')
  assert.ok(session.permissions.every(rule => rule.effect !== 'deny'), 'handed over: what was denied now asks')
  assert.match(session.title, /· 待你处理$/u)
  assert.equal(session.active, false)
})))

test('end to end: a session touching code stops before another review', unix, () => withFakeRepo(dir => withFakeService('stray', async (service, flags, env) => {
  const { code, output } = await runRefine(dir, ['specs/35-foo', '--max-rounds', '2', ...flags], { FAKE_LIMIT: '1', ...env })
  assert.equal(code, 3, output)
  assert.match(output, /兜底会话改动了范围以外的文件：code\.js/u)
})))

test('end to end: a session that writes no answer is a failure, not a rerun', unix, () => withFakeRepo(dir => withFakeService('silent', async (service, flags, env) => {
  const { code, output } = await runRefine(dir, ['specs/35-foo', '--max-rounds', '2', ...flags], { FAKE_LIMIT: '1', ...env })
  assert.equal(code, 3, output)
  assert.match(output, /兜底会话没有给出可用的结论：兜底会话没有写出结论文件/u)
  assert.equal(readdirSync(join(dir, '.plan-refine-logs')).filter(name => /^35-foo-[^.]+$/u.test(name)).length, 1, 'no second review')
})))

test('end to end: a session that cannot be confirmed stopped ends the batch; the second plan is never reviewed', unix, () => withFakeRepo(async dir => {
  mkdirSync(join(dir, 'specs/36-bar'))
  writeFileSync(join(dir, 'specs/36-bar/plan.md'), PLAN)
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'a second plan'], { cwd: dir })
  const service = await startFakeOpenCode({
    onPrompt: async ({ text, fake }) => {
      writeAnswer(text, { next: 'rerun', rootCause: '评审轮次用完', summary: '补了说明', actionsTaken: ['补了说明'], userActions: [] })
      // From now on the service cannot tell whether the session's commands stopped.
      fake.state.failShellList = true
      return { reply: '完成。' }
    },
  })
  try {
    const file = join(dir, 'results.json')
    const { code, output } = await runRefine(dir, ['--only', '35,36', '--max-rounds', '2', '--results-file', file, '--opencode-server', service.url],
      { FAKE_LIMIT: '1', OPENCODE_PASSWORD: service.password })
    const [session] = service.state.sessions.values()
    assert.equal(service.state.sessions.size, 1, 'no session for the second plan')
    assert.equal(code, 1, output)
    assert.match(output, new RegExp(`specs/35-foo 的兜底会话 ${session.id} 没能确认已停止，可能还在运行：中止批量评审`, 'u'))
    assert.match(output, new RegExp(`■ 批量评审已中止：specs/35-foo 的兜底会话 ${session.id}`, 'u'))
    assert.match(output, /❌ specs\/36-bar：未评审：批量评审已中止/u)
    assert.equal(session.prompts.length, 1, 'no summary turn while it may still run')
    assert.ok(session.permissions.some(rule => rule.action === 'subagent' && rule.effect === 'deny'), 'still the unattended rules')
    const logs = readdirSync(join(dir, '.plan-refine-logs'))
    assert.equal(logs.filter(name => name.startsWith('36-bar-')).length, 0, 'the second plan was not even started')
    assert.equal(logs.filter(name => /^35-foo-[^.]+$/u.test(name)).length, 1, 'and the first was not reviewed again')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).map(record => [record.label, record.result]), [['specs/35-foo', 'unresolved'], ['specs/36-bar', 'failed']])
  } finally {
    await service.close()
  }
}))

test('the results record: each spec\'s result and the hashes of what was reviewed', () => {
  assert.equal(parseArgs(['specs/35-foo', '--results-file', 'out.json']).resultsFile, resolve('out.json'))
  const hashes = { 'specs/35-foo/plan.md': 'a', 'docs/A.md': 'b', 'specs/35-foo/refine-report.md': 'c' }
  const record = resultsRecord([
    { label: 'specs/35-foo', repo: '/repo', spec: 'specs/35-foo', result: 'approved', hashes, outcome: 'not in the record' },
    { label: 'specs/36-bar', result: 'failed' },
  ])
  assert.deepEqual(record, [
    { label: 'specs/35-foo', repo: '/repo', spec: 'specs/35-foo', result: 'approved', hashes },
    { label: 'specs/36-bar', repo: null, spec: null, result: 'failed', hashes: {} },
  ])
})

test('end to end: each spec\'s hashes are its own review\'s, even when a later review edits a shared document', unix, () => withFakeRepo(async dir => {
  mkdirSync(join(dir, 'docs'))
  writeFileSync(join(dir, 'docs/API.md'), '# API\n')
  mkdirSync(join(dir, 'specs/36-bar'))
  writeFileSync(join(dir, 'specs/36-bar/plan.md'), PLAN)
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'add docs and a second plan'], { cwd: dir })
  const file = join(dir, 'results.json')
  const { code, output } = await runRefine(dir, ['--only', '35,36', '--also', 'docs/API.md', '--results-file', file], { FAKE_EDIT_ALSO: 'specs/36-bar' })
  assert.equal(code, 0, output)
  const [first, second] = JSON.parse(readFileSync(file, 'utf8'))
  const sha = text => createHash('sha1').update(text).digest('hex')
  assert.equal(first.hashes['docs/API.md'], sha('# API\n'), 'M35 was approved with the original document')
  assert.equal(second.hashes['docs/API.md'], sha(readFileSync(join(dir, 'docs/API.md'))), 'M36 with its own edit')
  assert.notEqual(first.hashes['docs/API.md'], second.hashes['docs/API.md'])
}))

test('end to end: a batch writes its results file, with no mail when all pass under --no-success-mail', unix, () => withFakeRepo(async dir => {
  mkdirSync(join(dir, 'specs/36-bar'))
  writeFileSync(join(dir, 'specs/36-bar/plan.md'), PLAN)
  const file = join(dir, 'results.json')
  const { code, output } = await runRefine(dir, ['--only', '35,36', '--no-success-mail', '--results-file', file])
  assert.equal(code, 0, output)
  assert.match(output, /全部通过，按 --no-success-mail 不发邮件/u)
  const records = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(records.map(item => [item.label, item.result]), [['specs/35-foo', 'approved'], ['specs/36-bar', 'approved']])
  assert.equal(records[0].hashes['specs/35-foo/plan.md'], createHash('sha1').update(readFileSync(join(dir, 'specs/35-foo/plan.md'))).digest('hex'))
  assert.ok(records[0].hashes['specs/35-foo/refine-report.md'])
}))

test('end to end: without a reachable OpenCode service the run says so and mails as before', unix, () => withFakeRepo(async dir => {
  const { code, output } = await runRefine(dir, ['specs/35-foo', '--max-rounds', '2'], { FAKE_LIMIT: '1' })
  assert.equal(code, 3, output)
  assert.match(output, /找不到 OpenCode 后台服务的登记[\s\S]*没有交给 OpenCode 兜底会话：/u)
  const refused = await runRefine(dir, ['specs/35-foo', '--max-rounds', '2', '--opencode-server', 'http://127.0.0.1:1'], { FAKE_LIMIT: '1' })
  assert.equal(refused.code, 3, refused.output)
  assert.match(refused.output, /没有交给 OpenCode 兜底会话：连不上 OpenCode 服务 http:\/\/127\.0\.0\.1:1/u)
}))

// ---- convergence ---------------------------------------------------------------

test('arguments: --fresh and --max-total-rounds; the command to continue never repeats --fresh', () => {
  assert.equal(parseArgs(['specs/35-foo']).maxTotalRounds, DEFAULT_MAX_TOTAL_ROUNDS)
  assert.equal(parseArgs(['specs/35-foo']).fresh, false)
  const options = parseArgs(['specs/35-foo', '--fresh', '--max-total-rounds', '6'])
  assert.equal(options.fresh, true)
  assert.equal(options.maxTotalRounds, 6)
  assert.equal(parseArgs(['specs/35-foo', '--max-total-rounds', '0']).maxTotalRounds, 0)
  assert.throws(() => parseArgs(['specs/35-foo', '--max-total-rounds', '1.5']), /非负整数/u)
  assert.equal(refineCommand(options, 'specs/35-foo'), 'refine-plan specs/35-foo --max-total-rounds 6')
  assert.equal(refineCommand(parseArgs(['specs/35-foo', '--fresh']), 'specs/35-foo'), 'refine-plan specs/35-foo')
})

// A record directory as --start and the rounds leave it: `reviews` are the
// review texts, round by round; `checked` the rounds whose --check ran
// (default: the reviewed ones); `meta` false leaves meta.json out, 'broken' cuts it short.
function writeRun(dir, { spec = 'specs/35-foo', startedAt, reviews, planBytes = 1000, checked = null, meta = true }) {
  const runDir = join(dir, '.plan-refine-logs', `${basename(spec)}-${startedAt.replace(/[:.]/gu, '-')}`)
  mkdirSync(join(runDir, 'baseline', spec), { recursive: true })
  writeFileSync(join(runDir, 'baseline', spec, 'plan.md'), 'x'.repeat(planBytes))
  const metaText = JSON.stringify({ spec, documents: [`${spec}/plan.md`], title: 'M35', models: {}, maxRounds: 5, startedAt })
  if (meta) writeFileSync(join(runDir, 'meta.json'), meta === 'broken' ? metaText.slice(0, 20) : metaText)
  reviews.forEach((text, index) => writeFileSync(join(runDir, `round-${index + 1}-review.md`), text))
  for (const round of checked ?? []) writeFileSync(join(runDir, `round-${round}-documents.json`), '{}\n')
  return runDir
}
const blocked = (round, count) => ['CHANGES_REQUESTED', '', '## 阻塞问题', '', ...Array.from({ length: count }, (_, index) => `### R${round}-${index + 1}\n- 问题：x`)].join('\n')

test('review history: the runs since the last approval and the last --fresh, oldest first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'refine-history-'))
  try {
    assert.deepEqual(reviewHistory('specs/35-foo', dir), [])
    writeRun(dir, { startedAt: '2026-11-01T00:00:00.000Z', reviews: [blocked(1, 9), 'APPROVED\n'] })
    writeRun(dir, { startedAt: '2026-11-02T00:00:00.000Z', reviews: [blocked(1, 7), blocked(2, 3)], planBytes: 2000 })
    writeRun(dir, { startedAt: '2026-11-03T00:00:00.000Z', reviews: [blocked(1, 8)], planBytes: 2500 })
    writeRun(dir, { spec: 'specs/36-bar', startedAt: '2026-11-03T00:00:00.000Z', reviews: [blocked(1, 1)] })
    const history = reviewHistory('specs/35-foo', dir)
    assert.deepEqual(history.map(run => [run.startedAt.slice(0, 10), run.rounds, run.firstRoundIssues, run.planBytes]),
      [['2026-11-02', 2, 7, 2000], ['2026-11-03', 1, 8, 2500]], 'the approved run and the other spec do not count')
    markFresh('specs/35-foo', dir, new Date('2026-11-02T12:00:00.000Z'))
    assert.deepEqual(reviewHistory('specs/35-foo', dir).map(run => run.startedAt.slice(0, 10)), ['2026-11-03'])
    assert.match(historyLines(history).join('\n'), /## Earlier runs of this plan[\s\S]*2 round\(s\), first round 7 blocking issue\(s\), plan 2 KB/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('convergence: the total of rounds, a first round that does not improve, and a plan that keeps growing', () => {
  const run = (rounds, firstRoundIssues, planBytes = 40_000) => ({ dir: 'r', startedAt: '', rounds, firstRoundIssues, approved: false, planBytes, bytes: { [PLAN_PATH]: planBytes } })
  const now = planBytes => ({ bytes: { [PLAN_PATH]: planBytes } })
  assert.equal(convergenceProblem([]), null)
  assert.equal(convergenceProblem([run(5, 10)], now(50_000)), null, 'one run that grew by a quarter')
  assert.match(convergenceProblem([run(5, 10), run(5, 6)]), /已经评审了 10 轮（2 次运行）仍未通过，达到累计上限 10 轮/u)
  assert.equal(convergenceProblem([run(5, 10), run(5, 6)], { maxTotalRounds: 0 }), null, '0 = no limit')
  assert.equal(convergenceProblem([run(5, 10), run(2, 6)]), null, 'the first round improved')
  assert.match(convergenceProblem([run(5, 7), run(2, 7)]), /连续两次运行的第 1 轮评审，阻塞问题没有减少（7 → 7）/u)
  assert.equal(convergenceProblem([run(5, 7), run(0, null)]), null, 'a run without a review says nothing')
  assert.match(convergenceProblem([run(5, 10)], now(64_000)), /`specs\/35-foo\/plan\.md` 从 39 KB 增长到 63 KB（\+60%），超过 --max-growth 25%/u)
  assert.equal(convergenceProblem([run(5, 10)], { ...now(64_000), maxGrowth: 0 }), null, '--max-growth 0 = no limit')
  assert.match(convergenceStop('x'), /^评审不收敛：x。没有交给兜底会话[\s\S]*加 --fresh 重新评审/u)
  assert.match(convergenceStop('x'), /人工确认并提交定稿后.*refine-and-run --only <编号> --skip-refine/u)
})

// OPOC-DSH M67: a run killed in round 4 (an older version, 38556 bytes at the
// start), then a run whose editor saved reviews 2-5 only after their --check
// (47401 at the start, 56126 at the end). The history held both, but 3 + 5
// rounds stayed under 10, the first round improved (11 → 8) and +46% stayed
// under the old limit of +50%: the fallback was started on a plan that kept growing.
test('the M67 case: a killed run and a run with missing --check records still stop the next fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'refine-m67-'))
  try {
    writeRun(dir, { startedAt: '2026-11-27T09:16:43.658Z', reviews: [blocked(1, 11), blocked(2, 6), blocked(3, 4)], checked: [1, 2, 3, 4], planBytes: 38_556 })
    writeRun(dir, { startedAt: '2026-11-27T09:37:52.797Z', reviews: [blocked(1, 8), blocked(2, 4), blocked(3, 3), blocked(4, 2), blocked(5, 2)], checked: [1], planBytes: 47_401 })
    const history = reviewHistory('specs/35-foo', dir)
    assert.deepEqual(history.map(run => [run.rounds, run.firstRoundIssues, run.planBytes]), [[4, 11, 38_556], [5, 8, 47_401]], 'the killed run counts the round it got to')
    assert.equal(convergenceProblem(history.slice(0, 1), { bytes: { [PLAN_PATH]: 47_401 } }), null, 'the second run may start')
    assert.match(convergenceProblem(history, { bytes: { [PLAN_PATH]: 56_126 } }), /从 38 KB 增长到 55 KB（\+46%），超过 --max-growth 25%/u)

    // A run without meta.json, or with a broken one, still counts with its
    // baseline and its rounds, and does not empty the history.
    writeRun(dir, { startedAt: '2026-11-27T08:00:00.000Z', reviews: [blocked(1, 9)], planBytes: 30_000, meta: false })
    writeRun(dir, { startedAt: '2026-11-27T08:30:00.000Z', reviews: [blocked(1, 10)], checked: [1, 2], planBytes: 32_000, meta: 'broken' })
    const robust = reviewHistory('specs/35-foo', dir)
    assert.deepEqual(robust.map(run => [run.startedAt, run.rounds, run.firstRoundIssues, run.planBytes]), [
      ['2026-11-27T08:00:00.000Z', 1, 9, 30_000], ['2026-11-27T08:30:00.000Z', 2, 10, 32_000],
      ['2026-11-27T09:16:43.658Z', 4, 11, 38_556], ['2026-11-27T09:37:52.797Z', 5, 8, 47_401],
    ])
    assert.match(convergenceProblem(robust), /已经评审了 12 轮（4 次运行）/u)
    // Another spec's directory without meta.json is not mistaken for this one.
    writeRun(dir, { spec: 'specs/35-foo-bar', startedAt: '2026-11-27T08:45:00.000Z', reviews: [blocked(1, 1)], meta: false })
    assert.equal(reviewHistory('specs/35-foo', dir).length, 4)
    assert.deepEqual(runDirsSince('specs/35-foo', new Date(0), dir).map(path => basename(path)),
      ['35-foo-2026-11-27T09-37-52-797Z', '35-foo-2026-11-27T09-16-43-658Z'], 'the runner\'s own lookup skips a broken meta.json')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a run that --check stopped is the user\'s: no fallback, no other run', async () => {
  const stalled = '`specs/35-foo/plan.md` 从 38 KB 增长到 50 KB（+33%），超过 --max-growth 25%（自上次通过或 --fresh 以来）'
  const { deps, calls } = refineWorld({ runs: [runResult('unresolved', { convergence: stalled })] })
  deps.convergence = () => null
  const result = await refineSpec(refineOptions(), deps)
  assert.equal(calls.runs, 1)
  assert.equal(calls.fallback.length, 0)
  assert.equal(result.result, 'unresolved')
  assert.equal(result.convergence, stalled)
  assert.equal(result.stopReason, convergenceStop(stalled))
  assert.equal(EXIT_CODES[result.result], 3)
})

test('arguments: --max-growth reaches --start and the command to continue', () => {
  assert.equal(parseArgs(['specs/35-foo']).maxGrowth, DEFAULT_MAX_GROWTH)
  assert.equal(DEFAULT_MAX_GROWTH, 25)
  assert.equal(parseArgs(['specs/35-foo', '--max-growth', '40']).maxGrowth, 40)
  assert.equal(parseArgs(['specs/35-foo', '--max-growth', '0']).maxGrowth, 0)
  assert.equal(parseArgs(['--start', 'specs/35-foo', '--max-growth', '10']).maxGrowth, 10)
  assert.throws(() => parseArgs(['specs/35-foo', '--max-growth', 'abc']), /--max-growth 需要非负数/u)
  assert.throws(() => parseArgs(['specs/35-foo', '--max-growth', '-5']), /--max-growth 需要非负数/u)
  assert.equal(refineCommand(parseArgs(['specs/35-foo', '--max-growth', '40']), 'specs/35-foo'), 'refine-plan specs/35-foo --max-growth 40')
  assert.equal(refineCommand(parseArgs(['specs/35-foo']), 'specs/35-foo'), 'refine-plan specs/35-foo')
})

test('the example command, editor and reviewer describe the --check stop and the continuation marker', () => {
  const read = path => readFileSync(join(EXAMPLES, path), 'utf8')
  const command = read('.opencode/commands/refine-plan.md')
  assert.match(command, /--max-growth <percent>/u)
  assert.match(command, /exits with code 3 \(`评审不收敛`\)[\s\S]*go to step 3 \(Finish\)/u)
  assert.match(command, /review of the round it checked last was not saved/u)
  assert.match(read('.opencode/agents/plan-reviewer.md'), /`\[延续 R<k>-<m>\]`[\s\S]*`### R3-1 \[延续 R2-1\]/u)
  assert.match(read('.opencode/agents/plan-editor.md'), /\[延续 R2-3\]/u)
  assert.match(unattendedNote(), /`--check` exits with code 3/u)
})

test('a review that does not converge is the user\'s: no fallback, no other run', async () => {
  const { deps, calls } = refineWorld({ runs: [runResult('unresolved')] })
  let checks = 0
  deps.convergence = () => (checks++ === 0 ? null : '连续两次运行的第 1 轮评审，阻塞问题没有减少（7 → 7）')
  const result = await refineSpec(refineOptions(), deps)
  assert.equal(calls.runs, 1)
  assert.equal(calls.fallback.length, 0)
  assert.equal(result.result, 'unresolved')
  assert.match(result.stopReason, /^评审不收敛：连续两次运行的第 1 轮评审，阻塞问题没有减少/u)
  assert.match(mailFor({ ...result, spec: result.shown }).text, /说明：评审不收敛/u)
})

test('a plan whose review already does not converge is not reviewed again until --fresh', async () => {
  const { deps, calls } = refineWorld({ runs: [] })
  deps.convergence = () => '这份 plan 自上次通过以来已经评审了 10 轮（2 次运行）仍未通过，达到累计上限 10 轮'
  deps.notReviewed = outcome => ({ ...runResult('unresolved'), outcome, rounds: [], reportFile: null, runDir: null })
  const result = await refineSpec(refineOptions(), deps)
  assert.equal(calls.runs, 0)
  assert.equal(calls.fallback.length, 0)
  assert.equal(result.result, 'unresolved')
  assert.match(result.outcome, /^评审不收敛，没有再评审：这份 plan/u)
  assert.match(result.stopReason, /加 --fresh 重新评审/u)
})

test('decisions are still handed to the session, and a stalled review after a rerun says why it stopped', async () => {
  const decisions = [{ source: '第 1 轮评审', text: '### R1-2：要不要保留旧接口' }]
  let world = refineWorld({ runs: [runResult('approved', { decisions })], answers: [{ decision: fixDecision('give-up') }] })
  let decisionChecks = 0
  world.deps.convergence = () => (decisionChecks++ === 0 ? null : 'x')
  let result = await refineSpec(refineOptions(), world.deps)
  assert.equal(world.calls.fallback.length, 1)
  assert.equal(result.convergence, null)
  world = refineWorld({ runs: [runResult('unresolved'), runResult('unresolved')], answers: [{ decision: fixDecision('rerun') }] })
  let checks = 0
  world.deps.convergence = () => (checks++ < 2 ? null : '累计上限')
  result = await refineSpec(refineOptions(), world.deps)
  assert.equal(world.calls.runs, 2)
  assert.equal(result.stopReason, `兜底会话处理 1 轮后仍然需要你处理。 ${convergenceStop('累计上限')}`)
  assert.equal(world.calls.handover.length, 1, 'the session still sums up for the user')
})

test('the fallback prompt lists the earlier runs and gives up on a review that does not converge', () => {
  const history = [{ dir: '.plan-refine-logs/35-foo-a', startedAt: '', rounds: 5, firstRoundIssues: 9, approved: false, planBytes: 50_000 }]
  const context = {
    title: 'M35', spec: 'specs/35-foo', repo: '/repo', documents: ['specs/35-foo/plan.md'], outcome: 'x', problems: [], reportFile: null,
    runDir: null, logFile: 'log', continueCommand: 'c', rerunCommand: 'r', kind: 'unresolved', round: 1, maxRounds: 2,
    slot: { file: '/a.json', nonce: 'n' }, history,
  }
  const prompt = fixPrompt(context)
  assert.match(prompt, /## Earlier runs of this plan[\s\S]*`\.plan-refine-logs\/35-foo-a`: 5 round\(s\), first round 9 blocking issue\(s\), plan 49 KB/u)
  assert.match(prompt, /Give up, do not rerun, when the review does not converge[\s\S]*`--fresh`/u)
  assert.match(followUpPrompt({ ...context, round: 2 }), /## Earlier runs of this plan/u)
  assert.doesNotMatch(fixPrompt({ ...context, history: [] }), /## Earlier runs of this plan/u)
})

// ---- the size of plan.md -------------------------------------------------------

test('plan size: the default round limit is 3; over warnBytes the reviewer is told, over maxBytes the plan is not reviewed', () => {
  const spec = 'specs/35-foo'
  const limits = { warnBytes: 3000, maxBytes: 5000 }
  const at = size => ({ [PLAN_PATH]: size })
  assert.equal(DEFAULT_MAX_ROUNDS, 3)
  assert.equal(parseArgs(['specs/35-foo']).maxRounds, 3)
  assert.equal(refineCommand(parseArgs(['specs/35-foo', '--max-rounds', '3']), 'specs/35-foo'), 'refine-plan specs/35-foo')

  assert.equal(planSizeProblem(spec, at(5000), limits), null, 'the limit itself is allowed')
  assert.match(planSizeProblem(spec, at(5001), limits), /^`specs\/35-foo\/plan\.md` 有 5001 字节，超过上限 5000 字节[\s\S]*先拆分这份 plan 或删减/u)
  assert.equal(planSizeProblem(spec, at(90_000), null), null, 'no limits given')
  assert.equal(planSizeProblem(spec, at(90_000), { warnBytes: 0, maxBytes: 0 }), null, '0 = no limit')
  assert.equal(planSizeText(spec, at(2000), limits), 'plan.md 大小：2000 字节（提醒线 3000，上限 5000）')
  assert.match(planSizeText(spec, at(4000), limits), /^plan\.md 大小：4000 字节（提醒线 3000，上限 5000）。超过提醒线：评审员在「非阻塞建议」里点名/u)
  assert.equal(planSizeText(spec, at(4000), { warnBytes: 0, maxBytes: 0 }), 'plan.md 大小：4000 字节（不限）')
  assert.match(planSizeText(spec, at(40_000)), /提醒线 35000，上限 50000）。超过提醒线/u, 'the defaults')

  // The absolute cap applies even before round 1; an older run without planSize has none.
  assert.match(stopReasons({ round: 1, rounds: [], history: [], bytes: at(9000), spec, planSize: limits })[0], /超过上限 5000 字节/u)
  assert.match(stopReasons({ round: 2, rounds: [], history: [], bytes: at(9000), spec, planSize: limits })[0], /超过上限 5000 字节/u)
  assert.deepEqual(stopReasons({ round: 2, rounds: [], history: [], bytes: at(9000) }), [])
  // Before a run: whatever the history says, even with none.
  assert.match(convergenceProblem([], { bytes: at(9000), spec, planSize: limits }), /超过上限 5000 字节/u)
  assert.equal(convergenceProblem([], { bytes: at(4000), spec, planSize: limits }), null)
  assert.equal(convergenceProblem([], { bytes: at(90_000) }), null, 'no limits given')
})

test('plan size: --check prints the size for the reviewer and stops a plan that grew past planSize.maxBytes', () => {
  const { dir } = startedRepo({ plan: BIG })
  try {
    const runDir = startRun({ spec: 'specs/35-foo', documents: [PLAN_PATH], title: 'M99：示例', models: MODELS,
      maxRounds: 5, maxGrowth: 0, planSize: { warnBytes: 3000, maxBytes: 5000 }, cwd: dir, now: new Date('2026-10-05T03:00:00Z') })
    assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'meta.json'), 'utf8')).planSize, { warnBytes: 3000, maxBytes: 5000 })
    const first = checkCli(runDir)
    assert.equal(first.status, 0, first.stdout + first.stderr)
    assert.match(first.stdout, /plan\.md 大小：4000 字节（提醒线 3000，上限 5000）。超过提醒线/u)

    writeFileSync(join(runDir, 'round-1-review.md'), 'CHANGES_REQUESTED\n\n## 阻塞问题\n\n### R1-1：缺一句\n')
    writeFileSync(join(dir, PLAN_PATH), `${BIG}${'x'.repeat(1500)}`)
    const stopped = checkCli(runDir)
    assert.equal(stopped.status, 3, stopped.stdout + stopped.stderr)
    assert.match(stopped.stdout, /评审不收敛，在第 2 轮评审前停止[\s\S]*有 5500 字节，超过上限 5000 字节/u)
    assert.ok(existsSync(join(runDir, 'stopped.json')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('plan size: preview, start and the first check enforce the same byte limit', () => {
  const dir = fakeRepo()
  // Only `opencode debug agents --standalone`, which --start needs for the models.
  const agents = JSON.stringify([{ id: 'plan-editor', model: { providerID: 'e', id: 'm' } }, { id: 'plan-reviewer', model: { providerID: 'r', id: 'm' } }])
  writeFileSync(join(dir, 'agents.mjs'), `process.stdout.write(${JSON.stringify(agents)})\n`)
  const bin = process.platform === 'win32' ? join(dir, 'agents-opencode.cmd') : join(dir, 'agents-opencode')
  writeFileSync(bin, process.platform === 'win32' ? `@"${process.execPath}" "%~dp0agents.mjs"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/agents.mjs"\n`)
  chmodSync(bin, 0o755)
  const cli = (...args) => spawnSync(process.execPath, [REFINE_PLAN, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, OPENCODE_BIN: bin } })
  try {
    writeFileSync(join(dir, '.opencode/workflows.json'), JSON.stringify({ planSize: { warnBytes: 5, maxBytes: 10 } }))
    const refused = cli('--start', 'specs/35-foo')
    assert.equal(refused.status, 1, refused.stdout + refused.stderr)
    assert.match(refused.stderr, new RegExp(`没有开始评审：\`specs/35-foo/plan\\.md\` 有 ${PLAN_BYTES} 字节，超过上限 10 字节`, 'u'))
    assert.equal(existsSync(join(dir, '.plan-refine-logs')), false)

    const preview = cli('--dry-run', 'specs/35-foo')
    assert.equal(preview.status, 1, preview.stdout + preview.stderr)
    assert.match(preview.stdout, /超过上限 10 字节/u)
    assert.doesNotMatch(preview.stdout, /不影响结论/u)
    assert.equal(existsSync(join(dir, '.plan-refine-logs')), false)

    const limits = { warnBytes: 5, maxBytes: PLAN_BYTES }
    writeFileSync(join(dir, '.opencode/workflows.json'), JSON.stringify({ planSize: limits }))
    mkdirSync(join(dir, 'specs/36-bar'))
    writeFileSync(join(dir, 'specs/36-bar/plan.md'), PLAN + 'x')
    const batch = cli('--only', '35,36', '--dry-run')
    assert.equal(batch.status, 1, batch.stdout + batch.stderr)
    assert.match(batch.stdout, /规格：M99：示例（specs\/35-foo）/u)
    assert.match(batch.stdout, /specs\/36-bar\/plan\.md[^\n]*超过上限/u)
    const allowed = cli('--dry-run', 'specs/35-foo')
    assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr)
    assert.match(allowed.stdout, /超过提醒线/u)
    assert.equal(existsSync(join(dir, '.plan-refine-logs')), false)

    const started = cli('--start', 'specs/35-foo')
    assert.equal(started.status, 0, started.stdout + started.stderr)
    assert.match(started.stdout, /最多 3 轮评审/u)
    assert.match(started.stdout, /超过提醒线/u)
    const logs = join(dir, '.plan-refine-logs')
    const runDir = join(logs, readdirSync(logs).find(name => name.startsWith('35-foo-')))
    assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'meta.json'), 'utf8')).planSize, limits)
    writeFileSync(join(dir, PLAN_PATH), PLAN + 'x')
    const checked = cli('--check', runDir)
    assert.equal(checked.status, 3, checked.stdout + checked.stderr)
    assert.match(checked.stdout, /第 1 轮评审前停止[\s\S]*超过上限/u)
    assert.equal(existsSync(join(runDir, 'round-1-documents.json')), false)
    const finished = cli('--finish', runDir)
    assert.equal(finished.status, 0, finished.stdout + finished.stderr)
    const report = readFileSync(join(dir, 'specs/35-foo/refine-report.md'), 'utf8')
    assert.match(report, /第 1 轮评审前停止/u)
    assert.match(report, /\| 评审轮次 \| 0 \|/u)
    assert.doesNotMatch(report, /即通过|运行检查未通过/u)

    writeFileSync(join(dir, '.opencode/workflows.json'), JSON.stringify({ planSize: { warnBytes: 5, maxBytes: 0 } }))
    const uncapped = cli('--start', 'specs/35-foo')
    assert.equal(uncapped.status, 0, uncapped.stdout + uncapped.stderr)
    assert.match(uncapped.stdout, /（提醒线 5）。超过提醒线/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('autopilot settles keeping a recorded decision and hands over only changing it or a real security risk', () => {
  const text = autopilotSection({ stopFor: [] }).join('\n')
  assert.match(text, /Keeping a recorded decision is a trade-off you settle yourself/u)
  assert.match(text, /Only changing or reversing such a decision is `give-up`/u)
  assert.match(text, /users could see data outside their scope, permissions get wider/u)
  assert.match(text, /Keeping existing behaviour unchanged, or narrowing it, is not a security question/u)
  assert.doesNotMatch(text, /security, credentials, data loss or money that you are not sure of/u)
})
