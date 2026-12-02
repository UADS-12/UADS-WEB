# UNIQUE AND AUTHORISED DATA SHOP — Master Website

This is the consolidated UADS website source.

## Structure
- `server.js` — Express + SQLite backend and API routes
- `public/index.html` — customer-facing homepage
- `public/games.html` — free UADS Play Games page with 12 playable mini-games
- `public/app.html` — customer account, order, support, refund, dispute and admin interface
- `package.json` — runtime dependencies and test commands
- `*-static-test.js`, `*-sql-test.js` — source and SQLite smoke checks
- `IMPLEMENTATION-REPORT.md` — verified status and remaining launch blockers

## Requirements
- Node.js 22.13 or newer
- Install dependencies with `npm install`
- Run checks with `npm test`
- Start locally with `npm start`

Do not use live payment credentials during testing. Store all secrets in server environment variables; never put them in browser files or share them in chat. Supplier integration and automatic data delivery remain intentionally postponed until the core website has passed end-to-end testing.


## Delivery speed tracking
See `DELIVERY-SPEED-TRACKING-IMPLEMENTATION.md`. It tracks verified payment-to-delivery duration and manual processing time in the admin and customer order tracking screens. Supplier-specific timing remains unavailable until a supplier is connected.


Admin login is intentionally not linked from public customer navigation or footer. Administrator access is available by direct URL only: `/app.html#admin`. Hiding the link is not a security control; admin authentication and authorization must remain enforced by the server.


See `ADMIN-LOGIN-AND-DASHBOARD-UPDATE.md` for the updated administrator login and dashboard inventory. Admin access remains private and direct: `/app.html#admin`.


See `ADMIN-SECURITY-AND-REPORTS-UPDATE.md` for two-step admin login, password change, net profit report, CSV exports, attention alerts, activity log and customer receipts.

## UADS Play Games
The free Play Games page is available at `/games.html` and is linked from the public homepage and customer account header. It includes twelve browser-based mini-games. Scores are stored only in the player’s browser; there are no cash prizes, payments, or server-side score claims.
