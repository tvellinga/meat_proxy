const OPENAI_API_ROOT = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = 'gpt-5.4-mini';
const DEFAULT_SHOPIFY_API_VERSION = '2026-07';
const PROCESSED_TAG = 'proxy-prompt-processed';
const MAX_NOTE_LENGTH = 5000;
const SHOPIFY_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

let cachedShopifyToken = {
  accessToken: '',
  expiresAt: 0,
};

const PROMPT_REVIEW_INSTRUCTIONS = `You prepare customer prompts for a manually fulfilled novelty T-shirt shop.

Return "approved" when the request can safely and practically become an original shirt design. Rewrite it as a concise, print-ready visual brief while preserving the customer's intent.

Return "needs_review" when the request includes a real person, brand, trademark, copyrighted character, hateful or harassing content, graphic violence, illegal activity, sexual content involving minors, or anything else that requires a human decision. Do not reproduce disallowed details in the processed prompt.

Do not add names, brands, copyrighted characters, personal data, or claims that the customer did not provide. Keep the reason short and suitable for a merchant's private order note.`;

const PROMPT_REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['approved', 'needs_review'],
    },
    processed_prompt: {
      type: 'string',
    },
    reason: {
      type: 'string',
    },
  },
  required: ['status', 'processed_prompt', 'reason'],
  additionalProperties: false,
};

export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true, configured: hasRuntimeConfiguration(env) });
    }

    if (request.method !== 'POST' || url.pathname !== '/webhooks/orders-paid') {
      return new Response('Not found', { status: 404 });
    }

    if (!env.SHOPIFY_CLIENT_SECRET) {
      console.error('SHOPIFY_CLIENT_SECRET is not configured.');
      return new Response('Service unavailable', { status: 503 });
    }

    const rawBody = await request.arrayBuffer();
    const signature = request.headers.get('x-shopify-hmac-sha256') || '';

    if (!(await verifyShopifyWebhook(rawBody, signature, env.SHOPIFY_CLIENT_SECRET))) {
      return new Response('Unauthorized', { status: 401 });
    }

    if (request.headers.get('x-shopify-topic') !== 'orders/paid') {
      return new Response('Unsupported webhook topic', { status: 400 });
    }

    const webhookShop = normalizeShopDomain(request.headers.get('x-shopify-shop-domain'));
    const configuredShop = normalizeShopDomain(env.SHOPIFY_STORE_DOMAIN);

    if (!webhookShop || webhookShop !== configuredShop) {
      return new Response('Unexpected shop', { status: 403 });
    }

    let order;
    try {
      order = JSON.parse(new TextDecoder().decode(rawBody));
    } catch {
      return new Response('Invalid JSON', { status: 400 });
    }

    const orderId = getShopifyOrderId(order);
    if (!orderId) {
      return new Response('Order ID missing', { status: 400 });
    }

    const deliveryId = request.headers.get('x-shopify-webhook-id') || `order-${order.id}`;

    context.waitUntil(
      processPaidOrder({ order, orderId, deliveryId, shop: webhookShop, env }).catch((error) => {
        console.error('Paid-order prompt processing failed.', {
          orderId,
          deliveryId,
          message: error instanceof Error ? error.message : String(error),
        });
      }),
    );

    return new Response('Accepted', { status: 200 });
  },
};

async function processPaidOrder({ order, orderId, deliveryId, shop, env }) {
  assertRuntimeConfiguration(env);

  const currentOrder = await fetchOrderState({ orderId, shop, env });
  const deliveryMarker = `Proxy.Shop delivery: ${deliveryId}`;

  if (currentOrder.tags.includes(PROCESSED_TAG) || currentOrder.note.includes(deliveryMarker)) {
    return;
  }

  const prompts = extractPromptEntries(order);
  let result;

  if (prompts.length === 0) {
    result = {
      status: 'needs_review',
      processedPrompt: '',
      reason: 'No Prompt line-item property was found on the paid order.',
      openAIResponseId: '',
    };
  } else if (prompts.length > 1) {
    result = {
      status: 'needs_review',
      processedPrompt: '',
      reason: 'This order contains multiple custom prompts and needs manual routing.',
      openAIResponseId: '',
    };
  } else {
    result = await reviewPromptWithOpenAI({
      prompt: prompts[0].prompt,
      orderId,
      env,
    });
  }

  const note = buildOrderNote({
    existingNote: currentOrder.note,
    result,
    deliveryId,
  });
  const statusTag = result.status === 'approved' ? 'proxy-prompt-approved' : 'proxy-prompt-needs-review';

  await saveOrderResult({
    orderId,
    note,
    tags: [PROCESSED_TAG, statusTag],
    shop,
    env,
  });
}

