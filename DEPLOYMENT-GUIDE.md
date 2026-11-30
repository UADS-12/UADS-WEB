# UADS Deployment Checklist (Render)

This project uses SQLite, so deploy with a persistent disk. The included `render.yaml` requests a paid Starter web service and a 1 GB disk. Confirm current hosting charges before proceeding.

## GitHub
1. Open the UADS repository.
2. Add the complete project (all files/folders, including `server.js`, `package.json`, `public/`, test scripts, `render.yaml`, and this guide) to the repository root.
3. Commit to the main branch.

## Render
1. Create a Web Service from the GitHub repository and use the included Blueprint (`render.yaml`) if offered.
2. Review the service and persistent disk charges before creating it.
3. Set environment values in Render's private Environment settings: `ADMIN_EMAIL`, a strong unique `ADMIN_PASSWORD`, `PUBLIC_URL` (the HTTPS Render URL), and `PAYSTACK_SECRET_KEY` (leave unset until test integration is ready).
4. Deploy. Confirm the root homepage and `/app.html` load.

## Important launch blockers
- No production payment configuration. The server only accepts Paystack test keys at this stage.
- Product prices must be set in the admin system before ordering.
- Full API/browser test suite still needs dependencies installed and execution in a network-enabled environment.
- Review policies, security, and backup/restore before accepting real customers.
- Supplier integration and automatic data fulfillment are not implemented.

Do not put passwords, API keys, or secret tokens in GitHub or in chat.
