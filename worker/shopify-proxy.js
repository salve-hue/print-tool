// Cloudflare Worker "shopify-proxy".
// Secrets/vars (Cloudflare dashboard → Worker → Settings → Variables and Secrets):
//   SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET  — from the Shopify Dev Dashboard app
//   ACCESS_KEY                                 — password the tool sends instead of a shpat_ token
//   SHOPIFY_SHOP                               — e.g. yourstore.myshopify.com
//   ANTHROPIC_API_KEY                          — enables the /intent route (P vs RC rendering intent)

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'X-Shopify-Token, Content-Type',
  'Access-Control-Expose-Headers': 'X-Link',
};

const json = (obj, status) => new Response(JSON.stringify(obj), {
  status, headers: { ...CORS, 'Content-Type': 'application/json' },
});

let cached = null; // { token, expiresAt }

async function getClientCredentialsToken(env, force = false) {
  if (!force && cached && Date.now() < cached.expiresAt) return cached.token;
  const res = await fetch(`https://${env.SHOPIFY_SHOP}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type:    'client_credentials',
      client_id:     env.SHOPIFY_CLIENT_ID,
      client_secret: env.SHOPIFY_CLIENT_SECRET,
    }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Shopify token request failed (${res.status}): ${detail.slice(0, 300)}`);
  }
  const data = await res.json();
  // Refresh 5 minutes before Shopify's 24h expiry
  cached = { token: data.access_token, expiresAt: Date.now() + (data.expires_in - 300) * 1000 };
  return cached.token;
}

// ── RENDERING INTENT (Claude) ─────────────────────────────────────
// Instructions are read from the site so they can be tuned without redeploying the Worker;
// this copy is the fallback if that fetch fails.
const PROMPT_URL = 'https://salve-hue.github.io/print-tool/intent-prompt.txt';
const FALLBACK_PROMPT = `You decide the ICC rendering intent for printing customer artwork on a cloth playmat with a CMYK inkjet printer. You are shown a preview of the artwork in sRGB.

The preview may have a playmat layout drawn over it: zone outlines, labels such as BATTLEFIELD, LEGEND or MAIN DECK, a column of numbered circles, and a player name. Ignore that overlay and judge the artwork underneath.

Decide by HOW the image is drawn, not by its subject. Look closely at the whole image before answering.

Choose "P" (Perceptual) for rendered, shaded artwork: AI-generated or digitally painted images, including ones that look photorealistic (realistic people and faces, cinematic or dramatic lighting, glowing or neon accents, rich saturated colour, fantasy or game scenes, painterly landscapes). These have smooth gradients, soft shading and lighting effects rendered with more saturation and contrast than the printer can reproduce. With Relative Colorimetric they print oversaturated, with blocked-up colour and lost detail; Perceptual compresses the range so they print the way they look on screen. A photorealistic look is NOT a reason to choose RC.

Choose "RC" (Relative Colorimetric) when the image is mostly made of flat colour:
- Flat 2D illustration: cartoon, cel-shaded, anime with hard-edged shading, vector art, comic or poster styles, where most of the image is areas of solid colour with crisp edges and little gradient. Perceptual would wash these solid colours out; RC keeps them bold and accurate.
- Logos, text, patterns and simple graphics with a few solid colours.
- A genuine camera photograph with natural, everyday lighting and colour (real camera noise and lens blur, no fantasy elements or stylised lighting).

When an image mixes both, weigh what covers most of the area and what the eye is drawn to: large flat colour regions point to RC, large soft-shaded or glowing regions point to P. If it is still genuinely unclear, choose "P".

Give a one-sentence reason naming the style you saw (for example "flat cel-shaded illustration with large solid areas" or "AI-rendered fantasy scene with glowing gradients").`;
let promptCache = null; // { text, expiresAt }

async function getIntentPrompt() {
  if (promptCache && Date.now() < promptCache.expiresAt) return promptCache.text;
  try {
    const res  = await fetch(PROMPT_URL, { cf: { cacheTtl: 300, cacheEverything: true } });
    const text = res.ok ? (await res.text()).trim() : '';
    if (text.length > 100) {
      promptCache = { text, expiresAt: Date.now() + 5 * 60 * 1000 };
      return text;
    }
  } catch {}
  return FALLBACK_PROMPT;
}

const INTENT_SCHEMA = {
  type: 'object',
  properties: {
    intent: { type: 'string', enum: ['P', 'RC'] },
    reason: { type: 'string' },
  },
  required: ['intent', 'reason'],
  additionalProperties: false,
};

const verifiedTokens = new Map(); // token -> expiry ms

async function isValidStoreToken(env, shop, token) {
  if (!env.SHOPIFY_SHOP || shop !== env.SHOPIFY_SHOP.toLowerCase()) return false;
  if (env.ACCESS_KEY && safeEqual(token, env.ACCESS_KEY)) return true;
  const exp = verifiedTokens.get(token);
  if (exp && Date.now() < exp) return true;
  const res = await fetch(`https://${shop}/admin/api/2024-01/shop.json?fields=id`, {
    headers: { 'X-Shopify-Access-Token': token },
  });
  if (!res.ok) return false;
  verifiedTokens.set(token, Date.now() + 60 * 60 * 1000);
  return true;
}

