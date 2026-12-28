# FAISS compatibility and recovery

This candidate reads the existing JavaScript FlatL2 pair on a trusted local filesystem. Keep the matching embedding model, dimension, source revision and workspace permissions with each pair. Use one owner per directory. The writer requires exclusive directory creation, hard links and atomic rename on one volume. It cannot coordinate with old writers. Quiesce every old writer and resolve shared paths before changing versions. An archive from an upload is never a trusted native index.

## Reading and replacement

Only use a registered, validated directory. The reader refuses missing or partial snapshots, duplicate IDs, bad mappings, unfamiliar dimensions at query time and concurrent changes. Structural checks cannot establish the identity of a model or the provenance of an existing pair. Verify those from an approved manifest and a known-answer retrieval check. Do not route a shared path by guessing ownership.

The directory .flowise-publishing exists during a save. A failed second rename normally restores the first file. If automatic recovery fails or the process stops mid-save, the marker prevents future reads and writes by this version. The previous files may remain under previous-faiss.index and previous-docstore.json. An older version ignores the marker. Do not roll back the executable alone while this condition exists.

## Operator recovery

1. Freeze writers and isolate the affected route. Identify the store, source revision, model, scope and authorised recovery point. Capture a protected copy of the full directory including the marker and timestamps. Treat document text and vectors as private.
2. Under recovery authority verify both prior hashes, size and provenance against the same approved manifest. If either file is uncertain, use a matched backup or rebuild from authorised sources into a new directory. Reconcile newer edits, permission changes and erasures first.
3. In a separate directory, compare counts, dimension, IDs, labelled sources and negative access cases in both versions. Confirm the workflow still resolves the right model and allowlist. Reject any mismatched pair or lost approved write.
4. Only after approval switch the pointer or restore the verified pair while traffic is held. Check the original and unrelated routes, monitor and retain the evidence. Preserve the quarantined directory per the agreed retention policy. Do not unlock an unknown pair by deleting the marker.

The fixture tests/maintenance-faiss.cjs exercises the two readers and writers, a failed second rename and a failed restore. tests/maintenance-retrieval.cjs adds subject-scoped synthetic cases in a disconnected container. No hosted data, disk durability or backup is verified by these tests.
