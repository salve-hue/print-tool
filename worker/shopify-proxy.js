// Cloudflare Worker "shopify-proxy".
// Secrets/vars (Cloudflare dashboard → Worker → Settings → Variables and Secrets):
//   SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET  — from the Shopify Dev Dashboard app
//   ACCESS_KEY                                 — password the tool sends instead of a shpat_ token
//   SHOPIFY_SHOP                               — e.g. yourstore.myshopify.com
//   ANTHROPIC_API_KEY                          — enables /prep (intent, tone, fit) and /intent (P vs RC only)
// Bindings:
//   READY_FILES                                — private R2 bucket of ready-made print files, served by /ready/<file>
//                                                only to callers with ACCESS_KEY or a valid store token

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
const promptCache = new Map(); // url -> { text, expiresAt }

async function getPrompt(url, fallback) {
  const hit = promptCache.get(url);
  if (hit && Date.now() < hit.expiresAt) return hit.text;
  try {
    const res  = await fetch(url, { cf: { cacheTtl: 300, cacheEverything: true } });
    const text = res.ok ? (await res.text()).trim() : '';
    if (text.length > 100) {
      promptCache.set(url, { text, expiresAt: Date.now() + 5 * 60 * 1000 });
      return text;
    }
  } catch {}
  return fallback;
}

// ── PRINT PREP (Claude) ───────────────────────────────────────────
// One check per print file: rendering intent (P/RC/S), small tone corrections, and the box that must
// stay visible if the file is cropped to the mat. Instructions are read from the site (fallback below).
const PREP_PROMPT_URL = 'https://salve-hue.github.io/print-tool/prep-prompt.txt';
const FALLBACK_PREP_PROMPT = `You prepare customer artwork for printing on a cloth playmat with a CMYK inkjet printer. You see an sRGB preview of the print file plus measurements of its brightness and colour. Make three decisions: the ICC rendering intent, small tone corrections, and which part of the image must stay visible if the file has to be cropped to the mat's shape. A print operator reviews the results, so be accurate rather than bold.

The image may have a playmat layout drawn on it: zone outlines, labels such as BATTLEFIELD, LEGEND or MAIN DECK, a column of numbered circles, and a player name. Ignore that overlay when judging the artwork, but treat it as important content when deciding what must stay visible.

## 1. Rendering intent

Decide by HOW the image is drawn, not by its subject. Look closely at the whole image.

"P" (Perceptual) for rendered, shaded artwork: AI-generated or digitally painted images, including photorealistic ones (realistic people and faces, cinematic or dramatic lighting, glowing or neon accents, rich saturated colour, fantasy or game scenes, painterly landscapes). Their smooth gradients and lighting go beyond what the printer can reproduce; Relative Colorimetric prints them oversaturated with blocked-up colour, while Perceptual compresses the range so they look the way they do on screen. A photorealistic look is NOT a reason to choose RC.

"RC" (Relative Colorimetric) when the image is mostly flat colour and the colours are strong:
- Flat 2D illustration: cartoon, cel-shaded, anime with hard-edged shading, vector, comic or poster styles: mostly solid colour areas with crisp edges and little gradient. Perceptual would wash these out; RC keeps them bold and accurate.
- Logos, text, patterns and simple graphics.
- A genuine camera photograph with natural, everyday lighting and colour (real camera noise and lens blur, no fantasy elements or stylised lighting).

"S" (Saturation) for flat graphics or flat illustration whose colours are light, pale, pastel or muted overall, where even RC would print them faint and lifeless. Saturation pushes colours toward the most vivid the printer can make, at the cost of exact hues. Do not choose S for skin tones, photographs, shaded or rendered art, or anything with colours that must match exactly (brand logos, team colours). If a flat image already has strong colours, choose RC.

When an image mixes styles, weigh what covers most of the area and what the eye is drawn to. If still genuinely unclear between P and RC, choose P.

intent_reason: one sentence naming the style you saw (for example "flat cel-shaded illustration with large solid areas" or "pale pastel vector art with flat fills").

## 2. Tone corrections

Some files have a whitish haze: the darkest parts are lifted to grey, contrast is low, and colours look milky. Printing (especially with Perceptual) makes this worse. You may ask for small corrections. Most files need none; return zeros when the image already has real darks and good contrast. Never change the character of the art.

The measurements are luminance on a 0–255 scale: dark05 is the level the darkest 0.5% of pixels fall under, dark2 the darkest 2%, median the middle, light2 and light05 the brightest 2% and 0.5%. saturation is average colour saturation in percent.

- haze (0 to 1): how much of the lift in the darks to remove, by moving the black point down to true black. The tool sets the new black point to haze × (dark05 − 3) and keeps the median at the same brightness, so only the darks deepen. Use it when the image should have deep darks (shadows, outlines, night scenes, dark backgrounds) but dark05 is well above 15 and the darks look grey. Keep it at 0 to 0.3 for art that is light on purpose: pastel, watercolour, high-key, foggy or misty scenes, or soft vintage looks.
- contrast (−10 to +20): a gentle midtone S-curve. +5 to +12 for flat, low-contrast images, slightly more when the intent is P because Perceptual prints flatter. 0 when contrast is already good. Negative only for harsh images that will block up in print.
- vibrance (−15 to +20): boosts muted colours more than strong ones. +5 to +12 for dull, milky colour, especially under P. 0 when colours are already rich. Negative (−5 to −10) only for very saturated neon art that will print RC.

tone_reason: one sentence on what you saw and why (or "no correction needed").

## 3. Subject for fitting

The user message says whether the file already matches the mat's shape.

If it matches, return the whole image as the subject box (0, 0, width, height), extend_ok false, and fit_reason "fits the mat".

If it doesn't, the file will be cropped to the mat's shape, and the message gives the size of that crop window on this preview. Return, in pixels of this preview, a box around everything that must stay on the mat: the main subject or subjects, whole faces and heads with a little headroom, hands and key props, and any text, names, logos or layout zones. Leave out background that can be lost. Make the box tight but don't clip anything important.

extend_ok: if the important content is too big for the crop window, the tool can instead keep it and fill the rest of the mat with a blurred, stretched copy of the image. Say true only if the edges that would be extended are soft or simple (sky, plain or gradient backgrounds, bokeh, smooth colour) so the blurred fill will blend; false for busy, detailed or patterned edges.

fit_reason: one sentence describing what you kept and why.`;

