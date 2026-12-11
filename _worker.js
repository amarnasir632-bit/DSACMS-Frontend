/**
 * DSACMS All-in-One Cloudflare Edge Worker (Pages + D1 Database + R2 Storage)
 * يتعرف تلقائياً على ربط D1 و R2 بأي اسم متغير، وينقل البيانات تلقائياً، ويشغل الرفع المباشر إلى R2
 */

const PAGE_ALIASES = {
  "/home.html": "/index.html",
  "/index": "/index.html",
  "/about": "/pages/about.html",
  "/lectures": "/pages/lectures.html",
  "/questions": "/pages/questions.html",
  "/search": "/pages/search.html",
  "/login": "/pages/login.html",
  "/login.html": "/pages/login.html",
  "/pages/login": "/pages/login.html",
  "/dashboard": "/pages/dashboard.html",
  "/dashboard.html": "/pages/dashboard.html",
  "/pages/dashboard": "/pages/dashboard.html",
  "/account": "/pages/account.html",
  "/account.html": "/pages/account.html",
  "/pages/account": "/pages/account.html",
  "/khutba": "/pages/khutba.html",
  "/admin/app-releases": "/pages/app-release-admin.html",
};

const APP_RELEASE_MAX_BYTES = 95 * 1024 * 1024;

async function ensureAppReleasesTable(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS app_releases (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    status TEXT NOT NULL DEFAULT 'coming_soon' CHECK (status IN ('coming_soon', 'published')),
    version TEXT NOT NULL DEFAULT '',
    release_notes TEXT NOT NULL DEFAULT '',
    r2_key TEXT NOT NULL DEFAULT '',
    apk_url TEXT NOT NULL DEFAULT '',
    file_size INTEGER NOT NULL DEFAULT 0,
    uploaded_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();
}

function publicRelease(row, objectExists = false) {
  const published = row?.status === "published" && row?.r2_key && row?.apk_url && objectExists;
  return {
    status: published ? "published" : "coming_soon",
    version: published ? String(row.version || "") : "",
    apk_url: published ? String(row.apk_url) : "",
    release_notes: published ? String(row.release_notes || "") : "",
  };
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "SAMEORIGIN");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function corsHeaders(origin = "*") {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Upload-Token, Range, Accept, X-App-Filename, X-App-File-Size, X-App-Version, X-App-Status, X-Release-Notes",
    "Access-Control-Expose-Headers": "Content-Length, Content-Type, Content-Disposition, Accept-Ranges, Content-Range",
  };
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function signArchiveUpload(payload, secret) {
  const encodedPayload = encodeBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encodedPayload));
  return `${encodedPayload}.${encodeBase64Url(new Uint8Array(signature))}`;
}

function jsonResponse(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(origin),
    },
  });
}

function parseJsonField(value, fallback = []) {
  if (Array.isArray(value) || (value && typeof value === "object")) return value;
  try { return JSON.parse(value || ""); } catch (_) { return fallback; }
}

// استخدم أسماء bindings الصريحة حتى لا يُكتشف Service binding كأنه D1.
function getDbBinding(env) {
  if (!env || typeof env !== "object") return null;
  return env.DB || env.D1 || env.DATABASE || env.DSACMS_DB || null;
}

// استخدم binding R2 الصريح؛ Service bindings قد تعرض RPC عامّاً لأي اسم دالة.
function getR2Binding(env) {
  if (!env || typeof env !== "object") return null;
  return env.R2 || env.MEDIA_BUCKET || env.STORAGE || null;
}

