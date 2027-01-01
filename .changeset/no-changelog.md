---
'changesets-release-commenter': minor
---

feat!: never read the changelog, so any generator works, or none

The `resolve-via` input is gone. Dependents come from the `package.json` files the release changed, which also lists them for custom generators that leave out the commits.

Only Changesets v3 is supported: a prerelease versioned with v2, which was credited from the changelog, now credits nobody.
