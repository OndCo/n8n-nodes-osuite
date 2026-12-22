import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import pkg from '../package.json' with { type: 'json' };
import { Osuite } from '../dist/nodes/OSuite/Osuite.node.js';

const { NodeOperationError } = createRequire(import.meta.url)('n8n-workflow');
const action = { action_id: 'a', status: 'running', org_id: 'workspace' };
const direct = { action, decision: { decision: 'allow' } };
const dual = { decision: 'require_dual_approval' };
const approved = { state: 'approved', approvals_granted: 2, required_approvals: 2 };
const review = 'reviewPlannedWork';
const check = 'checkIfApproved';
const record = 'recordFinalOutcome';
const exposure = 'summarizeRuntimeExposure';

async function execute(t, operation, replies, keepGoing = true, count = 1) {
	const requests = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		requests.push({ url, ...options });
		const [status, body] = replies.shift();
		if (status === 0) throw new Error('network unavailable');
		return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
	});
	const context = {
		getInputData: () => Array.from({ length: count }, () => ({ json: {} })),
		getCredentials: () => ({ apiKey: 'fixture' }),
		getNode: () => ({ name: 'OSuite', type: 'osuite', parameters: {} }),
		getNodeParameter: (key, _index, fallback) =>
			({ operation, actionId: 'a', goal: 'test', proposedAction: 'draft', outcome: 'completed' })[
				key
			] ?? fallback,
		continueOnFail: () => keepGoing,
	};
	const [items] = await new Osuite().execute.call(context);
	assert.equal(items.length, count);
	return { requests, items, result: items[0].json };
}

function assertGate(result, reason, pending = false) {
	assert.equal(result.approved, !reason);
	assert.equal(result.may_continue, !reason);
	assert.equal(result.approval_required, pending);
	assert.equal(result.denied, reason === 'denied');
	if (reason) {
		assert.equal(result.stop_reason, reason);
		assert.ok(result.stop_detail);
		assert.doesNotMatch(result.user_message, /allowed|may proceed/i);
		assert.notEqual(result.decision, 'allow');
	} else {
		assert.match(result.user_message, /may proceed/i);
	}
}