function escapeHtmlAttribute(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function previewDescription(material) {
  let description = String(material.description || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (!description) {
    const body = parseJsonField(material.body, []);
    const extractText = (value) => {
      if (typeof value === "string") return value;
      if (Array.isArray(value)) return value.map(extractText).join(" ");
      if (value && typeof value === "object") return extractText(value.text || value.content || value.children || "");
      return "";
    };
    description = extractText(body).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  }
  if (!description) description = "درس من المكتبة العلمية والصوتية للشيخ محمد أحمد الهادي الكرار.";
  if (description.length > 200) description = `${description.slice(0, 197).replace(/\s+\S*$/, "").trim()}…`;
  return description;
}

function replaceMetaContent(html, attribute, key, content) {
  const escapedContent = escapeHtmlAttribute(content);
  const tagPattern = new RegExp(`<meta\\b(?=[^>]*\\b${attribute}=["']${key}["'])(?=[^>]*\\bcontent=)[^>]*>`, "i");
  return html.replace(tagPattern, (tag) => tag.replace(/\bcontent=(["'])[^"']*\1/i, `content="${escapedContent}"`));
}

async function addContentShareMetadata(response, request, assetPath, env) {
  if (!/^\/pages\/content-detail(?:\.html)?\/?$/i.test(assetPath)) return response;
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const db = getDbBinding(env);
  if (!id || !db) return response;

  try {
    const material = await db.prepare("SELECT * FROM materials WHERE id = ?").bind(id).first();
    if (!material || (material.status && String(material.status).toLowerCase() !== "published")) return response;

    const title = `${material.title || material.name || "درس علمي"} | الشيخ محمد أحمد الهادي الكرار`;
    const description = previewDescription(material);
    const canonicalUrl = new URL(`/pages/content-detail?id=${encodeURIComponent(id)}`, url.origin).toString();
    let html = await response.text();
    html = html.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, `<title>${escapeHtmlAttribute(title)}</title>`);
    html = replaceMetaContent(html, "name", "description", description);
    html = replaceMetaContent(html, "property", "og:title", title);
    html = replaceMetaContent(html, "property", "og:description", description);
    html = replaceMetaContent(html, "property", "og:url", canonicalUrl);
    html = replaceMetaContent(html, "name", "twitter:title", title);
    html = replaceMetaContent(html, "name", "twitter:description", description);
    if (!/<meta\b[^>]*property=["']og:url["']/i.test(html)) {
      html = html.replace("</head>", `<meta property="og:url" content="${escapeHtmlAttribute(canonicalUrl)}">\n</head>`);
    }
    if (!/<link\b[^>]*rel=["']canonical["']/i.test(html)) {
      html = html.replace("</head>", `<link rel="canonical" href="${escapeHtmlAttribute(canonicalUrl)}">\n</head>`);
    }
    const headers = new Headers(response.headers);
    headers.delete("Content-Length");
    headers.delete("Content-Encoding");
    headers.delete("ETag");
    return new Response(html, { status: response.status, statusText: response.statusText, headers });
  } catch (error) {
    console.error("Unable to add content share metadata", { id, message: error?.message || String(error) });
    return response;
  }
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text || ""));
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function ensureD1SchemaAndMigrate(db, env = {}) {
  if (!db) return { initialized: false, reason: "لم يتم العثور على ربط D1" };

  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      icon TEXT DEFAULT '📚',
      created_at TEXT DEFAULT (datetime('now'))
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS materials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      author TEXT DEFAULT 'الشيخ محمد أحمد الهادي الكرار',
      category_id INTEGER,
      category_name TEXT DEFAULT 'عام',
      content_type TEXT DEFAULT 'audio',
      audio_url TEXT,
      document_url TEXT,
      archive_url TEXT,
      storage_key TEXT,
      duration INTEGER DEFAULT 0,
      body TEXT DEFAULT '[]',
      keywords TEXT DEFAULT '[]',
      status TEXT DEFAULT 'published',
      published_at TEXT DEFAULT (datetime('now')),
      created_at TEXT DEFAULT (datetime('now'))
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS mushaf_playlist_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_key TEXT NOT NULL DEFAULT 'baqarah-recitation',
      material_id INTEGER NOT NULL,
      surah_number INTEGER NOT NULL DEFAULT 2,
      start_ayah INTEGER NOT NULL,
      end_ayah INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE (playlist_key, material_id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS app_releases (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      status TEXT NOT NULL DEFAULT 'coming_soon' CHECK (status IN ('coming_soon', 'published')),
      version TEXT NOT NULL DEFAULT '',
      release_notes TEXT NOT NULL DEFAULT '',
      r2_key TEXT NOT NULL DEFAULT '',
      apk_url TEXT NOT NULL DEFAULT '',
      file_size INTEGER NOT NULL DEFAULT 0,
      uploaded_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS lectures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      mosque TEXT DEFAULT '',
      lecture_date TEXT,
      lecture_time TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      status TEXT DEFAULT 'scheduled',
      created_at TEXT DEFAULT (datetime('now'))
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question TEXT NOT NULL,
      asker_name TEXT DEFAULT 'زائر',
      answer TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',
      created_at TEXT DEFAULT (datetime('now')),
      answered_at TEXT,
      answer_audio_url TEXT
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS public_question_rate_limits (
      ip_hash TEXT PRIMARY KEY,
      last_submitted_at INTEGER NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      username TEXT,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'admin',
      status TEXT DEFAULT 'active',
      must_change_password INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS auth_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS sheikh_push_devices (
      registration_token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      actor TEXT DEFAULT 'admin',
      details TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    )`),
  ]);
  try { await db.prepare("ALTER TABLE questions ADD COLUMN category TEXT DEFAULT 'عام'").run(); } catch (_) {}
  try { await db.prepare("ALTER TABLE questions ADD COLUMN answer_audio_url TEXT").run(); } catch (_) {}
  try { await db.prepare("ALTER TABLE users ADD COLUMN status TEXT DEFAULT 'active'").run(); } catch (_) {}
  try { await db.prepare("ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0").run(); } catch (_) {}

  const userCount = await db.prepare("SELECT COUNT(*) as total FROM users").first();
  if (Number(userCount?.total || 0) === 0) {
    const identifier = String(env.DSACMS_INITIAL_ADMIN_USERNAME || "admin").trim().toLowerCase();
    const email = String(env.DSACMS_INITIAL_ADMIN_EMAIL || "admin@dsacms.local").trim().toLowerCase();
    const password = String(env.DSACMS_INITIAL_ADMIN_PASSWORD || "");
    if (!password) return { initialized: true, usersSeeded: false, adminSetupRequired: true };
    await db.prepare(
      "INSERT INTO users (name, email, username, password_hash, role, status, must_change_password) VALUES (?, ?, ?, ?, 'admin', 'active', 1)"
    ).bind("مدير النظام", email, identifier, await sha256Hex(password)).run();
  }
  return { initialized: true, usersSeeded: Number(userCount?.total || 0) === 0 };
}

async function writeAuditLog(db, request, action, details = "") {
  const session = await getD1SessionUser(db, request).catch(() => null);
  const actor = String(session?.username || session?.email || "system").slice(0, 160);
  await db.prepare("INSERT INTO audit_logs (action, actor, details) VALUES (?, ?, ?)")
    .bind(action, actor, String(details || "").slice(0, 1000)).run();
}

async function getD1SessionUser(db, request) {
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  return db.prepare(
    `SELECT u.id, u.name, u.email, u.username, u.role, u.status
     FROM auth_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'`
  ).bind(await sha256Hex(token), new Date().toISOString()).first();
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function pemToBytes(pem) {
  const base64 = String(pem || "").replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function getFirebaseAccessToken(account) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })))}.${bytesToBase64Url(new TextEncoder().encode(JSON.stringify({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })))}`;
  const key = await crypto.subtle.importKey("pkcs8", pemToBytes(account.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const assertion = `${unsigned}.${bytesToBase64Url(new Uint8Array(signature))}`;
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!response.ok) throw new Error(`Firebase OAuth returned ${response.status}`);
  const result = await response.json();
  return result.access_token;
}

async function sendQuestionPush(db, env, question, userId = null, isTest = false) {
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) return { registered: 0, accepted: 0, failures: ["service_account_missing"] };
  const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (!account.project_id || !account.client_email || !account.private_key) throw new Error("Firebase service account configuration is incomplete");
  const query = userId == null
    ? db.prepare("SELECT registration_token FROM sheikh_push_devices")
    : db.prepare("SELECT registration_token FROM sheikh_push_devices WHERE user_id = ?").bind(userId);
  const { results = [] } = await query.all();
  if (!results.length) return { registered: 0, accepted: 0, failures: [] };
  const bearer = await getFirebaseAccessToken(account);
  const outcomes = await Promise.all(results.map(async ({ registration_token: token }) => {
    try {
      const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: {
          token,
          notification: isTest
            ? { title: "اختبار إشعارات التطبيق", body: "إشعارات الأسئلة تعمل على هذا الجهاز." }
            : { title: "سؤال عام جديد", body: "وصل سؤال جديد للشيخ." },
          data: isTest ? { test: "true" } : { question_id: String(question.id) },
          android: { priority: "high", notification: { channel_id: "contact_requests" } },
        } }),
      });
      if (response.ok) return { accepted: true };
      const error = await response.json().catch(() => ({}));
      const details = error.error?.details || [];
      if (details.some((detail) => detail.errorCode === "UNREGISTERED")) {
        await db.prepare("DELETE FROM sheikh_push_devices WHERE registration_token = ?").bind(token).run();
      }
      const code = details.find((detail) => detail.errorCode)?.errorCode || error.error?.status || `HTTP_${response.status}`;
      console.warn("Question push rejected by FCM", response.status, code);
      return { accepted: false, code };
    } catch (error) {
      console.warn("Question push delivery failed", error?.message || "unknown error");
      return { accepted: false, code: "network_or_auth_error" };
    }
  }));
  return {
    registered: results.length,
    accepted: outcomes.filter((outcome) => outcome.accepted).length,
    failures: outcomes.filter((outcome) => !outcome.accepted).map((outcome) => outcome.code),
  };
}

function getRealExt(urlStr, fallback = ".mp3") {
  try {
    const p = new URL(urlStr, "https://www.mohamedalahadi.com").pathname;
    const m = p.match(/\.(mp3|m4a|wav|ogg|aac|flac|pdf|docx?|zip)$/i);
    if (m) return "." + m[1].toLowerCase();
  } catch (_) {}
  return fallback;
}

async function handleDownloadProxy(request, env, url) {
  const origin = request.headers.get("Origin") || "*";
  const targetUrl = url.searchParams.get("url") || "";
  const rawFilename = url.searchParams.get("filename") || "";
  const r2 = getR2Binding(env);

  if (!targetUrl) {
    return jsonResponse({ error: "يرجى تحديد رابط الملف للتحميل" }, 400, origin);
  }

  const ext = getRealExt(targetUrl, ".mp3");
  let cleanTitle = String(rawFilename || "مادة-علمية")
    .replace(/^dsacms-(media|download|audio|doc)(\.[a-z0-9]+)?$/i, "")
    .replace(/[\/\\:*?"<>|\r\n]+/g, " ")
    .replace(/\.(mp3|m4a|wav|ogg|aac|flac|pdf|docx?|zip)$/i, "")
    .trim();
  if (!cleanTitle) cleanTitle = "مادة-علمية";
  const finalFilename = `${cleanTitle}${ext}`;
  const asciiFallback = `media${ext}`;
  const contentDisposition = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(finalFilename)}`;
  const rangeHeader = request.headers.get("Range");

  if (r2) {
    try {
      const parsedTarget = new URL(targetUrl, url.origin);
      const mediaPrefix = "/api/media/";
      const mediaIndex = parsedTarget.pathname.indexOf(mediaPrefix);
      const r2Key = decodeURIComponent(mediaIndex >= 0
        ? parsedTarget.pathname.slice(mediaIndex + mediaPrefix.length)
        : parsedTarget.pathname.replace(/^\/+/, ""));
      const meta = request.method === "HEAD" || rangeHeader ? await r2.head(r2Key) : null;
      if ((request.method === "HEAD" || rangeHeader) && !meta) return jsonResponse({ error: "الملف غير موجود في R2" }, 404, origin);
      let range = null;
      if (rangeHeader && meta) {
        const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
        if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416, headers: { ...corsHeaders(origin), "Content-Range": `bytes */${meta.size}` } });
        const start = match[1] ? Number(match[1]) : Math.max(0, meta.size - Number(match[2]));
        const end = match[1] ? Math.min(meta.size - 1, match[2] ? Number(match[2]) : meta.size - 1) : meta.size - 1;
        if (start >= meta.size || end < start) return new Response(null, { status: 416, headers: { ...corsHeaders(origin), "Content-Range": `bytes */${meta.size}` } });
        range = { offset: start, length: end - start + 1 };
      }
      const obj = request.method === "HEAD" ? meta : await r2.get(r2Key, range ? { range } : {});
      if (obj) {
        const headers = new Headers(corsHeaders(origin));
        headers.set("Content-Type", "application/octet-stream");
        headers.set("Content-Disposition", contentDisposition);
        headers.set("Accept-Ranges", "bytes");
        headers.set("Cache-Control", "public, max-age=31536000");
        if (range) {
          headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${meta.size}`);
          headers.set("Content-Length", String(range.length));
        } else if (obj.size != null) headers.set("Content-Length", String(obj.size));
        return new Response(request.method === "HEAD" ? null : obj.body, { status: range ? 206 : 200, headers });
      }
    } catch (_) {}
  }

  const upstream = await fetch(targetUrl, {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers: rangeHeader ? { Range: rangeHeader } : {},
  });
  const headers = new Headers(corsHeaders(origin));
  headers.set("Content-Type", "application/octet-stream");
  headers.set("Content-Disposition", contentDisposition);
  if (upstream.headers.get("Content-Length")) {
    headers.set("Content-Length", upstream.headers.get("Content-Length"));
  }
  if (upstream.headers.get("Content-Range")) headers.set("Content-Range", upstream.headers.get("Content-Range"));
  if (upstream.headers.get("Accept-Ranges")) headers.set("Accept-Ranges", upstream.headers.get("Accept-Ranges"));
  return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers });
}

function normalizeGeminiAudioMime(rawMime, pathOrUrl = "") {
  const lowerUrl = String(pathOrUrl || "").toLowerCase().split("?")[0];
  if (lowerUrl.endsWith(".mp3")) return "audio/mp3";
  if (lowerUrl.endsWith(".m4a") || lowerUrl.endsWith(".mp4")) return "audio/mp4";
  if (lowerUrl.endsWith(".wav")) return "audio/wav";
  if (lowerUrl.endsWith(".ogg") || lowerUrl.endsWith(".opus")) return "audio/ogg";
  if (lowerUrl.endsWith(".flac")) return "audio/flac";
  if (lowerUrl.endsWith(".aac")) return "audio/aac";
  const clean = String(rawMime || "").toLowerCase().split(";")[0].trim();
  if (clean === "audio/mpeg" || clean === "audio/mp3") return "audio/mp3";
  if (clean === "audio/x-m4a" || clean === "audio/m4a" || clean === "audio/mp4") return "audio/mp4";
  if (clean.startsWith("audio/")) return clean;
  return "audio/mp3";
}

async function analyzeAudioWithGemini(env, { audioUrl, storageKey, mode = "full", categories = [] }, originUrl) {
  const apiKey = String(env.GEMINI_API_KEY || "").trim();
  if (!apiKey) throw new Error("مفتاح GEMINI_API_KEY غير مضاف في إعدادات Cloudflare Variables and Secrets.");
  const r2 = getR2Binding(env);
  let audioStream = null, contentLength = 0, mimeType = "audio/mpeg";
  let keyToTry = String(storageKey || "").trim();
  if (!keyToTry && audioUrl) {
    try { keyToTry = decodeURIComponent(new URL(audioUrl, originUrl).pathname.replace(/^\/api\/media\//, "").replace(/^\/+/, "")); } catch (_) {}
  }
  if (r2 && keyToTry) {
    const obj = (await r2.get(keyToTry)) || (await r2.get(`media/${keyToTry.replace(/^media\//, "")}`));
    if (obj) { audioStream = obj.body; contentLength = Number(obj.size || 0); mimeType = obj.httpMetadata?.contentType || (/\.m4a$/i.test(keyToTry) ? "audio/mp4" : "audio/mpeg"); }
  }
  if (!audioStream && audioUrl) {
    const resolvedUrl = audioUrl.startsWith("/") ? `${originUrl}${audioUrl}` : audioUrl;
    const upstream = await fetch(resolvedUrl);
    if (!upstream.ok) throw new Error("تعذر الوصول إلى الملف الصوتي من الرابط المحدد لتحليله.");
    audioStream = upstream.body; contentLength = Number(upstream.headers.get("Content-Length") || 0);
    const ct = upstream.headers.get("Content-Type"); if (ct && ct.includes("audio/")) mimeType = ct.split(";")[0].trim();
  }
  if (!audioStream) throw new Error("لم يتم العثور على الملف الصوتي لتحليله. تأكد من رفع الملف أولاً.");
  mimeType = normalizeGeminiAudioMime(mimeType, keyToTry || audioUrl);
  const startHeaders = { "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Command": "start", "X-Goog-Upload-Header-Content-Type": mimeType, "Content-Type": "application/json" };
  if (contentLength > 0) startHeaders["X-Goog-Upload-Header-Content-Length"] = String(contentLength);
  const startRes = await fetch(`https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`, { method: "POST", headers: startHeaders, body: JSON.stringify({ file: { display_name: `dsacms_audio_${Date.now()}` } }) });
  if (!startRes.ok) { console.error("Gemini Upload Start Error:", await startRes.text().catch(() => "")); throw new Error("تعذر بدء جلسة رفع الملف الصوتي إلى خدمة الذكاء الاصطناعي."); }
  const googleUploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!googleUploadUrl) throw new Error("لم يرجع خادم Gemini رابط استلام الملف الصوتي.");
  const uploadHeaders = { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize", "Content-Type": mimeType };
  if (contentLength > 0) uploadHeaders["Content-Length"] = String(contentLength);
  const uploadRes = await fetch(googleUploadUrl, { method: "POST", headers: uploadHeaders, body: audioStream });
  if (!uploadRes.ok) { console.error("Gemini Stream Upload Error:", await uploadRes.text().catch(() => "")); throw new Error("تعذر نقل الملف الصوتي لتحليله بالذكاء الاصطناعي."); }
  const uploadedFileInfo = await uploadRes.json();
  const fileUri = uploadedFileInfo?.file?.uri, googleFileName = uploadedFileInfo?.file?.name;
  if (!fileUri) throw new Error("لم يتم استلام معرف الملف الصوتي من Gemini.");
  try {
    let fileState = uploadedFileInfo?.file?.state || "ACTIVE";
    for (let i = 0; i < 12 && fileState === "PROCESSING"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const checkRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/${googleFileName}?key=${encodeURIComponent(apiKey)}`);
      if (checkRes.ok) fileState = (await checkRes.json())?.state || "ACTIVE";
    }
    const catListText = Array.isArray(categories) && categories.length ? categories.map((c) => c.name || c).join("، ") : "خطب جمعة، تفسير، دروس عامة، محاضرات، عقيدة، فقه";
    const promptText = `أنت مساعد علمي شرعي متخصص في أرشفة دروس وخطب فضيلة الشيخ محمد أحمد الهادي الكرار. استمع إلى التسجيل بالكامل، وأخرج كائن JSON صالحاً باللغة العربية الفصحى يحتوي title عنواناً دقيقاً وجذاباً، suggestedTitles مصفوفة من 3 بدائل، description نبذة وافية من سطرين إلى ثلاثة، categoryName تصنيفاً من هذه القائمة فقط (${catListText})، keywords من 5 إلى 8 كلمات مفتاحية، وmarkdownBody تفريغاً كاملاً منسقاً بـ Markdown (اتركه فارغاً في وضع metadata). في التفريغ استخدم ## للعناوين، وضع الآيات بين ﴿...﴾ داخل اقتباس >، والأحاديث والاقتباسات في >، والنقاط بالقوائم، وأبرز المهم بخط عريض. صحح العفوي إملائياً مع الحفاظ على كلام الشيخ ومعانيه.`;
    mimeType = normalizeGeminiAudioMime(mimeType, keyToTry || audioUrl);
    const modelAttempts = [
      { model: "gemini-2.5-flash", config: { temperature: 0.2, maxOutputTokens: 65536, responseMimeType: "application/json", thinkingConfig: { thinkingBudget: 0 } } },
      { model: "gemini-2.5-flash", config: { temperature: 0.2, maxOutputTokens: 32768, responseMimeType: "application/json" } },
      { model: "gemini-2.5-flash-lite", config: { temperature: 0.2, maxOutputTokens: 8192, responseMimeType: "application/json" } },
    ];
    let genData = null;
    let lastGoogleError = "";
    for (const attempt of modelAttempts) {
      const genRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${attempt.model}:generateContent?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ fileData: { mimeType, fileUri } }, { text: promptText }] }],
          generationConfig: attempt.config,
        }),
      });
      if (genRes.ok) { genData = await genRes.json(); break; }
      const errText = await genRes.text().catch(() => "");
      console.error(`Gemini [${attempt.model}] Error (${genRes.status}):`, errText);
      try { lastGoogleError = JSON.parse(errText)?.error?.message || `HTTP ${genRes.status}`; }
      catch (_) { lastGoogleError = `HTTP ${genRes.status}`; }
    }
    if (!genData) throw new Error(`تعذر إكمال التحليل الذكي للملف الصوتي (${lastGoogleError}).`);
    const parts = genData?.candidates?.[0]?.content?.parts || [];
    const textPart = parts.find((part) => typeof part.text === "string" && !part.thought) || parts[0];
    let rawJsonText = String(textPart?.text || "{}").trim();
    rawJsonText = rawJsonText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const firstBrace = rawJsonText.indexOf("{");
    const lastBrace = rawJsonText.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) rawJsonText = rawJsonText.slice(firstBrace, lastBrace + 1);
    const parsed = JSON.parse(rawJsonText);
    return { title: String(parsed.title || "").trim(), suggestedTitles: Array.isArray(parsed.suggestedTitles) ? parsed.suggestedTitles.slice(0, 3) : [], description: String(parsed.description || "").trim(), categoryName: String(parsed.categoryName || "").trim(), keywords: Array.isArray(parsed.keywords) ? parsed.keywords : [], markdownBody: String(parsed.markdownBody || "").trim() };
  } finally {
    if (googleFileName) fetch(`https://generativelanguage.googleapis.com/v1beta/${googleFileName}?key=${encodeURIComponent(apiKey)}`, { method: "DELETE" }).catch(() => {});
  }
}

