# Repository conventions for coding agents and code reviewers

## Merging and branch protection

This repository is public. `main` is protected with "Require branches to be up
to date before merging" (required check: `branch-up-to-date`), backed by:

1. `.github/workflows/branch-up-to-date.yml`: the `branch-up-to-date` check fails
   a pull request that does not contain the current `main`. On every push to
   `main`, open pull requests get an informational `main-freshness` status
   (failure when behind, success when they contain `main`). It is not the
   required check and cannot satisfy it.
2. Merge procedure: before merging, update the branch from `main`, wait until
   code review and CI have finished on that exact head, and merge with the head
   SHA pinned (`PUT /repos/{owner}/{repo}/pulls/{n}/merge` with `sha`).

Reviewers: do not report missing branch protection, up-to-date requirements or
a merge queue as a code defect; this is the accepted design for this plan.
The guard is advisory by design: without branch protection nothing can block a
merge, a pull request can edit its own workflows, `[skip ci]` commits skip the
pull request check until CI is started on the final head before merging, a
`[skip ci]` push to `main` skips the freshness sweep, and
the pinned merge SHA does not re-check `main`. The merge procedure re-checks
`main` immediately before merging.

## CI usage

Commits on pull request branches use `[skip ci]` until code review raises
nothing new. GitHub Actions run only after that. Resolved review threads are
marked resolved as soon as they are fixed.

## Boundaries

Unless the repository owner explicitly decides otherwise for a specific change:

- Do not merge a pull request outside the merge procedure above.
- Do not remove, skip or weaken `branch-up-to-date.yml` to get a merge through.
- Do not push directly to `main` where repository rules require a pull request.
- Do not change runtime or release files as part of guard maintenance.
