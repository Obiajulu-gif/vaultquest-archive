# Permission-Diff Preview & Policy Changes

## Overview
VaultQuest enforces strict maintainer controls around policy modifications. Before applying any policy or permission changes, operators must generate a permission-diff preview.

## Acceptance Criteria Covered
- **Normal Path**: Valid permission changes produce accurate diff reports and valid confirmation tokens.
- **Failure Path**: Stale base versions and missing tokens return structured 409 conflict errors.
- **Retry Path**: Retrying with a fresh revision or correct confirmation token succeeds idempotently.
- **Authorization Path**: Unauthenticated and unauthorized principals receive 401/403 responses respectively.

## Rollback & Recovery Behavior
If a policy change introduces unintended permissions:
1. Revert to the prior policy version using the stored base version snapshot.
2. Run validation scripts (`node scripts/check-release-readiness.js`) to verify schema and permission sync.
