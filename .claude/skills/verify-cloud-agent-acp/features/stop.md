# Stop a cloud agent

Stop in T3 ends the child's turn as cancelled and stops the cloud agent in Backstage.

## Sub-features

- `stop-running` stops an agent during a run.
- `stop-question` stops an agent while its question is open.
- `stop-budget` stops an agent once its cost is over its budget, and the final message says so.

## How to get to it (user POV)

- The parent agent calls `task_cancel` with the task id.
- A user chooses Stop in the parent's relationships panel.
- For `stop-budget`, the brief starts with a `budget: 2.50` line, or the bridge's `config.json` has `maxCostUsd`. Nobody presses Stop.

## Driving it with t3-proof

- **Stop a run.** In the `--keep` run's output, or in `checks.txt` of its evidence folder, the check `Stop (task_cancel) reached POST /agents/<id>/stop` passes.
- **Agent state.** On a kept instance, run `curl -s -H 'authorization: Bearer cat_fake' http://127.0.0.1:7480/api/cloud-agents/agents/<id>`. It shows `"status":"stopped"`.
- **Stop at a question.** On a kept instance, delegate or start a run with a brief that asks (no `scenario: success`), then cancel while the question is open. `fake-requests.jsonl` gets `POST /agents/<id>/stop`. [top-level.md](top-level.md) step 6 shows the exact commands. `npm test` also covers this case in `Stop while the question is open also stops the agent`.
- **Stop before the agent exists.** Stop that arrives before `POST /agents` returns stops the agent as soon as it is created. The fake answers `POST /agents` at once, so this cannot be shown live. `npm test` covers it in `Stop before Backstage answers POST /agents stops the agent it creates`. Report it as covered by `npm test` only.
- **Stop a top-level thread.** [top-level.md](top-level.md) step 5 sends `t3_thread_interrupt`. The thread ends `interrupted` and the stop request follows.
- **Stop over the budget.** On a kept instance, send the parent thread `{"tool":"delegate_task","args":{"task":"budget: 2.50\nscenario: success\nscenario: cost 1.56\nWrite hello.","title":"budget","target":{"providerInstanceId":"cloudAgent","model":"flash"}}}`. The second `usage` event takes the cost to 3.12, about 6 s into the run. `fake-requests.jsonl` gets `POST /agents` with a `prompt` that has no `budget:` line, then one `POST /agents/<id>/stop` that no `task_cancel` caused. The child's last message has `Budget: stopped at $3.12, over the $2.50 budget.` Then send the child a message. It answers that the message was not sent, and `fake-requests.jsonl` gets no `POST /agents/<id>/messages`. `npm test` covers the rest in `test/budget.test.mjs`.

## Gotchas

- T3 sends `session/cancel` for both Stop and an interrupt, so either one stops the cloud agent.
- The fake sends a cost only with `scenario: cost <usd>`, except for the one `usage` event of `opus`. Without it, a budget stops nothing.
- Shutting down T3 does not stop cloud agents. See [restart.md](restart.md).
