// The user's own settings, shared by every command and every repository and
// kept OUTSIDE all of them: ~/.opencode-workflows/config.env
// (%USERPROFILE%\.opencode-workflows\config.env on Windows), KEY=VALUE lines.
// Each part reads its own keys and ignores the others:
//
//   SMTP_USER, SMTP_PASS, MAIL_TO, ...   the mail (notify-mail.mjs)
//   FALLBACK_PROVIDER                    who takes over a failure: opencode (default), claude, kimi or agy
//   FALLBACK_MODEL, FALLBACK_AGENT       the fallback session's model (opencode or agy) and OpenCode agent
//   OPENCODE_SERVER                      the OpenCode service of the fallback session
//   PLAN_EDITOR, PLAN_REVIEWER           per-role engine/model for refine-plan (<provider> or <provider>:<model>)
//   IMPLEMENTER, CODE_REVIEWER           per-role engine/model for run-milestones (<provider> or <provider>:<model>)
//   SECURITY_GATE_PROVIDER               security gate engine for run-gated-stages: claude (default) or agy
//   AGY_MODEL, AGY_EFFORT                default model and effort for any `agy` role that omits `:model`
//
// The values never enter process.env, so no process a command starts can read
// the mail password; errors name the line, never its value.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const USER_CONFIG_FILE = join(homedir(), '.opencode-workflows', 'config.env')

// KEY=VALUE lines; blank lines and # comments are skipped, one pair of
// surrounding quotes is removed. A malformed line is reported by number only,
// because it may hold the password.
export function parseEnv(text) {
  const values = {}
  text.replace(/^\uFEFF/u, '').split(/\r?\n/u).forEach((raw, index) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line)
    if (!match) throw new Error(`第 ${index + 1} 行不是 KEY=VALUE 格式`)
    values[match[1]] = match[2].replace(/^(["'])(.*)\1$/u, '$2')
  })
  return values
}

// The settings of `file`, or {} when it does not exist: every part is optional.
export function readUserConfig(file = USER_CONFIG_FILE) {
  if (!existsSync(file)) return {}
  try {
    return parseEnv(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`用户配置 ${file} 有误：${error.message}`)
  }
}
