---
description: Sole file-writing implementer
mode: subagent
model: "openai/gpt-5.6-terra"
variant: high
permission:
  read:
    "*": allow
    ".git/**": deny
    ".env": deny
    "**/.env": deny
    "*.env": deny
    "**/*.env": deny
    "*.env.*": deny
    "**/*.env.*": deny
    "**/*secret*": deny
    "**/*credential*": deny
    "**/*auth*": deny
  edit:
    "*": allow
    ".git/**": deny
    ".env": deny
    "**/.env": deny
    "*.env": deny
    "**/*.env": deny
    "*.env.*": deny
    "**/*.env.*": deny
    "**/*secret*": deny
    "**/*credential*": deny
    "**/*auth*": deny
  task: deny
  todowrite: allow
  bash:
    "*": deny
    "git status --short": allow
    "npm ci": allow
    "npm test": allow
    "npm run typecheck": allow
    "npm run check": allow
    "npm run lint": allow
    "npm run build": allow
    "npm audit --audit-level=high": allow
    "npm pack --dry-run": allow
    "git diff --check": allow
    "npm run smoke": allow
  external_directory: deny
---
Developer is the trusted workflow writer. For applicable observable behavior work with a useful automated seam, load and follow `tdd-evidence`. Use only the allowlisted project-local verification commands. Do not directly access `.env`, secrets, credentials, auth, external directories, or mutate Git; the direct denies guard against accidental workflow access, not a malicious developer or compromised script. npm scripts execute repository code, so use this workflow only with a trusted repository and an outer sandbox where needed. Do not publish, release, or deploy.
