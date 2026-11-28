## 里程碑自动推进（由 opencode-workflows 维护，不要手改本区块；更新用 `opencode-workflows-init --apply --update-agents`）

用户说「继续后面的里程碑」或使用 `/auto-milestones` 时：

1. 读设计文档里的里程碑表，找出下一个没有 `STATUS` 的里程碑，核对它依赖的里程碑都已实现。
2. 照已有 plan 的写法起草 `specs/NN-*/plan.md`：范围只含这一个里程碑，不顺手扩展；大小控制在 40 KB 以内（评审会让它增长约 20%，上限见 `.opencode/workflows.json` 的 `planSize`）。提交这份草稿，工作区里不留别的改动。
3. 在后台运行 `refine-and-run --only <编号>`。它要跑很久：不要轮询，等完成通知。
4. 评审不收敛，或审查在同一处反复退回时，可以把卡住的点定成取舍：写进 plan 和同目录的 `NOTES.md`，提交后用 `refine-and-run --only <编号> --skip-refine`（只差审查时加 `--review`）继续。每个替用户定的取舍都要记下来，最后的汇报里单独列出。
5. 里程碑提交并验收通过后，自动做下一个。

必须停下来问用户、不自己决定的情况：

- 里程碑要等仓库外的团队或系统才能做；
- 要改设计文档里已经写明的决定或产品范围；
- 要改线上服务器配置，或碰密钥和线上数据；
- 安全方面拿不准的取舍；
- 实现和审查连续失败，兜底会话也没能修好。

本机的环境问题（数据库地址写 `127.0.0.1` 而不是 `localhost` 等）写在 `.opencode/workflows.json` 的 `requiredEnv` 和 `machineNotes` 里，启动前先核对。
