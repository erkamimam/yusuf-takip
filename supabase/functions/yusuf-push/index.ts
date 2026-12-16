// Yusuf'un uyku vakti yaklasinca telefonlara bildirim gonderir (uygulama kapaliyken de).
// - Supabase zamanlayicisi dakikada bir cagirir (x-cron-secret ile).
// - Uygulama bildirimi acip kapatirken cagirir (aile girisi gerekir).
// Panelde "Verify JWT" KAPALI olmali: kimlik denetimini bu dosya yapar.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const ROW_ID = "yusuf-erkam";
const NOTIFY_AFTER_MIN = 90;      // tahmini uyku araligindan 15 dk once
const WINDOW_MIN = [105, 150];    // ana sayfadaki tahmini uyku araligiyla ayni
const QUIET_HOURS = [22, 7];      // bu saatler arasinda bildirim yok
const SUBJECT = "https://erkamimam.github.io/yusuf-takip/";
const PUSH_HOSTS = /^(fcm\.googleapis\.com|.+\.push\.apple\.com|.+\.push\.services\.mozilla\.com|.+\.notify\.windows\.com)$/;

type Json = Record<string, any>;
type Sub = { endpoint: string; p256dh: string; auth: string; last_wake_ts?: number | null };

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });

// ---------- Veritabani ----------
const BASE_URL = Deno.env.get("SUPABASE_URL") || "";
function serverKey(): string {
  try {
    const key = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default;
    if (key) return key;
  } catch (_) { /* eski anahtar kullanilir */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}

async function db(path: string, method = "GET", body?: unknown, prefer = "return=representation"): Promise<any[]> {
  const key = serverKey();
  const headers: Record<string, string> = { apikey: key, "Content-Type": "application/json", Prefer: prefer };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${BASE_URL}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Veritabanı hatası (${res.status}): ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : [];
}

// ---------- Sifreleme (Web Push: RFC 8291, RFC 8292) ----------
const enc = new TextEncoder();
const b64u = (data: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(data as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

async function encrypt(sub: Sub, message: string) {
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const phoneKey = unb64u(sub.p256dh);
  const pair = await crypto.subtle.generateKey(curve, true, ["deriveBits"]) as CryptoKeyPair;
  const ownKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const imported = await crypto.subtle.importKey("raw", phoneKey, curve, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: imported }, pair.privateKey, 256));
  const ikm = await hkdf(unb64u(sub.auth), shared, concat(enc.encode("WebPush: info\0"), phoneKey, ownKey), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(enc.encode(message), new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 16, 0, ownKey.length]), ownKey, sealed);
}

async function authHeader(endpoint: string, cfg: Json) {
  const part = (o: unknown) => b64u(enc.encode(JSON.stringify(o)));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp, sub: SUBJECT })}`;
  const key = await crypto.subtle.importKey("jwk", cfg.private_jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64u(signature)}, k=${cfg.public_key}`;
}

// Anahtar cifti ilk kullanimda burada uretilir; gizli yarisi veritabanindan disari cikmaz
async function loadConfig(): Promise<Json> {
  const read = async () => (await db("yusuf_push_config?id=eq.1&select=*"))[0];
  const cfg = await read();
  if (!cfg) throw new Error("Bildirim tabloları bulunamadı. Önce SQL kurulumu çalıştırılmalı.");
  if (cfg.public_key) return cfg;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  await db("yusuf_push_config?id=eq.1&public_key=is.null", "PATCH", {
    public_key: b64u(await crypto.subtle.exportKey("raw", pair.publicKey)),
    private_jwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
  });
  return await read(); // ayni anda iki istek geldiyse ilk yazilan gecerlidir
}

async function send(sub: Sub, cfg: Json, message: Json): Promise<boolean> {
  let status = 0;
  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        Authorization: await authHeader(sub.endpoint, cfg),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: "1800",
        Urgency: "high",
      },
      body: await encrypt(sub, JSON.stringify(message)),
      signal: AbortSignal.timeout(10000),
    });
    status = res.status;
    if (res.ok) return true;
    console.error("Bildirim gönderilemedi", status, (await res.text()).slice(0, 200));
  } catch (err) {
    console.error("Bildirim gönderilemedi", String(err));
  }
  // Telefon bildirimi kapatmis veya uygulamayi silmis
  if (status === 404 || status === 410) await db(`yusuf_push_subs?endpoint=eq.${encodeURIComponent(sub.endpoint)}`, "DELETE");
  return false;
}

// ---------- Uyku hesabi ----------
const trDate = (ts: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" }).format(ts);
const trTime = (ts: number) => new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ts);

