# Stop a cloud agent at its cost budget

A cloud agent that costs more than its budget is stopped. Its final message says how much it cost and what the budget was.

## Sub-features

- `budget-stop` stops the agent when its running cost goes over the budget.
- `budget-follow-up` does not send a message to an agent that is over its budget.

## How to get to it (user POV)

- Start the brief with a header line such as `budget: 2.50`, or set `maxCostUsd` in the bridge's config for every new agent.

## Driving it by hand

`t3-proof.mjs` does not drive this. Use a kept instance and the doctor in `../SKILL.md`. `T3` and `H` are as in `../SKILL.md`.

1. **Stop.** Use the `opus` model: the fake's `claude` stream is the only one with a cost above 0, about $0.14 near its end. `$T3 thread send --base-dir $H --wait <parent> '{"tool":"delegate_task","args":{"task":"budget: 0.10\nscenario: success\nBudget proof.","title":"budget","target":{"providerInstanceId":"cloudAgent","model":"opus"}}}'`. After about 7 s, `fake-requests.jsonl` gets `POST /agents/<id>/stop`, and the `prompt` in its `POST /agents` has no `budget:` line. The parent shows `[cancelled]`, and the result ends with `Budget: stopped at $0.14, over the $0.10 budget.`
2. **Follow-up.** `$T3 thread send --base-dir $H --wait <child> "Carry on"`. The reply says that the message was not sent and repeats the `Budget:` line. `fake-requests.jsonl` gets no `POST /agents/<id>/messages`.

`npm test` covers the config, restart, failed-stop, and late-stop cases in `budget.test.mjs`.

## Gotchas

- The `flash` streams report a cost of 0 and the `sol` stream reports none, so no budget stops them.
