// The trade-offs a fallback session settled under --autopilot, shared by
// refine-plan (plan review) and run-milestones-auto (implementation).
// A trade-off is { point, choice, reason }; the session's answer carries them as `tradeoffs`.

// Every trade-off, in round order; a round of run-milestones-auto names its milestone.
export const tradeoffsOf = rounds => rounds.flatMap(round => (round.decision?.tradeoffs ?? [])
  .map(item => ({ ...item, round: round.number, ...(round.milestone ? { milestone: round.milestone } : {}) })))

const tagOf = item => (item.milestone ? `（${item.milestone}）` : '')

// The 自动定的取舍 block of a mail: empty without trade-offs.
export function tradeoffLines(tradeoffs) {
  if (!tradeoffs?.length) return []
  return [
    '自动定的取舍（--autopilot：兜底 agent 替你定的，请过目；不同意就改文档或代码后重新跑）：',
    ...tradeoffs.flatMap((item, index) => [`  ${index + 1}. ${tagOf(item)}卡住的点：${item.point}`, `     定下的取舍：${item.choice}`, `     理由：${item.reason}`]),
    '',
  ]
}

// The same trade-offs as a section of refine-report.md.
export function tradeoffReportSection(tradeoffs) {
  if (!tradeoffs?.length) return ''
  return ['', '## 自动定的取舍', '', '`--autopilot`：兜底 agent 替你定了下面这些取舍，已经写进文档；请过目，不同意就改文档后重新评审。', '',
    ...tradeoffs.flatMap((item, index) => [`${index + 1}. **卡住的点**：${tagOf(item)}${item.point}`, `   - 定下的取舍：${item.choice}`, `   - 理由：${item.reason}`, `   - 第 ${item.round} 轮兜底 agent`]), ''].join('\n')
}
