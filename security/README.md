# Dependency review

This fork checks the same Dockerfile separately on Linux ARM64 and AMD64. Each runner compares only with its architecture's unchanged local control. The workflow grants read-only repository access and has no publication step. Keep package reports private. The public-safe reference contains hashes of exact occurrence keys, ratings and multiplicities. Do not upload vendor secrets, learner data or server exports to the build or the scanner.

## Reading the reports

The original b2214cc lock produced 681 production paths and 851 full-tree paths. These overlap. A production path can move in a full audit when pnpm selects a different parent. Keep the two results separate. Each local control has 1,651 image occurrences including build tools. Each has independent paths, executable records and an image digest. Architecture totals overlap. The [Render prebuilt image requirement](https://render.com/docs/deploying-an-image) specifies Linux AMD64. Obtain separate provenance for the running Git-built service. Review a matching control for any further platform.

After validating the frozen install, obtain both unfiltered pnpm JSON reports, the image inspection line, a full Trivy JSON scan, the CycloneDX inventory and scanner database metadata as in the workflow. Run `node security/provenance.cjs REPORT_DIR`, then `node security/check.cjs REPORT_DIR`. Reproduce the checker tests with `node --test security/check.test.cjs`. The candidate must be built from the exact reviewed revision. Keep the resulting digest and all nine report checksums with the release record. The local integrity manifest requires separate trusted build attestation before deployment.

The checker binds the scanner database time, artifact identity and SBOM to a single local run. It rejects incomplete inventories, toolchain or lock drift, new, expanded or raised high findings, unrated findings and any critical finding. Every occurrence records the native identifier and any vendor aliases. Compare package name, exact version, source path, workspace and layer. Match aliases during triage. Changes to any dimension are reviewed as new. A disappearing key can mean a path move. Do not treat it as proof of a fix.

Run `node security/check.cjs REPORT_DIR --release` separately before promotion. The tag review includes this mode. The regression check can pass while release review remains on hold. Release review holds any unapproved high occurrence, even one present in the original. Read `releaseReviewPassed`, `releaseReviewHolds` and the exact `releaseReviewKeys` in the private delta report. The separate publication controls still require a human owner, recovery proof and explicit authority.

## Decisions

The original reference never changes. No later reference is approved yet. The optional accepted snapshot must be reviewed independently against the original control. Exception records require an exact occurrence key and identical scope, count, severity, compensating control, owner, approval, issue, retest and UTC expiry to the second. Wildcards, changed counts, new versions, unmatched records and expired approvals fail. Leave the exception list empty until the reviewer signs off. Do not merge a candidate change with baseline or exception changes. The maintainer must protect review code and policy files and require independent review on the repository.

Triage critical alerts immediately and high findings within two working days. Review weekly and before an intended release. Never promote a failed or stale result. A passing comparison is only one release check. Also verify compiled execution, recovery, target architecture, permissions, provider support and the actual release digest. Publication workflows and Render remain separately controlled.

## Bundled editor review

Keep the two 3.1.6 package distributions pinned as controls. The original React asset embeds older dependencies. The fork editor resolves the import to a [reproducible wrapper](../packages/ui/vendor/README.md) whose package imports are checked against the application lock. Vite records its actual modules outside the public directory. The image inventory independently verifies the served JavaScript digests and checks for copies of the old combined bundle. A changed distribution, missing module, unknown version or mismatched hash blocks review. Missing build metadata keeps the separate high-priority hold.

Review [the browser and adapter record](v3-review.md) before a change. Reproduce both originals first and rerun the browser contracts, audits and two architecture checks. The job does not authorise any release or clear exposure in an independently delivered client.
