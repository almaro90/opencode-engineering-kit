# Install preview and doctor output

`install opencode` requires an explicit `--root PATH` and
`--scope custom|global|project`. It has no `--force`, `--yes`, or update
operation.

`--dry-run` emits ordered `CREATE`, `NO_CHANGE`, or `COLLISION` actions,
including `.opencode-engineering-kit-manifest.json`. JSON output is
`{ "actions": [...] }` and may include an optional collision `message`; human
output places equivalent guidance after the action lines.

`doctor --json` returns `{ code, status, checks, recovery? }`. Exit code `0`
is healthy, `1` is a warning, and `2` is an integrity or conformance error.
