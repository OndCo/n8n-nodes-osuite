import assert from 'node:assert/strict';
import test from 'node:test';
import { Osuite } from '../dist/nodes/OSuite/Osuite.node.js';
import * as wait from '../dist/nodes/OSuite/shared/wait.js';

const HITL = 'n8n-nodes-osuite.osuiteHitlTool';
const MAIN = 'n8n-nodes-osuite.osuite';
const id = 'act_00000000-0000-4000-8000-000000000001';

const allow = (action) => ({
	action: { action_id: action, status: 'running' },
	decision: { decision: 'allow' },
});
const pending = (action, extra = {}) => ({
	action: { action_id: action, status: 'pending_approval' },
	decision: { decision: 'require_approval' },
	approval: { action_id: action, state: 'pending', required_approvals: 1, approvals_granted: 0 },
	...extra,
});
const approved = (action) => ({
	action: { action_id: action, status: 'running', approval_decision: 'allow' },
	approval: { action_id: action, state: 'approved', required_approvals: 1, approvals_granted: 1 },
});
const denied = (action) => ({
	action: { action_id: action, status: 'denied', approval_decision: 'deny' },
});
const blocked = (action) => ({
	action: { action_id: action, status: 'blocked' },
	decision: { decision: 'block' },
});

function harness(
	t,
	{ type = HITL, items, params = {}, post, get = [], keepGoing = false, resumeUrl = true } = {},
) {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-22T12:00:00Z') });
	const requests = [];
	const flow = {};
	const parked = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		const body = options.body && JSON.parse(options.body);
		requests.push({ path: new URL(url).pathname, method: options.method, body });
		if (new URL(url).pathname === '/api/runtime-sessions')
			return new Response('{"ok":true}', { status: 201 });
		const reply =
			options.method === 'POST'
				? post(body, requests.filter((r) => r.path === '/api/actions').length - 1)
				: (get.length > 1 ? get.shift() : get[0])(
						decodeURIComponent(new URL(url).pathname.split('/').at(-1)),
					);
		if (reply === 'offline') throw new Error('network unavailable');
		return new Response(JSON.stringify(reply), { status: 200 });
	});
	const values = {
		operation: 'sendAndWait',
		message: 'The agent wants to run this tool: x',
		stepInput: { amount: 5 },
		...params,
	};
	const context = {
		getInputData: () =>
			items ?? [{ json: { tool: 'send_payment', toolParameters: { amount: 5000, to: 'Maple' } } }],
		getCredentials: async () => ({ apiKey: 'fixture' }),
		getNode: () => ({ id: 'node-1', name: 'OSuite', type, parameters: {} }),
		getWorkflow: () => ({ id: 'wf-1', name: 'Pay suppliers' }),
		getNodeParameter: (key, _index, fallback, options) =>
			key === 'message' && options?.rawExpressions
				? (params.rawMessage ?? values.message)
				: (values[key] ?? fallback),
		getContext: () => flow,
		getExecutionCancelSignal: () => undefined,
		getSignedResumeUrl: (query) => {
			if (!resumeUrl) throw new Error('unavailable');
			return `https://n8n.example/webhook-waiting/7/node-1?action=${query.action}&signature=s`;
		},
		putExecutionToWait: async (date) => parked.push(date),
		continueOnFail: () => keepGoing,
	};
	const run = async () => {
		const result = new Osuite().execute.call(context);
		let settled = false;
		result.then(
			() => (settled = true),
			() => (settled = true),
		);
		for (let i = 0; i < 4000 && !settled; i++) {
			await new Promise((resolve) => setImmediate(resolve));
			t.mock.timers.tick(1000);
		}
		return result;
	};
	return {
		run,
		requests,
		flow,
		parked,
		reviews: () => requests.filter((r) => r.path === '/api/actions'),
	};
}

test('n8n finds what it needs to offer this node as a Human review step', () => {
	const { description } = new Osuite();
	const operation = description.properties.find((p) => p.name === 'operation');
	assert.ok(operation.options.some((option) => option.value === 'sendAndWait'));
	assert.deepEqual(
		description.webhooks.map((w) => [w.httpMethod, w.restartWebhook, w.isFullPath]),
		[
			['GET', true, true],
			['POST', true, true],
		],
	);
});

test('an allowed tool runs at once with nothing to approve', async (t) => {
	const h = harness(t, { post: (body) => allow(body.action_id) });
	const [[item]] = await h.run();
	assert.equal(item.json.approved, true);
	assert.equal(h.reviews().length, 1);
	assert.equal(h.parked.length, 0);
});