async function handleApiRoute(request, env, url, context) {
  const origin = request.headers.get("Origin") || "*";
  const method = request.method.toUpperCase();
  const path = url.pathname.replace(/^\/api\/?/, "/").replace(/\/+$/, "") || "/";
  const db = getDbBinding(env);
  const r2 = getR2Binding(env);

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  if (path === "/app-release" && method === "GET") {
    if (!db) return jsonResponse({ error: "خدمة الإصدارات غير متاحة حالياً." }, 503, origin);
    await ensureAppReleasesTable(db);
    const row = await db.prepare("SELECT status, version, release_notes, r2_key, apk_url FROM app_releases WHERE id = 1").first();
    const objectExists = Boolean(row?.r2_key && r2 && await r2.head(row.r2_key));
    return jsonResponse(publicRelease(row, objectExists), 200, origin);
  }

  if (["/admin/app-release", "/admin/app-release/upload"].includes(path)) {
    if (!db) return jsonResponse({ error: "خدمة الإصدارات غير متاحة حالياً." }, 503, origin);
    const actor = await getD1SessionUser(db, request).catch(() => null);
    if (!actor) return jsonResponse({ error: "سجّل الدخول أولاً." }, 401, origin);
    if (!["admin", "site_admin", "app_developer"].includes(String(actor.role || "").toLowerCase())) {
      return jsonResponse({ error: "ليس لديك صلاحية إدارة إصدارات التطبيق." }, 403, origin);
    }
    await ensureAppReleasesTable(db);

    if (path === "/admin/app-release" && method === "GET") {
      const row = await db.prepare("SELECT status, version, release_notes, r2_key, apk_url, file_size, uploaded_at, updated_at FROM app_releases WHERE id = 1").first();
      return jsonResponse(row || { status: "coming_soon", version: "", release_notes: "", r2_key: "", apk_url: "", file_size: 0, uploaded_at: null }, 200, origin);
    }

    if (path === "/admin/app-release" && method === "PATCH") {
      const body = await request.json().catch(() => ({}));
      const existing = await db.prepare("SELECT * FROM app_releases WHERE id = 1").first();
      const status = String(body.status || existing?.status || "coming_soon");
      const version = String(body.version ?? existing?.version ?? "").trim();
      const notes = String(body.release_notes ?? existing?.release_notes ?? "").trim().slice(0, 4000);
      if (!["coming_soon", "published"].includes(status)) return jsonResponse({ error: "حالة الإصدار غير معروفة." }, 400, origin);
      if (version && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return jsonResponse({ error: "اكتب رقم الإصدار بصيغة مثل 1.0.0." }, 400, origin);
      if (version && existing?.version && version !== existing.version) return jsonResponse({ error: "ارفع ملف APK جديداً عند تغيير رقم الإصدار." }, 400, origin);
      if (status === "published" && (!existing?.r2_key || !version || !r2 || !(await r2.head(existing.r2_key)))) return jsonResponse({ error: "ارفع ملف APK ورقم إصدار قبل نشره." }, 400, origin);
      await db.prepare(`INSERT INTO app_releases (id, status, version, release_notes, r2_key, apk_url, file_size, uploaded_at, updated_at)
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET status=excluded.status, version=excluded.version, release_notes=excluded.release_notes,
          r2_key=excluded.r2_key, apk_url=excluded.apk_url, file_size=excluded.file_size, uploaded_at=excluded.uploaded_at, updated_at=datetime('now')`)
        .bind(status, version, notes, existing?.r2_key || "", existing?.apk_url || "", Number(existing?.file_size || 0), existing?.uploaded_at || null).run();
      await writeAuditLog(db, request, "UPDATE_APP_RELEASE", `${status}:${version}`);
      const row = await db.prepare("SELECT status, version, release_notes, r2_key, apk_url, file_size, uploaded_at, updated_at FROM app_releases WHERE id = 1").first();
      return jsonResponse(row, 200, origin);
    }

    if (path === "/admin/app-release/upload" && method === "POST") {
      if (!r2) return jsonResponse({ error: "تخزين R2 غير متاح حالياً." }, 503, origin);
      const filename = String(request.headers.get("X-App-Filename") || "").trim();
      const version = String(request.headers.get("X-App-Version") || "").trim();
      const releaseNotes = String(request.headers.get("X-Release-Notes") || "").trim().slice(0, 4000);
      const desiredStatus = String(request.headers.get("X-App-Status") || "coming_soon");
      const contentType = String(request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      const size = Number(request.headers.get("Content-Length") || request.headers.get("X-App-File-Size") || 0);
      if (!/\.apk$/i.test(filename)) return jsonResponse({ error: "اختر ملفاً بامتداد APK فقط." }, 415, origin);
      if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return jsonResponse({ error: "اكتب رقم الإصدار بصيغة مثل 1.0.0." }, 400, origin);
      if (!["coming_soon", "published"].includes(desiredStatus)) return jsonResponse({ error: "حالة الإصدار غير معروفة." }, 400, origin);
      if (!["application/vnd.android.package-archive", "application/octet-stream"].includes(contentType)) return jsonResponse({ error: "نوع الملف غير مدعوم؛ ارفع ملف APK." }, 415, origin);
      if (!Number.isFinite(size) || size < 1) return jsonResponse({ error: "تعذر تحديد حجم الملف." }, 400, origin);
      if (size > APP_RELEASE_MAX_BYTES) return jsonResponse({ error: "الحد الأقصى لحجم APK هو 95 ميغابايت حالياً." }, 413, origin);
      if (!request.body) return jsonResponse({ error: "ملف APK فارغ أو غير قابل للقراءة." }, 400, origin);

      const sourceReader = request.body.getReader();
      const prefixChunks = [];
      const signature = [];
      while (signature.length < 4) {
        const part = await sourceReader.read();
        if (part.done) break;
        prefixChunks.push(part.value);
        for (const byte of part.value) {
          signature.push(byte);
          if (signature.length === 4) break;
        }
      }
      if (signature.length < 4 || signature[0] !== 0x50 || signature[1] !== 0x4b || signature[2] !== 0x03 || signature[3] !== 0x04) {
        await sourceReader.cancel().catch(() => {});
        return jsonResponse({ error: "محتوى الملف لا يبدو ملف APK صالحاً." }, 415, origin);
      }
      let prefixIndex = 0;
      const replayBody = new ReadableStream({
        async pull(controller) {
          if (prefixIndex < prefixChunks.length) {
            controller.enqueue(prefixChunks[prefixIndex++]);
            return;
          }
          const part = await sourceReader.read();
          if (part.done) controller.close();
          else controller.enqueue(part.value);
        },
        cancel(reason) { return sourceReader.cancel(reason); },
      });

      const key = `apps/khutba/${version}/${crypto.randomUUID()}.apk`;
      let streamedBytes = 0;
      const boundedBody = replayBody.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          streamedBytes += chunk.byteLength;
          if (streamedBytes > APP_RELEASE_MAX_BYTES) throw new Error("APP_RELEASE_TOO_LARGE");
          controller.enqueue(chunk);
        },
      }));
      try {
        await r2.put(key, boundedBody, { httpMetadata: { contentType: "application/vnd.android.package-archive", cacheControl: "public, max-age=31536000, immutable" } });
      } catch (uploadError) {
        if (streamedBytes > APP_RELEASE_MAX_BYTES) {
          await r2.delete(key).catch(() => {});
          return jsonResponse({ error: "الحد الأقصى لحجم APK هو 95 ميغابايت حالياً." }, 413, origin);
        }
        throw uploadError;
      }
      if (streamedBytes !== size) {
        await r2.delete(key).catch(() => {});
        return jsonResponse({ error: "حجم الملف المرسل لا يطابق الحجم المحدد." }, 400, origin);
      }
      const apkUrl = `${url.origin}/api/media/${key}`;
      const uploadedAt = new Date().toISOString();
      await db.prepare(`INSERT INTO app_releases (id, status, version, release_notes, r2_key, apk_url, file_size, uploaded_at, updated_at)
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET status=excluded.status, version=excluded.version, release_notes=excluded.release_notes,
          r2_key=excluded.r2_key, apk_url=excluded.apk_url, file_size=excluded.file_size, uploaded_at=excluded.uploaded_at, updated_at=datetime('now')`)
        .bind(desiredStatus, version, releaseNotes, key, apkUrl, size, uploadedAt).run();
      await writeAuditLog(db, request, "UPLOAD_APP_RELEASE", `${version}:${size}`);
      const row = await db.prepare("SELECT status, version, release_notes, r2_key, apk_url, file_size, uploaded_at, updated_at FROM app_releases WHERE id = 1").first();
      return jsonResponse(row, 201, origin);
    }

    return jsonResponse({ error: "الطريقة غير مدعومة." }, 405, origin);
  }

  // أبقِ ترحيل قاعدة البيانات صريحاً؛ تشغيل DDL مع كل طلب API يسبب تعارضات ويعطل القراءة.
  if (path === "/init-d1") {
    if (!db) {
      return jsonResponse(
        {
          status: "waiting_for_binding",
          message: "تم تشغيل _worker.js لكن ربط قاعدة بيانات D1 غير ظاهر في المتغيرات حالياً.",
          detectedEnvKeys: Object.keys(env || {}),
          dbBound: false,
          r2Bound: Boolean(r2),
          howToFix:
            "ادخل إلى Cloudflare Dashboard -> Settings -> Bindings وأضف ربط D1 و R2 ثم أعد النشر، أو راجع wrangler.toml.",
        },
        200,
        origin
      );
    }
    const migInfo = await ensureD1SchemaAndMigrate(db, env);
    const matCount = await db.prepare("SELECT COUNT(*) as c FROM materials").first();
    const catCount = await db.prepare("SELECT COUNT(*) as c FROM categories").first();
    const lecCount = await db.prepare("SELECT COUNT(*) as c FROM lectures").first();
    const userCount = await db.prepare("SELECT COUNT(*) as c FROM users").first();
    return jsonResponse(
      {
        status: "ok",
        message: "Cloudflare D1 و R2 جاهزان لمعالجة بيانات الموقع وملفاته.",
        detectedEnvKeys: Object.keys(env || {}),
        dbBound: true,
        r2Bound: Boolean(r2),
        materialsCount: matCount?.c || 0,
        categoriesCount: catCount?.c || 0,
        lecturesCount: lecCount?.c || 0,
        usersCount: userCount?.c || 0,
        migration: migInfo,
      },
      200,
      origin
    );
  }

  if (path === "/ai/analyze-audio" && method === "POST") {
    try {
      if (!db) return jsonResponse({ ok: false, error: "خدمة الدخول غير متاحة حالياً." }, 503, origin);
      const sessionUser = await getD1SessionUser(db, request);
      if (!sessionUser || !["admin", "site_admin", "manager"].includes(String(sessionUser.role).toLowerCase())) return jsonResponse({ ok: false, error: "يلزم تسجيل الدخول بحساب مدير لتحليل الصوت." }, 401, origin);
      const body = await request.json();
      const result = await analyzeAudioWithGemini(env, body, url.origin);
      return jsonResponse({ ok: true, ...result }, 200, origin);
    } catch (err) {
      return jsonResponse({ ok: false, error: err?.message || "تعذر تحليل الملف الصوتي بالذكاء الاصطناعي." }, 500, origin);
    }
  }

  if (path === "/download") {
    return handleDownloadProxy(request, env, url);
  }

  // الرفع المباشر إلى حاوية R2 المربوطة بالـ Worker
  if (path === "/r2-upload" && method === "PUT") {
    if (!r2) {
      return jsonResponse({ error: "حاوية R2 غير مربوطة بعد في إعدادات Cloudflare Bindings" }, 503, origin);
    }
    const uploader = db ? await getD1SessionUser(db, request).catch(() => null) : null;
    if (!uploader) return jsonResponse({ error: "authentication is required" }, 401, origin);
    if (!["admin", "site_admin", "manager"].includes(String(uploader.role || "").toLowerCase())) return jsonResponse({ error: "forbidden" }, 403, origin);
    const key = url.searchParams.get("key") || `media/audio/${Date.now()}.mp3`;
    if (!/^media\/(?:audio|books)\/[A-Za-z0-9._/-]{1,220}$/.test(key) || key.includes("..")) return jsonResponse({ error: "مسار التخزين غير صالح." }, 400, origin);
    const contentType = request.headers.get("Content-Type") || "application/octet-stream";
    await r2.put(key, request.body, {
      httpMetadata: { contentType },
    });
    const fileUrl = `${url.origin}/api/media/${key.replace(/^\/+/, "")}`;
    return jsonResponse({ ok: true, fileUrl, storageKey: key }, 200, origin);
  }

  // تمرير الرفع الاحتياطي إلى Worker الأرشيف عبر Service Binding؛ تبقى مفاتيح IA على الخادم.
  if (path === "/archive-upload" && method === "PUT") {
    if (!env.ARCHIVE_WORKER || !env.MEDIA_UPLOAD_SECRET) {
      return jsonResponse({ error: "مسار Internet Archive الاحتياطي غير مهيأ" }, 503, origin);
    }
    const headers = new Headers({
      "Authorization": request.headers.get("Authorization") || "",
      "Content-Type": request.headers.get("Content-Type") || "application/octet-stream",
      "Origin": request.headers.get("Origin") || "",
    });
    const archiveResponse = await env.ARCHIVE_WORKER.fetch(new Request("https://dsacms-archive-worker/upload", {
      method: "PUT", headers, body: request.body,
    }));
    return new Response(archiveResponse.body, {
      status: archiveResponse.status,
      headers: { "Content-Type": archiveResponse.headers.get("Content-Type") || "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders(origin) },
    });
  }

  // قراءة الملفات من R2 مع دعم طلبات الوسائط ذات النطاق الجزئي (stream seeking).
  if (path.startsWith("/media/") && (method === "GET" || method === "HEAD")) {
    if (!r2) return jsonResponse({ error: "R2 not bound" }, 404, origin);
    const key = decodeURIComponent(path.replace(/^\/media\//, ""));
    const rangeHeader = request.headers.get("Range");
    const meta = method === "HEAD" || rangeHeader ? await r2.head(key) : null;
    if ((method === "HEAD" || rangeHeader) && !meta) return jsonResponse({ error: "الملف غير موجود في R2" }, 404, origin);
    let range = null;
    if (rangeHeader && meta) {
      const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
      if (!match || (!match[1] && !match[2])) {
        return new Response(null, { status: 416, headers: { ...corsHeaders(origin), "Content-Range": `bytes */${meta.size}` } });
      }
      const start = match[1] ? Number(match[1]) : Math.max(0, meta.size - Number(match[2]));
      const end = match[1] ? Math.min(meta.size - 1, match[2] ? Number(match[2]) : meta.size - 1) : meta.size - 1;
      if (start >= meta.size || end < start) {
        return new Response(null, { status: 416, headers: { ...corsHeaders(origin), "Content-Range": `bytes */${meta.size}` } });
      }
      range = { offset: start, length: end - start + 1 };
    }
    const obj = method === "HEAD" ? meta : await r2.get(key, range ? { range } : {});
    if (!obj) return jsonResponse({ error: "الملف غير موجود في R2" }, 404, origin);
    const headers = new Headers(corsHeaders(origin));
    const ext = getRealExt(key, ".mp3");
    const mime =
      obj.httpMetadata?.contentType ||
      (ext === ".pdf" ? "application/pdf" : ext === ".m4a" ? "audio/mp4" : "audio/mpeg");
    headers.set("Content-Type", mime);
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "public, max-age=31536000");
    if (range) {
      const first = range.offset;
      const last = first + range.length - 1;
      headers.set("Content-Range", `bytes ${first}-${last}/${meta.size}`);
      headers.set("Content-Length", String(range.length));
    } else if (obj.size != null) {
      headers.set("Content-Length", String(obj.size));
    }
    return new Response(method === "HEAD" ? null : obj.body, { status: range ? 206 : 200, headers });
  }

  if ((path === "/media-upload" || path === "/uploads/presigned-url") && method === "POST") {
    const actor = db ? await getD1SessionUser(db, request).catch(() => null) : null;
    if (!actor) return jsonResponse({ error: "authentication is required" }, 401, origin);
    if (!["admin", "site_admin", "manager"].includes(actor.role)) return jsonResponse({ error: "forbidden" }, 403, origin);
    const body = await request.json().catch(() => ({}));
      const rawName = String(body.filename || body.name || "file.mp3");
      const extMatch = rawName.match(/\.([a-zA-Z0-9]+)$/);
      const ext = extMatch ? extMatch[1].toLowerCase() : "mp3";
      const allowedExts = ["mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "opus", "wma", "pdf"];
      if (!allowedExts.includes(ext)) return jsonResponse({ error: "صيغة الملف غير مدعومة" }, 400, origin);
      const isPdf = ext === "pdf" || String(body.contentType || "").includes("pdf");
      const folder = isPdf ? "books" : "audio";
      const randomId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const key = `media/${folder}/${randomId}.${ext}`;
      const fileUrl = `${url.origin}/api/media/${key}`;
      const archiveReady = Boolean(env.ARCHIVE_WORKER && env.MEDIA_UPLOAD_SECRET && Number(body.size) > 0 && Number(body.size) <= 90 * 1024 * 1024);
      const archiveItemId = `dsacms-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
      const archiveToken = archiveReady ? await signArchiveUpload({
        itemId: archiveItemId,
        key: `media.${ext}`,
        size: Number(body.size),
        contentType: body.contentType || (isPdf ? "application/pdf" : "audio/mpeg"),
        title: String(body.title || rawName).slice(0, 500),
        description: String(body.description || "").slice(0, 2000),
        origin,
        expiresAt: Math.floor(Date.now() / 1000) + 15 * 60,
      }, env.MEDIA_UPLOAD_SECRET) : null;
      const archiveUploadUrl = archiveReady ? `${url.origin}/api/archive-upload` : null;
      if (!r2 && !archiveReady) return jsonResponse({ error: "لا يتوفر تخزين R2 ولا مسار أرشيف احتياطي مهيأ" }, 503, origin);
      return jsonResponse(
        {
          provider: r2 ? "cloudflare-r2" : "internet-archive-fallback",
          uploadUrl: r2 ? `${url.origin}/api/r2-upload?key=${encodeURIComponent(key)}` : archiveUploadUrl,
          fileUrl: r2 ? fileUrl : null,
          publicUrl: r2 ? fileUrl : null,
          storageKey: r2 ? key : null,
          contentType: body.contentType || (isPdf ? "application/pdf" : "audio/mpeg"),
          maxBytes: 500 * 1024 * 1024,
          archiveUploadUrl,
          archiveUploadToken: archiveToken,
          archiveMaxBytes: archiveReady ? 90 * 1024 * 1024 : 0,
        },
        201,
        origin
      );
  }


  if (path === "/status" || path === "/health") {
    return jsonResponse({ status: db ? "ok" : "waiting_for_binding", dbBound: Boolean(db), r2Bound: Boolean(r2) }, 200, origin);
  }

  // 2. تشغيل جميع مسارات الموقع من قاعدة بيانات Cloudflare D1 مباشرة
  if (db) {
    if (path === "/debug-d1" && method === "GET") {
      const actor = await getD1SessionUser(db, request).catch(() => null);
      if (!actor) return jsonResponse({ error: "authentication is required" }, 401, origin);
      if (!(actor.role === "admin" || actor.role === "site_admin")) return jsonResponse({ error: "forbidden" }, 403, origin);
      const [tables, categoryColumns, materialColumns, categoryCount, materialCount, categorySample, materialSample] = await Promise.all([
        db.prepare("PRAGMA table_list").all(),
        db.prepare("PRAGMA table_info(categories)").all(),
        db.prepare("PRAGMA table_info(materials)").all(),
        db.prepare("SELECT COUNT(*) AS count FROM categories").first(),
        db.prepare("SELECT COUNT(*) AS count FROM materials").first(),
        db.prepare("SELECT * FROM categories LIMIT 1").first(),
        db.prepare("SELECT * FROM materials LIMIT 1").first(),
      ]);
      return jsonResponse({
        tables: tables.results || [],
        categoryColumns: categoryColumns.results || [],
        materialColumns: materialColumns.results || [],
        categoriesCount: Number(categoryCount?.count || 0),
        materialsCount: Number(materialCount?.count || 0),
        categorySample: categorySample || null,
        materialSample: materialSample || null,
      }, 200, origin);
    }

    if (path === "/questions/status" && method === "GET") {
      return jsonResponse({ accepting: String(env.PUBLIC_QUESTIONS_ENABLED || "true").toLowerCase() !== "false" }, 200, origin);
    }

    if (path === "/auth/logout" && method === "POST") {
      const authorization = request.headers.get("Authorization") || "";
      const token = authorization.replace(/^Bearer\s+/i, "").trim();
      if (!token) return jsonResponse({ error: "authentication is required" }, 401, origin);
      const result = await db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?")
        .bind(await sha256Hex(token)).run();
      return jsonResponse({ ok: true, loggedOut: Number(result.meta?.changes || 0) > 0 }, 200, origin);
    }

    if (path === "/auth/login" && method === "POST") {
      const b = await request.json().catch(() => ({}));
      const identifier = String(b.email || b.username || b.identifier || "").trim().toLowerCase();
      const pass = String(b.password || "");
      const passHash = await sha256Hex(pass);

      const localUser = await db
        .prepare("SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?")
        .bind(identifier, identifier)
        .first();

      if (localUser && localUser.status !== "inactive" && localUser.password_hash === passHash) {
        const token = `d1_${crypto.randomUUID()}_${await sha256Hex(localUser.email + ":" + Date.now())}`;
        const tokenHash = await sha256Hex(token);
        const expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
        if (String(localUser.role || "").toLowerCase() === "sheikh") {
          const inserted = await db.prepare(
            `INSERT INTO auth_sessions (user_id, token_hash, expires_at)
             SELECT ?, ?, ? WHERE NOT EXISTS (
               SELECT 1 FROM auth_sessions WHERE user_id = ? AND expires_at > ?
             )`
          ).bind(localUser.id, tokenHash, expiresAt, localUser.id, new Date().toISOString()).run();
          if (Number(inserted.meta?.changes || 0) === 0) {
            return jsonResponse({ error: "الحساب مسجل دخول بالفعل على جهاز آخر. سجّل الخروج من الجهاز الحالي أولاً." }, 409, origin);
          }
        } else {
          await db.prepare("INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)")
            .bind(localUser.id, tokenHash, expiresAt).run();
        }
        return jsonResponse(
          {
            token,
            user: { id: localUser.id, name: localUser.name, email: localUser.email, username: localUser.username, role: localUser.role || "admin", mustChangePassword: Boolean(localUser.must_change_password) },
          },
          200,
          origin
        );
      }
      return jsonResponse({ error: "اسم المستخدم أو كلمة المرور غير صحيحة" }, 401, origin);
    }

    if (path === "/auth/change-password" && method === "POST") {
      const actor = await getD1SessionUser(db, request);
      if (!actor) return jsonResponse({ error: "authentication is required" }, 401, origin);
      const b = await request.json().catch(() => ({}));
      if (String(b.newPassword || "").length < 8) return jsonResponse({ error: "كلمة المرور يجب ألا تقل عن 8 أحرف" }, 400, origin);
      const user = await db.prepare("SELECT password_hash FROM users WHERE id = ?").bind(actor.id).first();
      if (!user || user.password_hash !== await sha256Hex(String(b.currentPassword || ""))) {
        return jsonResponse({ error: "كلمة المرور الحالية غير صحيحة" }, 401, origin);
      }
      await db.prepare("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?").bind(await sha256Hex(String(b.newPassword)), actor.id).run();
      await writeAuditLog(db, request, "CHANGE_PASSWORD", actor.username || actor.email);
      return jsonResponse({ ok: true }, 200, origin);
    }

    const usersBasePath = path === "/auth/users" || path === "/users";
    const userId = usersBasePath ? null : path.match(/^\/(?:auth\/)?users\/([^/]+)$/)?.[1];
    if (usersBasePath || (userId && ["PUT", "PATCH", "DELETE"].includes(method))) {
      const actor = await getD1SessionUser(db, request);
      if (!actor) return jsonResponse({ error: "authentication is required" }, 401, origin);
      if (!(["admin", "site_admin"].includes(actor.role))) return jsonResponse({ error: "forbidden" }, 403, origin);
      if (method === "GET" && usersBasePath) {
        const { results } = await db.prepare("SELECT id, name, email, username, role, status, created_at FROM users ORDER BY id ASC").all();
        return jsonResponse(results || [], 200, origin);
      }
      if (method === "POST" && usersBasePath) {
        const b = await request.json().catch(() => ({}));
        const username = String(b.username || b.email || "").trim().toLowerCase();
        const password = String(b.password || "");
        const email = String(b.email || (username.includes("@") ? username : `${username}@dsacms.local`)).trim().toLowerCase();
        const allowedRoles = ["admin", "site_admin", "manager", "SHEIKH", "sheikh", "viewer", "app_developer"];
        if (b.role && !allowedRoles.includes(String(b.role))) return jsonResponse({ error: "الدور المحدد غير صالح." }, 400, origin);
        if (!username || password.length < 8) return jsonResponse({ error: "username and a password of at least 8 characters are required" }, 400, origin);
        try {
          const result = await db.prepare("INSERT INTO users (name, email, username, password_hash, role, status) VALUES (?, ?, ?, ?, ?, 'active')")
            .bind(String(b.name || username), email, username, await sha256Hex(password), String(b.role || "manager")).run();
          const created = await db.prepare("SELECT id, name, email, username, role, status FROM users WHERE id = ?").bind(result.meta.last_row_id).first();
          await writeAuditLog(db, request, "CREATE_USER", username);
          return jsonResponse(created, 201, origin);
        } catch (_) { return jsonResponse({ error: "اسم المستخدم أو البريد مستخدم مسبقاً" }, 409, origin); }
      }
      if (userId && method === "DELETE") {
        if (String(actor.id) === decodeURIComponent(userId)) return jsonResponse({ error: "لا يمكن حذف الحساب الحالي" }, 400, origin);
        await db.prepare("DELETE FROM users WHERE id = ?").bind(decodeURIComponent(userId)).run();
        await db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").bind(decodeURIComponent(userId)).run();
        await writeAuditLog(db, request, "DELETE_USER", userId);
        return jsonResponse({ ok: true }, 200, origin);
      }
      if (userId && ["PUT", "PATCH"].includes(method)) {
        const b = await request.json().catch(() => ({}));
        const allowedRoles = ["admin", "site_admin", "manager", "SHEIKH", "sheikh", "viewer", "app_developer"];
        if (b.role && !allowedRoles.includes(String(b.role))) return jsonResponse({ error: "الدور المحدد غير صالح." }, 400, origin);
        const existing = await db.prepare("SELECT * FROM users WHERE id = ?").bind(decodeURIComponent(userId)).first();
        if (!existing) return jsonResponse({ error: "المستخدم غير موجود" }, 404, origin);
        const passwordHash = b.password ? await sha256Hex(String(b.password)) : existing.password_hash;
        await db.prepare("UPDATE users SET name = ?, email = ?, username = ?, role = ?, status = ?, password_hash = ? WHERE id = ?")
          .bind(b.name ?? existing.name, b.email ?? existing.email, b.username ?? existing.username, b.role ?? existing.role, b.status ?? existing.status, passwordHash, existing.id).run();
        if (b.password) await db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").bind(existing.id).run();
        const updated = await db.prepare("SELECT id, name, email, username, role, status FROM users WHERE id = ?").bind(existing.id).first();
        await writeAuditLog(db, request, "UPDATE_USER", userId);
        return jsonResponse(updated, 200, origin);
      }
    }

    if (path.startsWith("/questions/sheikh")) {
      const actor = await getD1SessionUser(db, request).catch(() => null);
      if (!actor) return jsonResponse({ error: "authentication is required" }, 401, origin);
      if (String(actor.role || "").toLowerCase() !== "sheikh") return jsonResponse({ error: "forbidden" }, 403, origin);

      if (path === "/questions/sheikh/push-token" && method === "POST") {
        const token = String((await request.json().catch(() => ({}))).registration_token || "").trim();
        if (token.length < 20 || token.length > 4096 || /\s/.test(token)) return jsonResponse({ error: "رمز الجهاز غير صالح." }, 400, origin);
        await db.prepare(`INSERT INTO sheikh_push_devices (user_id, registration_token, updated_at) VALUES (?, ?, datetime('now'))
          ON CONFLICT(registration_token) DO UPDATE SET user_id = excluded.user_id, updated_at = datetime('now')`)
          .bind(actor.id, token).run();
        return jsonResponse({ ok: true }, 200, origin);
      }
      if (path === "/questions/sheikh/push-token" && method === "DELETE") {
        const token = String((await request.json().catch(() => ({}))).registration_token || "").trim();
        await db.prepare("DELETE FROM sheikh_push_devices WHERE user_id = ? AND registration_token = ?").bind(actor.id, token).run();
        return jsonResponse({ ok: true }, 200, origin);
      }
      if (path === "/questions/sheikh/test-notification" && method === "POST") {
        const result = await sendQuestionPush(db, env, { id: "test" }, actor.id, true).catch((error) => {
          console.warn("FCM test failed", error?.message || "unknown error");
          return { registered: 0, accepted: 0, failures: ["service_account_or_oauth_error"] };
        });
        return jsonResponse(result, 200, origin);
      }
      const audioUpload = path.match(/^\/questions\/sheikh\/(\d+)\/answer-audio$/);
      if (audioUpload && method === "PUT") {
        const audioTypes = {
          mp3: ["audio/mpeg", "audio/mp3"], m4a: ["audio/mp4", "audio/x-m4a"],
          aac: ["audio/aac", "audio/x-aac"], wav: ["audio/wav", "audio/x-wav"],
          ogg: ["audio/ogg", "application/ogg"], oga: ["audio/ogg", "application/ogg"], opus: ["audio/opus", "audio/ogg"],
          webm: ["audio/webm"],
          flac: ["audio/flac", "audio/x-flac"], "3gp": ["audio/3gpp", "video/3gpp"],
        };
        const ext = String(url.searchParams.get("ext") || "").toLowerCase();
        const contentType = String(request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      const size = Number(request.headers.get("Content-Length") || request.headers.get("X-App-File-Size") || 0);
        const r2 = getR2Binding(env);
        if (!audioTypes[ext]) return jsonResponse({ error: "صيغة الصوت غير مدعومة. استخدم MP3 أو M4A أو AAC أو WAV أو OGG أو OPUS أو FLAC أو 3GP." }, 415, origin);
        if (!audioTypes[ext].includes(contentType)) return jsonResponse({ error: "نوع الملف لا يطابق امتداد الصوت." }, 415, origin);
        if (size > 20 * 1024 * 1024) return jsonResponse({ error: "الحد الأقصى لملف الصوت 20 ميجابايت." }, 413, origin);
        if (!r2) return jsonResponse({ error: "تخزين R2 غير مربوط في إعدادات Cloudflare." }, 503, origin);
        const questionId = audioUpload[1];
        const exists = await db.prepare("SELECT id FROM questions WHERE id = ?").bind(questionId).first();
        if (!exists) return jsonResponse({ error: "السؤال غير موجود." }, 404, origin);
        const bytes = await request.arrayBuffer();
        if (!bytes.byteLength || bytes.byteLength > 20 * 1024 * 1024) return jsonResponse({ error: "ملف الصوت فارغ أو أكبر من 20 ميجابايت." }, bytes.byteLength ? 413 : 400, origin);
        const key = `questions/answers/${questionId}/${crypto.randomUUID()}.${ext}`;
        await r2.put(key, bytes, { httpMetadata: { contentType } });
        return jsonResponse({ ok: true, key, fileUrl: `${url.origin}/api/media/${key}` }, 201, origin);
      }
      if (path === "/questions/sheikh/pending" && method === "GET") {
        const { results = [] } = await db.prepare("SELECT id, asker_name, category, question, answer, answer_audio_url, status, created_at, answered_at FROM questions WHERE LOWER(status) = 'pending' ORDER BY id DESC LIMIT 200").all();
        return jsonResponse(results.map((row) => ({ ...row, id: String(row.id), question_text: row.question, answer_text: row.answer })), 200, origin);
      }
      if (path === "/questions/sheikh/answered" && method === "GET") {
        const { results = [] } = await db.prepare("SELECT id, asker_name, category, question, answer, answer_audio_url, status, created_at, answered_at FROM questions WHERE LOWER(status) = 'answered' ORDER BY id DESC LIMIT 200").all();
        return jsonResponse(results.map((row) => ({ ...row, id: String(row.id), question_text: row.question, answer_text: row.answer })), 200, origin);
      }
      if (path === "/questions/sheikh/archived" && method === "GET") {
        const { results = [] } = await db.prepare("SELECT id, asker_name, category, question, answer, answer_audio_url, status, created_at, answered_at FROM questions WHERE LOWER(status) = 'archived' ORDER BY id DESC LIMIT 200").all();
        return jsonResponse(results.map((row) => ({ ...row, id: String(row.id), question_text: row.question, answer_text: row.answer })), 200, origin);
      }
      const questionPath = path.match(/^\/questions\/sheikh\/(\d+)(?:\/(answer|edit|archive|restore))?$/);
      if (questionPath) {
        const [, id, action] = questionPath;
        if (method === "DELETE" && !action) {
          const result = await db.prepare("DELETE FROM questions WHERE id = ?").bind(id).run();
          if (Number(result.meta?.changes || 0) === 0) return jsonResponse({ error: "السؤال غير موجود." }, 404, origin);
          return jsonResponse({ ok: true }, 200, origin);
        }
        if (method === "GET" && !action) {
          const row = await db.prepare("SELECT id, asker_name, category, question, answer, answer_audio_url, status, created_at, answered_at FROM questions WHERE id = ?").bind(id).first();
          if (!row) return jsonResponse({ error: "السؤال غير موجود." }, 404, origin);
          return jsonResponse({ ...row, id: String(row.id), question_text: row.question, answer_text: row.answer }, 200, origin);
        }
        if (method === "PATCH" && ["answer", "edit"].includes(action)) {
          const body = await request.json().catch(() => ({}));
          const answer = String(body.answer_text ?? body.answer ?? "").trim();
          const hasAudioField = Object.prototype.hasOwnProperty.call(body, "answer_audio_url");
          const rawAudioUrl = hasAudioField ? body.answer_audio_url : null;
           const normalizedAudioUrl = rawAudioUrl == null ? "" : String(rawAudioUrl).trim();
          const audioUrl = ["", "null", "undefined"].includes(normalizedAudioUrl.toLowerCase())
           ? ""
  : normalizedAudioUrl;          if ((answer.length < 2 && !audioUrl) || answer.length > 10000) return jsonResponse({ error: "اكتب إجابة أو أرفق تسجيلاً صوتياً." }, 400, origin);
          if (audioUrl) {
            const parsedAudioUrl = new URL(audioUrl, url.origin);
            if (parsedAudioUrl.origin !== url.origin || !parsedAudioUrl.pathname.startsWith(`/api/media/questions/answers/${id}/`)) {
              return jsonResponse({ error: "رابط ملف الإجابة الصوتية غير صالح." }, 400, origin);
            }
          }
          const current = await db.prepare("SELECT id, status, answer_audio_url FROM questions WHERE id = ?").bind(id).first();
          if (!current) return jsonResponse({ error: "السؤال غير موجود." }, 404, origin);
          const status = "answered";
          await db.prepare("UPDATE questions SET answer = ?, answer_audio_url = ?, status = ?, answered_at = COALESCE(answered_at, datetime('now')) WHERE id = ?")
            .bind(answer, hasAudioField ? (audioUrl || null) : (current.answer_audio_url || null), status, id).run();
          return jsonResponse({ ok: true, id, status }, 200, origin);
        }
        if (method === "PATCH" && ["archive", "restore"].includes(action)) {
          const current = await db.prepare("SELECT id, answer FROM questions WHERE id = ?").bind(id).first();
          if (!current) return jsonResponse({ error: "السؤال غير موجود." }, 404, origin);
          const status = action === "archive" ? "archived" : (String(current.answer || "").trim() ? "answered" : "pending");
          await db.prepare("UPDATE questions SET status = ? WHERE id = ?").bind(status, id).run();
          return jsonResponse({ ok: true, id, status }, 200, origin);
        }
      }
      return jsonResponse({ error: "المسار غير موجود" }, 404, origin);
    }

    const protectedWrite = ["POST", "PUT", "PATCH", "DELETE"].includes(method) && (
      path === "/categories" || path.startsWith("/categories/") ||
      path === "/materials" || path.startsWith("/materials/") ||
      path === "/lectures" || path.startsWith("/lectures/") ||
      path.startsWith("/mushaf/playlist") ||
      (path.startsWith("/questions/") && path !== "/questions")
    );
    if (protectedWrite) {
      const actor = await getD1SessionUser(db, request);
      if (!actor) return jsonResponse({ error: "authentication is required" }, 401, origin);
      const allowedRoles = path.startsWith("/materials") || path.startsWith("/lectures") || path.startsWith("/mushaf/playlist")
        ? ["admin", "site_admin", "manager"]
        : ["admin", "site_admin"];
      if (!allowedRoles.includes(actor.role)) return jsonResponse({ error: "forbidden" }, 403, origin);
    }

    if (path === "/mushaf/playlist" && method === "GET") {
      try {
        const { results = [] } = await db.prepare(`
          SELECT p.material_id, p.surah_number, p.start_ayah, p.end_ayah, p.position,
                 m.title, m.description, m.audio_url, m.duration
          FROM mushaf_playlist_items p
          INNER JOIN materials m ON m.id = p.material_id
          WHERE p.playlist_key = 'baqarah-recitation'
            AND LOWER(COALESCE(m.status, 'published')) = 'published'
            AND COALESCE(m.audio_url, '') <> ''
          ORDER BY p.start_ayah ASC, p.position ASC
        `).all();
        return jsonResponse({
          title: "تلاوة سورة البقرة كاملة",
          surah_number: 2,
          items: results || [],
        }, 200, origin);
      } catch (error) {
        console.error("Unable to load Mushaf playlist", error?.message || error);
        return jsonResponse({ title: "تلاوة سورة البقرة كاملة", surah_number: 2, items: [], needs_setup: true }, 200, origin);
      }
    }

    if (path === "/mushaf/playlist/import-baqara" && method === "POST") {
      await db.prepare(`CREATE TABLE IF NOT EXISTS mushaf_playlist_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        playlist_key TEXT NOT NULL DEFAULT 'baqarah-recitation',
        material_id INTEGER NOT NULL,
        surah_number INTEGER NOT NULL DEFAULT 2,
        start_ayah INTEGER NOT NULL,
        end_ayah INTEGER NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE (playlist_key, material_id)
      )`).run();

      const normalizeArabic = (value) => String(value || "")
        .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
        .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
        .normalize("NFD")
        .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
        .replace(/[أإآٱ]/g, "ا")
        .toLocaleLowerCase("ar");
      const { results = [] } = await db.prepare(`
        SELECT m.id, m.title, m.description, m.audio_url, m.duration,
               COALESCE(c.name, m.category_name, '') AS category_name
        FROM materials m
        LEFT JOIN categories c ON c.id = m.category_id
        WHERE LOWER(COALESCE(m.status, 'published')) = 'published'
          AND COALESCE(m.audio_url, '') <> ''
      `).all();
      const entries = [];
      for (const row of results || []) {
        const category = normalizeArabic(row.category_name);
        if (!category.includes("تلاو") || !category.includes("بقر")) continue;
        const text = normalizeArabic(`${row.title || ""} ${row.description || ""}`);
        if (!text.includes("بقر")) continue;
        const range = text.match(/(\d{1,3})\s*[-–—]\s*(\d{1,3})/);
        if (!range) continue;
        const a = Number(range[1]);
        const b = Number(range[2]);
        const startAyah = Math.min(a, b);
        const endAyah = Math.max(a, b);
        if (startAyah < 1 || endAyah > 286 || startAyah === endAyah) continue;
        entries.push({ ...row, startAyah, endAyah });
      }
      entries.sort((a, b) => a.startAyah - b.startAyah || a.endAyah - b.endAyah);
      let nextAyah = 1;
      for (const entry of entries) {
        if (entry.startAyah !== nextAyah) {
          return jsonResponse({
            error: `تعذر استيراد القائمة كاملة: يوجد تكرار أو فجوة قرب الآية ${nextAyah}. راجع نطاقات الآيات في عناوين التسجيلات.`,
          }, 422, origin);
        }
        nextAyah = entry.endAyah + 1;
      }
      if (!entries.length || nextAyah !== 287) {
        return jsonResponse({ error: "لم أجد تلاوات منشورة بتصنيف «تلاوة سورة البقرة» تغطي الآيات 1 إلى 286 كاملة." }, 422, origin);
      }

      const statements = [db.prepare("DELETE FROM mushaf_playlist_items WHERE playlist_key = 'baqarah-recitation'")];
      entries.forEach((entry, index) => {
        const title = `تلاوة سورة البقرة — الآيات ${entry.startAyah}-${entry.endAyah}`;
        const description = `تلاوة سورة البقرة من الآية ${entry.startAyah} إلى الآية ${entry.endAyah} بصوت الشيخ محمد أحمد الهادي الكرار.`;
        statements.push(db.prepare("UPDATE materials SET title = ?, description = ? WHERE id = ?")
          .bind(title, description, entry.id));
        statements.push(db.prepare(`INSERT INTO mushaf_playlist_items
          (playlist_key, material_id, surah_number, start_ayah, end_ayah, position)
          VALUES ('baqarah-recitation', ?, 2, ?, ?, ?)`)
          .bind(entry.id, entry.startAyah, entry.endAyah, index + 1));
      });
      await db.batch(statements);
      await writeAuditLog(db, request, "IMPORT_MUSHAF_RECITATION", `${entries.length} أجزاء لسورة البقرة`);
      const { results: saved = [] } = await db.prepare(`
        SELECT p.material_id, p.surah_number, p.start_ayah, p.end_ayah, p.position,
               m.title, m.description, m.audio_url, m.duration
        FROM mushaf_playlist_items p INNER JOIN materials m ON m.id = p.material_id
        WHERE p.playlist_key = 'baqarah-recitation'
        ORDER BY p.start_ayah ASC
      `).all();
      return jsonResponse({ title: "تلاوة سورة البقرة كاملة", surah_number: 2, items: saved || [] }, 200, origin);
    }

    if (path === "/mushaf/playlist" && method === "PUT") {
      const body = await request.json().catch(() => ({}));
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length > 100) return jsonResponse({ error: "عدد المقاطع أكبر من الحد المسموح." }, 400, origin);
      const normalizedItems = items.map((item) => ({
        materialId: String(item.material_id || item.materialId || ""),
        startAyah: Number(item.start_ayah ?? item.startAyah),
        endAyah: Number(item.end_ayah ?? item.endAyah),
      })).sort((a, b) => a.startAyah - b.startAyah);
      const ids = new Set();
      let nextAyah = 1;
      for (const item of normalizedItems) {
        if (!item.materialId || ids.has(item.materialId) || !Number.isInteger(item.startAyah) || !Number.isInteger(item.endAyah) ||
            item.startAyah < 1 || item.endAyah > 286 || item.startAyah > item.endAyah || item.startAyah !== nextAyah) {
          return jsonResponse({ error: `تأكد من عدم تكرار التسجيلات أو وجود فجوات في نطاق الآيات؛ المتوقع أن يبدأ المقطع التالي من الآية ${nextAyah}.` }, 400, origin);
        }
        ids.add(item.materialId);
        nextAyah = item.endAyah + 1;
      }
      if (normalizedItems.length && nextAyah !== 287) return jsonResponse({ error: `القائمة لا تغطي سورة البقرة كاملة؛ آخر آية محفوظة هي ${nextAyah - 1} من 286.` }, 400, origin);
      if (normalizedItems.length) {
        const placeholders = normalizedItems.map(() => "?").join(",");
        const { results: validMaterials = [] } = await db.prepare(`SELECT id FROM materials
          WHERE id IN (${placeholders}) AND LOWER(COALESCE(status, 'published')) = 'published'
            AND COALESCE(audio_url, '') <> ''`).bind(...normalizedItems.map((item) => item.materialId)).all();
        if (validMaterials.length !== normalizedItems.length) return jsonResponse({ error: "بعض التسجيلات غير موجودة أو غير منشورة أو لا تحتوي ملفاً صوتياً." }, 400, origin);
      }
      await db.prepare(`CREATE TABLE IF NOT EXISTS mushaf_playlist_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        playlist_key TEXT NOT NULL DEFAULT 'baqarah-recitation',
        material_id INTEGER NOT NULL,
        surah_number INTEGER NOT NULL DEFAULT 2,
        start_ayah INTEGER NOT NULL,
        end_ayah INTEGER NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE (playlist_key, material_id)
      )`).run();
      const statements = [db.prepare("DELETE FROM mushaf_playlist_items WHERE playlist_key = 'baqarah-recitation'")];
      normalizedItems.forEach((item, index) => statements.push(db.prepare(`INSERT INTO mushaf_playlist_items
        (playlist_key, material_id, surah_number, start_ayah, end_ayah, position)
        VALUES ('baqarah-recitation', ?, 2, ?, ?, ?)`)
        .bind(item.materialId, item.startAyah, item.endAyah, index + 1)));
      await db.batch(statements);
      await writeAuditLog(db, request, "UPDATE_MUSHAF_PLAYLIST", `${normalizedItems.length} مقاطع`);
      return jsonResponse({ ok: true, items: normalizedItems }, 200, origin);
    }

    if (path === "/categories" && method === "GET") {
      const { results } = await db.prepare("SELECT * FROM categories").all();
      const formatted = (results || []).map((row) => ({
        ...row,
        id: String(row.id ?? ""),
        name: row.name || row.title || "",
        description: row.description || "",
        icon: row.icon || "📚",
      })).sort((a, b) => Number(a.id) - Number(b.id));
      return jsonResponse(formatted, 200, origin);
    }
    if (path === "/categories" && method === "POST") {
      const b = await request.json();
      const res = await db
        .prepare("INSERT INTO categories (name, description, icon) VALUES (?, ?, ?)")
        .bind(b.name || b.title, b.description || "", b.icon || "📚")
        .run();
      const created = await db.prepare("SELECT * FROM categories WHERE id = ?").bind(res.meta.last_row_id).first();
      await writeAuditLog(db, request, "CREATE_CATEGORY", created?.name || b.name || b.title || "");
      return jsonResponse(created, 201, origin);
    }
    if (path.startsWith("/categories/") && (method === "PUT" || method === "PATCH")) {
      const id = path.split("/")[2];
      const b = await request.json();
      await db.batch([
        db.prepare("UPDATE categories SET name = COALESCE(?, name), description = COALESCE(?, description), icon = COALESCE(?, icon) WHERE id = ?")
          .bind(b.name || b.title || null, b.description ?? null, b.icon ?? null, id),
        db.prepare("UPDATE materials SET category_name = (SELECT name FROM categories WHERE id = ?) WHERE CAST(category_id AS TEXT) = ?")
          .bind(id, String(id)),
      ]);
      const updated = await db.prepare("SELECT * FROM categories WHERE id = ?").bind(id).first();
      await writeAuditLog(db, request, "UPDATE_CATEGORY", updated?.name || id);
      return jsonResponse(updated, 200, origin);
    }
    if (path.startsWith("/categories/") && method === "DELETE") {
      const id = path.split("/")[2];
      const removed = await db.prepare("SELECT name FROM categories WHERE id = ?").bind(id).first();
      await db.prepare("DELETE FROM categories WHERE id = ?").bind(id).run();
      await writeAuditLog(db, request, "DELETE_CATEGORY", removed?.name || id);
      return jsonResponse({ ok: true }, 200, origin);
    }

    if (path === "/materials" && method === "GET") {
      const [matsRes, catsRes] = await Promise.all([
        db.prepare("SELECT * FROM materials").all(),
        db.prepare("SELECT * FROM categories").all().catch(() => ({ results: [] })),
      ]);
      const catsById = new Map((catsRes.results || []).map((row) => [String(row.id), row.name || row.title || ""]));
      const formatted = (matsRes.results || []).map((row) => ({
        ...row,
        id: String(row.id ?? ""),
        title: row.title || row.name || "",
        category_name: row.category_name || catsById.get(String(row.category_id ?? row.categoryId ?? "")) || "عام",
        body: parseJsonField(row.body, []),
        keywords: parseJsonField(row.keywords, []),
      })).sort((a, b) => {
        const dateA = new Date(a.published_at || a.pubDate || a.created_at || a.id || 0).getTime() || Number(a.id) || 0;
        const dateB = new Date(b.published_at || b.pubDate || b.created_at || b.id || 0).getTime() || Number(b.id) || 0;
        return dateB - dateA;
      });
      return jsonResponse(formatted, 200, origin);
    }
    if (path.startsWith("/materials/") && method === "GET") {
      const id = path.split("/")[2];
      const r = await db.prepare("SELECT * FROM materials WHERE id = ?").bind(id).first();
      if (!r) return jsonResponse({ error: "المادة غير موجودة" }, 404, origin);
      r.body = (() => { try { return JSON.parse(r.body || "[]"); } catch (_) { return []; } })();
      r.keywords = (() => { try { return JSON.parse(r.keywords || "[]"); } catch (_) { return []; } })();
      return jsonResponse(r, 200, origin);
    }
    if (path === "/materials" && method === "POST") {
      const b = await request.json();
      const catId = b.category_id ?? b.categoryId ?? b.category ?? null;
      let catName = b.category_name || b.categoryName || "عام";
      if (catId) {
        const cRow = await db.prepare("SELECT name FROM categories WHERE CAST(id AS TEXT) = ?").bind(String(catId)).first();
        if (cRow?.name) catName = cRow.name;
      }
      const audioUrl = b.audio_url || b.audioUrl || b.audio || null;
      const docUrl = b.document_url || b.documentUrl || b.pdf || null;
      const cType = b.content_type || b.contentType || b.type || (audioUrl ? "audio" : docUrl ? "book" : "article");
      const res = await db
        .prepare(
          `INSERT INTO materials
           (title, description, author, category_id, category_name, content_type, audio_url, document_url, archive_url, storage_key, duration, body, keywords, status, published_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          b.title || "مادة جديدة",
          b.description || "",
          b.author || "الشيخ محمد أحمد الهادي الكرار",
          catId,
          catName,
          cType,
          audioUrl,
          docUrl,
          b.archive_url || b.archiveUrl || null,
          b.storage_key || b.storageKey || null,
          Number(b.duration_seconds ?? b.durationSeconds ?? b.duration ?? 0),
          JSON.stringify(b.body || []),
          JSON.stringify(b.keywords || []),
          String(b.status || "published").toLowerCase(),
          b.published_at || b.pubDate || new Date().toISOString()
        )
        .run();
      const created = await db.prepare("SELECT * FROM materials WHERE id = ?").bind(res.meta.last_row_id).first();
      await writeAuditLog(db, request, "CREATE_MATERIAL", created?.title || b.title || "");
      return jsonResponse(created, 201, origin);
    }
    if (path.startsWith("/materials/") && (method === "PUT" || method === "PATCH")) {
      const id = path.split("/")[2];
      const b = await request.json();
      const existing = await db.prepare("SELECT * FROM materials WHERE id = ?").bind(id).first();
      if (!existing) return jsonResponse({ error: "المادة غير موجودة" }, 404, origin);

      const catId = b.category_id !== undefined ? b.category_id : b.categoryId !== undefined ? b.categoryId : b.category !== undefined ? b.category : existing.category_id;
      let catName = b.category_name || b.categoryName || existing.category_name || "عام";
      if (catId) {
        const cRow = await db.prepare("SELECT name FROM categories WHERE CAST(id AS TEXT) = ?").bind(String(catId)).first();
        if (cRow?.name) catName = cRow.name;
      }
      const audioUrl = b.audio_url !== undefined ? b.audio_url : b.audioUrl !== undefined ? b.audioUrl : b.audio !== undefined ? b.audio : existing.audio_url;
      const docUrl = b.document_url !== undefined ? b.document_url : b.documentUrl !== undefined ? b.documentUrl : b.pdf !== undefined ? b.pdf : existing.document_url;
      const cType = b.content_type || b.contentType || b.type || existing.content_type || (audioUrl ? "audio" : "article");

      await db
        .prepare(
          `UPDATE materials SET
           title = ?, description = ?, author = ?, category_id = ?, category_name = ?, content_type = ?,
           audio_url = ?, document_url = ?, archive_url = ?, duration = ?, body = ?, keywords = ?, status = ?, published_at = ?
           WHERE id = ?`
        )
        .bind(
          b.title ?? existing.title,
          b.description ?? existing.description,
          b.author ?? existing.author,
          catId,
          catName,
          cType,
          audioUrl,
          docUrl,
          b.archive_url ?? b.archiveUrl ?? existing.archive_url,
          Number(b.duration_seconds ?? b.durationSeconds ?? b.duration ?? existing.duration ?? 0),
          b.body !== undefined ? JSON.stringify(b.body) : existing.body,
          b.keywords !== undefined ? JSON.stringify(b.keywords) : existing.keywords,
          String(b.status || existing.status || "published").toLowerCase(),
          b.published_at || b.pubDate || existing.published_at,
          id
        )
        .run();
      const updated = await db.prepare("SELECT * FROM materials WHERE id = ?").bind(id).first();
      await writeAuditLog(db, request, "UPDATE_MATERIAL", updated?.title || id);
      return jsonResponse(updated, 200, origin);
    }
    if (path.startsWith("/materials/") && method === "DELETE") {
      const id = path.split("/")[2];
      const removed = await db.prepare("SELECT title FROM materials WHERE id = ?").bind(id).first();
      await db.prepare("DELETE FROM materials WHERE id = ?").bind(id).run();
      await writeAuditLog(db, request, "DELETE_MATERIAL", removed?.title || id);
      return jsonResponse({ ok: true }, 200, origin);
    }

    if (path === "/lectures" && method === "GET") {
      const { results } = await db.prepare("SELECT * FROM lectures ORDER BY lecture_date ASC, id DESC").all();
      return jsonResponse(results || [], 200, origin);
    }
    if (path === "/lectures" && method === "POST") {
      const b = await request.json();
      const res = await db
        .prepare("INSERT INTO lectures (title, mosque, lecture_date, lecture_time, notes, status) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(b.title, b.mosque || "", b.lecture_date || null, b.lecture_time || "", b.notes || "", b.status || "scheduled")
        .run();
      const created = await db.prepare("SELECT * FROM lectures WHERE id = ?").bind(res.meta.last_row_id).first();
      return jsonResponse(created, 201, origin);
    }
    if (path.startsWith("/lectures/") && ["PUT", "PATCH"].includes(method)) {
      const id = path.split("/")[2];
      const b = await request.json().catch(() => ({}));
      const current = await db.prepare("SELECT * FROM lectures WHERE id = ?").bind(id).first();
      if (!current) return jsonResponse({ error: "المحاضرة غير موجودة" }, 404, origin);
      await db.prepare(`UPDATE lectures SET title = ?, mosque = ?, lecture_date = ?, lecture_time = ?, notes = ?, status = ? WHERE id = ?`)
        .bind(b.title ?? current.title, b.mosque ?? current.mosque, b.lecture_date ?? b.lectureDate ?? current.lecture_date,
          b.lecture_time ?? b.lectureTime ?? current.lecture_time, b.notes ?? current.notes, b.status ?? current.status, id).run();
      return jsonResponse(await db.prepare("SELECT * FROM lectures WHERE id = ?").bind(id).first(), 200, origin);
    }
    if (path.startsWith("/lectures/") && method === "DELETE") {
      const id = path.split("/")[2];
      await db.prepare("DELETE FROM lectures WHERE id = ?").bind(id).run();
      return jsonResponse({ ok: true }, 200, origin);
    }

    if (path === "/questions" && method === "GET") {
      const { results } = await db.prepare("SELECT id, asker_name, category, question, answer, answer_audio_url, status, answered_at FROM questions WHERE LOWER(status) = 'answered' ORDER BY id DESC").all();
      return jsonResponse((results || []).map((row) => ({
        ...row,
        id: String(row.id),
        question_text: row.question,
        answer_text: row.answer,
        answer_audio_url: row.answer_audio_url || null,
      })), 200, origin);
    }
    if (path === "/questions" && method === "POST") {
      if (String(env.PUBLIC_QUESTIONS_ENABLED || "true").toLowerCase() === "false") {
        return jsonResponse({ error: "استقبال الأسئلة متوقف مؤقتاً للصيانة." }, 503, origin);
      }
      const b = await request.json().catch(() => ({}));
      if (String(b.website_url || "").trim()) return jsonResponse({ error: "Spam detected." }, 400, origin);
      const question = String(b.question_text || b.question || b.text || "").trim();
      if (question.length < 10 || question.length > 10000) {
        return jsonResponse({ error: "يجب أن يكون السؤال بين 10 و10000 حرف." }, 400, origin);
      }
      const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
      const ipHash = await sha256Hex(clientIp);
      const slot = await db.prepare(
        `INSERT INTO public_question_rate_limits (ip_hash, last_submitted_at)
         VALUES (?, unixepoch())
         ON CONFLICT (ip_hash) DO UPDATE SET last_submitted_at = unixepoch()
         WHERE public_question_rate_limits.last_submitted_at <= unixepoch() - 60
         RETURNING last_submitted_at`
      ).bind(ipHash).first();
      if (!slot) {
        const previous = await db.prepare("SELECT last_submitted_at FROM public_question_rate_limits WHERE ip_hash = ?").bind(ipHash).first();
        const retryAfter = Math.max(1, 60 - (Math.floor(Date.now() / 1000) - Number(previous?.last_submitted_at || Math.floor(Date.now() / 1000))));
        return new Response(JSON.stringify({ error: `يمكنك إرسال سؤال جديد بعد ${retryAfter} ثانية.`, retry_after: retryAfter }), {
          status: 429,
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Retry-After": String(retryAfter), ...corsHeaders(origin) },
        });
      }
      const res = await db
        .prepare("INSERT INTO questions (question, asker_name, category, status) VALUES (?, ?, ?, 'pending')")
        .bind(question, String(b.asker_name || b.name || "زائر").trim().slice(0, 255) || "زائر", String(b.category || "عام").slice(0, 80))
        .run();
      const created = await db.prepare("SELECT * FROM questions WHERE id = ?").bind(res.meta.last_row_id).first();
      const pushDelivery = sendQuestionPush(db, env, created)
        .catch((error) => console.warn("Question saved; push delivery unavailable", error?.message || "unknown error"));
      if (context?.waitUntil) context.waitUntil(pushDelivery);
      else await pushDelivery;
      return jsonResponse(created, 201, origin);
    }
    if (path.startsWith("/questions/") && ["PUT", "PATCH"].includes(method)) {
      const id = path.split("/")[2];
      const b = await request.json().catch(() => ({}));
      const current = await db.prepare("SELECT * FROM questions WHERE id = ?").bind(id).first();
      if (!current) return jsonResponse({ error: "السؤال غير موجود" }, 404, origin);
      await db.prepare("UPDATE questions SET question = ?, asker_name = ?, answer = ?, status = ?, answered_at = ? WHERE id = ?")
        .bind(b.question ?? b.text ?? current.question, b.asker_name ?? b.askerName ?? current.asker_name,
          b.answer ?? current.answer, b.status ?? current.status, b.answered_at ?? b.answeredAt ?? current.answered_at, id).run();
      return jsonResponse(await db.prepare("SELECT * FROM questions WHERE id = ?").bind(id).first(), 200, origin);
    }
    if (path.startsWith("/questions/") && method === "DELETE") {
      const id = path.split("/")[2];
      await db.prepare("DELETE FROM questions WHERE id = ?").bind(id).run();
      return jsonResponse({ ok: true }, 200, origin);
    }
    if (path === "/audit-logs" && method === "GET") {
      const { results } = await db.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100").all();
      return jsonResponse(results || [], 200, origin);
    }
  }

  if (!db) return jsonResponse({ error: "Cloudflare D1 binding is not configured" }, 503, origin);
  return jsonResponse({ error: "المسار غير موجود" }, 404, origin);
}

