# Verification ledger — run 2026-12-09T0658-773f9b

Revision `355da8b04c9b07cecb8eeb4993800bf0f1d2cf820dbbb6c68646fbebe86f8ffc`, local mode, Agent Server 1.66.0, base http://127.0.0.1:18800.

Checks: 25 — pass 25, fail 0, blocked 0, not-run 0, xfail 0, xpass 0. Families: 2.

## Families

| Family | pass | fail | blocked | not-run | xfail | xpass |
|---|---|---|---|---|---|---|
| F33 | 11 | 0 | 0 | 0 | 0 | 0 |
| F34 | 14 | 0 | 0 | 0 | 0 | 0 |

## Checks

| Feature/check | Entry point | Expected → actual | Result | Note | Evidence |
|---|---|---|---|---|---|
| F33.automation-gate | curl with read/write/agent-server tokens | 200/403/401/403/200/422/401 → same | pass |  |  |
| F33.guest | Look around as guest | Guest:read, back to return_to → as expected (guest-off checked later) | pass |  |  |
| F33.guest | stand-in --no-guest | no guest button; POST /auth/guest 404; no Guest row → as expected | pass |  |  |
| F33.invite-redemption | invite links from F34 (Google read, GitHub write) | banner, other buttons hidden, secret off URL, mismatch/unverified refused, right person joins, used link invalid → as expected; note: open links from another page | pass |  |  |
| F33.refused-sign-in | stand-in qa-stranger / nobody | not-member and cancelled pages with Back link → both texts; Back returns to sign-in | pass |  |  |
| F33.seeded-sign-in | Sign in with GitHub as seeded qa-writer | back on return_to, API-key screen, QA Writer:write → as expected; /auth/sign-in when signed in -> / | pass |  |  |
| F33.sign-in-gate | direct URL /settings, /settings/members | 302 to /auth/sign-in?return_to; API 401 → 302 ...return_to=%2Fsettings; /api/settings 401; browser on sign-in | pass |  |  |
| F33.sign-in-page | /auth/sign-in | title, GitHub, Google, guest + note → as expected; /auth/config providers github,google guest true | pass |  |  |
| F33.sign-out | POST /auth/sign-out; restart | 204, next navigation to sign-in; session survives restart → as expected | pass |  |  |
| F33.tokens | POST /auth/token from the page | 3-part token, 15 min, role; ES384 JWKS; HttpOnly cookie → write,3,15; EC P-384 ES384; cookie not readable | pass |  |  |
| F33.write-guard | token without X-OH-Auth; sign-out without header | 403 Cross-site request refused → 403 / forbidden | pass |  |  |
| F34.disable-enable | Disable + Confirm, Enable | Disabled, sign-in refused 403, enable lets in → as expected | pass |  |  |
| F34.github-invite | Invite someone > GitHub | not-found, person card, link shown once, copy, done → as expected; @ ignored; profile link target _blank | pass |  |  |
| F34.google-invite | Invite someone > Google | Create only with an email; link → 0 before email; links made | pass |  |  |
| F34.guest-view | after guest sign-in | read view, Guest marked You → as expected | pass |  |  |
| F34.key-only | /settings/members without sign-in | not-available text, no nav or menu entry → as expected | pass |  |  |
| F34.last-writer | demote own last-writer row | one toast, stays Write → one toast, Write after reload | pass |  |  |
| F34.list | /settings/members as qa-writer | columns, You, login link, statuses, Guest row → as expected (QA Reader signed in from second device) | pass |  |  |
| F34.nav-entry | settings nav Members; command menu members | both reach /settings/members → as expected | pass |  |  |
| F34.pending-invites | Pending invites, Revoke | rows, revoke confirm, redeemed leave list → 3 rows, revoke -> 2, after redemption 0 + No pending invites. | pass |  |  |
| F34.phone | 390 px | fits → insideViewport true | pass |  |  |
| F34.read-view | /settings/members as qa-google (read) | note, 2 columns, no controls; API trimmed, 403s → as expected | pass |  |  |
| F34.role-change | Access select | persists after reload; ends that member's sessions → write after reload; second device 401 after change back to read | pass |  |  |
| F34.session-lost | role lowered from second device while confirmation open | signed-out state within 30 s, controls and dialog gone → as expected | pass |  |  |
| F34.sign-out-everywhere | row sign-out button + Confirm | Last seen; second device 401 → Last seen Just now; 401 | pass |  |  |
