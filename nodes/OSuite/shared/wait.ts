import { createHash } from 'node:crypto';
import type {
	IDataObject,
	INodeExecutionData,
	INodeProperties,
	IWebhookDescription,
} from 'n8n-workflow';
import { SEND_AND_WAIT_OPERATION } from 'n8n-workflow';

import { asObject, failure } from './decision';

export const REVIEW_AND_WAIT = SEND_AND_WAIT_OPERATION;
/** Each pending action adds one reference to the signed resume URL. */
export const MAX_WAITING_ITEMS = 25;
export const POLL_INTERVAL_MS = 3000;
/** How long to keep checking before the execution is parked, when OSuite can call back. */
export const POLL_BEFORE_PARKING_MS = 30_000;
const FLOW_KEY = 'osuiteReviews';

// n8n builds the "Human review" variant of this node from an operation called
// sendAndWait plus these two resume webhooks.
export const resumeWebhooks: IWebhookDescription[] = (['GET', 'POST'] as const).map(
	(httpMethod) => ({
		name: 'default',
		httpMethod,
		responseMode: 'onReceived',
		responseData: '',
		path: '={{ $nodeId }}',
		restartWebhook: true,
		isFullPath: true,
	}),
);

export const reviewAndWaitProperties: INodeProperties[] = [
	{
		// n8n turns this into a hidden "approval" value in the Human review variant,
		// where the tool name and its input come from the agent's own call.
		displayName: 'Response Type',
		name: 'responseType',
		type: 'hidden',
		default: 'step',
	},
	{
		displayName: 'What Will Run',
		name: 'message',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'Send the supplier payment',
		description: 'The next step, as the reviewer should read it',
		displayOptions: { show: { operation: [REVIEW_AND_WAIT] } },
	},
	{
		displayName: 'Input to Review',
		name: 'stepInput',
		type: 'json',
		default: '={{ $json }}',
		description:
			'The values the next step will use. A changed value is a new request. Remove anything a reviewer should not see.',
		displayOptions: { show: { operation: [REVIEW_AND_WAIT], responseType: ['step'] } },
	},
	{
		displayName: 'Options',
		name: 'waitOptions',
		type: 'collection',
		default: {},
		placeholder: 'Add option',
		displayOptions: { show: { operation: [REVIEW_AND_WAIT] } },
		options: [
			{
				displayName: 'Agent ID',
				name: 'agentId',
				type: 'string',
				default: 'n8n-governed-workflow',
				description: 'Stable OSuite agent ID for this workflow',
			},
			{
				displayName: 'Agent Name',
				name: 'agentName',
				type: 'string',
				default: 'n8n governed workflow',
				description: 'Human-readable agent name in OSuite',
			},
			{
				displayName: 'Goal',
				name: 'goal',
				type: 'string',
				default: '',
				description: 'Why this work is being done. The workflow name is used when empty.',
			},
			{
				displayName: 'Policy Profile ID',
				name: 'policyProfileId',
				type: 'string',
				default: '',
				description: 'Optional OSuite policy profile override',
			},
			{
				displayName: 'Risk Level',
				name: 'riskLevel',
				type: 'number',
				default: 25,
				typeOptions: { minValue: 0, maxValue: 100 },
				description: 'Your own estimate from 0 to 100. OSuite recalculates its own score.',
			},
			{
				displayName: 'Systems Touched',
				name: 'systemsTouched',
				type: 'string',
				default: '',
				placeholder: 'CRM, Slack, database',
				description: 'Comma-separated systems affected by the action',
			},
			{
				displayName: 'Wait in This Run (Minutes)',
				name: 'waitMinutes',
				type: 'number',
				default: 15,
				typeOptions: { minValue: 0, maxValue: 1440 },
				description:
					'How long to keep checking when OSuite cannot call this n8n back. When it can, the execution waits without using a worker and this value is not used.',
			},
		],
	},
];

const SECRET_KEY =
	/pass(word|phrase|wd)?$|secret|token|api[-_ ]?key|authorization|credential|cookie|private[-_ ]?key|^(pin|cvv|cvc)$/iu;

