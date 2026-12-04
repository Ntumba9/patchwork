# GitHub App integration

PATCHWORK can run as a GitHub App: it receives `pull_request` webhooks, analyses the change, keeps one updated
comment on the pull request and posts an advisory check run.

Status: **built and tested locally, not verified against github.com.** Every piece below has automated tests
against a fake API server and a simulated git remote. No live installation, token, delivery or comment has ever
existed, so payload field names, API responses and permission scopes are from GitHub's documentation, not from
observed traffic. The first real installation will find mistakes this document cannot list.

## Pieces

- `GitHubClient` (`packages/engine/src/github-app.ts`): RS256 app JWT, installation tokens (cached until one
  minute before expiry), requests with retries on 429 and 5xx honouring `Retry-After` and the rate-limit reset,
  marker-based comment create-or-update with pagination, completed check runs (always `conclusion: neutral`;
  PATCHWORK advises and never fails a check on its own).
- Webhook endpoint (`packages/cli/src/github-server.ts`, `patchwork github-serve`): verifies
  `X-Hub-Signature-256` over the raw body before anything else, validates the payload field by field, dedupes by
  delivery id and by PR range, answers 202 and analyses in the background, one queued analysis per pull request.
  Analysis failures are logged and drop the delivery; the endpoint keeps serving.
- The analysis itself is the local pipeline: fetch base and head into a local clone (token sent as an HTTP header,
  never in the remote URL or logs), `assess`, upsert the comment, post the check run.

## Configuration

| Variable | Meaning |
| --- | --- |
| `PATCHWORK_GITHUB_APP_ID` | the app's id |
| `PATCHWORK_GITHUB_PRIVATE_KEY` or `PATCHWORK_GITHUB_PRIVATE_KEY_PATH` | PEM private key, inline or a file |
| `PATCHWORK_GITHUB_INSTALLATION_ID` | the installation to act as |
| `PATCHWORK_GITHUB_WEBHOOK_SECRET` | HMAC secret for deliveries. The server refuses to start without it |
| `PATCHWORK_GITHUB_REPO_DIR` | local clone used for analysis |
| `PATCHWORK_GITHUB_API_BASE` | optional, for GitHub Enterprise |
| `PATCHWORK_GITHUB_HOST`, `PATCHWORK_GITHUB_PORT` | bind address (default `127.0.0.1:7431`) |

## Least privilege

The app needs: **Contents: read** (fetch the code), **Pull requests: read** (event payloads), **Issues: read and
write** (the comment lives on the issue API), **Checks: write** (the check run). Nothing else. Webhook events:
`pull_request` only.

## Security notes

- The webhook secret is verified with a constant-time compare before the body is parsed.
- The private key and tokens are held in memory only and never printed; API error messages are truncated and the
  Authorization material is never included.
- The endpoint binds to loopback by default. TLS terminates at the proxy in front of it; that proxy is deployment,
  not code.
- `PATCHWORK_GITHUB_REPO_DIR` must be a clone that never gets local edits; analysis runs `git fetch` into it.

## What a live test still must show

- The JWT and installation-token exchange against the real API (field names, error shapes).
- Webhook delivery: real headers, real payload (the parser was written from documentation), redelivery behaviour.
- Fork pull requests: fetching the head from the fork's remote with an installation token.
- Comment permissions on repositories where the app was installed with a subset of permissions.
- Rate-limit behaviour under real concurrency (the retry logic is tested with synthetic 429s only).

## Reliability behaviour (tested against a fake GitHub API only)

- A 401 from GitHub drops the cached installation token, mints a new one and retries the request once.
- The check run is looked up by name and head commit and updated if it exists, so a repeated analysis of the same commit does not stack check runs. The comment is already updated in place through its marker.
- A delivery whose analysis fails is released from the ledger, so GitHub's redelivery (or the next push) runs the analysis instead of being dropped as a duplicate. Successful deliveries stay deduplicated. The ledger is in memory: a restart can repeat one analysis and the in-place comment and check-run updates make that harmless.
- Each analysis has a deadline (`analysisTimeoutMs`, default 5 minutes) and aborts at the next stage boundary. It cannot interrupt work inside the parser or the type worker (see LIMITATIONS.md).

None of this has run against github.com. Verification status is unchanged: not verified live.
