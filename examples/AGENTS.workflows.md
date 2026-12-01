## 里程碑自动推进（由 opencode-workflows 维护，不要手改本区块；更新用 `opencode-workflows-init --apply --update-agents`）

用户说「继续后面的里程碑」或使用 `/auto-milestones` 时：

1. 读设计文档里的里程碑表，找出下一个没有 `STATUS` 的里程碑，核对它依赖的里程碑都已实现。
2. 照已有 plan 的写法起草 `specs/NN-*/plan.md`：范围只含这一个里程碑，不顺手扩展；大小控制在 40 KB 以内（评审会让它增长约 20%，上限见 `.opencode/workflows.json` 的 `planSize`）。提交这份草稿，工作区里不留别的改动。
3. 在后台运行 `refine-and-run --only <编号> --autopilot`。它要跑很久：不要轮询，等完成通知。`--autopilot` 让评审不收敛、或有「需人工决定」的问题时，由兜底会话把卡住的点定成取舍，写进 plan，并记入 `refine-report.md` 和邮件的「自动定的取舍」；没有回传取舍的不算解决。写代码阶段失败时同样由兜底会话定取舍，写进里程碑目录的 `NOTES.md` 并记入邮件。`.opencode/workflows.json` 的 `autopilot.stopFor` 里的主题、`autopilot.externalMilestones` 里的里程碑它不替用户定，会停下发邮件。
4. 评审仍停下，或审查在同一处反复退回时，可以自己把卡住的点定成取舍：写进 plan 和同目录的 `NOTES.md`，提交后用 `refine-and-run --only <编号> --skip-refine`（只差审查时加 `--review`）继续。自动定的和自己定的每个取舍都要记下来，最后的汇报里单独列出。
5. 里程碑提交并验收通过后，自动做下一个。

必须停下来问用户、不自己决定的情况：

- 里程碑要等仓库外的团队或系统才能做；
- 要改设计文档里已经写明的决定或产品范围（沿用它、保持不变不算，自己定）；
- 要改线上服务器配置，或碰密钥和线上数据；
- 安全方面拿不准的取舍：只指会让用户看到范围外的数据、放宽权限、泄露密钥、丢数据或涉及钱；维持现有行为或收窄的不算；
- 命中 `.opencode/workflows.json` 的 `autopilot.stopFor` 里的主题；
- 实现和审查连续失败，兜底会话也没能修好。

除此以外的取舍（实现细节、测试写法、范围收窄或拆分、沿用现有规则还是另开专项、评审或审查在同一处反复退回）都按自己推荐的方案定，不停下来问用户；每一条写进 plan 或 `NOTES.md`，最后的汇报里单独列出。

本机的环境问题（数据库地址写 `127.0.0.1` 而不是 `localhost` 等）写在 `.opencode/workflows.json` 的 `requiredEnv` 和 `machineNotes` 里，启动前先核对。

不开 opencode 会话时，终端里的 `auto-milestones` 做同样的事：起草 plan 由无人值守的 AI 会话完成，检查、提交后运行 `refine-and-run --autopilot`，再做下一个。
