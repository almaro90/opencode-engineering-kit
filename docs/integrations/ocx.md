# Experimental OCX v2 adapter

OEK's OCX v2 adapter is experimental and non-authoritative. The OEK CLI and
`registry/oek.registry.json` remain canonical. `registry/ocx/` is generated from
the OEK registry and is included as compatibility source material, not CLI input.

Regenerate and check it with:

```sh
npm run generate:ocx
npm run check:ocx-drift
```

OCX does not express OEK's explicit-root and create-only ownership semantics,
so it is not an installation authority.
