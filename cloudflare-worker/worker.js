/**
 * Cloudflare Worker Proxy for Jardi Pharmacy AI (100% Free Tier, Non-Google)
 * --------------------------------------------------------------------------
 * Deploy this script on Cloudflare Workers (free plan: 100k req/day).
 * Optional Environment Secrets (set in Cloudflare Dashboard -> Settings -> Variables):
 *   - OPENROUTER_API_KEY  (free tier models e.g. qwen/qwen2.5-vl-32b-instruct:free)
 *   - GROQ_API_KEY        (free tier vision models)
 *   - ALLOWED_ORIGIN      (optional, e.g. https://your-app.pages.dev, defaults to *)
 * Optional AI Binding:
 *   - Binding name: AI    (Cloudflare Workers AI free daily neurons!)
 */

const SYSTEM_PROMPT = `أنت مساعد جرد صيدلية محترف. حلل صورة الأدوية أو مستحضرات التجميل أو المستلزمات الطبية بدقة وأعد النتيجة بصيغة JSON فقط بدون أي نص إضافي أو علامات markdown.
إذا كانت الصورة تحتوي على مجموعة علب من نفس الصنف (مثلاً علب تظهر الاسم وعلب تظهر التاريخ وباقي العلب للعد)، اجمع البيانات كلها في عنصر واحد.
إذا لم يكن حقل معين ظاهراً بوضوح في الصورة ضعه null ولا تخمنه أبداً.
المفاتيح المطلوبة:
{
  "tradeName": "الاسم التجاري كما هو مكتوب على العلبة أو null",
  "activeIngredient": "المادة الفعالة إن ظهرت أو null",
  "strength": "التركيز مثل 500mg/65mg أو 1g أو null",
  "dosageForm": "الشكل الدوائي بالعربي مثل أقراص، كبسولات، شراب، كريم، جل، أمبولات، نقط، سبراي، مستلزم طبي أو null",
  "packSize": "الحجم أو العدد داخل العبوة مثل 24 قرص أو 120ml أو null",
  "expiryDates": ["تواريخ الصلاحية الظاهرة بصيغة MM/YYYY"],
  "quantity": رقم_العلب_الظاهرة_كعدد_صحيح_أو_null,
  "barcode": "الباركود إن ظهر بوضوح أو null",
  "category": "أدوية أو مستحضرات تجميل أو مستلزمات طبية",
  "confidence": رقم_من_0_إلى_100,
  "guidance": "توجيه عربي مختصر للصيدلي إن كان هناك حقل ناقص مثل: وجّه الكاميرا لجانب تاريخ الصلاحية"
}`;

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

function jsonRes(body, status, env) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(env),
    },
  });
}

function extractJson(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/```json|```/gi, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

async function callOpenRouter(imageDataUrl, model, apiKey) {
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      'HTTP-Referer': 'https://jardi-pharmacy.pages.dev',
      'X-Title': 'Jardi Pharmacy AI',
    },
    body: JSON.stringify({
      model: model || 'qwen/qwen2.5-vl-32b-instruct:free',
      temperature: 0.1,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'استخرج بيانات الصنف/المجموعة من هذه الصورة كـ JSON فقط.' },
            { type: 'image_url', image_url: { url: imageDataUrl } },
          ],
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`OpenRouter HTTP ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const parsed = extractJson(data?.choices?.[0]?.message?.content);
  if (!parsed) throw new Error('OpenRouter returned non-JSON');
  return { provider: 'openrouter', model: model || 'qwen/qwen2.5-vl-32b-instruct:free', data: parsed };
}

async function callGroq(imageDataUrl, model, apiKey) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: model || 'meta-llama/llama-4-scout-17b-16e-instruct',
      temperature: 0.1,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: SYSTEM_PROMPT + '\nحلل الصورة وأعد JSON فقط.' },
            { type: 'image_url', image_url: { url: imageDataUrl } },
          ],
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Groq HTTP ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const parsed = extractJson(data?.choices?.[0]?.message?.content);
  if (!parsed) throw new Error('Groq returned non-JSON');
  return { provider: 'groq', model: model || 'meta-llama/llama-4-scout-17b-16e-instruct', data: parsed };
}

async function callWorkersAI(imageDataUrl, env, model) {
  if (!env.AI) throw new Error('Workers AI binding (AI) is not configured');
  const aiModel = model || '@cf/mistralai/mistral-small-3.1-24b-instruct';
  const result = await env.AI.run(aiModel, {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'استخرج بيانات الصنف أو المجموعة من هذه الصورة كـ JSON فقط. إذا كانت الصورة فارغة أو غير واضحة أعد null في كل الحقول.' },
          { type: 'image_url', image_url: { url: imageDataUrl } },
        ],
      },
    ],
    max_tokens: 512,
    temperature: 0.1,
  });
  const text = result?.response || result?.choices?.[0]?.message?.content || result;
  const parsed = extractJson(typeof text === 'string' ? text : JSON.stringify(text));
  if (!parsed) throw new Error('Workers AI returned non-JSON');
  return { provider: 'cloudflare-ai', model: aiModel, data: parsed };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    const url = new URL(request.url);
    if (url.pathname === '/health' && request.method === 'GET') {
      return jsonRes({
        ok: true,
        providers: {
          openrouter: Boolean(env.OPENROUTER_API_KEY),
          groq: Boolean(env.GROQ_API_KEY),
          workersAI: Boolean(env.AI),
        },
      }, 200, env);
    }

    if (request.method !== 'POST') {
      return jsonRes({ error: 'Use POST with { image: "data:image/..." }' }, 405, env);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonRes({ error: 'Invalid JSON body' }, 400, env);
    }

    const imageDataUrl = body?.image;
    if (!imageDataUrl || !imageDataUrl.startsWith('data:image/')) {
      return jsonRes({ error: 'Missing valid data:image URL' }, 400, env);
    }

    const attempts = [];
    const errors = [];

    if (env.AI) attempts.push(() => callWorkersAI(imageDataUrl, env, body?.cfModel));
    if (env.OPENROUTER_API_KEY) attempts.push(() => callOpenRouter(imageDataUrl, body?.openrouterModel, env.OPENROUTER_API_KEY));
    if (env.GROQ_API_KEY) attempts.push(() => callGroq(imageDataUrl, body?.groqModel, env.GROQ_API_KEY));

    if (attempts.length === 0) {
      return jsonRes({ error: 'No AI providers configured on this worker.' }, 503, env);
    }

    for (const run of attempts) {
      try {
        const result = await run();
        return jsonRes({ ok: true, ...result, fallbackErrors: errors }, 200, env);
      } catch (err) {
        errors.push(String(err?.message || err));
      }
    }

    return jsonRes({ ok: false, error: 'All providers failed', details: errors }, 502, env);
  },
};
