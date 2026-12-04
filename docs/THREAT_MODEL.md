# Threat model

PATCHWORK reads untrusted repositories: the code it analyses, the git data around it and, with the GitHub layer, webhook payloads. It does not run that code.

## Assets

- The machine running the analysis, and any secrets in its environment.
- Other repositories on the same machine.
- The webhook secret and the GitHub App credentials.
- The accuracy of the output. A wrong "safe" is a security-relevant failure for a test selection tool.

## Trust boundaries

| Input | Trusted? | Handling |
| --- | --- | --- |
| Source files in the analysed repository | No | Parsed only. TypeScript through the compiler API's parser, Python through the standard `ast` module. Nothing is imported or executed. |
| Git configuration and hooks inside the repository | No | Every git call sets `core.fsmonitor=false`, `diff.external=` and `--no-pager`, runs with a fixed environment and never checks out files. |
| Revision names from the CLI, API or webhook | No | Rejected unless they match a conservative pattern. No leading dash, no `..`, no `@{`. `--end-of-options` is used. |
| File paths in API requests | No | Matched against the commit's tree listing, never passed to the filesystem or to git as a path argument. |
| Webhook payloads | No | Strict parsing, SHAs must be 40 hex characters, signature checked with HMAC SHA-256 and a constant-time compare. |
| Report content rendered in the web page | No | Every string is HTML-escaped before it is placed in the page. A content security policy blocks external resources. |

## Threats and what is done

| Threat | Mitigation | Evidence |
| --- | --- | --- |
| Code execution through analysed files | Parse only. Python helper is a separate process fed JSON on stdin. | `adversarial.test.ts`: a Python and a TypeScript file with import-time side effects are analysed and the side effect never happens |
| Command injection through revision strings | Pattern check, no shell, argument arrays only | Tests with `--upload-pack=...`, `$(...)`, `;`, `..`, `@{1}`, empty and spaced names |
| Hooks or external commands configured in the repo | Disabled per call | Test configures `core.fsmonitor`, `diff.external`, `core.pager` and a hook, then confirms none ran |
| Path traversal in `/api/source` | Tree-listing lookup | Test requests `../../etc/passwd`, expects 404 |
| Denial of service by huge or deeply nested files | Per-file size limit, per-call git timeouts and output caps, parse failures reported as partial | Tests with a 60000-element literal, 3000-deep parentheses and 500-deep Python lists |
| Denial of service by huge repositories | Tree limits and size limits, but no global wall-clock limit on an analysis | Gap, see below |
| Forged webhooks | HMAC verification, replay refused by the delivery ledger | `github.test.ts` |
| Cross-site access to the local server | Loopback bind, GET only, no state-changing endpoints | `server.test.ts` checks POST is refused |
| Cache poisoning | Cache key is the blob SHA plus path plus analyzer version. A corrupt entry is treated as a miss. | Handled in code (`cache.ts`). No dedicated test yet |

## Known gaps

- The local server has no authentication and no TLS. Anyone who can reach the port can read any file of the served repository at any commit. Keep it on loopback.
- Time and memory limits are cooperative (deadline and memory budget checked between stages, total-source cap, optional bubblewrap for the Python helper; see LIMITATIONS.md). One stage can overshoot, and there is no hard cap. A hosted service must still run analyses in a resource-limited container.
- The Python helper runs with the same privileges as the engine. It does not execute analysed code, but a vulnerability in Python's own `ast` parser would be in scope for this process.
- The GitHub App client, token handling and comment posting are built but tested against simulated traffic only. Live delivery, token exchange and permission behaviour against github.com are unverified, so their real-world failure modes are not modelled here; docs/GITHUB-APP.md lists the exact unverified steps.
- Symbolic links are skipped, not followed. Submodules are not analysed.
- Dependency confusion and supply chain risks of PATCHWORK's own dependencies are not audited beyond keeping the dependency list small (TypeScript, vitest, Node built-ins).
