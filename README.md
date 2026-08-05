# OpenCode Engineering Kit

OpenCode Engineering Kit (OEK) is an independent community workflow kit for
planning, implementation, and review with OpenCode. It is not affiliated with
or endorsed by OpenCode.

OEK is `0.1.0` prerelease software, not a production-readiness claim.

## Install

From an existing project, preview first:

```sh
npx --yes opencode-engineering-kit@0.1.0 install opencode --scope project --root "$PROJECT_ROOT" --dry-run
npx --yes opencode-engineering-kit@0.1.0 install opencode --scope project --root "$PROJECT_ROOT"
```

In an installed package context, either bin is equivalent:

```sh
oek --help
opencode-engineering-kit --help
```

The installer is create-only: it has no overwrite, update, or force option.
OEK deliberately does not migrate or adopt prior installations. If you tested
the old private AEK prerelease, use its old CLI to uninstall it manually before
installing OEK.

`npx`, npm lifecycle scripts, and source-development scripts execute package
code. Use a trusted package/source checkout or an outer sandbox. OpenCode and
provider authentication are external to OEK; OEK does not configure or read
provider credentials, authentication, HOME, or `.env` files.

## Source development

```sh
npm ci
npm run build
npm run check
node dist/index.js install opencode --scope project --root "$PROJECT_ROOT" --dry-run
```

The core bundle provides three roles, four skills, and `/oek-plan` plus
`/oek-review`. See the [workflow](docs/workflow.md),
[security model](docs/security-model.md), [doctor output](docs/doctor-output.md),
[controlled dogfood](docs/dogfood.md), [OpenCode conformance](docs/architecture/opencode-conformance.md),
and [OCX integration](docs/integrations/ocx.md).

## Safety and lifecycle

Every command requires an explicit root. Review dry-run output before writing.
A human or outer controller owns Git, publication, release, deployment, and
provider authorization. See [SECURITY.md](SECURITY.md) and
[CONTRIBUTING.md](CONTRIBUTING.md).
