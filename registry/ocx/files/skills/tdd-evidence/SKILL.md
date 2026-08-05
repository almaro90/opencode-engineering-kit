---
name: tdd-evidence
description: Capture focused RED and GREEN evidence for observable changes.
---
# TDD evidence

For applicable observable behavior work with a useful automated seam, use OpenCode native `todowrite` with exactly these four ordered items:

1. `🔴 RED — <focused behavior>`
2. `🟢 GREEN — <minimum behavior>`
3. `🔵 REFACTOR — preserve behavior`
4. `✅ GATES — project verification`

Use only `pending`, `in_progress`, or `completed` statuses. Exactly one item is `in_progress` if and only if unfinished tracker work remains. After GATES completes, all four items are `completed` and zero are `in_progress`. Complete RED only after observing a meaningful expected focused failure; complete GREEN only after the focused test passes; complete REFACTOR only after behavior remains green; complete GATES only after required checks pass. Do not fabricate RED for docs/config-only work without a useful automated seam.

Todo text must not include raw test output, prompts, secrets, credentials, or full commands. Exact command, exit/result, and concise evidence belong in the final report because the tracker is not the source of truth. Do not add REVIEW to the developer list; independent review remains separate.
