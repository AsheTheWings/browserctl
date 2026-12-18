# Telemetry

What diagnostics does browserctl emit, and where do they go?

The server and the admin command emit diagnostics only through
OpenTelemetry: spans for operations, log records for searchable events, and
metrics for rates and durations. Their command output and error messages are
not telemetry.

[`src/telemetry/catalog.json`](../src/telemetry/catalog.json) is the
versioned signal catalog: every span, metric, and log record name, the
attributes each signal may carry, metric units and dimension values, and the
error classes `error.type` takes. Its format is the producer signal catalog
that collectors derive their registrations from. A log record's body is its
cataloged event name. Tests check emitted signals against it.

Development password sign-in emits a `browserctl.dashboard.password_sign_in`
span. The production GitHub callback emits a `browserctl.github.sign_in` span. If GitHub
cannot revoke the token after account lookup, the server emits a
`browserctl.github.token_revoke_failed` log record.

An unexpected live window encoder exit emits a
`browserctl.dashboard.window.failed` log record with the browser session ID.
When any live window stream ends, the server emits a
`browserctl.dashboard.window.closed` log record with the browser session ID
and `browserctl.window.close_reason` (`session_closed`, `client_closed`,
`sign_out`, `expired`, `failed`, or `shutdown`).
Operator takeovers emit `browserctl.session.takeover_started` and
`browserctl.session.takeover_ended` log records with `browserctl.session.id`
and `browserctl.takeover.end_reason` (`released`, `sign_out`, or
`session_closed`).
When an MCP connection closes, the server emits a
`browserctl.mcp.connection_closed` log record with `browserctl.mcp.close_reason`
(`idle`, `client_closed`, `revoked`, or `shutdown`, plus `browserctl.session.id`
when a browser session was bound). Requests to `/mcp` with an unknown or
unowned `Mcp-Session-Id` emit `browserctl.mcp.session_rejected` with
`error.type` set to `not_found`.
Requests to `/v1/sessions` emit a `browserctl.api.request` span with
`browserctl.api.operation` (`sessions.list`, `sessions.create`, `sessions.get`,
`sessions.delete`, or `unknown`), `http.response.status_code`, and
`browserctl.session.id` when one session is targeted.
A `browserctl.screencast.capture_start` span identifies the `discover`,
`attach`, or `start` stage and records any command failure. If Chrome
rejects a start because the page is temporarily inactive, Browserctl
makes bounded additional attempts even when the URL stays the same.
A target URL change can also trigger an attempt. The URL is not recorded.
Capture-start rejections are classified as `inactive_page`,
`already_active`, `disconnected`, or `other`; the CDP error text is not
recorded.
A page selected for the screencast emits a
`browserctl.screencast.tab_selected` log record with the session ID and
the reported visibility, either `visible` or `unknown`.
A failed `browserctl.provider.attach` span records `browserctl.attach.reason`
(the provider's cataloged refusal code, `canceled`, `approval_timeout`,
`connection_failed`, or `other`) and, when the provider sent an HTTP refusal,
`http.response.status_code`. Unrecognized refusal response bodies are mapped
to `other` and are not recorded.

## Export

`OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER`, and `OTEL_LOGS_EXPORTER` each
select `otlp` (the default), `console`, or `none`. OTLP goes over HTTP with
protobuf to `OTEL_EXPORTER_OTLP_ENDPOINT` followed by `/v1/traces`,
`/v1/metrics`, and `/v1/logs`, with the headers in the protected file that
`BROWSERCTL_OTLP_HEADERS_FILE` names, in `OTEL_EXPORTER_OTLP_HEADERS` form.
Exports are batched, time out after 5 seconds, and are flushed at shutdown; a
failed export is dropped.

Every signal carries `service.namespace` `browserctl`, `service.name`
`browserctl-server` or `browserctl-admin`, an immutable `service.version`
that appends `+revision` when built from a commit, a per-process
`service.instance.id`, and `deployment.environment.name` from
`BROWSERCTL_DEPLOYMENT_ENVIRONMENT`. Trace context propagates in W3C Trace
Context form.

No signal carries a token, capability URL, cookie, page content, task input or
output, or model payload. Failures are reported by their error class.

`node bin/browserctl.ts admin telemetry-probe` emits one `browserctl.qualification` span,
metric point, and log record, so a collector registration can be verified.
