// The repository a command works on, and that repository's settings.
//
// Every command works on the git repository of the current directory, not on
// the repository this package lives in, so one global install serves every
// repository that has the opencode workflows set up (.opencode/commands and
// .opencode/agents). What differs between those repositories is read from
// .opencode/workflows.json (optional; opencode ignores the file):
//
//   {
//     "name": "HARNESS",                  // mail tag and sender name; default: the directory name
//     "commitScope": "asset",             // optional conventional-commit scope required by this repository
//     "requiredEnv": {                    // variables a milestone run needs, with a hint for each
//       "HARNESS_TEST_MONGODB_URI": "本机 MongoDB 的管理员连接串，见 specs/00-conventions.md 3.2"
//     },
//     "protectedDocs": ["docs/BUSINESS-API.md"],   // never edited by the unattended fallback session,
//                                                  // besides specs/**/plan.md and specs/00-conventions.md
//     "machineNotes": ["…"],              // facts about this machine for the unattended fallback session
//     "pipelinesDir": "scripts/pipelines", // where run-gated-stages finds <name>.json
//     "planSize": {                       // size of a plan.md in bytes (`wc -c`), for refine-plan; 0 = no limit
//       "warnBytes": 35000,               // over it the reviewer names what to split out or cut (not blocking)
//       "maxBytes": 50000                 // over it the plan is not reviewed: split or cut it first
//     },
//     "autopilot": {                      // only used with --autopilot (off by default)
//       "stopFor": ["…"],                 // topics the session must hand to the user instead of settling
//       "externalMilestones": ["M76"]     // milestones that wait for someone else: autopilot stops before them
//     },
//     "fallback": {                       // the OpenCode fallback session (fallback.mjs)
//       "model": "gogogo/claude-opus-5-5", // provider/model[#variant]; --fallback-model and
//                                          // OPENCODE_WORKFLOWS_FALLBACK_MODEL take precedence
//       "agent": "build"                  // optional; default: the server's default agent
//     }
//   }
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

export const CONFIG_FILE = join('.opencode', 'workflows.json')

// Chinese text takes 3 bytes per character, so 50000 bytes are about 17000 characters.
export const DEFAULT_PLAN_SIZE = Object.freeze({ warnBytes: 35_000, maxBytes: 50_000 })

// The top level of the git repository containing `dir`, or `dir` itself when it
// is not in one (the command then reports what is missing).
export function repoRootOf(dir = process.cwd()) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' })
  const top = result.status === 0 ? result.stdout.trim() : resolve(dir)
  try { return realpathSync.native(top) } catch { return top }
}

const STRING_LIST = value => Array.isArray(value) && value.every(item => typeof item === 'string')