const PREP_SCHEMA = {
  type: 'object',
  properties: {
    intent:        { type: 'string', enum: ['P', 'RC', 'S'] },
    intent_reason: { type: 'string' },
    haze:          { type: 'number' },
    contrast:      { type: 'number' },
    vibrance:      { type: 'number' },
    tone_reason:   { type: 'string' },
    subject: {
      type: 'object',
      properties: {
        left: { type: 'integer' }, top: { type: 'integer' }, right: { type: 'integer' }, bottom: { type: 'integer' },
      },
      required: ['left', 'top', 'right', 'bottom'],
      additionalProperties: false,
    },
    extend_ok:  { type: 'boolean' },
    fit_reason: { type: 'string' },
  },
  required: ['intent', 'intent_reason', 'haze', 'contrast', 'vibrance', 'tone_reason', 'subject', 'extend_ok', 'fit_reason'],
  additionalProperties: false,
};

const num = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0));

// Built only from numbers, so nothing the page sends is passed to Claude as free text.
function prepMessage(b, w, h) {
  const s = b.stats || {};
  const r = v => Math.round(num(v, 0, 255));
  const lines = [
    `Preview size: ${w} x ${h} px.`,
    `Measurements: dark05 ${r(s.dark05)}, dark2 ${r(s.dark2)}, median ${r(s.median)}, light2 ${r(s.light2)}, light05 ${r(s.light05)}, saturation ${Math.round(num(s.saturation, 0, 100))}%.`,
  ];
  const aspect = Number(b.fit?.aspect);
  const m = String(b.fit?.mat || '').match(/^(\d{1,2}(?:\.\d+)?)" x (\d{1,2}(?:\.\d+)?)"$/);
  if (aspect > 0.2 && aspect < 5) {
    const tall = w / h < aspect;
    const cw = tall ? w : Math.round(h * aspect), ch = tall ? Math.round(w / aspect) : h;
    lines.push(`Mat fit: this file does not match the shape of the ${m ? `${m[1]}" x ${m[2]}"` : ''} mat; it is too ${tall ? 'tall' : 'wide'}. Cropping to the mat's shape keeps a ${cw} x ${ch} px window of this preview, which can slide ${tall ? 'up or down' : 'left or right'} to fit the subject.`);
  } else {
    lines.push('Mat fit: the file already matches the mat shape; no crop needed.');
  }
  lines.push('Make the three decisions.');
  return lines.join('\n');
}

