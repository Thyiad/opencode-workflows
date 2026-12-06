---
description: After opencode-workflows-init, adapt .opencode/workflows.json, the agents and AGENTS.md to this repository
---

Usage: /setup-workflows

The repository has just been set up with `opencode-workflows-init --apply`. Your job is to make the generated files fit THIS repository, from what is actually in it. Do not guess: every value you write needs evidence you found (a file, a script, a config, the git history), and you name that evidence in the final report.

# 1. Check the starting point

Verify that `.opencode/workflows.json`, `.opencode/agents/` and `AGENTS.md` (with the text between the `opencode-workflows:begin` and `opencode-workflows:end` markers) exist. If not, stop and tell the user to run `opencode-workflows-init --apply` first.

# 2. Inspect the repository

Read, with your file tools: the package manifests and lockfile (package manager, scripts for test, typecheck and build), the test configuration, example env files, Docker or compose files, CI configuration, the layout of `specs/` and `docs/`, the existing `AGENTS.md` outside the markers, and the style of recent commit subjects (`git log --oneline -20`).

# 3. Adapt `.opencode/workflows.json`

- `name`: the product or repository name used in mails.
- `commitScope`: only when the commit history shows a required conventional-commit scope; otherwise leave it out.
- `requiredEnv`: only variables the tests or acceptance commands really need and that have no default, each with a hint saying where to get the value. Never write a secret value. Tell the user when a variable such as a database address should use `127.0.0.1` instead of `localhost` and you can see why.
- `protectedDocs`: documents the unattended fallback session must never edit: contracts, product requirements, anything the repository's own docs call authoritative.
- `machineNotes`: only facts you verified (a flaky local service, a known failing test, a slow suite); leave the list empty rather than invent one.
- `pipelinesDir`: only when the repository keeps pipelines somewhere other than `scripts/pipelines`.
- Keep `planSize` and `fallback` as they are unless the user asked otherwise.

# 4. Adapt the agents in `.opencode/agents/`

- Replace the package-manager and test-command permissions (`pnpm`, `npm`, ...) with the ones this repository uses, and add the commands its acceptance steps need. Keep the catch-all `deny` first; allow nothing the milestone runner does not need; never allow dev servers, watch modes or publishing.
- Update the list of documents the agents must read to match the repository's real documents.
- Make `plan-editor` deny edits to every path in `protectedDocs`.
- Do not add any `model` setting to agent files (all role engines and models live in `~/.opencode-workflows/config.env`).

# 5. Adapt `AGENTS.md`

Edit only OUTSIDE the `opencode-workflows` markers; the block itself is maintained by `opencode-workflows-init --update-agents`. Add what is specific to this repository: which milestones depend on outside teams or systems, which files or servers must never be touched unattended, and any other reason to stop and ask the user.

# 6. Check

- `.opencode/workflows.json` is valid JSON.
- Run `run-milestones --dry-run` and confirm it lists the milestones.
- If `specs/00-conventions.md` is missing, say so: do not invent shared conventions, offer to draft them from what you found.

# 7. Report

Do not commit. Finish with the list of every value you wrote and its evidence, what you deliberately left empty, and what the user must decide or fill in themselves.
