#!/usr/bin/env bash
# The acceptance files that need to run once only, against the built image, a line each: a CI
# that runs them there (acceptance/image.config.ts) may leave them out of its in-process tests.
#   acceptance-once.sh <true when the run on the image takes place> [file or folder...]
# Only on `true` do the files surely run on the image, so any other value names none, and all run in process.
# A file is not named, and stays in process whole, when its text asks where it runs: some of its tests or
# checks then run only in process. It can tell by the variable, or by the stack's ctx (acceptance/helpers.ts),
# which the image does not have. Naming one of them in a comment keeps a file too. A test that is skipped on
# the image by anything else fails the run on the image (acceptance/image.config.ts).
[[ "${1:-}" == true ]] || exit 0
shift
(($#)) || set -- apps/api/test/acceptance
grep -rLE --include='*.test.ts' --include='*.test.tsx' 'ONEBRAIN_ACCEPTANCE_|\bctx\b' -- "$@" || true