test('the review is built from the agent call, not from node settings', async (t) => {
	const h = harness(t, { post: (body) => allow(body.action_id) });
	await h.run();
	const [{ body }] = h.reviews();
	const summary = JSON.parse(body.input_summary);
	assert.equal(summary.proposed_action, 'Run send_payment');
	assert.deepEqual(summary.tool_call, {
		name: 'send_payment',
		input: { amount: 5000, to: 'Maple' },
	});
	assert.deepEqual(body.systems_touched, ['send_payment']);
	assert.equal(body.declared_goal, 'Pay suppliers');
	assert.match(body.tool_input_digest, /^[a-f0-9]{64}$/);
});

test('secrets are removed and still change the bound digest', async (t) => {
	const sent = [];
	for (const token of ['one', 'two']) {
		await t.test(token, async (t2) => {
			const h = harness(t2, {
				items: [
					{
						json: {
							tool: 'call_api',
							toolParameters: { url: 'https://a.test', headers: { authorization: token } },
						},
					},
				],
				params: {
					message: `raw ${token}`,
					rawMessage: '=Input: {{ $tool.parameters.toJsonString() }}',
				},
				post: (body) => allow(body.action_id),
			});
			await h.run();
			sent.push(h.reviews()[0].body);
			assert.doesNotMatch(JSON.stringify(sent.at(-1)), new RegExp(`"${token}"|raw ${token}`));
		});
	}
	assert.notEqual(sent[0].tool_input_digest, sent[1].tool_input_digest);
});

test('a long input is bound in full even when the summary is cut', () => {
	const long = 'x'.repeat(9000);
	assert.notEqual(
		wait.inputDigest('t', { a: `${long}1` }),
		wait.inputDigest('t', { a: `${long}2` }),
	);
	assert.equal(wait.inputDigest('t', { a: 1, b: 2 }), wait.inputDigest('t', { b: 2, a: 1 }));
});

test('a blocked tool gives the agent the reason and a stop instruction', async (t) => {
	const h = harness(t, { post: (body) => blocked(body.action_id) });
	const [[item]] = await h.run();
	assert.equal(item.json.approved, false);
	assert.match(item.json.chatInput, /Policy blocked.*did not run.*Do not retry/s);
	assert.equal(h.requests.filter((r) => r.method === 'GET').length, 0);
});

test('a waiting tool runs after a reviewer approves it', async (t) => {
	const h = harness(t, {
		post: (body) => pending(body.action_id),
		get: [pending, pending, approved],
	});
	const [[item]] = await h.run();
	assert.equal(item.json.approved, true);
	assert.equal(h.reviews().length, 1);
});

test('a waiting tool stops after a reviewer denies it', async (t) => {
	const h = harness(t, { post: (body) => pending(body.action_id), get: [pending, denied] });
	const [[item]] = await h.run();
	assert.equal(item.json.approved, false);
	assert.match(item.json.chatInput, /denied/);
});

test('a lost connection while waiting is not a decision', async (t) => {
	const h = harness(t, {
		post: (body) => pending(body.action_id),
		get: [() => 'offline', () => 'offline', approved],
	});
	const [[item]] = await h.run();
	assert.equal(item.json.approved, true);
});

test('the tool does not run when the waiting time is over', async (t) => {
	const h = harness(t, {
		params: { waitOptions: { waitMinutes: 1 } },
		post: (body) => pending(body.action_id),
		get: [pending],
	});
	const [[item]] = await h.run();
	assert.equal(item.json.approved, false);
	assert.match(item.json.chatInput, /pending/);
});

test('the tool does not run when OSuite cannot be reached', async (t) => {
	const h = harness(t, { post: () => 'offline' });
	const [[item]] = await h.run();
	assert.equal(item.json.approved, false);
	assert.match(item.json.chatInput, /did not run/);
});

test('the execution is parked when OSuite can call back', async (t) => {
	const h = harness(t, {
		post: (body) => pending(body.action_id, { decision_callback: { accepted: true } }),
		get: [pending],
	});
	await h.run();
	assert.equal(h.parked.length, 1);
	assert.ok(h.parked[0].getTime() > Date.parse('2999-01-01'));
	assert.match(
		h.reviews()[0].body.decision_callback_url,
		/^https:\/\/n8n\.example\/webhook-waiting\/7\/node-1\?action=act_/,
	);
});

test('a returned older request is never parked on the new link', async (t) => {
	const h = harness(t, {
		params: { waitOptions: { waitMinutes: 1 } },
		post: () =>
			pending(id, {
				decision_callback: { accepted: true },
				approval: {
					action_id: id,
					state: 'pending',
					reused: true,
					required_approvals: 1,
					approvals_granted: 0,
				},
			}),
		get: [pending],
	});
	const [[item]] = await h.run();
	assert.equal(h.parked.length, 0);
	assert.equal(item.json.approved, false);
});

