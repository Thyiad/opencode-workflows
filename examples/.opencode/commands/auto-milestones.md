---
description: Continue the milestones automatically - draft each plan, run refine-and-run, then take the next one
---

Usage: /auto-milestones [<first-number>] [--to <last-number>]

The arguments are: `$ARGUMENTS`

Follow the section "里程碑自动推进" of AGENTS.md (between the opencode-workflows markers) exactly. If AGENTS.md has no such section, stop and tell the user to run `opencode-workflows-init --apply --update-agents`.

- With a first number, start there; without one, take the first milestone in the design documents that has no `STATUS`.
- With `--to`, stop after that number; without it, continue until a milestone has to wait for someone outside the repository, or one of the stop conditions in that section applies.
- Run `refine-and-run --only <number> --autopilot` in the background and do not poll: you are woken when it ends. `--autopilot` lets the fallback session settle stuck review points as trade-offs; the ones in `autopilot.stopFor` and the milestones in `autopilot.externalMilestones` of `.opencode/workflows.json` always stay with the user.
- In the final report list every trade-off, the ones under "自动定的取舍" in `refine-report.md` and the ones you decided yourself, and everything you left for the user.
- Outside opencode the same loop is the terminal command `auto-milestones`; do not start it from here, this command is that loop.