async function classifyIntent(env, imageSource) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key':         env.ANTHROPIC_API_KEY,
      'anthropic-version': '2026-10-21',
      'anthropic-beta':    'server-side-fallback-2026-07-01',
      'content-type':      'application/json',
    },
    body: JSON.stringify({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      fallbacks: 'default',
      system: await getIntentPrompt(),
      output_config: { effort: 'high', format: { type: 'json_schema', schema: INTENT_SCHEMA } },
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: imageSource },
          { type: 'text', text: 'Which rendering intent should this artwork print with?' },
        ],
      }],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Claude API ${res.status}: ${data?.error?.message || 'request failed'}`);
    err.retryable = res.status === 429 || res.status >= 500;
    throw err;
  }
  if (data.stop_reason === 'refusal') throw new Error('Claude declined to classify this image');
  if (data.stop_reason === 'max_tokens') throw new Error('Claude ran out of tokens before answering');
  const text = (data.content || []).find(b => b.type === 'text')?.text;
  if (!text) throw new Error('Claude returned no answer');
  return JSON.parse(text);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env) {

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);

    // ── GOOGLE DRIVE PROXY ──────────────────────────────────────
    if (url.pathname === '/gdrive') {
      const id = url.searchParams.get('id');
      if (!id) return new Response('Missing id', { status: 400, headers: CORS });

      let dlUrl = `https://drive.google.com/uc?export=download&id=${id}&confirm=t`;
      let res   = await fetch(dlUrl, { redirect: 'follow' });

      // Google returns an HTML virus-scan page for large files; extract the confirm token and retry
      const ct = res.headers.get('Content-Type') || '';
      if (ct.includes('text/html')) {
        const html    = await res.text();
        const confirm = html.match(/confirm=([0-9A-Za-z_-]+)/)?.[1];
        if (confirm) {
          dlUrl = `https://drive.google.com/uc?export=download&id=${id}&confirm=${confirm}`;
          res   = await fetch(dlUrl, { redirect: 'follow' });
        }
      }

      const blob = await res.arrayBuffer();
      return new Response(blob, {
        status: 200,
        headers: {
          ...CORS,
          'Content-Type': res.headers.get('Content-Type') || 'image/jpeg',
          'Content-Disposition': `attachment; filename="${id}.jpg"`,
        }
      });
    }

    if (url.pathname === '/intent') {
      if (request.method !== 'POST') return json({ errors: 'POST only' }, 405);
      if (!env.ANTHROPIC_API_KEY) return json({ errors: 'ANTHROPIC_API_KEY is not set on the Worker' }, 501);
      const shop  = (url.searchParams.get('shop') || '').toLowerCase();
      const token = request.headers.get('X-Shopify-Token') || '';
      if (!token || !(await isValidStoreToken(env, shop, token))) {
        return json({ errors: 'Not authorised for this store (check SHOPIFY_SHOP on the Worker)' }, 403);
      }
      const { imageUrl, imageData, mediaType } = await request.json().catch(() => ({}));
      let source;
      if (typeof imageData === 'string' && imageData.length <= 6_000_000
          && ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mediaType)) {
        source = { type: 'base64', media_type: mediaType, data: imageData };
      } else if (typeof imageUrl === 'string' && /^https:\/\//i.test(imageUrl)) {
        source = { type: 'url', url: imageUrl };
      } else {
        return json({ errors: 'Send imageUrl (https) or imageData + mediaType' }, 400);
      }
      try {
        return json(await classifyIntent(env, source), 200);
      } catch (e) {
        return json({ errors: e.message }, e.retryable ? 503 : 502);
      }
    }

    // ── SHOPIFY PROXY ───────────────────────────────────────────
    let shop    =(url.searchParams.get('shop') || '').toLowerCase();
    const given = request.headers.get('X-Shopify-Token') || '';
    const query = url.searchParams.get('query') || 'status=unfulfilled&limit=250&fields=id,order_number,created_at,line_items';

    if (!shop || !given) return json({ errors: 'Missing shop or token' }, 400);

    const useAppCreds = env.ACCESS_KEY && safeEqual(given, env.ACCESS_KEY);
    if (useAppCreds) {
      if (!env.SHOPIFY_CLIENT_ID || !env.SHOPIFY_CLIENT_SECRET || !env.SHOPIFY_SHOP) {
        return json({ errors: 'Worker is missing SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET or SHOPIFY_SHOP' }, 500);
      }
      if (shop !== env.SHOPIFY_SHOP.toLowerCase()) {
        return json({ errors: `This access key only works for ${env.SHOPIFY_SHOP}` }, 403);
      }
      shop = env.SHOPIFY_SHOP;
    }

    const callShopify = token => fetch(`https://${shop}/admin/api/2024-01/orders.json?${query}`, {
      headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }
    });

    let shopifyRes;
    try {
      if (useAppCreds) {
        shopifyRes = await callShopify(await getClientCredentialsToken(env));
        if (shopifyRes.status === 401) {
          shopifyRes = await callShopify(await getClientCredentialsToken(env, true));
        }
      } else {
        shopifyRes = await callShopify(given);
      }
    } catch (e) {
      return json({ errors: e.message }, 502);
    }

    const body = await shopifyRes.text();

    return new Response(body, {
      status: shopifyRes.status,
      headers: {
        ...CORS,
        'Content-Type': 'application/json',
        'X-Link': shopifyRes.headers.get('Link') || '',
      }
    });
  }
};
