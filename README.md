# UNIQUE AND AUTHORISED DATA SHOP — Master Website

This is the consolidated UADS website source.

## Structure
- `server.js` — Express + SQLite backend and API routes
- `public/index.html` — customer-facing homepage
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
