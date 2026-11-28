---
description: Continue the milestones automatically - draft each plan, run refine-and-run, then take the next one
---

Usage: /auto-milestones [<first-number>] [--to <last-number>]

The arguments are: `$ARGUMENTS`

Follow the section "里程碑自动推进" of AGENTS.md (between the opencode-workflows markers) exactly. If AGENTS.md has no such section, stop and tell the user to run `opencode-workflows-init --apply --update-agents`.

- With a first number, start there; without one, take the first milestone in the design documents that has no `STATUS`.
- With `--to`, stop after that number; without it, continue until a milestone has to wait for someone outside the repository, or one of the stop conditions in that section applies.
- Run `refine-and-run` in the background and do not poll: you are woken when it ends.
- In the final report list every trade-off you decided for the user, and everything you left for them.