async function checkSleep() {
  const now = Date.now();
  const hour = Number(trTime(now).slice(0, 2));
  if (hour >= QUIET_HOURS[0] || hour < QUIET_HOURS[1]) return { skipped: "sessiz saat" };

  const ids = [ROW_ID, `${ROW_ID}:${trDate(now)}`, `${ROW_ID}:${trDate(now - 86400000)}`];
  const rows = await db(`yusuf_state?id=in.(${encodeURIComponent(ids.map((i) => `"${i}"`).join(","))})&select=id,payload`);
  const main = rows.find((r) => r.id === ROW_ID)?.payload || {};
  if (main.activeSleepStart) return { skipped: "uyuyor" };

  const deleted = new Set((main.deletedIds || []).map(String));
  const wakes = rows.flatMap((r) => r.payload?.logs || [])
    .filter((l: Json) => l && l.type === "sleep" && !deleted.has(String(l.id)))
    .map((l: Json) => Number(l.endTs) || Number(l.ts) + Number(l.durationMin || 0) * 60000)
    .filter((ts: number) => ts > 0 && ts <= now);
  if (!wakes.length) return { skipped: "uyku kaydı yok" };
  const wake = Math.round(Math.max(...wakes));
  const awakeMin = (now - wake) / 60000;
  if (awakeMin < NOTIFY_AFTER_MIN || awakeMin > WINDOW_MIN[1]) return { skipped: "vakti değil" };

  const cfg = await loadConfig();
  const subs: Sub[] = await db("yusuf_push_subs?select=endpoint,p256dh,auth,last_wake_ts");
  const at = (min: number) => trTime(wake + min * 60000);
  const message = {
    title: "😴 Yusuf'un uyku vakti yaklaşıyor",
    body: `Uyanış ${trTime(wake)} · Tahmini uyku ${at(WINDOW_MIN[0])} – ${at(WINDOW_MIN[1])}`,
    tag: "yusuf-uyku",
  };
  const results = await Promise.all(subs.map(async (sub) => {
    // Once isaretlenir: ayni uyanis icin (saati biraz duzeltilse de) ikinci bildirim gitmez
    const row = `yusuf_push_subs?endpoint=eq.${encodeURIComponent(sub.endpoint)}`;
    const limit = wake - 10 * 60000;
    const claimed = await db(`${row}&or=(last_wake_ts.is.null,last_wake_ts.lt.${limit})`, "PATCH", { last_wake_ts: wake });
    if (!claimed.length) return false;
    const ok = await send(sub, cfg, message);
    if (!ok) await db(row, "PATCH", { last_wake_ts: sub.last_wake_ts ?? null }); // sonraki dakikada yeniden denenir
    return ok;
  }));
  return { sent: results.filter(Boolean).length };
}

// ---------- Istekler ----------
async function currentUserId(req: Request): Promise<string | null> {
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const res = await fetch(`${BASE_URL}/auth/v1/user`, { headers: { Authorization: auth, apikey: serverKey() } });
  return res.ok ? (await res.json()).id || null : null;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Yalnızca POST desteklenir." }, 405);
  try {
    const secret = req.headers.get("x-cron-secret");
    if (secret) {
      const cfg = (await db("yusuf_push_config?id=eq.1&select=cron_secret"))[0];
      if (!cfg || secret !== cfg.cron_secret) return reply({ error: "Yetkisiz." }, 401);
      return reply(await checkSleep());
    }

    const userId = await currentUserId(req);
    if (!userId) return reply({ error: "Bildirim için aile girişi gerekli." }, 401);
    const body: Json = await req.json().catch(() => ({}));

    if (body.action === "key") return reply({ publicKey: (await loadConfig()).public_key });

    const endpoint = String(body.endpoint || "");
    if (body.action === "unsubscribe") {
      await db(`yusuf_push_subs?endpoint=eq.${encodeURIComponent(endpoint)}`, "DELETE");
      return reply({ ok: true });
    }
    if (body.action === "subscribe") {
      const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
      const sub: Sub = { endpoint, p256dh: String(body.p256dh || ""), auth: String(body.auth || "") };
      if (!url || url.protocol !== "https:" || !PUSH_HOSTS.test(url.hostname) || !sub.p256dh || !sub.auth) {
        return reply({ error: "Telefonun bildirim adresi geçersiz." }, 400);
      }
      await db("yusuf_push_subs?on_conflict=endpoint", "POST", { ...sub, user_id: userId }, "resolution=merge-duplicates,return=representation");
      if (!body.test) return reply({ ok: true });
      const ok = await send(sub, await loadConfig(), {
        title: "🔔 Uyku bildirimi açıldı",
        body: "Yusuf'un uyku vakti yaklaşınca buradan haber vereceğim.",
        tag: "yusuf-deneme",
      });
      return ok ? reply({ ok: true }) : reply({ error: "Deneme bildirimi telefona gönderilemedi." }, 502);
    }
    return reply({ error: "Bilinmeyen işlem." }, 400);
  } catch (err) {
    console.error(err);
    return reply({ error: String((err as Error)?.message || err) }, 500);
  }
});
