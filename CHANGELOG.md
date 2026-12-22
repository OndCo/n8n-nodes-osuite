# Changelog

## 0.1.6

- Record Final Outcome now closes the runtime session that Review Planned Work created. Earlier versions left it active in OSuite. A session ID set in the workflow stays open.
- Record returns `session_closed`, and `session_error` when closing fails. The recorded outcome is kept.

## 0.1.5

- Security fix: stop on errors or invalid approvals instead of continuing.
- Review and Check now return matching `approved` and `may_continue` flags, including for direct policy allows. Record confirms successful updates only.
- Report the installed package version in requests and runtime sessions.

## 0.1.3

- Stabilized OSuite API calls for customer n8n environments by using a direct fetch transport.
- Added a 60-second request timeout so Review Planned Work can wait for full OSuite decision scoring.
- Added regression coverage for OSuite action request timeout behavior.

## 0.1.0

- Initial OSuite community node for n8n.
- Added OSuite API credentials.
- Added Review Planned Work, Check If Approved, Record Final Outcome, and Summarize Runtime Exposure operations.
- Added build, lint, and Node.js test coverage for OSuite payload construction.
