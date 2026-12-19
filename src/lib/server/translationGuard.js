// OUT-OF-ORDER PROTECTION for live translations.
//
// A live turn produces MANY translations for the same (turn, language) — one per speech
// revision — and they complete in whatever order the provider answers. Two rules keep the
// stored text monotonic:
//
//   1. COMMIT: a result may only be written when it is not OLDER than what is stored
//      (`revision <= incoming`). A late revision therefore never overwrites newer text, while
//      the final pass at the same revision may still replace the live one.
//   2. FAILURE: a failure may only be recorded when it is strictly NEWER
//      (`revision < incoming`), so a late failure can never downgrade a completed translation
//      of the same revision back to "failed".
//
// `$exists: false` keeps the first write working when the field is not there yet.
//
// Pure and dependency-free: the exact filter shapes are unit-tested with a mini evaluator.
export const translationCommitFilter = (path, revision) => ({
  $or: [
    { [path]: { $exists: false } },
    { [path]: { $lte: Number(revision) || 0 } },
  ],
});

export const translationFailureFilter = (path, revision) => ({
  $or: [
    { [path]: { $exists: false } },
    { [path]: { $lt: Number(revision) || 0 } },
  ],
});

// A LIVE result must never replace an already-committed FINAL one at the same revision.
export const notDowngradeFromFinalFilter = (modePath) => ({ [modePath]: { $ne: "final" } });
