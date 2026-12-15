import type { IDataObject } from 'n8n-workflow';

const details = {
	pending_approval: 'Approval is pending. Check the action in OSuite Studio before continuing.',
	awaiting_more_approvals:
		'More votes are required. Wait for the remaining reviewers in OSuite Studio.',
	denied: 'The action was denied. Review the decision in OSuite Studio.',
	expired: 'The action or approval expired. Submit the work for review again.',
	cancelled: 'The action was cancelled. Review the action in OSuite Studio.',
	already_completed: 'This action is already complete. Do not repeat it.',
	failed: 'The action failed. Inspect the result in OSuite Studio.',
	blocked: 'Policy blocked this action. Check the policy in OSuite Studio.',
	simulated: 'Simulation does not authorize execution. Request a live review in OSuite Studio.',
	identity_revoked: 'The agent identity was revoked. Contact the workspace administrator.',
	auth_failed: 'Workspace authentication failed. Check the OSuite credentials.',
	forbidden: 'Access was refused. Check the workspace and permissions.',
	not_found: 'No matching action was found. Check the workspace and action ID.',
	unknown_status:
		'The action or approval could not be verified. Check the record in OSuite Studio.',
	osuite_error:
		'The OSuite request could not be verified. Check connectivity and the OSuite record.',
};
type StopReason = keyof typeof details;

export function asObject(value: unknown): IDataObject | undefined {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as IDataObject)
		: undefined;
}

function productCode(data: IDataObject): string | undefined {
	const code =
		data.code ?? data.reason_code ?? asObject(data.error)?.code ?? asObject(data.decision)?.code;
	return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/.test(code) ? code : undefined;
}

function flags(reason?: StopReason, code?: string): IDataObject {
	const pending =
		reason === 'pending_approval' || reason === 'awaiting_more_approvals' || reason === 'simulated';
	return {
		ok: reason !== 'unknown_status',
		may_continue: !reason,
		approved: !reason,
		approval_required: pending,
		denied: reason === 'denied',
		blocked: !!reason && !pending,
		user_message: reason ? details[reason] : 'OSuite verified the action. You may proceed.',
		...(reason && { stop_reason: reason, stop_detail: details[reason] }),
		...(code && { code }),
	};
}

export class OSuiteError extends Error {
	constructor(
		readonly reason: StopReason,
		readonly code?: string,
		readonly status?: number,
	) {
		super(
			`OSuite ${reason}${status ? ' (HTTP ' + status + ')' : ''}${code ? ' ' + code : ''}. ${details[reason]}`,
		);
	}
}

export function failure(error: unknown): IDataObject {
	const issue = error instanceof OSuiteError ? error : new OSuiteError('osuite_error');
	return {
		...flags(issue.reason, issue.code),
		ok: false,
		error: issue.message,
		...(issue.status && { http_status: issue.status }),
	};
}

export function validateResponse(status: number, data?: IDataObject): IDataObject {
	const code = productCode(data ?? {});
	if (code === 'AGENT_IDENTITY_REVOKED') throw new OSuiteError('identity_revoked', code, status);
	if (status === 401 || code === 'WORKSPACE_AUTH_REQUIRED')
		throw new OSuiteError('auth_failed', code, status);
	if (status === 403) {
		const blocked =
			asObject(data?.decision)?.decision === 'block' ||
			data?.decision === 'block' ||
			asObject(data?.action)?.status === 'blocked';
		throw new OSuiteError(blocked ? 'blocked' : 'forbidden', code, status);
	}
	if (status === 404) throw new OSuiteError('not_found', code, status);
	if (
		!Number.isInteger(status) ||
		status < 200 ||
		status >= 300 ||
		!data ||
		data.ok === false ||
		data.error ||
		data.authorized === false
	) {
		throw new OSuiteError('osuite_error', code, status);
	}
	return data;
}

export function matchingAction(data: IDataObject, id: string, review = false): IDataObject {
	const action = asObject(data.action);
	const approval = asObject(data.approval);
	const code = productCode(data);
	if (!action || typeof action.action_id !== 'string' || !action.action_id.trim()) {
		throw new OSuiteError('osuite_error', code);
	}
	// Review can return an existing request for a matching fingerprint. GET must match exactly.
	if (
		(action.action_id !== id && !(review && approval?.reused === true)) ||
		[data.action_id, approval?.action_id].some(
			(value) => value != null && value !== action.action_id,
		)
	) {
		throw new OSuiteError('not_found', code);
	}
	for (const field of ['org_id', 'workspace_id']) {
		const ids = [
			data[field],
			action[field],
			approval?.[field],
			asObject(action.action_envelope)?.[field],
		];
		if (new Set(ids.filter((value) => value != null)).size > 1)
			throw new OSuiteError('forbidden', code);
	}
	return action;
}

