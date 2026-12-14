# Stop a cloud agent

Stop in T3 ends the child's turn as cancelled and stops the cloud agent in Backstage. The bridge also stops an agent whose cost goes over its budget.

## Sub-features

- `stop-running` stops an agent during a run.
- `stop-question` stops an agent while its question is open.
- `stop-budget` stops an agent whose running cost goes over the brief's `budget:` line or `maxCostUsd`.

## How to get to it (user POV)

- The parent agent calls `task_cancel` with the task id.
- A user chooses Stop in the parent's relationships panel.
- The brief starts with `budget: <USD>`, or the config file sets `maxCostUsd`.

## Driving it with t3-proof

- **Stop a run.** In the `--keep` run's output, or in `checks.txt` of its evidence folder, the check `Stop (task_cancel) reached POST /agents/<id>/stop` passes.
- **Agent state.** On a kept instance, run `curl -s -H 'authorization: Bearer cat_fake' http://127.0.0.1:7480/api/cloud-agents/agents/<id>`. It shows `"status":"stopped"`.
- **Stop at a question.** On a kept instance, delegate or start a run with a brief that asks (no `scenario: success`), then cancel while the question is open. `fake-requests.jsonl` gets `POST /agents/<id>/stop`. [top-level.md](top-level.md) step 6 shows the exact commands. `npm test` also covers this case in `Stop while the question is open also stops the agent`.
- **Stop before the agent exists.** Stop that arrives before `POST /agents` returns stops the agent as soon as it is created. The fake answers `POST /agents` at once, so this cannot be shown live. `npm test` covers it in `Stop before Backstage answers POST /agents stops the agent it creates`. Report it as covered by `npm test` only.
- **Stop a top-level thread.** [top-level.md](top-level.md) step 5 sends `t3_thread_interrupt`. The thread ends `interrupted` and the stop request follows.
- **Stop over the budget.** `t3-proof.mjs` does not drive this. On a kept instance, delegate with `"task":"budget: 0.10\nscenario: success\nBudget proof."` and `"model":"opus"`, as in `../SKILL.md`. After about 7 s, `fake-requests.jsonl` gets `POST /agents/<id>/stop`, and its `POST /agents` prompt has no `budget:` line. The last message of the child, which the parent also receives, ends with `Budget: stopped at $0.14, over the $0.10 budget.` Then send any text to the child. It repeats that message, and no `POST /agents/<id>/messages` follows. `npm test` covers restarts, failed stops, and questions over the budget in `test/budget.test.mjs`.

## Gotchas

- Only the fake's `opus` stream has a cost ($0.143). A budget on `flash` or `sol` never stops the agent.
- T3 sends `session/cancel` for both Stop and an interrupt, so either one stops the cloud agent.
- Shutting down T3 does not stop cloud agents. See [restart.md](restart.md).
