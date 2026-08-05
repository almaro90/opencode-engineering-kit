# OpenCode conformance

OEK is OpenCode-only. Project scope writes canonical `.opencode/agents/`,
`.opencode/skills/`, and `.opencode/commands/` paths below the explicit root.
The native command files map to `/oek-plan` and `/oek-review`; the orchestrator
is primary-mode and the reviewer is subagent-mode.

The core is declarative and plugin-free; optional integrations do not alter
the canonical installer contract.
