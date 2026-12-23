# n8n-nodes-osuite

OSuite governed action checkpoints for n8n workflows and AI agents.

Put OSuite between an AI Agent and its tools once. After that, every call to those tools is checked against your OSuite policies before it runs. Low-risk calls go straight through. Calls that need a person wait for one. Nobody has to mention OSuite in a prompt, and the model cannot skip the check.

## Govern an AI Agent's tools

1. Open the **Tools** connector of your **AI Agent** node and choose **OSuite** under **Human review**.
2. Connect the tools you want governed to the OSuite step instead of to the agent.
3. Add **OSuite: Record Agent Results** after the agent, and turn on **Return Intermediate Steps** in the agent's options.

That is the whole setup. For each call to a connected tool, OSuite receives the tool name and the exact input the model chose, with secret-looking fields removed.

| Your policy says | What happens |
| --- | --- |
| Allow | The tool runs with the reviewed input. |
| Needs approval | The run waits. After approval the tool runs once, with the reviewed input. |
| Denied, blocked or expired | The tool does not run. The agent is told why and is asked not to work around it. |
| OSuite cannot be reached | The tool does not run. |

A waiting run does not keep an n8n worker busy when n8n has a public HTTPS address: OSuite calls n8n back when the request is settled. That call carries no decision. The node always asks OSuite again before it continues, so opening or repeating the link releases nothing. Without a public address the node checks for up to **Wait in This Run** minutes and then does not run the tool.

**Record Agent Results** matches each result to its review by itself. It stores what the tool reported. It does not check the target system.

An importable example is in `examples/osuite-agent-tool-review.workflow.json`.

## Govern a workflow step without an agent

Place **OSuite: Review and Wait** before the step. It has two outputs, **Approved** and **Not Approved**. For runs that may wait a long time, send one item at a time: several waiting items are checked in the same run instead of being parked.

## Why this exists

n8n is often used as the practical glue between AI agents, business systems, customer data, messaging, and internal operations. Once a workflow can update records, send messages, publish content, call external APIs, or touch production systems, "human in the loop" is not enough by itself.

OSuite gives those steps a governed action layer:

- **Review and Wait** checks an agent's tool call or a workflow step, and waits for a person when your policy asks for one.
- **Record Agent Results** records what each reviewed tool call reported.

For workflows that need full control, the individual steps are available too:

- **Review Planned Work** creates a pre-execution OSuite action record.
- **Check If Approved** lets a workflow pause until OSuite approval is granted.
- **Record Final Outcome** closes the loop with what actually happened.
- **Summarize Runtime Exposure** returns a read-only runtime security posture from OSuite.

## Installation

Install this package as an n8n community node:

```bash
npm install n8n-nodes-osuite
```

For self-hosted n8n, you can also install it from the n8n UI under **Settings → Community nodes** by entering:

```text
n8n-nodes-osuite
```

## Credentials

Create an **OSuite API** credential in n8n:

- **Base URL**: `https://studio.osuite.ai`
- **API Key**: a workspace API key generated in OSuite Studio

The credential test calls:

```text
POST /api/setup/ping
```

## Operations

### Review Planned Work

Use this before an n8n step performs consequential work.

Typical placement:

```text
AI / workflow planning step
→ OSuite: Review Planned Work
→ IF may_continue is true
→ Execute business action
→ OSuite: Record Final Outcome
```

From 0.1.5, continue only when `may_continue` is true. The compatibility field `approved` has the same value. A direct policy allow can pass without a human vote. A false `approval_required` alone does not authorize execution.

When approval is pending, wait for the reviewers in Studio and check the same action again. One vote on a two-person request is still pending. A simulation also sets `approval_required` and needs a live review.

### Check If Approved

Use this after `Review Planned Work` returns an OSuite `action_id`.

Review and Check stop on expired, cancelled, completed, denied, blocked, failed or unrecognized actions and on unverified approvals. Inspect `stop_reason`, `stop_detail` and the OSuite `code` when present. An HTTP error, a network failure, invalid JSON or a missing action raises a node error. With Continue On Fail, route items with `ok: false` to error handling. They also carry `may_continue: false` and `approved: false`.

The output includes:

- `may_continue`
- `approved`
- `denied`
- `approval_required`
- `status`
- `replay_url`

### Record Final Outcome

Use this after the governed action finishes. Check `outcome_recorded` for confirmation of a successful PATCH.

From 0.1.6, it also closes the runtime session that Review Planned Work created and returns `session_closed`. A session ID set in the workflow stays open, because later steps may still use it.

Record:

- final status
- summary
- side effects
- created artifacts
- error message when failed

### Summarize Runtime Exposure

Use this for a read-only posture summary from OSuite Runtime Security.

This is useful in scheduled checks, security review workflows, and operator dashboards.

## Example workflow pattern

```text
Trigger
→ Prepare CRM update
→ OSuite: Review Planned Work
→ IF blocked: stop and notify owner
→ IF approval_required: wait for approval, then OSuite: Check If Approved
→ IF may_continue is false: stop
→ Patch CRM
→ Send Slack summary
→ OSuite: Record Final Outcome
```

An importable demo workflow is included at:

```text
examples/osuite-governed-customer-export.workflow.json
```

It demonstrates a customer-data export review, an approval checkpoint, a mock business action, and final outcome recording.

## Data handling

This node sends the action context you configure in n8n to your OSuite workspace endpoint. That may include declared goal, proposed action, systems touched, risk level, decision context, optional tool input summary, final outcome, side effects, and artifact summaries.

**Review and Wait** sends the tool name and input. Fields that look like secrets, such as `api_key`, `token` or `password`, are removed first, and the tool still receives them. Do not include secrets in the **Tool Input JSON** field of Review Planned Work.

## Development

```bash
npm install
npm run lint
npm test
npm run build
```

Local development uses the official `@n8n/node-cli` tooling.

## Links

- OSuite website: https://ond.cc
- OSuite Studio: https://studio.osuite.ai
- Reference architecture: https://ond.cc/reference-architecture
- Examples: https://github.com/OndCo/OSuite-Governed-Agent-Examples

## License

MIT. Copyright Ond Holdings Inc.