const cases = [
	['direct allow', direct],
	[
		'single approved',
		{
			action,
			decision: { decision: 'require_approval' },
			approval: {
				state: 'approved',
				required_approvals: 1,
				approvals_granted: 1,
				expires_at: '2099-04-01T00:00:00Z',
			},
		},
	],
	[
		'simulated approval mode',
		{ action, decision: dual, approval: { ...approved, mode: 'simulate' } },
		'simulated',
		true,
	],
	[
		'simulated action',
		{ action: { ...action, approval_decision: 'simulate' }, decision: dual, approval: approved },
		'simulated',
		true,
	],
	[
		'stale snapshot cannot override quorum',
		{
			action: { ...action, policy_snapshot: { required_approval_count: 2 } },
			decision: { decision: 'allow' },
		},
		'pending_approval',
		true,
	],
	[
		'contradictory votes',
		{
			action,
			decision: dual,
			approval: { ...approved, required_approvals: 1, approvals_granted: 1 },
		},
		'awaiting_more_approvals',
		true,
	],
	[
		'malformed count',
		{ action, decision: dual, approval: { ...approved, approvals_granted: '2' } },
		'unknown_status',
	],
	[
		'unknown approval decision',
		{ action: { ...action, approval_decision: 'other' }, decision: dual, approval: approved },
		'unknown_status',
	],
	[
		'terminal with votes',
		{ action: { ...action, status: 'completed' }, decision: dual, approval: approved },
		'already_completed',
	],
	[
		'expiry without timezone',
		{ action, decision: dual, approval: { ...approved, expires_at: '2099-04-01T00:00:00' } },
		'unknown_status',
	],
	[
		'single pending',
		{
			action: { ...action, status: 'pending_approval' },
			decision: { decision: 'require_approval' },
			approval: { state: 'pending' },
		},
		'pending_approval',
		true,
	],
	[
		'first vote',
		{
			action: { ...action, status: 'pending_approval' },
			decision: dual,
			approval: { ...approved, state: 'pending', approvals_granted: 1 },
		},
		'awaiting_more_approvals',
		true,
	],
	[
		'not enough votes despite approved',
		{ action, decision: dual, approval: { ...approved, approvals_granted: 1 } },
		'awaiting_more_approvals',
		true,
	],
	['second vote', { action, decision: dual, approval: approved }],
	['missing counts', { action, decision: dual, approval: { state: 'approved' } }, 'unknown_status'],
	[
		'denied',
		{ action: { ...action, status: 'failed' }, decision: dual, approval: { state: 'denied' } },
		'denied',
	],
	[
		'expired approval',
		{ action, decision: dual, approval: { ...approved, expires_at: '2000-01-01T00:00:00Z' } },
		'expired',
	],
	[
		'bad expiry',
		{ action, decision: dual, approval: { ...approved, expires_at: 'bad' } },
		'unknown_status',
	],
	[
		'simulate first',
		{ action: { ...action, status: 'pending' }, decision: { decision: 'simulate_first' } },
		'simulated',
		true,
	],
	[
		'simulation with votes',
		{ action, decision: dual, approval: { ...approved, simulate: true } },
		'simulated',
		true,
	],
	['invalid state', { ...direct, approval: { state: 'unrecognized' } }, 'unknown_status'],
	['no decision', { action }, 'unknown_status'],
	['unknown decision', { action, decision: { decision: 'new' } }, 'unknown_status'],
	['blocked policy', { action, decision: { decision: 'block' } }, 'blocked'],
	...[
		'expired',
		'cancelled',
		'completed',
		'blocked',
		'failed',
		'denied',
		'unexpected',
		undefined,
	].map((status) => [
		'status ' + status,
		{ ...direct, action: { ...action, status } },
		status === 'completed'
			? 'already_completed'
			: status === 'unexpected' || !status
				? 'unknown_status'
				: status,
	]),
];

for (const operation of [review, check]) {
	for (const [name, data, reason, pending] of cases) {
		test(operation + ' / ' + name, async (t) => {
			const { decision, ...reply } = data;
			if (operation === review) reply.decision = decision;
			else
				reply.action = {
					...data.action,
					policy_snapshot: {
						...data.action.policy_snapshot,
						effective_decision: decision?.decision,
					},
				};
			const { result } = await execute(
				t,
				operation,
				operation === review
					? [
							[201, {}],
							[201, reply],
						]
					: [[200, reply]],
			);
			assertGate(result, reason, pending);
		});
	}
}

const revoked = { decision: 'block', authorized: false, code: 'AGENT_IDENTITY_REVOKED' };
for (const [name, status, body, reason, op = check] of [
	[
		'policy 403',
		403,
		{ action: { ...action, status: 'blocked' }, decision: { decision: 'block' } },
		'blocked',
		review,
	],
	['PATCH missing action', 200, {}, 'osuite_error', record],
	['PATCH 403', 403, direct, 'forbidden', record],
	['P1', 401, revoked, 'identity_revoked', review],
	['workspace', 401, { code: 'WORKSPACE_AUTH_REQUIRED' }, 'auth_failed'],
	['forbidden', 403, direct, 'forbidden'],
	['missing', 404, {}, 'not_found'],
	['server', 500, 'unavailable', 'osuite_error'],
	['redirect', 302, direct, 'osuite_error'],
	['network', 0, null, 'osuite_error'],
	['JSON', 200, '{', 'osuite_error'],
	['missing action', 200, {}, 'osuite_error'],
	['missing review action', 201, { decision: { decision: 'allow' } }, 'osuite_error', review],
	['different action', 200, { ...direct, action: { ...action, action_id: 'other' } }, 'not_found'],
	['different workspace', 200, { ...direct, org_id: 'other' }, 'forbidden'],
	['exposure', 403, {}, 'forbidden', exposure],
	['PATCH', 500, {}, 'osuite_error', record],
]) {
	for (const keep of [true, false]) {
		test(name + ' / continueOnFail=' + keep, async (t) => {
			const replies =
				op === review
					? [
							[201, {}],
							[status, body],
						]
					: [[status, body]];
			const run = execute(t, op, replies, keep);
			if (!keep) {
				await assert.rejects(
					run,
					(error) =>
						error instanceof NodeOperationError && error.message.includes(body?.code ?? reason),
				);
				return;
			}
			const { result, requests } = await run;
			assert.equal(result.ok, false);
			assertGate(result, reason);
			if (body?.code) assert.equal(result.code, body.code);
			if (op === record) assert.equal(result.outcome_recorded, false);
			assert.equal(requests.at(-1).redirect, 'manual');
		});
	}
}