function cleanPrep(r, w, h) {
  const s = r.subject || {};
  let left = num(s.left, 0, w), right = num(s.right, 0, w), top = num(s.top, 0, h), bottom = num(s.bottom, 0, h);
  if (right <= left) { left = 0; right = w; }
  if (bottom <= top) { top = 0; bottom = h; }
  return {
    intent:        r.intent,
    intent_reason: String(r.intent_reason || ''),
    haze:          num(r.haze, 0, 1),
    contrast:      num(r.contrast, -10, 20),
    vibrance:      num(r.vibrance, -15, 20),
    tone_reason:   String(r.tone_reason || ''),
    subject:       { left, top, right, bottom },
    extend_ok:     r.extend_ok === true,
    fit_reason:    String(r.fit_reason || ''),
  };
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

async function askClaude(env, system, content, schema) {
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
      system,
      output_config: { effort: 'high', format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content }],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Claude API ${res.status}: ${data?.error?.message || 'request failed'}`);
    err.retryable = res.status === 429 || res.status >= 500;
    throw err;
  }
  if (data.stop_reason === 'refusal') throw new Error('Claude declined to check this image');
  if (data.stop_reason === 'max_tokens') throw new Error('Claude ran out of tokens before answering');
  const text = (data.content || []).find(b => b.type === 'text')?.text;
  if (!text) throw new Error('Claude returned no answer');
  return JSON.parse(text);
}

const classifyIntent = async (env, imageSource) => askClaude(env, await getPrompt(PROMPT_URL, FALLBACK_PROMPT), [
  { type: 'image', source: imageSource },
  { type: 'text', text: 'Which rendering intent should this artwork print with?' },
], INTENT_SCHEMA);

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

    if (url.pathname === '/prep') {
      if (request.method !== 'POST') return json({ errors: 'POST only' }, 405);
      if (!env.ANTHROPIC_API_KEY) return json({ errors: 'ANTHROPIC_API_KEY is not set on the Worker' }, 501);
      const shop  = (url.searchParams.get('shop') || '').toLowerCase();
      const token = request.headers.get('X-Shopify-Token') || '';
      if (!token || !(await isValidStoreToken(env, shop, token))) {
        return json({ errors: 'Not authorised for this store (check SHOPIFY_SHOP on the Worker)' }, 403);
      }
      const body = await request.json().catch(() => ({}));
      if (typeof body.imageData !== 'string' || body.imageData.length > 6_000_000
          || !['image/jpeg', 'image/png'].includes(body.mediaType)) {
        return json({ errors: 'Send imageData + mediaType (jpeg or png)' }, 400);
      }
      const w = Math.round(num(body.width, 1, 2576)), h = Math.round(num(body.height, 1, 2576));
      try {
        const result = await askClaude(env, await getPrompt(PREP_PROMPT_URL, FALLBACK_PREP_PROMPT), [
          { type: 'image', source: { type: 'base64', media_type: body.mediaType, data: body.imageData } },
          { type: 'text', text: prepMessage(body, w, h) },
        ], PREP_SCHEMA);
        return json(cleanPrep(result, w, h), 200);
      } catch (e) {
        return json({ errors: e.message }, e.retryable ? 503 : 502);
      }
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

    // ── READY-MADE PRINT FILES ──────────────────────────────────
    // The bucket has no public address; files are only served here, to callers that pass the
    // same check as /prep (ACCESS_KEY or a valid Admin token for SHOPIFY_SHOP).
    if (url.pathname.startsWith('/ready/')) {
      if (request.method !== 'GET') return json({ errors: 'GET only' }, 405);
      if (!env.READY_FILES) return json({ errors: 'READY_FILES bucket is not bound to the Worker' }, 501);
      const readyShop  = (url.searchParams.get('shop') || '').toLowerCase();
      const readyToken = request.headers.get('X-Shopify-Token') || '';
      if (!readyToken || !(await isValidStoreToken(env, readyShop, readyToken))) {
        return json({ errors: 'Not authorised for this store' }, 403);
      }
      let key = '';
      try { key = decodeURIComponent(url.pathname.slice('/ready/'.length)); } catch {}
      if (!/^[a-z0-9][a-z0-9._\/-]*$/.test(key) || key.includes('..') || key.includes('//')) {
        return json({ errors: 'Bad file name' }, 400);
      }
      const obj = await env.READY_FILES.get(key);
      if (!obj) return json({ errors: `Not found: ${key}` }, 404);
      const type = obj.httpMetadata?.contentType
        || (key.endsWith('.json') ? 'application/json' : key.endsWith('.png') ? 'image/png' : 'application/octet-stream');
      return new Response(obj.body, {
        status: 200,
        headers: { ...CORS, 'Content-Type': type, 'Cache-Control': 'private, max-age=300' },
      });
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