export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/") || url.pathname === "/api") {
      try {
        return withSecurityHeaders(await handleApiRoute(request, env, url, context));
      } catch (err) {
        const origin = request.headers.get("Origin") || "*";
        console.error("Unhandled API worker exception", { path: url.pathname, message: err?.message || String(err), stack: err?.stack || null });
        return withSecurityHeaders(jsonResponse({
          error: "Internal Worker Exception",
          path: url.pathname,
        }, 500, origin));
      }
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
      const normalizedPath = url.pathname.replace(/\/+$/, "") || "/";
      const mappedPath = PAGE_ALIASES[normalizedPath];

      const fetchAssetWithoutRedirectLoop = async (targetPathname) => {
        const candidates = [
          targetPathname,
          targetPathname.replace(/\.html$/i, ""),
          targetPathname.endsWith(".html") ? targetPathname : `${targetPathname}.html`,
        ];

        for (const candidate of candidates) {
          const reqUrl = new URL(request.url);
          reqUrl.pathname = candidate;
          const res = await env.ASSETS.fetch(new Request(reqUrl.toString(), request), {
            redirect: "manual",
          });

          if (res.status >= 200 && res.status < 300) {
            const headers = new Headers(res.headers);
            if (candidate.endsWith(".html") || mappedPath || normalizedPath.startsWith("/pages/")) {
              headers.set("Content-Type", "text/html; charset=utf-8");
              headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
            }
            const assetResponse = new Response(res.body, { status: 200, headers });
            return await addContentShareMetadata(assetResponse, request, candidate, env);
          }

          if ([301, 302, 307, 308].includes(res.status)) {
            const loc = res.headers.get("Location");
            if (loc) {
              const locUrl = new URL(loc, request.url);
              const followed = await env.ASSETS.fetch(new Request(locUrl.toString(), request), {
                redirect: "manual",
              });
              if (followed.status >= 200 && followed.status < 300) {
                const headers = new Headers(followed.headers);
                headers.set("Content-Type", "text/html; charset=utf-8");
                headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
                const assetResponse = new Response(followed.body, { status: 200, headers });
                return await addContentShareMetadata(assetResponse, request, locUrl.pathname, env);
              }
            }
          }
        }
        return null;
      };

      if (mappedPath || normalizedPath.startsWith("/pages/")) {
        const resolvedResponse = await fetchAssetWithoutRedirectLoop(mappedPath || normalizedPath);
        if (resolvedResponse) return withSecurityHeaders(resolvedResponse);
      }

      let response = await env.ASSETS.fetch(request);
      if (response.status === 404 && !url.pathname.includes(".") && url.pathname !== "/") {
        const cleanResponse = await fetchAssetWithoutRedirectLoop(`${url.pathname}.html`);
        if (cleanResponse) return withSecurityHeaders(cleanResponse);
      }
      return withSecurityHeaders(response);
    }

    return withSecurityHeaders(new Response("Not Found", { status: 404 }));
  },
};
