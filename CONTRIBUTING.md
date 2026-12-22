VaultQuest Contribution Guide — TL;DR

Welcome to VaultQuest! Here's everything you need to know to contribute, from picking an issue to getting your PR merged.

1. Pick an Issue
Look for good first issue if you're new.
Choose an area that matches your skills: frontend, backend, contract, docs, or devops.
Check comments, blockers, and dependencies before starting.
Comment on the issue to claim it.
Ask maintainers for clarification if the scope is unclear.
2. Understand the Project

VaultQuest is organized into:

backend/ — Fastify, Prisma, and backend services.
contracts/ — Rust and Soroban smart contracts.
stellar-wallet-connect/ — React/Astro wallet module.
services/ — Shared TypeScript helpers.
e2e/ and tests/ — Automated tests.
docs/ — Architecture and technical documentation.

Read the relevant package's README before making changes.

3. Set Up Locally

Requirements:

Node.js 20.x
pnpm 9.x
Rust + Cargo (for contract work)
Postgres 16 (for backend work)

Get started:

bash
git clone https://github.com/<your-username>/vaultquest.git
cd vaultquest
pnpm install


Follow the setup instructions for your specific package.

4. Test Before Submitting

Run the checks relevant to your changes:

Backend: pnpm --filter backend test
Frontend: pnpm test
Frontend routes: pnpm run test:smoke:routes
E2E: pnpm run test:e2e
Contracts: cargo test
Rust lint: cargo fmt --check && cargo clippy -- -D warnings
Security: pnpm audit
Documentation: pnpm docs:validate
CI/docs: pnpm run check:terms

Fix lint and formatting issues before pushing. If you skip a check, explain why in your PR.

Never commit real secrets or bypass security scans with unsafe exceptions.

5. Open a Good Pull Request

Use conventional commit prefixes:

feat: — New features
fix: — Bug fixes
docs: — Documentation
refactor: — Code improvements
test: — Tests
chore: — Maintenance

Every PR must include:

markdown
## Summary

Closes #<issue-number>

- What changed?
- Why was it needed?

## Test plan

- [ ] Ran relevant tests
- [ ] Manually tested the affected flow
- [ ] Added or updated tests

## Screenshots / demo

Include screenshots or a recording for UI changes.
Include API request/response evidence for relevant backend changes.

## Notes for the reviewer

Mention trade-offs, deferred work, or anything important.


Avoid:

PRs without Closes #N.
UI changes without screenshots or recordings.
Unrelated formatting changes.
Unnecessary lockfile changes.
Unapproved new root-level files.

Keep PRs focused on one issue and address review feedback in follow-up commits.

6. Know When to Ask for Help

Ask maintainers before coding if:

Requirements are unclear.
Changes affect multiple packages.
A new dependency is needed.
Public APIs need changing.
Documentation or issue details seem outdated.
7. Follow Code and Accessibility Standards
Prefer TypeScript interface for public props and type for unions.
Avoid any; use unknown where appropriate.
Keep imports organized.
Write comments explaining why, not what.
Run cargo fmt and Clippy for Rust changes.
Give interactive UI elements accessible labels.
Ensure dialogs, forms, and status messages meet accessibility requirements.
8. Handle Errors Correctly

For vault operations:

Use rejection reasons from lib/rejectionReasons.ts.
Use mapContractErrorToRejection for contract errors.
Use mapWalletErrorToRejection for wallet and transaction errors.
Display messages from the rejection explanation catalog.
Use the VAULT_ prefix for backend error codes.

See docs/REJECTION_REASONS.md for details.

9. Get Help
Stuck? Comment on the issue and tag the assignor.
Security vulnerability? Contact maintainers privately.
Proposing a major change? Open a discussion or RFC first.

The golden rule: Keep contributions focused, test your changes, follow project conventions, and communicate with maintainers.

Thanks for helping make VaultQuest better! 🚀
