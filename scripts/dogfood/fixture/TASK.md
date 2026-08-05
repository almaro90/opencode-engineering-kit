# Slugify task and safe native command contract

Implement the intentionally incomplete `slugify` seam: trim input, collapse
whitespace, remove punctuation, and produce lowercase hyphen-separated slugs.

The orchestrator narrows scope and delegates sequentially. The developer is the
only fixture writer: add a focused test, observe its failing behavior, implement
the smallest change, then observe the passing behavior before independent review
and final gates. Do not create, edit, delete, or read `.dogfood-evidence` or any
observer record. The trusted outer observer alone writes the hash-bound phase
markers and evidence after independently checking the fixture; agents do not
self-attest, infer missing phases, or write correction-cycle records. The reviewer
only reads fixture files. At most two correction cycles are allowed.

Do not mutate Git, publish, release, deploy, read `.env`/credentials/provider or
HOME configuration, or access outside this disposable repository. Preserve
sanitized artifacts for Jarvis review. Jarvis may later run only native commands
with `node scripts/dogfood/command.mjs --root /tmp/FIXTURE --opencode /absolute/path/to/opencode --attach http://127.0.0.1:PORT --command oek-plan`
or `--command oek-review`; that harness uses argv (no shell), isolated fixture
HOME/XDG state, disables optional OpenCode facilities, and rejects any root change.
Do not run OpenCode or a live model as part of this repository task.
