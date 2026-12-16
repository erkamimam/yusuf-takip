import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw);
  } catch (_) {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch (_) {
        return null;
      }
    }
    return null;
  }
}

// Yalnizca aile girisi yapmis kullanici kullanabilir. Uygulamadaki acik anahtar (apikey) tek basina
// yetmez; aksi halde anahtari bulan herkes Gemini kotasini harcayabilirdi.
async function isFamilyUser(req: Request): Promise<boolean> {
  const auth = req.headers.get("Authorization") || "";
  const apikey = req.headers.get("apikey") || Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, { headers: { Authorization: auth, apikey } });
  if (!res.ok) return false;
  const user = await res.json();
  return Boolean(user?.id) && !user.is_anonymous;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonRes({ error: "Yalnızca POST desteklenir." }, 405);
  }

  if (!(await isFamilyUser(req).catch(() => false))) {
    return jsonRes({ error: "Yusuf AI için aile girişi gerekli." }, 401);
  }

  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) {
    return jsonRes({ error: "GEMINI_API_KEY tanımlı değil." }, 500);
  }

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch (_) {
    return jsonRes({ error: "Geçersiz JSON isteği." }, 400);
  }

  const mode = String(body.mode || "chat");

  // --- YENI MOD 1: AILE YEMEK ASISTANI (JSON) ---
  if (mode === "meal_family") {
    const systemPrompt = [
      "Sen Türk mutfağına hakim, pratik, ekonomik ve dengeli ev yemekleri planlayan bir Aile Yemek Asistanısın.",
      "Kullanıcının evdeki malzemelerini, bütçe/pratiklik tercihlerini, alerjilerini ve beslenme kısıtlamalarını kesinlikle dikkate al.",
      "Daha önce önerilen tarifler listesinde (excludedTitles) yer alan yemekleri tekrar önerme.",
      "Yanıtını YALNIZCA geçerli bir JSON nesnesi olarak döndür. Markdown kod bloğu veya açıklama ekleme.",
      "JSON Şeması:",
      '{ "summary": "Kısa açıklama", "recipes": [ { "title": "Tarif Adı", "mealType": "kahvalti|ogle|aksam|corba|tatli", "prepMinutes": 25, "costLevel": "ekonomik|orta", "shortDesc": "1-2 cümle özet", "ingredients": ["malzeme 1", "malzeme 2"], "steps": ["1. adım", "2. adım"], "tags": ["pratik", "ekonomik"] } ], "weeklyPlan": [ { "day": "Pazartesi", "breakfast": "...", "lunch": "...", "dinner": "..." } ] }',
      "Eğer istek haftalık menü değilse weeklyPlan dizisini boş [] döndür, recipes dizisinde 3 adet özgün tarif döndür. Haftalık menü istendiyse 7 günlük weeklyPlan ve öne çıkan 3 tarifi döndür."
    ].join("\n");

    const payload = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: JSON.stringify(body.context || {}) }] }],
      generationConfig: {
        temperature: 0.65,
        responseMimeType: "application/json"
      }
    };

    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }
      );
      const data = await resp.json();
      if (!resp.ok) {
        return jsonRes({ error: data?.error?.message || `Gemini API hatası (${resp.status})` }, 502);
      }
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const parsed = extractJsonObject(rawText);
      if (!parsed || (!Array.isArray(parsed.recipes) && !Array.isArray(parsed.weeklyPlan))) {
        return jsonRes({ error: "Yapay zekâ yanıtı beklenen yemek formatında doğrulanamadı. Tekrar deneyin." }, 502);
      }
      return jsonRes({ ok: true, result: parsed, model: "gemini-2.5-flash" });
    } catch (e) {
      return jsonRes({ error: `Bağlantı hatası: ${e instanceof Error ? e.message : String(e)}` }, 502);
    }
  }

  // --- YENI MOD 2: YUSUF BEBEK BESLENME VE EK GIDA ASISTANI (JSON + PEDIATRIK GUVENLIK) ---
  if (mode === "meal_baby") {
    const ctx = (body.context || {}) as Record<string, unknown>;
    const ageMonths = Number(ctx.ageMonths || 0);
    const readinessConfirmed = Boolean(ctx.readinessConfirmed);

    if (ageMonths < 6 || !readinessConfirmed) {
      return jsonRes({
        ok: true,
        result: {
          safetyBlocked: true,
          guidance: "Pediatrik rehberliğe göre ek gıdaya geçiş için bebeğin 6. ayını doldurmuş olması ve baş kontrolü, destekli oturabilme ile dil itme refleksinin azalması gibi hazır oluş işaretlerinin ebeveyn/hekim tarafından doğrulanması gerekir. İlk 6 ay yalnızca anne sütü (yokluğunda uygun formül mama) önerilir.",
          recipes: []
        }
      });
    }

    const systemPrompt = [
      "Sen pediatrik beslenme rehberliğine sıkı sıkıya bağlı bir Bebek Ek Gıda Tarif Fikri Asistanısın.",
      "KESİN GÜVENLİK KURALLARI:",
      "1. 12 ay altındaki bebekler için KESİNLİKLE bal, ilave tuz, ilave rafine şeker, inek sütü (içme sütü olarak), tam kuruyemiş, bütün üzüm/kiraz/çiğ havuç gibi boğulma riski taşıyan sert/yuvarlak gıdalar önerme.",
      "2. Sunum biçimini bebeğin ayına uygun kıvamda (6-7 ay: püre/ezme; 8-9 ay: çatalla ezilmiş pütürlü; 10-12+ ay: yumuşak parmak gıda) açıkça belirt.",
      "3. Tıbbi teşhis koyma, alerji tedavisi önerme; şüpheli veya belirsiz durumlarda çocuk doktoruna danışılmasını belirt.",
      "4. Anne sütü veya formül mamanın yerini alacak ifadeler kullanma; ek gıdanın tamamlayıcı olduğunu vurgula.",
      "5. Daha önce önerilen tarifleri (excludedTitles) tekrarlama.",
      "Yanıtını YALNIZCA geçerli bir JSON nesnesi olarak döndür:",
      '{ "safetyNote": "Kısa pediatrik hatırlatma", "recipes": [ { "title": "Tarif Adı", "ageRange": "6-8 ay", "prepMinutes": 15, "texture": "Püre / Çatalla ezilmiş", "shortDesc": "Kısa açıklama", "ingredients": ["malzeme 1"], "steps": ["1. adım"], "safetyTip": "Boğulma önleme ve 3 gün kuralı notu" } ] }'
    ].join("\n");

    const payload = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: JSON.stringify(ctx) }] }],
      generationConfig: {
        temperature: 0.4,
        responseMimeType: "application/json"
      }
    };

    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }
      );
      const data = await resp.json();
      if (!resp.ok) {
        return jsonRes({ error: data?.error?.message || `Gemini API hatası (${resp.status})` }, 502);
      }
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const parsed = extractJsonObject(rawText);
      if (!parsed || !Array.isArray(parsed.recipes)) {
        return jsonRes({ error: "Bebek tarif yanıtı güvenlik doğrulamasından geçemedi. Tekrar deneyin." }, 502);
      }
      return jsonRes({ ok: true, result: parsed, model: "gemini-2.5-flash" });
    } catch (e) {
      return jsonRes({ error: `Bağlantı hatası: ${e instanceof Error ? e.message : String(e)}` }, 502);
    }
  }

  // --- MEVCUT YUSUF AI MODLARI (CHAT & PERIOD_ANALYSIS) ---
  const question = String(body.question || "");
  const periodDays = Number(body.periodDays || 7);
  const context = body.context || {};

  const legacySystem = [
    "Sen Yusuf Takip uygulamasının akıllı bebek takip asistanısın (Yusuf AI).",
    "Yalnızca sağlanan JSON verilerine dayanarak Türkçe, sıcak, kısa ve anlaşılır yanıt ver.",
    "Veri yoksa uydurma; kayıt bulunmadığını nazikçe belirt. Tıbbi teşhis koyma."
  ].join("\n");

  const userPrompt = mode === "period_analysis"
    ? `Son ${periodDays} günlük kayıtları önceki ${periodDays} günle karşılaştırarak özetle:\n${JSON.stringify(context)}`
    : `Soru: ${question}\nKayıt Özeti:\n${JSON.stringify(context)}`;

  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: legacySystem }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: { temperature: 0.5 }
        })
      }
    );
    const data = await resp.json();
    if (!resp.ok) {
      return jsonRes({ error: data?.error?.message || `Gemini API hatası (${resp.status})` }, 502);
    }
    const answer = data?.candidates?.[0]?.content?.parts?.[0]?.text || "Yanıt üretilemedi.";
    return jsonRes({ answer, model: "gemini-2.5-flash" });
  } catch (e) {
    return jsonRes({ error: `Bağlantı hatası: ${e instanceof Error ? e.message : String(e)}` }, 502);
  }
});
