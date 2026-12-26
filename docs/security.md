The adapter keeps the official GraphQL server and applies tested fixes to its dependencies.

## Dependency fixes

Bundled and managed npm installations use the same dependency policy. IDE seeds the managed project's staging manifest with the adapter's overrides before npm creates the dependency tree and lockfile. Older IDE releases use the bundled server.

| Dependency                  | Version           | Fixed advisory                                                                                    |
| --------------------------- | ----------------- | ------------------------------------------------------------------------------------------------- |
| @graphql-tools/utils        | 13.2.4 and 12.1.0 | [Prototype pollution in mergeDeep](https://github.com/advisories/GHSA-7mx3-vvmw-hjmv)             |
| source-map-js               | 1.3.0             | [Invalid indexed source-map offsets](https://github.com/advisories/GHSA-68fv-2mgg-jv7q)           |
| minimatch in graphql-config | 11.0.26           | [Glob-pattern preprocessing denial of service](https://github.com/advisories/GHSA-g3hv-75wg-m249) |

Manage Servers offers an update for a managed copy installed under an earlier dependency policy, including when the CLI release is unchanged. The adapter uses the patched bundled server until that update succeeds. A custom Server Path uses that server's own dependency policy.

The bundled CLI 5 uses GraphQL Language Service Server 4.1.0. Its schema loaders and URL schema tools resolve `@graphql-tools/utils` 13 through their declared ranges, and the server selects the patched `glob` 15.0.14 through its published range. The existing policy still applies to explicit CLI 4 installations. Server 3.0.2 uses the official `graphql-config` 6.0.0, `@graphql-tools/load` 9.1.5 and `@graphql-tools/code-file-loader` 9.1.4 together under that policy. An override selects `utils` 12.1.0 for requests below 12.0.3 in older CLI prereleases. The source-map override preserves the tested indexed-offset validation.

Scoped minimatch overrides select 11.0.26 for GraphQL Config in the bundled server and for the managed GraphQL Config 5 and 6 lines. That version includes the [matcher cache fix](https://github.com/isaacs/minimatch/security/advisories/GHSA-69rp-mmxg-f33g) and [pattern compilation fix](https://github.com/isaacs/minimatch/security/advisories/GHSA-p9q2-3w37-w9wr). The live-server suite validates schema discovery, document matching and embedded GraphQL through their supported matching APIs.

## Audit policy

The live tests run against the bundled server and a separate official CLI 4.0.1 installation prepared by `npm run pretest`. Its server still requires `glob` 14 and uses plain ignore strings or no ignore. Explicit installs of CLI 4.0.0-beta.1 and 4.0.0-rc.0 can report older `glob` and `minimatch` advisories. GitHub [withdrew the advisory for `braces` 3.0.3](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm) on October 23, 2026 after reviewing practical exploitability.

CI runs `npm run audit:check` and rejects every reported advisory. There are no accepted advisory exceptions.
