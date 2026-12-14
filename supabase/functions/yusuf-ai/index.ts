import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

const GEMINI_MODEL = Deno.env.get("GEMINI_MODEL") || "gemini-2.5-flash";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};
const SYSTEM_INSTRUCTION = "Sen Yusuf AI isimli bebek takip asistanisin. Yalnizca verilen gercek kayitlara dayanarak Turkce yanit ver. Veri uydurma, eksik gunleri belirt, tibbi teshis veya doz onerisi sunma.";

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const apiKey = Deno.env.get("GEMINI_API_KEY");
    if (!apiKey) return new Response(JSON.stringify({ error: "GEMINI_API_KEY tanimli degil." }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    const { mode = "chat", question = "", periodDays = 7, context = {} } = await req.json();
    const prompt = mode === "period_analysis"
      ? `Son ${periodDays} gunluk kayitlari onceki donemle karsilastir, eksik gunleri belirt ve 4 kisa baslikta ozetle:\n${JSON.stringify(context)}`
      : `Soru: "${question}"\nKayitlara dayanarak yanitla:\n${JSON.stringify(context)}`;
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.25, maxOutputTokens: 900 }
      })
    });
    const data = await res.json();
    const answer = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim();
    if (!res.ok || !answer) return new Response(JSON.stringify({ error: "Gemini yanit veremedi.", detail: data }), { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ answer, model: GEMINI_MODEL }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
});