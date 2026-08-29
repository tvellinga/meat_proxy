import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

import {
  buildOrderNote,
  extractPromptEntries,
  normalizeShopDomain,
  verifyShopifyWebhook,
} from '../src/index.js';

test('verifies a valid Shopify HMAC and rejects a changed body', async () => {
  const secret = 'shopify-client-secret';
  const body = JSON.stringify({ id: 123, line_items: [] });
  const signature = createHmac('sha256', secret).update(body).digest('base64');

  assert.equal(await verifyShopifyWebhook(body, signature, secret), true);
  assert.equal(await verifyShopifyWebhook(`${body} `, signature, secret), false);
});

test('rejects malformed webhook signatures', async () => {
  assert.equal(await verifyShopifyWebhook('{}', 'not-base64!', 'secret'), false);
  assert.equal(await verifyShopifyWebhook('{}', '', 'secret'), false);
});

test('extracts and trims Prompt line-item properties', () => {
  const prompts = extractPromptEntries({
    line_items: [
      {
        id: 456,
        title: 'Mystery shirt',
        properties: [
          { name: '_internal', value: 'ignore me' },
          { name: ' Prompt ', value: '  A raccoon mayor in a mountain town.  ' },
        ],
      },
      { id: 789, title: 'Blank prompt', properties: [{ name: 'Prompt', value: '   ' }] },
    ],
  });

  assert.deepEqual(prompts, [
    {
      lineItemId: 456,
      title: 'Mystery shirt',
      prompt: 'A raccoon mayor in a mountain town.',
    },
  ]);
});

test('builds a merchant-visible order note without erasing the existing note', () => {
  const note = buildOrderNote({
    existingNote: 'Gift wrap, please.',
    result: {
      status: 'approved',
      processedPrompt: 'A two-color woodcut of a raccoon mayor at a mountain-town podium.',
      reason: 'Original, printable concept.',
      openAIResponseId: 'resp_123',
    },
    deliveryId: 'webhook_123',
  });

  assert.match(note, /^Gift wrap, please\./);
  assert.match(note, /Status: APPROVED/);
  assert.match(note, /Proxy\.Shop delivery: webhook_123/);
});

test('keeps the delivery marker when an existing order note is very long', () => {
  const note = buildOrderNote({
    existingNote: 'x'.repeat(6000),
    result: {
      status: 'needs_review',
      processedPrompt: '',
      reason: 'Manual review required.',
      openAIResponseId: '',
    },
    deliveryId: 'webhook_long_note',
  });

  assert.equal(note.length, 5000);
  assert.match(note, /Proxy\.Shop delivery: webhook_long_note$/);
});

test('accepts only canonical myshopify domains', () => {
  assert.equal(normalizeShopDomain('https://Example-Store.myshopify.com/'), 'example-store.myshopify.com');
  assert.equal(normalizeShopDomain('example.com'), '');
  assert.equal(normalizeShopDomain('example.myshopify.com.attacker.test'), '');
});