async function reviewPromptWithOpenAI({ prompt, orderId, env }) {
  const moderation = await openAIRequest('/moderations', env.OPENAI_API_KEY, {
    model: 'omni-moderation-latest',
    input: prompt,
  });

  if (moderation.results?.[0]?.flagged) {
    return {
      status: 'needs_review',
      processedPrompt: '',
      reason: 'The automated safety check flagged this prompt for human review.',
      openAIResponseId: moderation.id || '',
    };
  }

  const response = await openAIRequest('/responses', env.OPENAI_API_KEY, {
    model: env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
    store: false,
    safety_identifier: `shop_${(await sha256Hex(orderId)).slice(0, 48)}`,
    input: [
      {
        role: 'developer',
        content: PROMPT_REVIEW_INSTRUCTIONS,
      },
      {
        role: 'user',
        content: prompt,
      },
    ],
    text: {
      format: {
        type: 'json_schema',
        name: 'shirt_prompt_review',
        strict: true,
        schema: PROMPT_REVIEW_SCHEMA,
      },
      verbosity: 'low',
    },
    reasoning: { effort: 'low' },
    max_output_tokens: 600,
  });

  const outputText = getResponseOutputText(response);
  if (!outputText) {
    throw new Error('OpenAI returned no output text.');
  }

  let parsed;
  try {
    parsed = JSON.parse(outputText);
  } catch {
    throw new Error('OpenAI returned invalid structured output.');
  }

  if (!['approved', 'needs_review'].includes(parsed.status)) {
    throw new Error('OpenAI returned an unsupported review status.');
  }

  return {
    status: parsed.status,
    processedPrompt: cleanText(parsed.processed_prompt, 1600),
    reason: cleanText(parsed.reason, 500),
    openAIResponseId: response.id || '',
  };
}

