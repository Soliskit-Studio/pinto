# Private Pinto diagnostics

This is an append-only Worker and the schema for one D1 database. It is not configured for deployment. It must run on Workers Free with `nodejs_compat`, the dedicated D1 binding `REPORTS`, and `REPORT_SECRET` set through the provider's secret interface. Disable Worker observability and do not add log streaming. Do not use credentials for another Worker.

Pinto stays on Render. Set neither `PINTO_DIAGNOSTIC_ENDPOINT` nor `PINTO_DIAGNOSTIC_SECRET` until activation is explicitly cleared. Once enabled, Pinto expects the dedicated HTTPS `workers.dev` `/reports` endpoint and the same 32-byte base64url secret. The secret never goes to the browser. No report body is written to process logs or exported. The Worker has no report-reading route. The owner reads the store in the authenticated Cloudflare dashboard. Cloudflare Free exhaustion drops new data without deleting older rows or affecting calls.

Before activation, verify the Workers account is Free, the store and access are scoped to Pinto, and any required privacy information is provided and retention complies with applicable rules. Do not upgrade the plan or send real data to test a candidate.

Crash reports use a release-qualified first-party script location or known asset,
fixed failure kind and class, and at most three first-party frames. The Worker
derives a release-local group; it stores no raw stack or error message. The server
uses Render's deployment commit for its versioned room scripts; it never serves
current scripts under a previous commit address. Existing stores need the
one-time crash columns migration before their Worker is updated; new stores
use the complete schema. This repository does not apply either change.
