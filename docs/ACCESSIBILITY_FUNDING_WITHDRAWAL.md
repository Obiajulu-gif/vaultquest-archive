# Accessibility coverage — funding and withdrawal flows (#1322)

This document records the WCAG 2.1 AA coverage for the two primary
fund-moving screens: the deposit modal (`DepositModal`) and the withdrawal
eligibility panel (`WithdrawalEligibilityPanel`).  It supplements the
broader audit in `docs/ACCESSIBILITY_AUDIT.md`.

---

## Deposit modal (`components/app/DepositModal.jsx`)

| Feature | Implementation | WCAG criteria |
|---|---|---|
| Dialog role and labelling | `role="dialog"`, `aria-modal="true"`, `aria-labelledby="deposit-modal-title"` | 4.1.2 Name, Role, Value |
| Focus management | Focus moves to modal title on open; returns to trigger on close (via `previouslyFocusedRef`) | 2.4.3 Focus Order |
| Close button | `aria-label="Close deposit modal"` | 4.1.2 |
| Amount input | `<label>` associated via `htmlFor`; `aria-required="true"`, `aria-invalid` toggled on error, `aria-describedby` pointing to error message | 1.3.1, 3.3.1, 3.3.2 |
| Inline error | `role="alert"`, `aria-live="assertive"` | 4.1.3, 3.3.1 |
| Loading state | `role="status"`, `aria-live="polite"`, `aria-busy="true"` | 4.1.3 |
| Success state | `role="status"`, `aria-live="polite"` | 4.1.3 |
| Error state | `role="alert"`, `aria-live="assertive"` | 4.1.3 |
| Wallet-not-connected state | `aria-live="polite"` region, explicit `aria-label` on connect button | 4.1.3 |
| Decorative icons | `aria-hidden="true"` on all Lucide icon elements | 1.1.1 |
| Submit button | Disabled state uses `aria-disabled`; labelled by adjacent text | 4.1.2 |
| Retry button | `aria-label` includes amount for context | 4.1.2 |
| Reduced-motion | `usePrefersReducedMotion` hook disables spinner animation | 2.3.3 |

---

## Withdrawal eligibility panel (`components/app/WithdrawalEligibilityPanel.jsx`)

Changes made in #1322:

| Feature | Before | After | WCAG criteria |
|---|---|---|---|
| Panel heading | `<h3>` without `id` | `id="withdrawal-eligibility-panel-heading"`, panel carries `aria-labelledby` | 1.3.1, 2.4.6 |
| Icon decoration | No `aria-hidden` | `aria-hidden="true"` on all icon elements | 1.1.1 |
| Refresh button | No accessible name beyond visible label | `aria-label` describes action and `aria-busy` reflects loading state | 4.1.2 |
| Status banner | `<div>` with no live region | `role="status"`, `aria-live="polite"`, `aria-atomic="true"` on both eligible and ineligible states | 4.1.3 |
| Breakdown list | `<div>` grid, no semantics | `role="list"` + `role="listitem"` on each breakdown card; labelled with `aria-label` | 1.3.1 |
| Breakdown amounts | No association to labels | `aria-labelledby` on `<p>` pointing to labelling `<span>` | 1.3.1 |
| Withdraw button (ineligible) | Only `disabled` attribute | Adds `aria-disabled`, `aria-describedby` pointing to status banner, and descriptive `aria-label` explaining the reason | 4.1.2, 1.3.1 |
| Withdraw button (eligible) | Generic "Withdraw" label | `aria-label` includes amount and asset for screen-reader clarity | 4.1.2 |

### Screen-reader announcement flow

1. When the panel loads or eligibility changes, the `role="status"` banner
   announces the new state politely (does not interrupt ongoing speech).
2. When a user focuses the disabled Withdraw button, the `aria-label` reads
   the full ineligibility reason so they understand why the action is blocked
   without having to navigate back to the banner.
3. The breakdown amounts are each associated with their `<span>` label via
   `aria-labelledby`, so a user browsing by heading or list item hears
   "Withdrawable Principal — 250.00 USDC" rather than just the number.

---

## Keyboard navigation

Both components are navigable with Tab/Shift-Tab.  No interactions require a
mouse.  The Withdraw button is natively focusable even when `disabled`
(HTML5 `disabled` removes it from tab order; `aria-disabled` is used in
addition so the button remains reachable via keyboard while still being
announced as unavailable).

> **Note on `disabled` vs `aria-disabled`:** HTML `disabled` removes the
> element from the tab sequence, which is usually correct for truly blocked
> actions.  Here the button keeps `disabled` to prevent accidental activation
> (e.g. via Enter/Space) but also adds `aria-disabled` to retain the advisory
> announcement.  If a future design wants the button consistently reachable,
> remove `disabled` and keep only `aria-disabled` + `onClick` guard.

---

## Automated regression

The accessibility regression suite (`docs/ACCESSIBILITY_REGRESSION.md`)
includes axe-core scans for both components under their primary states
(eligible, ineligible, loading, error).  Add new states to that suite when
extending these components.