export function loadConfig(repo) {
  const file = join(repo, CONFIG_FILE)
  let raw = {}
  if (existsSync(file)) {
    try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch (error) { throw new Error(`${file} 不是合法的 JSON：${error.message}`) }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file} 的顶层必须是对象`)
  }
  const problems = []
  if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.trim() === '')) problems.push('name 必须是非空字符串')
  if (raw.commitScope !== undefined && (typeof raw.commitScope !== 'string' || !/^[a-z0-9][a-z0-9_./-]*$/u.test(raw.commitScope))) {
    problems.push('commitScope 必须是小写字母、数字、下划线、点、斜杠或连字符组成的非空 scope，且以字母或数字开头')
  }
  if (raw.requiredEnv !== undefined && (raw.requiredEnv === null || typeof raw.requiredEnv !== 'object' || Array.isArray(raw.requiredEnv)
    || !Object.values(raw.requiredEnv).every(hint => typeof hint === 'string'))) problems.push('requiredEnv 必须是 { 变量名: 说明 }')
  for (const key of ['protectedDocs', 'machineNotes']) if (raw[key] !== undefined && !STRING_LIST(raw[key])) problems.push(`${key} 必须是字符串数组`)
  if (raw.pipelinesDir !== undefined && typeof raw.pipelinesDir !== 'string') problems.push('pipelinesDir 必须是字符串')
  const fallback = raw.fallback ?? {}
  if (fallback === null || typeof fallback !== 'object' || Array.isArray(fallback)) problems.push('fallback 必须是对象')
  else {
    if (fallback.model !== undefined && (typeof fallback.model !== 'string' || !MODEL_REF.test(fallback.model))) problems.push('fallback.model 必须写成 provider/model（可带 #variant）')
    if (fallback.agent !== undefined && (typeof fallback.agent !== 'string' || fallback.agent.trim() === '')) problems.push('fallback.agent 必须是非空字符串')
    const unknown = Object.keys(fallback).filter(key => key !== 'model' && key !== 'agent')
    if (unknown.length) problems.push(`fallback 只认 model、agent（多出：${unknown.join('、')}）`)
  }
  const planSize = raw.planSize ?? {}
  if (planSize === null || typeof planSize !== 'object' || Array.isArray(planSize)) problems.push('planSize 必须是对象')
  else {
    for (const key of ['warnBytes', 'maxBytes']) {
      if (planSize[key] !== undefined && !(Number.isInteger(planSize[key]) && planSize[key] >= 0)) problems.push(`planSize.${key} 必须是非负整数（0 = 不限）`)
    }
    const unknown = Object.keys(planSize).filter(key => key !== 'warnBytes' && key !== 'maxBytes')
    if (unknown.length) problems.push(`planSize 只认 warnBytes、maxBytes（多出：${unknown.join('、')}）`)
  }
  const sizes = { ...DEFAULT_PLAN_SIZE, ...(problems.some(problem => problem.startsWith('planSize')) ? {} : planSize) }
  if (sizes.warnBytes > 0 && sizes.maxBytes > 0 && sizes.warnBytes > sizes.maxBytes) problems.push('planSize.warnBytes 不能大于 planSize.maxBytes')
  const autopilot = raw.autopilot ?? {}
  if (autopilot === null || typeof autopilot !== 'object' || Array.isArray(autopilot)) problems.push('autopilot 必须是对象')
  else {
    for (const key of ['stopFor', 'externalMilestones']) if (autopilot[key] !== undefined && !STRING_LIST(autopilot[key])) problems.push(`autopilot.${key} 必须是字符串数组`)
    const unknown = Object.keys(autopilot).filter(key => key !== 'stopFor' && key !== 'externalMilestones')
    if (unknown.length) problems.push(`autopilot 只认 stopFor、externalMilestones（多出：${unknown.join('、')}）`)
  }
  if (problems.length > 0) throw new Error(`${file} 有误：${problems.join('；')}`)
  return {
    file,
    autopilot: { stopFor: autopilot.stopFor ?? [], externalMilestones: autopilot.externalMilestones ?? [] },
    name: raw.name ?? basename(repo),
    commitScope: raw.commitScope ?? null,
    requiredEnv: raw.requiredEnv ?? {},
    protectedDocs: raw.protectedDocs ?? [],
    machineNotes: raw.machineNotes ?? [],
    pipelinesDir: join(repo, raw.pipelinesDir ?? join('scripts', 'pipelines')),
    fallback: { model: fallback.model ?? null, agent: fallback.agent ?? null },
    planSize: sizes,
  }
}

// provider/model[#variant], as `opencode run --model` takes it.
export const MODEL_REF = /^[^/\s#]+\/[^\s#]+(?:#[^\s#]+)?$/u

// The required variables that are not set, as "NAME（hint）" lines.
export function missingEnv(config, env = process.env) {
  return Object.entries(config.requiredEnv).filter(([name]) => !env[name]).map(([name, hint]) => `${name}（${hint}）`)
}

// Whether the module at `importMetaUrl` is the program being run. A global
// command installed by `npm link` is a symlink to the file, so both sides are
// compared with symlinks resolved.
export function isMain(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false
  try { return realpathSync(argv1) === realpathSync(new URL(importMetaUrl)) } catch { return false }
}