test('session failure stops before POST actions, then processes the next item', async (t) => {
	const { items, requests } = await execute(
		t,
		review,
		[
			[401, {}],
			[201, {}],
			[201, direct],
		],
		true,
		2,
	);
	assert.equal(requests.length, 3);
	assertGate(items[0].json, 'auth_failed');
	assertGate(items[1].json);
	assert.equal(items[1].pairedItem, 1);
});
test('Review requires nested policy evidence even with a snapshot', async (t) => {
	const { result } = await execute(t, review, [
		[200, {}],
		[
			201,
			{
				action: { ...action, policy_snapshot: { effective_decision: 'allow' } },
				decision: 'allow',
			},
		],
	]);
	assertGate(result, 'unknown_status');
});
test('version comes from package metadata', async (t) => {
	const { requests } = await execute(t, review, [
		[200, {}],
		[201, direct],
	]);
	assert.equal(requests[1].headers['User-Agent'], 'n8n-nodes-osuite/' + pkg.version);
	assert.equal(JSON.parse(requests[0].body).client_version, 'community-node-' + pkg.version);
});
test('successful PATCH records the outcome', async (t) => {
	const { result } = await execute(t, record, [
		[200, { action: { ...action, status: 'completed' } }],
	]);
	assert.equal(result.outcome_recorded, true);
});

const generated = 'n8n_00000000-0000-4000-8000-000000000001';
const completed = { ...action, status: 'completed' };

for (const [name, stored] of [
	['column', { ...completed, runtime_session_id: generated }],
	['envelope', { ...completed, action_envelope: { runtime_session_id: generated } }],
]) {
	test(`recording an outcome closes the generated session (${name})`, async (t) => {
		const { requests, result } = await execute(t, record, [
			[200, { action: stored }],
			[200, { ok: true }],
		]);
		assert.equal(result.session_closed, true);
		assert.equal(requests[1].method, 'PATCH');
		assert.ok(requests[1].url.endsWith(`/api/runtime-sessions/${generated}`));
		assert.equal(JSON.parse(requests[1].body).status, 'completed');
	});
}

test('a session ID set by the workflow stays open', async (t) => {
	for (const id of ['shared-session', 'n8n_nightly', `${generated}/../x`, '']) {
		const { requests, result } = await execute(t, record, [
			[200, { action: { ...completed, runtime_session_id: id } }],
		]);
		assert.equal(requests.length, 1);
		assert.equal(result.session_closed, false);
	}
});

test('a failed session close keeps the recorded outcome', async (t) => {
	for (const reply of [
		[403, {}],
		[0, {}],
	]) {
		const { result } = await execute(
			t,
			record,
			[[200, { action: { ...completed, runtime_session_id: generated } }], reply],
			false,
		);
		assert.equal(result.ok, true);
		assert.equal(result.outcome_recorded, true);
		assert.equal(result.session_closed, false);
		assert.ok(result.session_error);
	}
});