function stopReason(
	data: IDataObject,
	action: IDataObject,
	review: boolean,
): StopReason | undefined {
	const approval = asObject(data.approval);
	const state = approval?.state;
	const decision = asObject(data.decision);
	const snapshot = asObject(action.policy_snapshot);
	const decisionSnapshot = asObject(decision?.policy_snapshot);
	const policies = [
		decision?.decision,
		snapshot?.effective_decision,
		decisionSnapshot?.effective_decision,
	];
	const policy = decision?.decision ?? (review ? undefined : snapshot?.effective_decision);
	if (
		state === 'denied' ||
		action.approval_decision === 'deny' ||
		action.status === 'denied' ||
		policies.includes('deny')
	)
		return 'denied';
	if (state === 'expired' || action.status === 'expired') return 'expired';
	if (action.status === 'cancelled' || action.status === 'canceled') return 'cancelled';
	if (action.status === 'completed') return 'already_completed';
	if (action.status === 'failed') return 'failed';
	if (
		action.status === 'blocked' ||
		data.decision === 'block' ||
		policies.includes('block') ||
		data.blocked === true
	)
		return 'blocked';
	for (const expires of [approval?.expires_at, action.approval_expires_at, action.expires_at]) {
		if (expires == null) continue;
		if (
			typeof expires !== 'string' ||
			!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(expires) ||
			!Number.isFinite(Date.parse(expires))
		)
			return 'unknown_status';
		if (Date.parse(expires) <= Date.now()) return 'expired';
	}
	if (
		policies.includes('simulate_first') ||
		policies.includes('simulate') ||
		action.status === 'simulated' ||
		state === 'simulate' ||
		action.approval_decision === 'simulate' ||
		[data, action, approval, decision, snapshot].some(
			(value) => value?.simulate || value?.simulated || value?.mode === 'simulate',
		)
	)
		return 'simulated';
	const required = approval?.required_approvals;
	const granted = approval?.approvals_granted;
	const countsValid =
		typeof required === 'number' &&
		Number.isSafeInteger(required) &&
		required > 0 &&
		typeof granted === 'number' &&
		Number.isSafeInteger(granted) &&
		granted >= 0;
	// A compact or contradictory response must not lower a policy's quorum.
	const counts = [
		snapshot?.required_approval_count,
		decisionSnapshot?.required_approval_count,
		decision?.required_approval_count,
	];
	let minimum = policies.includes('require_dual_approval')
		? 2
		: policies.includes('require_approval')
			? 1
			: 0;
	for (const count of counts) {
		if (count === undefined) continue;
		if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1)
			return 'unknown_status';
		minimum = Math.max(minimum, count);
	}
	const needsReview = minimum > 0;
	if (
		state === 'pending' ||
		['pending_approval', 'pending'].includes(String(action.status)) ||
		data.approval_required === true ||
		action.approval_required === true ||
		(needsReview && !approval)
	) {
		return countsValid && granted > 0 && granted < Math.max(minimum, required)
			? 'awaiting_more_approvals'
			: 'pending_approval';
	}
	if (
		action.status !== 'running' ||
		(data.approval != null && !approval) ||
		(data.decision != null && !decision) ||
		(review && !policy) ||
		(action.approval_decision != null && action.approval_decision !== 'allow') ||
		(action.policy_snapshot != null && !snapshot)
	)
		return 'unknown_status';
	if (
		policies.some(
			(value) =>
				value != null &&
				value !== 'allow' &&
				value !== 'require_approval' &&
				value !== 'require_dual_approval',
		)
	)
		return 'unknown_status';
	if (approval) {
		if (state !== 'approved' || !countsValid) return 'unknown_status';
		if (granted < Math.max(required, minimum)) return 'awaiting_more_approvals';
		return undefined;
	}
	return policy === 'allow' && action.approval_decision == null ? undefined : 'unknown_status';
}

export function evaluateAction(
	baseUrl: string,
	data: IDataObject,
	id: string,
	review = false,
): IDataObject {
	const action = matchingAction(data, id, review);
	const reason = stopReason(data, action, review);
	const policy =
		asObject(data.decision)?.decision ?? asObject(action.policy_snapshot)?.effective_decision;
	const actionId = String(action.action_id);
	return {
		...flags(reason, productCode(data)),
		action_id: actionId,
		status: action.status ?? 'unknown',
		decision: reason
			? policy === 'allow' || typeof policy !== 'string'
				? 'stop'
				: policy
			: 'allow',
		replay_url: `${baseUrl}/replay/${encodeURIComponent(actionId)}`,
	};
}
