import fallbackCatalog from "./data/catalog.json";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const GH = "https://api.github.com";
const TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const MAX_BYTES = 3_000_000;
const MAX_PRODUCTS = 800;
const MAX_CHARS = 4_000_000;

const envVal = (env, k) => String((env && env[k]) || "").trim();
const cfg = (env) => ({
  pass: envVal(env, "ADMIN_PASSWORD"),
  key: envVal(env, "ADMIN_KEY"),
  token: envVal(env, "GITHUB_TOKEN"),
  repo: envVal(env, "GITHUB_REPO"),
  branch: envVal(env, "GITHUB_BRANCH") || "main",
  secret: envVal(env, "SESSION_SECRET")
});

const missingAuth = (env) => ["ADMIN_PASSWORD", "ADMIN_KEY"].filter((k) => !envVal(env, k));
const missingStorage = (env) => ["GITHUB_TOKEN", "GITHUB_REPO"].filter((k) => !envVal(env, k));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function send(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function sha256Bytes(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(String(value))));
}

async function sha256Hex(value) {
  const bytes = await sha256Bytes(value);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode.apply(null, arr.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(String(b64 || "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const b64urlEncode = (bytes) =>
  bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

function b64urlDecode(str) {
  const padded = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  return base64ToBytes(mod ? padded + "=".repeat(4 - mod) : padded);
}

async function getHmacKey(env) {
  const c = cfg(env);
  const rawSecret = c.secret || (await sha256Hex([c.pass, c.key, c.token].join("|")));
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(rawSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function makeToken(env, hours = 12) {
  const body = b64urlEncode(encoder.encode(JSON.stringify({ exp: Date.now() + hours * 3600 * 1000 })));
  const key = await getHmacKey(env);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return body + "." + b64urlEncode(new Uint8Array(sig));
}

async function verifyAuth(request, env) {
  const m = /^Bearer (.+)$/.exec(request.headers.get("authorization") || "");
  if (!m) return false;
  const parts = m[1].split(".");
  if (parts.length !== 2) return false;
  const [body, sig] = parts;
  try {
    const key = await getHmacKey(env);
    const ok = await crypto.subtle.verify("HMAC", key, b64urlDecode(sig), encoder.encode(body));
    if (!ok) return false;
    const data = JSON.parse(decoder.decode(b64urlDecode(body)));
    return Number(data.exp) > Date.now();
  } catch {
    return false;
  }
}

async function same(a, b) {
  const [x, y] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

const ghPath = (p) => p.split("/").map(encodeURIComponent).join("/");
const ghHeaders = (env, extra = {}) => ({
  Authorization: "Bearer " + envVal(env, "GITHUB_TOKEN"),
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "iphones-accesorios",
  ...extra
});
const contentsUrl = (env, p) =>
  `${GH}/repos/${envVal(env, "GITHUB_REPO")}/contents/${ghPath(p)}?ref=${encodeURIComponent(cfg(env).branch)}`;

async function ghGet(env, filePath) {
  const res = await fetch(contentsUrl(env, filePath), { headers: ghHeaders(env) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("github_" + res.status);
  const meta = await res.json();
  let content = meta.content ? base64ToBytes(meta.content) : null;
  if (!content && meta.size) {
    const raw = await fetch(contentsUrl(env, filePath), {
      headers: ghHeaders(env, { Accept: "application/vnd.github.raw" })
    });
    if (!raw.ok) throw new Error("github_" + raw.status);
    content = new Uint8Array(await raw.arrayBuffer());
  }
  return { sha: meta.sha, content: content || new Uint8Array(0) };
}

async function ghGetRaw(env, filePath) {
  const res = await fetch(contentsUrl(env, filePath), {
    headers: ghHeaders(env, { Accept: "application/vnd.github.raw" })
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("github_" + res.status);
  return new Uint8Array(await res.arrayBuffer());
}

async function ghPut(env, filePath, bytes, message, sha) {
  const res = await fetch(`${GH}/repos/${envVal(env, "GITHUB_REPO")}/contents/${ghPath(filePath)}`, {
    method: "PUT",
    headers: ghHeaders(env, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      message,
      content: bytesToBase64(bytes),
      branch: cfg(env).branch,
      ...(sha ? { sha } : {})
    })
  });
  if (!res.ok) {
    const err = new Error("github_" + res.status);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function ghWrite(env, filePath, bytes, message) {
  for (let i = 0; i < 3; i += 1) {
    const current = await ghGet(env, filePath);
    try {
      return await ghPut(env, filePath, bytes, message, current && current.sha);
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await delay(120 + i * 180);
    }
  }
  throw new Error("github_conflict");
}

async function readJson(env, filePath) {
  const file = await ghGet(env, filePath);
  if (!file) return null;
  const text = decoder.decode(file.content);
  if (!text.trim()) return { value: null, sha: file.sha };
  return { value: JSON.parse(text), sha: file.sha };
}

async function readBody(request, limit = 4_500_000) {
  const lenHeader = Number(request.headers.get("content-length") || 0);
  if (lenHeader > limit) throw new Error("too_large");
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.byteLength > limit) throw new Error("too_large");
  const text = decoder.decode(buf).trim();
  return text ? JSON.parse(text) : {};
}

async function guard(request, env) {
  const missing = [...missingAuth(env), ...missingStorage(env)];
  if (missing.length) return send(503, { error: "not_configured", missing });
  if (!(await verifyAuth(request, env))) return send(401, { error: "unauthorized" });
  return null;
}

function serveFallbackCatalog(request) {
  const version = Number(fallbackCatalog.version) || 0;
  const since = new URL(request.url).searchParams.get("v") || "";
  if (since && since === String(version)) return send(200, { unchanged: true, version });
  return send(200, {
    version,
    updatedAt: fallbackCatalog.updatedAt || "",
    settings:
      fallbackCatalog.settings && typeof fallbackCatalog.settings === "object"
        ? fallbackCatalog.settings
        : {},
    products: Array.isArray(fallbackCatalog.products) ? fallbackCatalog.products : []
  });
}

async function handleCatalog(request, env, hasGithub) {
  if (request.method !== "GET") return send(405, { error: "method" });
  if (!hasGithub) return serveFallbackCatalog(request);
  try {
    const doc = await readJson(env, "data/catalog.json");
    const state = (doc && doc.value) || {};
    const version = Number(state.version) || 0;
    const since = new URL(request.url).searchParams.get("v") || "";
    if (since && since === String(version)) return send(200, { unchanged: true, version });
    return send(200, {
      version,
      updatedAt: state.updatedAt || "",
      settings: state.settings && typeof state.settings === "object" ? state.settings : {},
      products: Array.isArray(state.products) ? state.products : []
    });
  } catch {
    return send(502, { error: "storage" });
  }
}

async function handleLogin(request, env) {
  if (request.method !== "POST") return send(405, { error: "method" });
  const missing = missingAuth(env);
  if (missing.length) return send(503, { error: "not_configured", missing });
  let body;
  try {
    body = await readBody(request, 64_000);
  } catch {
    return send(400, { error: "bad_body" });
  }
  const password = String(body.password || "").trim();
  const key = String(body.key || "").trim();
  const c = cfg(env);
  if (!password || !key || !(await same(password, c.pass)) || !(await same(key, c.key))) {
    await delay(600);
    return send(401, { error: "invalid" });
  }
  return send(200, { token: await makeToken(env), hours: 12 });
}

async function handleMedia(request, env, hasGithub) {
  if (request.method !== "GET" && request.method !== "HEAD") return send(405, { error: "method" });
  const filePath = new URL(request.url).searchParams.get("p") || "";
  const match = /^img\/uploads\/[a-z0-9._-]+\.(jpe?g|png|webp)$/i.exec(filePath);
  if (!match) return send(404, { error: "not_found" });

  if (!hasGithub) {
    if (!env || !env.ASSETS) return send(404, { error: "not_found" });
    const assetUrl = new URL("/" + filePath, request.url);
    return env.ASSETS.fetch(new Request(assetUrl.toString(), { method: request.method }));
  }

  try {
    const buffer = await ghGetRaw(env, filePath);
    if (!buffer) return send(404, { error: "not_found" });
    return new Response(request.method === "HEAD" ? null : buffer, {
      status: 200,
      headers: {
        "Content-Type": TYPES[match[1].toLowerCase()] || "application/octet-stream",
        "Content-Length": String(buffer.byteLength),
        "Cache-Control": "public, max-age=31536000, s-maxage=31536000, immutable",
        "X-Content-Type-Options": "nosniff"
      }
    });
  } catch {
    return send(502, { error: "storage" });
  }
}

async function handleSave(request, env) {
  if (request.method !== "POST") return send(405, { error: "method" });
  const denied = await guard(request, env);
  if (denied) return denied;
  let body;
  try {
    body = await readBody(request, 4_500_000);
  } catch (e) {
    return send(e.message === "too_large" ? 413 : 400, { error: "bad_body" });
  }
  const catalog = body && body.catalog;
  if (!catalog || !Array.isArray(catalog.products)) return send(422, { error: "invalid_catalog" });
  if (catalog.products.length > MAX_PRODUCTS) return send(422, { error: "too_many_products" });
  const text = JSON.stringify({ settings: catalog.settings || {}, products: catalog.products });
  if (text.length > MAX_BYTES) return send(413, { error: "too_large" });
  if (text.includes("data:image")) return send(422, { error: "images_not_uploaded" });

  const baseVersion = Number(body.baseVersion) || 0;
  try {
    const current = await readJson(env, "data/catalog.json");
    const currentState = (current && current.value) || {};
    const version = Number(currentState.version) || 0;
    if (baseVersion !== version) return send(409, { error: "conflict", version });
    const next = {
      version: version + 1,
      updatedAt: new Date().toISOString(),
      settings: catalog.settings || {},
      products: catalog.products
    };
    await ghWrite(env, "data/catalog.json", encoder.encode(JSON.stringify(next)), "Actualizar catálogo de la tienda");
    return send(200, { version: next.version, updatedAt: next.updatedAt });
  } catch {
    return send(502, { error: "storage" });
  }
}

async function handleUpload(request, env) {
  if (request.method !== "POST") return send(405, { error: "method" });
  const denied = await guard(request, env);
  if (denied) return denied;
  let body;
  try {
    body = await readBody(request, 4_500_000);
  } catch (e) {
    return send(e.message === "too_large" ? 413 : 400, { error: "bad_body" });
  }
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data || ""));
  if (!match) return send(422, { error: "invalid_image" });
  if (match[2].length > MAX_CHARS) return send(413, { error: "too_large" });

  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const ext = match[1] === "jpeg" ? "jpg" : match[1];
  const name = `img/uploads/${Date.now().toString(36)}-${rand}.${ext}`;
  try {
    await ghWrite(env, name, base64ToBytes(match[2]), "Subir foto de producto");
    return send(200, { url: `/api/media?p=${encodeURIComponent(name)}` });
  } catch {
    return send(502, { error: "storage" });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    const lower = p.toLowerCase();
    const c = cfg(env);
    const hasGithub = Boolean(c.token && c.repo);

    if (lower === "/api/_lib" || lower === "/api/_lib.js") {
      return Response.redirect(new URL("/", url).toString(), 302);
    }

    if (
      lower.startsWith("/data/") ||
      lower.startsWith("/functions/") ||
      lower === "/worker.js" ||
      lower === "/server.js" ||
      lower === "/package.json" ||
      lower === "/package-lock.json" ||
      lower === "/wrangler.toml" ||
      lower === "/vercel.json" ||
      lower === "/leeme-despliegue.txt" ||
      lower.startsWith("/.env")
    ) {
      return new Response("Not Found", { status: 404 });
    }

    if (p === "/api/catalog") return handleCatalog(request, env, hasGithub);
    if (p === "/api/login") return handleLogin(request, env);
    if (p === "/api/media") return handleMedia(request, env, hasGithub);
    if (p === "/api/save") return handleSave(request, env);
    if (p === "/api/upload") return handleUpload(request, env);
    if (lower.startsWith("/api/")) return send(404, { error: "not_found" });

    if (env && env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not Found", { status: 404 });
  }
};
