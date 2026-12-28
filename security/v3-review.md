# Legacy validation review

[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) requires a check of each distributed copy. The original registry finding covered Zod 3.25.76. The current lock removes the standalone 3.x dependency from the precompiled editor package after checking for external imports. This leaves the packaged browser code intact. Check the lock, launch image and browser assets separately. The service maintainer and a security reviewer must reconcile every parent and each compiled copy before release. There is no exception.

The [Zod 4.6.6 release](https://github.com/colinhacks/zod/releases/tag/v4.6.6) and [upstream change](https://github.com/colinhacks/zod/pull/6652) describe checking collection limits before processing members. Current direct Zod 4 consumers use 4.6.7. Some Flowise code uses the v3 compatibility API shipped in that package. The exact Composio, Stripe agent toolkit and Zep Cloud versions use the [documented v3 entry](https://zod.dev/library-authors) in 4.6.7. The patches select that entry in the published runtime and type declarations. The corresponding dependency overrides apply only to those parents. A direct major-version replacement changed the JSON Schema emitted by both tool adapters. The comparison in tests/maintenance-integrations.cjs keeps their pre-change schema fingerprints, extractor output and validation behavior under test.

The pinned editor embed still declares v3. Its two distributions and the React package contain precompiled validation code. Even a clean server package inventory cannot certify these files. The editor test records the exact 3.1.6 bytes. Upgrading a package installed next to those files would leave the bundled code unchanged. Keep the two Toby packages, WP embed and their compiled copies separate. No service patch rewrites those bundles.

## Scope of the mitigation

The exact-version pnpm patch to the 4.6.7 compatibility entry preserves the v3 issue code and configured message. Oversized bounded arrays and sets stop before element validation. This deliberately prevents extra child issues or callbacks for data that has already failed an upper bound. Under-length diagnostics and valid inputs remain covered. The v3 map type has no corresponding built-in upper bound. No limit is invented for unbounded schemas.

The tests run small synthetic examples in both CommonJS and ES modules, synchronously and asynchronously. Run `node --test tests/maintenance-integrations.cjs tests/maintenance-routing.cjs` after the compiled build and in the isolated image. Audit the production and full locks, inspect actual installed manifests, then run release review. Retest whenever a parent, application bundle or validation package changes.

## Remaining action

The service maintainer should use upstream-supported replacements or a verified fixed branch as each adapter permits. Review changes with the application owner before touching any delivered client. Remove both the patch and its manifest entry for a resolved copy, regenerate the lock under review and repeat the failing-before and passing-after checks. A blanket major-version override can break schema detection. No specific hosted exploitability has been established. Do not report a release pass from the local mitigation.

## Precompiled browser copies

The two npm package git references were taken before the version bump. The publisher installs 3.1.6 into the React build. See [the publisher](https://github.com/FlowiseAI/FlowiseChatEmbed/blob/38f0e0bec679be74ddb026cf6b2e8152ccef5e48/.github/workflows/publish.yml) and the [release branch](https://github.com/FlowiseAI/FlowiseEmbedReact/tree/349c39bce2c1608ed12847084864b59875c8bbc1). Both web files and the React index were successfully reproduced byte for byte. The React wrapper includes the prebuilt web entry. Its separate Zod lock entry does not identify the bundled version.

The verified web build uses Zod 3.22.4 in the optional lead form, DOMPurify 3.3.2 in rendering, Lodash 4.17.21 and Solid 1.7.1. The served build must use the editor dependencies instead. The earlier registry-only change left the precompiled copy in both npm packages. Keep those originals as controls only. The lead form uses a fixed object with optional strings. A package result alone cannot establish which affected operations a deployed route exercises.

[Reproduce the shared wrapper](../packages/ui/vendor/README.md). Its source imports the local v3 API, covered by the same backport as the server. The Vite verifier checks exact versions and rejects either unmodified distribution in the module graph. The runtime verifier reads the separate build evidence, compares file hashes to the actual image and checks for an extra combined embed. The inventory and review tests include negative controls. WordPress and external application assets require their own approval, rebuild and tests.
