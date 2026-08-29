# Paid-order prompt processor

This Cloudflare Worker connects the Shopify product prompt to OpenAI without exposing either service's credentials in the storefront.

For each verified `orders/paid` webhook, it:

1. Confirms Shopify's HMAC signature against the raw request body.
2. Confirms the event came from the configured `.myshopify.com` store.
3. Finds the `Prompt` line-item property.
4. Runs the prompt through `omni-moderation-latest` and a structured OpenAI review.
5. Appends the production brief and review status to the Shopify order note.
6. Adds `proxy-prompt-processed` plus either `proxy-prompt-approved` or `proxy-prompt-needs-review` to the order.

The Worker returns `200` immediately after authenticating and parsing the webhook, then performs API calls in the background so Shopify does not time out. The original prompt always remains on the Shopify line item, so the merchant still has a manual fallback if background processing fails.

## Local development

Requirements: Node.js 20+ and a Cloudflare account.

```sh
npm install
cp .dev.vars.example .dev.vars
npm test
npm run dev
```

Fill `.dev.vars` locally. It is ignored by Git.

## Required secrets

- `OPENAI_API_KEY`: a project-scoped OpenAI API key.
- `SHOPIFY_CLIENT_ID`: the app client ID from Shopify's Dev Dashboard.
- `SHOPIFY_CLIENT_SECRET`: the app client secret. Shopify also uses it to sign webhooks.
- `SHOPIFY_STORE_DOMAIN`: the permanent store domain, such as `example.myshopify.com`.

`OPENAI_MODEL` defaults to `gpt-5.4-mini`. `SHOPIFY_API_VERSION` defaults to `2026-07`; both are non-secret values in `wrangler.jsonc`.

Set production secrets without putting them in shell history or this repository:

```sh
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put SHOPIFY_CLIENT_ID
npx wrangler secret put SHOPIFY_CLIENT_SECRET
npx wrangler secret put SHOPIFY_STORE_DOMAIN
npm run deploy
```

The deployed endpoints are:

- `GET /health`
- `POST /webhooks/orders-paid`

## Shopify setup

1. Create an app for your store in Shopify's Dev Dashboard. The app and store must belong to the same Shopify organization for this own-store MVP.
2. Add only the `write_orders` Admin API scope to the app version. Shopify documents that a write scope includes read access.
3. Release the app version, install it on the store, and approve the scope.
4. Subscribe the app to `orders/paid` using JSON-over-HTTPS delivery and the deployed Worker URL ending in `/webhooks/orders-paid`.
5. Copy the app client ID and client secret from **Settings** into the Worker secrets.
6. Place a Shopify test order, mark it paid if necessary, and confirm the order receives the note and tags.

The Worker exchanges the client credentials for a short-lived Shopify access token and refreshes it automatically. Shopify does not show or require a manually copied Admin API token for this flow.

Do not paste either API key into Liquid, theme JavaScript, product metadata, or a GitHub secret that can be read by storefront build code.

## MVP limitation

This version intentionally has no database or queue. It uses a Shopify order tag and a delivery marker in the order note to make normal webhook retries effectively idempotent. A later production-hardening pass should add a durable queue/dead-letter path and reconciliation job so a background provider outage can retry automatically.
