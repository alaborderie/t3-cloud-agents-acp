# Stop a cloud agent

Stop in T3 ends the child's turn as cancelled and stops the cloud agent in Backstage.

## Sub-features

- `stop-running` stops an agent during a run.
- `stop-question` stops an agent while its question is open.
- `stop-budget` stops an agent whose running cost goes over its budget. Nobody chooses Stop.

## How to get to it (user POV)

- The parent agent calls `task_cancel` with the task id.
- A user chooses Stop in the parent's relationships panel.
- For `stop-budget`, the brief starts with a `budget: <USD>` line, or the bridge's config has `maxCostUsd`.

## Driving it with t3-proof

- **Stop a run.** In the `--keep` run's output, or in `checks.txt` of its evidence folder, the check `Stop (task_cancel) reached POST /agents/<id>/stop` passes.
- **Agent state.** On a kept instance, run `curl -s -H 'authorization: Bearer cat_fake' http://127.0.0.1:7480/api/cloud-agents/agents/<id>`. It shows `"status":"stopped"`.
- **Stop at a question.** On a kept instance, delegate or start a run with a brief that asks (no `scenario: success`), then cancel while the question is open. `fake-requests.jsonl` gets `POST /agents/<id>/stop`. [top-level.md](top-level.md) step 6 shows the exact commands. `npm test` also covers this case in `Stop while the question is open also stops the agent`.
- **Stop before the agent exists.** Stop that arrives before `POST /agents` returns stops the agent as soon as it is created. The fake answers `POST /agents` at once, so this cannot be shown live. `npm test` covers it in `Stop before Backstage answers POST /agents stops the agent it creates`. Report it as covered by `npm test` only.
- **Stop a top-level thread.** [top-level.md](top-level.md) step 5 sends `t3_thread_interrupt`. The thread ends `interrupted` and the stop request follows.

- **Stop over the budget.** On a kept instance, delegate with model `opus` and the brief `budget: 0.10\nscenario: success\nWrite hello.`. The fake's `opus` stream reports its cost of $0.1430238 just before the run ends. `fake-requests.jsonl` gets `POST /agents/<id>/stop`, and the child's last message ends with `Budget: stopped at $0.14, over the $0.10 budget.` `npm test` also covers this in `a recorded run over its budget reaches POST /stop on the fake Backstage`.

## Gotchas

- T3 sends `session/cancel` for both Stop and an interrupt, so either one stops the cloud agent.
- Shutting down T3 does not stop cloud agents. See [restart.md](restart.md).
