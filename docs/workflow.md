# Workflow

1. The read-only orchestrator identifies the narrow task and test seam.
2. The developer is the only writer and records focused RED then GREEN evidence.
3. The read-only reviewer independently checks scope, risks, and verification.
4. A human or outer controller owns Git, publication, release, and deployment.

OpenCode permissions are workflow guardrails, not an operating-system sandbox.
Allowlisted npm gates execute repository code; use an outer sandbox for
untrusted repositories. A push or pull request can trigger remotely configured
effects, so inspect and authorize those effects before the Git action.

For applicable work, the developer records RED, GREEN, refactor, and gate
progress in its developer child session; the final report remains evidence.