async function openAIRequest(path, apiKey, body) {
  const response = await fetch(`${OPENAI_API_ROOT}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`OpenAI request failed (${response.status}): ${safeApiError(data)}`);
  }

  return data;
}

async function fetchOrderState({ orderId, shop, env }) {
  const data = await shopifyGraphQL({
    shop,
    env,
    query: `
      query ProxyOrderState($id: ID!) {
        order(id: $id) {
          id
          note
          tags
        }
      }
    `,
    variables: { id: orderId },
  });

  if (!data.order) {
    throw new Error('Shopify order was not found.');
  }

  return {
    note: data.order.note || '',
    tags: Array.isArray(data.order.tags) ? data.order.tags : [],
  };
}

async function saveOrderResult({ orderId, note, tags, shop, env }) {
  const data = await shopifyGraphQL({
    shop,
    env,
    query: `
      mutation SaveProxyPromptResult($input: OrderInput!, $id: ID!, $tags: [String!]!) {
        orderUpdate(input: $input) {
          order { id }
          userErrors { field message }
        }
        tagsAdd(id: $id, tags: $tags) {
          node { id }
          userErrors { field message }
        }
      }
    `,
    variables: {
      input: { id: orderId, note },
      id: orderId,
      tags,
    },
  });

  const userErrors = [
    ...(data.orderUpdate?.userErrors || []),
    ...(data.tagsAdd?.userErrors || []),
  ];

  if (userErrors.length > 0) {
    throw new Error(`Shopify rejected the order update: ${userErrors.map((error) => error.message).join('; ')}`);
  }
}

async function shopifyGraphQL({ shop, env, query, variables }) {
  const apiVersion = /^\d{4}-\d{2}$/.test(env.SHOPIFY_API_VERSION || '')
    ? env.SHOPIFY_API_VERSION
    : DEFAULT_SHOPIFY_API_VERSION;
  const response = await fetch(`https://${shop}/admin/api/${apiVersion}/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': await getShopifyAccessToken({ shop, env }),
    },
    body: JSON.stringify({ query, variables }),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Shopify Admin API request failed (${response.status}).`);
  }
  if (payload.errors?.length) {
    throw new Error(`Shopify GraphQL error: ${payload.errors.map((error) => error.message).join('; ')}`);
  }

  return payload.data || {};
}

async function getShopifyAccessToken({ shop, env }) {
  if (cachedShopifyToken.accessToken && Date.now() < cachedShopifyToken.expiresAt) {
    return cachedShopifyToken.accessToken;
  }

  const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env.SHOPIFY_CLIENT_ID,
      client_secret: env.SHOPIFY_CLIENT_SECRET,
    }),
  });
  const payload = await response.json().catch(() => ({}));

  if (!response.ok || !payload.access_token) {
    throw new Error(`Shopify token exchange failed (${response.status}).`);
  }

  const expiresInSeconds = Number(payload.expires_in) || 86_399;
  cachedShopifyToken = {
    accessToken: payload.access_token,
    expiresAt: Date.now() + expiresInSeconds * 1000 - SHOPIFY_TOKEN_REFRESH_BUFFER_MS,
  };

  return cachedShopifyToken.accessToken;
}

export async function verifyShopifyWebhook(rawBody, signature, secret) {
  if (!signature || !secret) return false;

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const decodedSignature = Uint8Array.from(atob(signature), (character) => character.charCodeAt(0));
    return crypto.subtle.verify('HMAC', key, decodedSignature, toArrayBuffer(rawBody));
  } catch {
    return false;
  }
}

export function extractPromptEntries(order) {
  const entries = [];

  for (const lineItem of order?.line_items || []) {
    const property = (lineItem.properties || []).find(
      (candidate) => String(candidate?.name || '').trim().toLowerCase() === 'prompt',
    );
    const prompt = cleanText(property?.value, 1000);

    if (prompt) {
      entries.push({
        lineItemId: lineItem.id,
        title: cleanText(lineItem.title, 200),
        prompt,
      });
    }
  }

  return entries;
}

export function buildOrderNote({ existingNote = '', result, deliveryId }) {
  const lines = [
    'Proxy.Shop automated prompt result',
    `Status: ${result.status === 'approved' ? 'APPROVED' : 'NEEDS REVIEW'}`,
  ];

  if (result.processedPrompt) lines.push(`Production brief: ${result.processedPrompt}`);
  if (result.reason) lines.push(`Reason: ${result.reason}`);
  if (result.openAIResponseId) lines.push(`OpenAI response: ${result.openAIResponseId}`);
  lines.push(`Proxy.Shop delivery: ${deliveryId}`);

  const automationNote = lines.join('\n');
  const trimmedExistingNote = existingNote.trim();
  if (!trimmedExistingNote) return automationNote.slice(0, MAX_NOTE_LENGTH);

  const separator = '\n\n';
  const availableExistingLength = Math.max(0, MAX_NOTE_LENGTH - automationNote.length - separator.length);
  return `${trimmedExistingNote.slice(0, availableExistingLength)}${separator}${automationNote}`;
}

export function normalizeShopDomain(value) {
  const domain = String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain) ? domain : '';
}

function getShopifyOrderId(order) {
  if (typeof order?.admin_graphql_api_id === 'string' && order.admin_graphql_api_id.startsWith('gid://shopify/Order/')) {
    return order.admin_graphql_api_id;
  }
  return order?.id ? `gid://shopify/Order/${order.id}` : '';
}

function getResponseOutputText(response) {
  if (typeof response.output_text === 'string') return response.output_text;

  for (const output of response.output || []) {
    for (const content of output.content || []) {
      if (content.type === 'output_text' && typeof content.text === 'string') return content.text;
    }
  }

  return '';
}

function hasRuntimeConfiguration(env) {
  return Boolean(
    env.OPENAI_API_KEY &&
      env.SHOPIFY_CLIENT_ID &&
      env.SHOPIFY_CLIENT_SECRET &&
      normalizeShopDomain(env.SHOPIFY_STORE_DOMAIN),
  );
}

function assertRuntimeConfiguration(env) {
  if (!hasRuntimeConfiguration(env)) {
    throw new Error('One or more required runtime secrets are missing.');
  }
}

function cleanText(value, maxLength) {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLength);
}

function safeApiError(payload) {
  return cleanText(payload?.error?.message || 'Unknown API error', 300);
}

function toArrayBuffer(value) {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return new TextEncoder().encode(String(value)).buffer;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}