test('a workflow step sends each item to its own branch and names no decision for errors', async (t) => {
	const h = harness(t, {
		type: MAIN,
		keepGoing: true,
		items: [{ json: { amount: 1 } }, { json: { amount: 2 } }, { json: { amount: 3 } }],
		post: (body, index) => [allow(body.action_id), blocked(body.action_id), 'offline'][index],
	});
	const [yes, no] = await h.run();
	assert.deepEqual(
		yes.map((i) => i.pairedItem),
		[0],
	);
	assert.deepEqual(
		no.map((i) => i.pairedItem),
		[1, 2],
	);
	assert.equal(no[0].json.chatInput, undefined);
});

test('several waiting items are checked in this run, not parked', async (t) => {
	const h = harness(t, {
		type: MAIN,
		items: [{ json: {} }, { json: {} }],
		post: (body) => pending(body.action_id, { decision_callback: { accepted: true } }),
		get: [approved],
	});
	const [yes] = await h.run();
	assert.equal(h.parked.length, 0);
	assert.equal(yes.length, 2);
});

test('a workflow step stops the run when OSuite cannot be reached', async (t) => {
	const h = harness(t, { type: MAIN, post: () => 'offline' });
	await assert.rejects(h.run(), /could not be verified/);
});

test('the node still works where n8n offers no resume URL', async (t) => {
	const h = harness(t, {
		resumeUrl: false,
		post: (body) => pending(body.action_id),
		get: [approved],
	});
	const [[item]] = await h.run();
	assert.equal(item.json.approved, true);
	assert.equal(h.reviews()[0].body.decision_callback_url, undefined);
});

async function resume(t, reply, { query = { action: id }, type = HITL } = {}) {
	let calls = 0;
	t.mock.method(globalThis, 'fetch', async () => {
		calls++;
		if (reply === 'offline') throw new Error('network unavailable');
		return new Response(JSON.stringify(reply), { status: 200 });
	});
	const sent = {};
	const response = {
		status: (code) => ((sent.status = code), response),
		set: () => response,
		type: () => response,
		send: (text) => ((sent.text = text), response),
	};
	const result = await new Osuite().webhook.call({
		getResponseObject: () => response,
		getNode: () => ({ id: 'node-1', name: 'OSuite', type }),
		getQueryData: () => query,
		getCredentials: async () => ({ apiKey: 'fixture' }),
	});
	return { ...result, ...sent, calls };
}

test('opening the resume link asks OSuite and cannot approve by itself', async (t) => {
	const still = await resume(t, pending(id), { query: { action: id, approved: 'true' } });
	assert.equal(still.workflowData, undefined);
	// 503 makes OSuite call again instead of treating this call as delivered.
	assert.deepEqual([still.status, still.noWebhookResponse], [503, true]);
	assert.match(still.text, /no final decision/);
	assert.equal(still.calls, 1);
});

test('the resume link continues after the decision either way', async (t) => {
	const yes = await resume(t, approved(id));
	assert.equal(yes.workflowData[0][0].json.approved, true);
	const no = await resume(t, denied(id));
	assert.equal(no.workflowData[0][0].json.approved, false);
	const branch = await resume(t, denied(id), { type: MAIN });
	assert.deepEqual([branch.workflowData[0].length, branch.workflowData[1].length], [0, 1]);
});

test('the resume link leaves the run waiting when OSuite is offline or the id is wrong', async (t) => {
	const offline = await resume(t, 'offline');
	assert.deepEqual([offline.workflowData, offline.status], [undefined, 503]);
	const bad = await resume(t, approved(id), { query: { action: '../../x' } });
	assert.equal(bad.workflowData, undefined);
	assert.equal(bad.calls, 0);
});

test('agent results are matched to their reviews without any mapping', () => {
	const flow = {};
	const input = { amount: 5 };
	wait.remember(flow, { tool: 'pay', digest: wait.inputDigest('pay', input), actionId: 'act_1' });
	wait.remember(flow, { tool: 'pay', digest: wait.inputDigest('pay', input), actionId: 'act_2' });
	wait.remember(flow, {
		tool: 'mail',
		digest: wait.inputDigest('mail', { to: 'a' }),
		actionId: 'act_3',
	});
	const step = (tool, toolInput, extra = {}) => ({
		action: { tool, toolInput, ...extra },
		observation: 'done',
	});
	const results = wait.agentResults(flow, [
		step('pay', { ...input, tool: 'pay' }),
		step('pay', input, { errored: true }),
		step('mail', { to: 'b' }),
		step('mail', { to: 'a' }, { hitlDenied: true }),
	]);
	assert.deepEqual(
		results.map((r) => [r.actionId, r.failed]),
		[
			['act_1', false],
			['act_2', true],
		],
	);
});
