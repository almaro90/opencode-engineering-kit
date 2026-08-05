# Security model

OEK accepts an existing explicit root and never discovers HOME or reads `.env`,
credentials, provider settings, or authentication configuration. It rejects
unsafe paths and symlinks, creates final files exclusively, and tracks owned
files in `.opencode-engineering-kit-manifest.json`.

Installation is create-only. There is no migration, overwrite, update, or force
operation. A mismatch is a no-write collision requiring manual review and
uninstall/reinstall. Conditional cleanup uses an adjacent
`.opencode-engineering-kit-quarantine-` directory and never restores or deletes
it automatically.

These controls are not an OS sandbox or a defense against a malicious same-user
process. npm scripts execute repository code. Publishing, releases, deployment,
and Git mutation require external human or controller authorization.