/** Keeps the shape a reviewer needs and drops values that only a system should hold. */
export function withoutSecrets(value: unknown, depth = 0): unknown {
	if (depth > 12) return '[too deep]';
	if (Array.isArray(value)) return value.map((item) => withoutSecrets(item, depth + 1));
	if (!value || typeof value !== 'object') return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			SECRET_KEY.test(key) && item != null && item !== ''
				? '[removed]'
				: withoutSecrets(item, depth + 1),
		]),
	);
}

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
	if (value && typeof value === 'object') {
		return `{${Object.entries(value)
			.filter(([, item]) => item !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
			.join(',')}}`;
	}
	return JSON.stringify(value) ?? 'null';
}

/** Binds the review to the whole input, including parts a long summary cuts off. */
export function inputDigest(tool: string, input: unknown): string {
	return createHash('sha256')
		.update(canonical([tool, input]))
		.digest('hex');
}

export type GatedCall = { tool: string; input: IDataObject };

/** The agent's own call, as n8n hands it to a Human review node. */
export function gatedCall(json: IDataObject): GatedCall | undefined {
	const tool = json.tool;
	const input = asObject(json.toolParameters);
	return typeof tool === 'string' && tool.trim() ? { tool, input: input ?? {} } : undefined;
}

export function isHumanReview(nodeType: string): boolean {
	return nodeType.endsWith('HitlTool');
}

const undecided = new Set(['pending_approval', 'awaiting_more_approvals', 'unknown_status']);

export function isUndecided(result: IDataObject): boolean {
	return undecided.has(String(result.stop_reason ?? ''));
}

/** A lost answer is not a decision. Refused access or a missing action will not change by waiting. */
export function isTransient(error: unknown): boolean {
	return failure(error).stop_reason === 'osuite_error';
}

/** What the agent reads when a tool does not run. */
export function agentMessage(result: IDataObject): string {
	const link = typeof result.replay_url === 'string' ? ` Details: ${result.replay_url}` : '';
	return `${String(result.user_message ?? result.error ?? 'OSuite did not allow this action.')} The tool did not run. Do not retry it, change its input, or use another tool for the same purpose. Tell the user what is waiting or why it stopped.${link}`;
}

function decided(result: IDataObject, index: number, humanReview: boolean): INodeExecutionData {
	const approved = result.may_continue === true;
	return {
		json: {
			...result,
			approved,
			...(humanReview && !approved && { chatInput: agentMessage(result) }),
		},
		pairedItem: index,
	};
}

/** An agent reads every answer from one output. A workflow step gets two branches. */
export function route(results: IDataObject[], nodeType: string): INodeExecutionData[][] {
	const items = results.map((result, index) => decided(result, index, isHumanReview(nodeType)));
	if (nodeType.endsWith('Tool')) return [items];
	return [
		items.filter((item) => item.json.approved === true),
		items.filter((item) => item.json.approved !== true),
	];
}

export function page(title: string, text: string): string {
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#111"><h1 style="font-size:1.25rem">${title}</h1><p>${text}</p></body></html>`;
}

type Remembered = { tool: string; digest: string; actionId: string };

export function remember(context: IDataObject, entry: Remembered): void {
	const list = Array.isArray(context[FLOW_KEY]) ? (context[FLOW_KEY] as IDataObject[]) : [];
	context[FLOW_KEY] = [...list, entry];
}

export type AgentResult = { actionId: string; tool: string; failed: boolean; text: string };

/** Pairs each step the agent reports with the review that let it run, oldest first. */
export function agentResults(context: IDataObject, steps: unknown): AgentResult[] {
	const waiting = (Array.isArray(context[FLOW_KEY]) ? context[FLOW_KEY] : []) as Remembered[];
	const open = [...waiting];
	const results: AgentResult[] = [];
	for (const step of Array.isArray(steps) ? steps : []) {
		const action = asObject(asObject(step)?.action);
		const tool = action?.tool;
		if (typeof tool !== 'string' || action?.hitlDenied === true) continue;
		const input = { ...(asObject(action?.toolInput) ?? {}) };
		const own = asObject(input.toolParameters);
		const candidates = own ? [own] : [input];
		if (input.tool === tool) {
			const rest = { ...input };
			delete rest.tool;
			candidates.push(rest);
		}
		const digests = candidates.map((candidate) => inputDigest(tool, candidate));
		const index = open.findIndex((entry) => entry.tool === tool && digests.includes(entry.digest));
		if (index < 0) continue;
		const [entry] = open.splice(index, 1);
		const observation = asObject(step)?.observation;
		results.push({
			actionId: entry.actionId,
			tool,
			failed: action?.errored === true,
			text: typeof observation === 'string' ? observation : (JSON.stringify(observation) ?? ''),
		});
	}
	return results;
}
