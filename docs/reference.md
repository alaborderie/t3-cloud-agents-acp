# cloud-agent-acp reference

## Configuration

`src/main.mjs` reads a JSON file from the first of these paths that is set:

1. `--config <file>`
2. `$CLOUD_AGENT_ACP_CONFIG`
3. `~/.config/cloud-agent-acp/config.json`

| Field | Environment override | Default | Meaning |
| --- | --- | --- | --- |
| `backstageUrl` | `BACKSTAGE_URL` | none, required | Backstage origin. The bridge calls `<backstageUrl>/api/cloud-agents`. |
| `tokenFile` | `CLOUD_AGENTS_TOKEN_FILE` | none | File that holds the `cat_` token. |
| `token` | `CLOUD_AGENTS_TOKEN` | none | The token itself, when no token file is set. |
| `defaultModel` | none | `flash` | Model of a new session. |
| `models` | none | `[]` | Extra models: `{id, name, harness, model, effort?}`. |
| `repo` | none | the folder's `origin` | `owner/name` for every new agent. |
| `base` | none | the `origin` default branch, else `main` | Base branch for every new agent. |
| `maxCostUsd` | none | none | Cost budget in USD for every new agent, a number above 0. See [Cost budget](#cost-budget). |
| `stateDir` | none | `$XDG_STATE_HOME/cloud-agent-acp`, else `~/.local/state/cloud-agent-acp` | Where each session's agent id, last event seq, cost, and budget are kept. |

The bridge fails to start without a URL or a token, or with an invalid `maxCostUsd`. The token appears only in the `Authorization: Bearer` header.

## Models

| ACP model id | `POST /agents` fields |
| --- | --- |
| `flash` | `{"tier": "flash"}` |
| `sol` | `{"tier": "sol"}` |
| `opus` | `{"tier": "opus"}` |
| an entry of `models` | `{"harness", "model", "effort"}` from that entry |

## Brief

The bridge sends the body of T3's `<user_request>` block as the agent's `prompt`. Leading lines `repo: owner/name`, `base: <branch>`, and `branch: <branch>` set those `POST /agents` fields. A leading line `budget: <USD>` sets the agent's [cost budget](#cost-budget), which the bridge keeps to itself. The bridge removes those lines from the prompt. The `title` is the prompt's first line, cut to 80 characters. The `parent` is `{"source": "t3", "label": <ACP session id>}`.

## Cost budget

An agent has a budget when the config sets `maxCostUsd` or its brief has a `budget: 2.50` header line. The brief wins. The amount is a plain number above 0, without a currency sign. Any other `budget:` header line fails the turn before an agent is created.

- **What counts.** The budget covers the agent's whole life: every run, with replies and follow-up messages. The bridge compares it with the running total of the `usage` events' `cost_usd`. It stores both with the session, so a restart or a later change of `maxCostUsd` does not change an agent's budget.
- **Stop.** When the total is more than the budget, the bridge calls `POST /agents/:id/stop`, and retries if Backstage does not answer. The final message ends with `Budget: stopped at $3.12, over the $2.50 budget.` If the agent finished before the stop reached it, the line starts with `Budget: spent $3.12` instead.
- **Follow-ups.** The bridge does not send a message to an agent that is over its budget. The thread says so and repeats the `Budget:` line.

The harness decides when the bridge learns a cost, so the total can pass the budget before the stop:

| Harness | Reports `cost_usd` | Effect of a budget |
| --- | --- | --- |
| OpenCode (`flash`) | after each model step; 0 under an OpenCode Go subscription | stops during a run, unless the cost is 0 |
| Claude Code (`opus`) | once, at the end of each run | stops too late to save that run's cost; blocks the next run |
| Codex (`sol`) | never (`null`) | none |

As with any Stop, the runner does not push the commits that a stopped agent left unpushed.

The bridge checks the budget only while it follows a run in an open T3 turn. If T3 is down, the check happens when T3 resumes the session.

## ACP to Backstage

| ACP from T3 | Backstage call |
| --- | --- |
| `initialize` | none. The bridge answers that it can `session/load`, takes no images or audio, and needs no authentication. |
| `authenticate` | none. The bridge returns an empty result. |
| `session/new` | none. The bridge stores a new session with no agent. |
| first `session/prompt` | `POST /agents`, then `GET /agents/:id/events` |
| `session/prompt` after the agent finished | `POST /agents/:id/messages` `{text}`, then the event stream |
| `session/prompt` while the agent needs input | `POST /agents/:id/reply` with the text, once for each open question |
| `session/prompt` that starts with `Continue where you left off.` | none. The bridge resumes the event stream. |
| elicitation answer | `POST /agents/:id/reply` `{questionId, answer}`, once for each question |
| `session/prompt` when the agent is over its [budget](#cost-budget) | none, or `POST /agents/:id/stop` if the agent still runs. The message is not sent. |
| `session/cancel` | `POST /agents/:id/stop` |
| `session/load` | none. The bridge reads the stored session. The next prompt resumes with `?after=<last seq>`. |
| `session/set_model` | none. The bridge rejects an unknown model id and stores the id for the session's next agent. A session that already has an agent keeps that agent's model. |
| `session/set_mode` | none. The bridge returns an empty result. |
| `session/close` | none. The bridge aborts the running turn and forgets the session. It does not stop the cloud agent. |

## Backstage events to T3

| Event | ACP update | T3 shows |
| --- | --- | --- |
| `run.started` | `agent_thought_chunk` with harness, model, repo, and branch | reasoning |
| `assistant.message` | `agent_message_chunk`, or `agent_thought_chunk` when `parent_call_id` is set | streaming assistant message |
| `tool.call` | `tool_call`. The id is `<runId>:<call_id>`. The kind is `shell`→`execute`, `read`, `edit`, `search`, `web`→`fetch`, `task`→`think`, or `other`. | running tool item |
| `tool.result` | `tool_call_update` with `completed`, or `failed` when `is_error` | finished tool item with its output |
| `question` that does not block | `agent_thought_chunk` | reasoning |
| `question` that blocks | none until `agent.status` is `needs_input` | |
| `usage` | `usage_update`. `used` is input plus output tokens. `cost` is the running total in USD. A total over the [budget](#cost-budget) also sends `POST /agents/:id/stop`. | token usage |
| `rate_limit` other than `allowed` | `agent_thought_chunk` | reasoning |
| `log` at `warn` or `error` | `agent_thought_chunk` | reasoning |
| `run.finished` | none. The bridge keeps its branch, PR URL, and error for the final message. | |
| `agent.run_started` for a reply or a message | `agent_thought_chunk` | reasoning |
| `agent.status` `needs_input` | `elicitation/create` with one string field per open question, named by its `questionId`. Options become an `enum`. | a question that wakes the parent |
| `agent.status` `succeeded` | final `agent_message_chunk`, then `stopReason: end_turn` | result delivered to the parent |
| `agent.status` `failed` | final `agent_message_chunk`, then a JSON-RPC error | failed result delivered to the parent |
| `agent.status` `stopped` | final `agent_message_chunk`, then `stopReason: cancelled` | cancelled |

The final message reads `Cloud agent <id> <status>.`, then `Branch: <branch>` and `PR: <url or none>`. When the agent did not succeed, it also gives `Error: <error>`. An agent over its budget adds the `Budget:` line. The bridge ignores `skills.ready`, `workspace.ready`, `session.started`, and event types it does not know.

## Pull request link

T3 lists a PR on a thread only once it is linked. A PR URL in the child's messages is not enough. When a run ends with a PR URL, the bridge calls T3's MCP tool `link_pull_request` with `{"url": <url>}`, before it sends the final message. The tool links to the calling thread, which is the child.

- **Endpoint.** T3 passes its MCP server in `mcpServers` at `session/new` and `session/load`. The bridge reads `T3_ACP_MCP_ENDPOINT` and `T3_ACP_MCP_AUTHORIZATION` from that entry's `env`. It keeps them in memory only.
- **Once per PR.** The bridge stores the last linked URL with the session. A follow-up run that ends on the same PR does not link it again.
- **Failure.** A failed link does not change the run's result. The child shows `Could not link <url> to this thread in T3.`, and the bridge writes the error to stderr. The next run that ends with that PR tries again.
