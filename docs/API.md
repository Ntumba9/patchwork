# Local API

`patchwork serve <repo> [--port 7420] [--host 127.0.0.1] [--history file.json]` starts an HTTP server with one page at `/` and a JSON API. It binds to loopback by default and answers GET only. There is no authentication, so do not bind it to a public address.

| Endpoint | Parameters | Returns |
| --- | --- | --- |
| `/api/overview` | `rev` (default HEAD) | commit, language counts, analysis completeness, graph statistics, import and reference resolution counts |
| `/api/assess` | `base`, `head` (default HEAD) | the full assessment: risk with factor arithmetic, breaking findings, impact, test selection. Cached per commit pair. Each new pair is added to history |
| `/api/history` | none | assessments run so far, newest first. Persisted only when `--history` is given |
| `/api/graph` | `file`, `rev` | the file's outgoing and incoming dependency edges with confidence, rule and source evidence |
| `/api/source` | `rev`, `path` | file text at that commit. Text files up to 1 MiB only |

Errors are `{ "error": string }` with 400 (bad or unknown revision, missing parameter), 404 (file not in the commit), 413 (file too large), 415 (binary file), 405 (not GET).

Revisions are validated before they reach git, and `path` is matched against the commit's file list, so it cannot address anything outside the repository.

The page links every finding, test and impact entry to the source view at the evidence line, and the source view links to the file's dependency edges. A range can be opened directly with `/#base=<rev>&head=<rev>`. Optional hash parameters: `tab=` (summary, breaking, tests, changed, impact), `view=overview`, `theme=dark` or `light`. Without `theme` the page follows the system setting.
