(function () {
  const SESSION_KEY = "yusuf_auth_session_v1";
  const FALLBACK_URL = "https://mgkplqxwmnvhikymvcrn.supabase.co";
  let refreshPromise = null;
  let lastAuthPromptAt = 0;
  let promptDismissed = false;

  function getSbConfig() {
    try {
      // Ayar girilmemis yeni telefonda da varsayilan proje bilgisi kullanilir
      const cfg = (window.YusufCore && window.YusufCore.getDbConfig()) || {};
      return {
        url: (cfg.url || FALLBACK_URL).replace(/\/+$/, ""),
        key: cfg.key || ""
      };
    } catch (_) {
      return { url: FALLBACK_URL, key: "" };
    }
  }

  function loadSession() {
    try {
      return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
    } catch (_) {
      return null;
    }
  }

  function saveSession(data) {
    if (!data || !data.access_token) {
      localStorage.removeItem(SESSION_KEY);
      return null;
    }
    const expiresAt = data.expires_at
      ? Number(data.expires_at) * 1000
      : Date.now() + (Number(data.expires_in || 3600) * 1000);
    const session = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: expiresAt,
      email: data.user?.email || loadSession()?.email || ""
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    return session;
  }

  const rawFetch = window.fetch.bind(window);

  async function refreshSession() {
    if (refreshPromise) return refreshPromise;
    const s = loadSession();
    const { url, key } = getSbConfig();
    if (!s || !s.refresh_token || !key) return null;

    refreshPromise = rawFetch(`${url}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": key
      },
      body: JSON.stringify({ refresh_token: s.refresh_token })
    })
      .then(async r => {
        refreshPromise = null;
        if (r.ok) return saveSession(await r.json());
        // Yalnizca oturum gercekten gecersizse cikis yap; gecici sunucu hatasinda oturumu koru
        if (r.status >= 400 && r.status < 500 && r.status !== 429) localStorage.removeItem(SESSION_KEY);
        return null;
      })
      .catch(() => {
        refreshPromise = null;
        return null;
      });

    return refreshPromise;
  }

  async function getValidToken() {
    let s = loadSession();
    if (!s || !s.access_token) return null;
    if (Date.now() > (s.expires_at || 0) - 120000) {
      s = await refreshSession();
    }
    return s ? s.access_token : null;
  }

  async function signIn(email, password) {
    const { url, key } = getSbConfig();
    if (!key) throw new Error("Supabase API anahtarı bulunamadı.");
    const res = await rawFetch(`${url}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": key
      },
      body: JSON.stringify({ email: email.trim(), password })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || data.msg || "Giriş başarısız. E-posta veya şifre hatalı.");
    }
    saveSession(data);
    closeLoginModal();
    if (typeof window.pullFromSupabase === "function") {
      try { window.pullFromSupabase(); } catch (_) {}
    }
    return data;
  }

  function signOut() {
    localStorage.removeItem(SESSION_KEY);
    openLoginModal();
  }

  function closeLoginModal() {
    const el = document.getElementById("yusufAuthModal127");
    if (el) el.style.display = "none";
  }

  function openLoginModal() {
    let modal = document.getElementById("yusufAuthModal127");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "yusufAuthModal127";
      modal.style.cssText = "position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.68);display:flex;align-items:center;justify-content:center;padding:18px;backdrop-filter:blur(4px);";
      modal.innerHTML = `
        <div style="width:100%;max-width:360px;background:var(--surface, #fff);color:var(--text, #1f1c18);border:1px solid var(--border, #e6dfd5);border-radius:18px;padding:18px;box-shadow:0 16px 40px rgba(0,0,0,0.35);">
          <div style="font-size:16px;font-weight:800;margin-bottom:4px;">🔐 Aile Girişi</div>
          <div style="font-size:12px;color:var(--muted, #6e685f);margin-bottom:14px;">Bulut senkronizasyonu ve AI özellikleri için giriş yapın.</div>
          <form id="yusufAuthForm127" style="display:flex;flex-direction:column;gap:9px;">
            <input id="yusufAuthEmail127" type="email" required placeholder="E-posta" autocomplete="username"
              style="padding:10px 12px;border-radius:11px;border:1px solid var(--border, #e6dfd5);background:var(--surface-soft, #faf7f2);color:var(--text, #1f1c18);font-size:13.5px;" />
            <input id="yusufAuthPass127" type="password" required placeholder="Şifre" autocomplete="current-password"
              style="padding:10px 12px;border-radius:11px;border:1px solid var(--border, #e6dfd5);background:var(--surface-soft, #faf7f2);color:var(--text, #1f1c18);font-size:13.5px;" />
            <div id="yusufAuthErr127" style="display:none;font-size:12px;color:var(--coral, #b42318);font-weight:600;"></div>
            <button id="yusufAuthSubmit127" type="submit"
              style="padding:11px;border:none;border-radius:12px;background:#4c7c59;color:#fff;font-size:13.5px;font-weight:800;cursor:pointer;">Giriş Yap</button>
            <button type="button" id="yusufAuthSkip127"
              style="padding:9px;border:1px solid var(--border, #e6dfd5);border-radius:12px;background:transparent;color:var(--muted, #6e685f);font-size:12px;font-weight:700;cursor:pointer;">Şimdilik Yerel Devam Et</button>
          </form>
        </div>
      `;
      document.body.appendChild(modal);

      modal.querySelector("#yusufAuthSkip127").onclick = () => {
        // Otomatik yenileme her 30 sn'de bir giris ekranini geri acmasin
        promptDismissed = true;
        closeLoginModal();
      };
      modal.querySelector("#yusufAuthForm127").onsubmit = async function (e) {
        e.preventDefault();
        const errEl = modal.querySelector("#yusufAuthErr127");
        const btn = modal.querySelector("#yusufAuthSubmit127");
        const email = modal.querySelector("#yusufAuthEmail127").value;
        const pass = modal.querySelector("#yusufAuthPass127").value;
        errEl.style.display = "none";
        btn.disabled = true;
        btn.textContent = "Giriş yapılıyor...";
        try {
          await signIn(email, pass);
        } catch (err) {
          errEl.textContent = err.message || "Giriş hatası";
          errEl.style.display = "block";
        } finally {
          btn.disabled = false;
          btn.textContent = "Giriş Yap";
        }
      };
    }
    modal.style.display = "flex";
  }

  // Tum Supabase REST ve Edge Function isteklerine otomatik JWT ve apikey ekle
  window.fetch = async function (input, init) {
    const reqUrl = typeof input === "string" ? input : (input && input.url ? input.url : "");
    const isSbProtected = reqUrl.includes(".supabase.co/rest/v1/") || reqUrl.includes(".supabase.co/functions/v1/");
    if (!isSbProtected) {
      return rawFetch(input, init);
    }

    const { key } = getSbConfig();
    const token = await getValidToken();
    const nextInit = Object.assign({}, init || {});
    const headers = new Headers(nextInit.headers || (input instanceof Request ? input.headers : undefined));

    if (key && !headers.has("apikey")) {
      headers.set("apikey", key);
    }
    if (token) {
      headers.set("Authorization", "Bearer " + token);
    }
    nextInit.headers = headers;

    const res = await rawFetch(input, nextInit);
    if ((res.status === 401 || res.status === 403) && !promptDismissed && Date.now() - lastAuthPromptAt > 15000) {
      lastAuthPromptAt = Date.now();
      openLoginModal();
    }
    return res;
  };

  window.YusufAuth = {
    signIn,
    signOut,
    getValidToken,
    getSession: loadSession,
    openLoginModal,
    closeLoginModal
  };

  // Acilista oturum yoksa ve cevrimiciyse giris ekranini ac
  window.addEventListener("load", () => {
    const s = loadSession();
    const usesCloud = !window.YusufCore || window.YusufCore.getDbConfig();
    if (!s && usesCloud && navigator.onLine) {
      setTimeout(openLoginModal, 600);
    }
  });
})();
