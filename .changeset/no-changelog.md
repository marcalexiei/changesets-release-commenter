---
'changesets-release-commenter': minor
---

feat!: never read the changelog, so any generator works, or none

The `resolve-via` input is gone. Dependents come from the `package.json` files the release changed, which also lists them for custom generators that leave out the commits, and follows the whole chain: a package that depends on a changed one only through another is now listed too.

Only Changesets v3 is supported: a prerelease versioned with v2, which was credited from the changelog, now credits nobody.
