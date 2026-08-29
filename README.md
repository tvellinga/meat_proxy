# Proxy.Shop MVP theme

This repository contains a lightly customized version of Shopify's Dawn theme for the first Proxy.Shop MVP.

## MVP purchase flow

1. The customer selects a shirt variant.
2. The customer enters a required prompt on the product page.
3. The prompt is saved as the Shopify line-item property `Prompt`.
4. Shopify handles checkout, cards, Apple Pay, and Google Pay.
5. Shopify creates the paid order and sends the merchant's new-order notification.
6. The optional paid-order Worker reviews the prompt and writes a production brief and status back to the Shopify order.
7. The operator reads the order, produces the shirt, and fulfills it manually.

The product-page accelerated checkout button is disabled so customers cannot bypass the required prompt. Wallets remain available inside Shopify Checkout.

## Shopify admin setup

1. Create one physical product and add size/color variants.
2. Set the price, inventory policy, shipping weight, product description, and product media.
3. Activate Shopify Payments and enable Apple Pay and Google Pay under **Settings > Payments**.
4. Confirm the merchant email under **Settings > Notifications > Staff notifications** receives new-order alerts.
5. Set fulfillment to manual so an order is never marked fulfilled before the shirt ships.
6. Add shipping rates, taxes, contact information, refund policy, privacy policy, Terms of Sale, and Acceptable Use Policy.
7. Upload this theme and assign the default product template to the shirt product.

Before launch, place a Shopify test order and verify that the prompt appears in the cart, checkout/order record, customer confirmation, and merchant new-order notification.

## Optional LLM connection

The deployable Cloudflare Worker in [`services/order-processor`](services/order-processor) connects the paid order to OpenAI. The browser never calls the model directly: Shopify sends a signed `orders/paid` webhook, the Worker verifies it, reviews the prompt, and adds a production brief plus an approval/review tag to the order.

This keeps payment and staff notifications entirely inside Shopify while keeping the OpenAI key private. See the [order processor setup guide](services/order-processor/README.md) for deployment and Shopify app configuration.

## Intentionally omitted

- AI image generation and image moderation
- Print-on-demand API integration
- Background jobs, database, and private object storage
- Automated attempt counting
- NFT minting

Those capabilities can be added later as a custom Shopify app without replacing this theme.
