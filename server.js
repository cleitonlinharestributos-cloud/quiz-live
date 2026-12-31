// Backend do Quiz do Milhão: uma "sala" por streamer.
// Cada sala abre UMA conexão com a live do TikTok, não importa quantas telas estejam abertas.
const http = require("http");
const fs = require("fs");
const path = require("path");
const https = require("https");
const { WebSocketServer } = require("ws");
const TikTokLib = require("tiktok-live-connector");
const { TikTokLiveConnection, WebcastEvent, ControlEvent } = TikTokLib;
// Rotas individuais da biblioteca (2.5.0) para sondar "está ao vivo?" em
// MAIS DE UMA fonte ao mesmo tempo. O fetchIsLive() da biblioteca retorna
// na PRIMEIRA fonte que responde (HTML), mesmo se ela disser "offline"
// (status 4) — no começo da live, ou com o IP do Render, essa fonte pode
// estar atrasada/bloqueada e a sala nunca tentava conectar de verdade
// (caso 2026-12-14 12:46: live no ar há 34s, site "offline", connects=0).
const fetchRoomInfoFromHtmlRoute = TikTokLib.fetchRoomInfoFromHtmlRoute;
const fetchRoomInfoFromApiLiveRoute = TikTokLib.fetchRoomInfoFromApiLiveRoute;
const crypto = require("crypto");
let QRCode = null;
try { QRCode = require("qrcode"); } catch (_) { console.error("AVISO: pacote qrcode nao instalado - o QR do Pix nao sera gerado"); }

const PORT = process.env.PORT || 8080;
const MAX_ROOMS = 50;          // limite de lives simultâneas
const IDLE_MS = 30_000;        // fecha a sala 30s depois da última tela sair
const MIN_GAP_MS = 200;        // 1 comando a cada 0,2s por usuário (anti-spam; a janela de voto é 60s)
const CONNECT_TIMEOUT_MS = 60_000; // teto de segurança: o connect() com a chave Euler leva ~5s quando a live está no ar; sem chave dá 401 em ~3s. O valor antigo (15s) matava a conexão antes do conector terminar o passo lento fetchRoomInfo (medido: 7s a 22s), então a sala nunca chegava em "connected" — o jogo rodava no manual, mas nenhum voto do chat chegava.
const ISLIVE_TIMEOUT_MS = 12_000; // checagem rápida "está ao vivo?" antes de assinar o websocket
const PROBE_RETRY_MS = 6_000;     // aguardando a live aparecer: sondar de novo rápido (não 30s)
const CONNECT_OVERRIDE_MS = 45_000; // fontes dizem offline: tentar conectar mesmo assim no máximo 1x/45s
const NAME_RE = /^[a-z0-9_.]{2,24}$/;

// ---------- CONTAS, TESTE GRATIS E PAGAMENTO PIX DIRETO ----------
// Quem usa o sistema (o dono da live) entra com uma CONTA: e-mail (o
// Gmail dele serve como e-mail) ou celular, com senha criada por ele.
// O teste gratis de 20 minutos e o plano pago ficam ligados a essa
// conta, GRAVADOS NO SERVIDOR (arquivo accounts.json), nao so no
// navegador: apagar os dados do navegador nao zera o tempo gratis,
// porque o servidor lembra quanto a conta ja usou. Quando a pessoa
// volta e entra com a mesma conta, o sistema reconhece ela (sessao
// salva no navegador) e ja sabe quanto tempo resta e se ela pagou.
// ATENCAO: o disco do Render gratis some a cada deploy/reinicio, entao
// accounts.json sozinho nao basta — por isso a sessao agora e um token
// ASSINADO que carrega a conta e o plano dentro dele (ver o bloco
// "SESSAO QUE SOBREVIVE A REINICIO/DEPLOY" abaixo): o servidor
// reconstrói a conta a partir do token valido mesmo sem o arquivo.
// Recomendado: colocar SESSION_SECRET no Render; ideal, no futuro,
// trocar accounts.json por um banco de dados (ex.: Postgres no Render).
// NADA disso aparece na tela dos jogos que vai para a live: pagamento,
// cronometro e planos so aparecem no menu / aba Planos, que e a area
// de quem configura a live. Os jogos continuam limpos.
// PAGAMENTO: Pix DIRETO para a chave Pix do Cleiton, sem intermediario
// e sem passar por nenhuma conta de pagamento de terceiros. A chave
// Pix e lida da variavel de ambiente
// PIX_KEY no Render - NUNCA fica no codigo nem no GitHub. O servidor
// gera o BR Code (EMV) do Pix com o valor do plano e o QR Code dele.
// Como nao ha intermediario, nao ha confirmacao automatica: quem paga
// clica em "Ja paguei" e o Cleiton libera o acesso na lista "Quem usou"
// (aba Planos) depois de conferir o Pix na conta dele (Banco do Brasil,
// Nubank ou 99Pay, a conta que ele escolher para receber).
// Tiers (Cleiton, 2026-12-12): PLUS = somente jogos 2D (ids antigos
// 1h/7d/30d, mesmo preco/duracao - quem ja pagou continua valendo como
// Plus). PREMIUM saiu de venda (Cleiton 2026-12-20): entrada premium30 fica so
// para quem ja pagou continuar com acesso ate vencer; compra nova e recusada.
// Gratis: 30 min todo dia em tudo, inclusive Mundo 3D.
const PLANS = {
  "1h":        { id: "1h",        tier: "plus",    label: "Plus 1 hora e meia",    price: 1.49,  seconds: 5400,    days: 0 },
  "7d":        { id: "7d",        tier: "plus",    label: "Plus 7 dias",           price: 4.99,  seconds: 604800,  days: 7 },
  "30d":       { id: "30d",       tier: "plus",    label: "Plus 30 dias",          price: 14.99, seconds: 2592000, days: 30 },
  "premium30": { id: "premium30", tier: "premium", label: "Premium 30 dias",       price: 29.99, seconds: 2592000, days: 30 },
};
function planTier(planId) { const p = PLANS[planId]; return p ? p.tier : "plus"; } // legado/desconhecido = Plus
const TRIAL_SECONDS = 30 * 60; // 30 min gratis TODO DIA (decisao do Cleiton 2026-12-11), renova a meia-noite
const ACCESS_TICK_MS = Number(process.env.ACCESS_TICK_MS || 30000);
const ACCOUNTS_FILE = path.join(__dirname, "accounts.json");
const ADMIN_KEY = String(process.env.ADMIN_KEY || "").trim();
const BASE_URL = String(process.env.BASE_URL || "").trim();
function pixKey() { return String(process.env.PIX_KEY || "").trim(); }
function pushinToken() { return String(process.env.PUSHINPAY_TOKEN || "").trim(); }
function infiniteHandle() { return String(process.env.INFINITEPAY_HANDLE || "").trim().replace(/^\$/, ""); }
async function confirmarInfinite(pay, transactionNsu, slug) {
  if (!pay || pay.status === "aprovado") return pay && pay.status === "aprovado";
  try {
    const r = await fetch("https://api.infinitepay.io/invoices/public/checkout/payment_check", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ handle: infiniteHandle(), order_nsu: pay.id, transaction_nsu: transactionNsu || pay.transactionNsu || "", slug: slug || pay.slug || "" }) });
    const j = await r.json().catch(() => ({}));
    if (j && j.paid === true) {
      const pago = Number(j.paid_amount != null ? j.paid_amount : j.amount);
      if (Number.isFinite(pago) && pago > 0 && pago < Math.round(pay.amount * 100)) { console.log("[infinite] valor pago menor que o plano:", pago, pay.amount); return false; }
      return aprovarPagamento(pay);
    }
  } catch (e) { console.log("[infinite] confirmar falhou:", e.message); }
  return false;
}
async function pushinApi(method, path2, bodyObj) {
  const r = await fetch("https://api.pushinpay.com.br" + path2, { method, headers: { Authorization: "Bearer " + pushinToken(), Accept: "application/json", "Content-Type": "application/json" }, body: bodyObj ? JSON.stringify(bodyObj) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("PushinPay " + r.status);
  return j;
}
function aprovarPagamento(pay) {
  if (!pay || pay.status === "aprovado") return false;
  const plan = PLANS[pay.plan]; const u = findUserById(pay.accountId);
  if (!plan || !u) return false;
  pay.status = "aprovado"; pay.decidedAt = Date.now();
  const eraPremium = u.paidUntil > Date.now() && planTier(u.plan) === "premium";
  u.paidUntil = Math.max(Date.now(), u.paidUntil || 0) + plan.seconds * 1000;
  u.plan = eraPremium && plan.tier === "plus" ? u.plan : plan.id; saveAccounts();
  console.log(`[pagamento] aprovado automatico: ${u.name} - plano ${plan.label}`);
  return true;
}
async function confirmarPushin(pay) {
  if (!pay || !pay.pushinId || pay.status === "aprovado") return pay && pay.status === "aprovado";
  if (Date.now() - (pay.lastCheck || 0) < 20000) return false;
  pay.lastCheck = Date.now();
  try {
    const j = await pushinApi("GET", "/api/transactions/" + encodeURIComponent(pay.pushinId));
    const st = String(j.status || (j.data && j.data.status) || "").toLowerCase();
    const val = Number(j.value != null ? j.value : (j.data && j.data.value));
    if (st === "paid" && val === Math.round(pay.amount * 100)) return aprovarPagamento(pay);
    if (st === "canceled" || st === "expired" || st === "refunded") { pay.status = st === "refunded" ? "estornado" : "expirado"; pay.decidedAt = Date.now(); saveAccounts(); }
  } catch (e) { console.log("[pushin] confirmar falhou:", e.message); }
  return false;
}

// ---------- LOGIN COM GOOGLE (Gmail) — OAuth 2.0 ----------
// O botão "Entrar com Google (Gmail)" do menu usa isto. Nada de
// credencial fica no código: GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET
// são variáveis de ambiente no Render. Sem elas, /auth/google mostra
// uma página clara de "não configurado" e nada quebra.
// Redirect URI de produção (tem que ser EXATAMENTE esta no Google
// Cloud, em "URIs de redirecionamento autorizados"):
//   https://live-interativa-ttk.onrender.com/auth/google/callback
// Em teste local (localhost) o servidor usa http://localhost:PORT/
// auth/google/callback — cadastre essa também no Google Cloud se for
// testar no computador. Não usa nenhuma dependência nova: só o https
// nativo do Node para trocar o código pelo token e ler o perfil.
const GOOGLE_CLIENT_ID = String(process.env.GOOGLE_CLIENT_ID || "").trim();
const GOOGLE_CLIENT_SECRET = String(process.env.GOOGLE_CLIENT_SECRET || "").trim();
const GOOGLE_REDIRECT_URI = "https://live-interativa-ttk.onrender.com/auth/google/callback";
function googleConfigured() { return !!GOOGLE_CLIENT_ID && !!GOOGLE_CLIENT_SECRET; }
function googleRedirectUri(req) {
  if (BASE_URL) return BASE_URL.replace(/\/$/, "") + "/auth/google/callback";
  const host = (req && req.headers && req.headers.host) || "";
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return "http://" + host + "/auth/google/callback";
  if (host) return "https://" + host + "/auth/google/callback";
  return GOOGLE_REDIRECT_URI;
}
// Estado anti-CSRF do login com Google ASSINADO (sem memoria): sobrevive
// a reinicio/deploy do servico no meio do login (bug 2026-12-11).
function googleStateNew(res) {
  const base = Date.now() + "." + crypto.randomBytes(12).toString("hex");
  const sig = crypto.createHmac("sha256", SESSION_SECRET || GOOGLE_CLIENT_SECRET || "quiz-live").update(base).digest("hex").slice(0, 32);
  return base + "." + sig;
}
function googleStateOk(state) {
  const parts = String(state || "").split(".");
  if (parts.length !== 3) return false;
  const t = Number(parts[0]);
  if (!t || Date.now() - t > 600000) return false;
  const sig = crypto.createHmac("sha256", SESSION_SECRET || GOOGLE_CLIENT_SECRET || "quiz-live").update(parts[0] + "." + parts[1]).digest("hex").slice(0, 32);
  return sig === parts[2];
}
function googleCookie(req) {
  const c = String((req && req.headers && req.headers.cookie) || "");
  const m = c.match(/(?:^|;\s*)gstate=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}
function httpsJson(options, body) {
  return new Promise((resolve, reject) => {
    const r = https.request(options, (res) => {
      let buf = "";
      res.on("data", (d) => { buf += d; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(buf || "{}") }); }
        catch (e) { reject(new Error("resposta invalida do Google (HTTP " + res.statusCode + ")")); }
      });
    });
    r.on("error", reject);
    r.setTimeout(15000, () => r.destroy(new Error("Google nao respondeu (timeout)")));
    if (body) r.write(body);
    r.end();
  });
}
function googlePage(title, msg) {
  return "<!DOCTYPE html><html lang=\"pt-BR\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>" + title + "</title><style>body{font-family:system-ui,sans-serif;background:#1b1035;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:20px}main{max-width:480px;background:#241a4d;border:1px solid #d4a017;border-radius:16px;padding:28px;text-align:center}h1{font-size:22px}a{color:#ffd94a;font-weight:700}</style></head><body><main><h1>" + title + "</h1><p>" + msg + "</p><p><a href=\"/\">← Voltar para os jogos</a></p></main></body></html>";
}
function handleGoogleStart(req, res) {
  if (!googleConfigured()) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(googlePage("Login com Google ainda não configurado", "Falta criar o projeto no Google Cloud e colocar GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no Render. Por enquanto, crie a conta com o seu e-mail do Gmail no campo de e-mail do menu — é o mesmo e-mail. O passo a passo está no arquivo GOOGLE-SETUP.md."));
    return;
  }
  const state = googleStateNew(res);
  const url = "https://accounts.google.com/o/oauth2/v2/auth?client_id=" + encodeURIComponent(GOOGLE_CLIENT_ID)
    + "&redirect_uri=" + encodeURIComponent(googleRedirectUri(req))
    + "&response_type=code&scope=" + encodeURIComponent("openid email profile")
    + "&state=" + state + "&prompt=select_account";
  res.writeHead(302, { Location: url, "Set-Cookie": "gstate=" + state + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=600" + (googleRedirectUri(req).startsWith("https") ? "; Secure" : "") });
  res.end();
}
async function handleGoogleCallback(req, res) {
  try {
    const q = new URL(req.url, "http://x").searchParams;
    if (q.get("error")) throw new Error("O Google recusou o login (" + q.get("error") + "). Tente de novo.");
    const code = q.get("code") || "";
    const state = q.get("state") || "";
    if (!code || !state || state !== googleCookie(req) || !googleStateOk(state)) throw new Error("Login com Google inválido ou expirado. Volte ao menu e toque de novo em \"Entrar com Google\".");
    if (!googleConfigured()) throw new Error("Login com Google não configurado no servidor.");
    const redirectUri = googleRedirectUri(req);
    const form = new URLSearchParams({ code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri, grant_type: "authorization_code" }).toString();
    const tok = await httpsJson({ hostname: "oauth2.googleapis.com", path: "/token", method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(form) } }, form);
    if (tok.status !== 200 || !tok.data.access_token) throw new Error("O Google não devolveu o token de acesso (" + (tok.data.error_description || tok.data.error || "HTTP " + tok.status) + ").");
    const me = await httpsJson({ hostname: "www.googleapis.com", path: "/oauth2/v3/userinfo", method: "GET", headers: { Authorization: "Bearer " + tok.data.access_token } });
    const email = String((me.data && me.data.email) || "").trim().toLowerCase();
    const name = String((me.data && me.data.name) || email.split("@")[0] || "Jogador").slice(0, 60);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("O Google não devolveu um e-mail válido.");
    if (me.data.email_verified === false) throw new Error("O e-mail do Google não está verificado.");
    // Liga à conta com o mesmo e-mail (criada com senha) ou cria uma
    // conta nova só com o Google. O teste grátis de 20 min e os planos
    // ficam ligados a essa conta, igual ao login por e-mail.
    let u = findUserByContact(email);
    if (u) {
      if (!u.googleId) u.googleId = String(me.data.sub || "");
      if (!u.name) u.name = name;
    } else {
      u = { id: "u_" + crypto.randomBytes(8).toString("hex"), name, contact: email, contactType: "email", salt: "", passHash: "", googleId: String(me.data.sub || ""), authProvider: "google", createdAt: Date.now(), freeUsedSec: 0, paidUntil: 0, plan: null, tiktokRoom: "", sessions: [] };
      accountsData.users.push(u);
      console.log("[conta] nova conta via Google: " + u.name + " (" + u.contact + ")");
    }
    const token = newSession(u); saveAccounts();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": "gstate=; Path=/; Max-Age=0" });
    res.end("<!DOCTYPE html><html lang=\"pt-BR\"><head><meta charset=\"utf-8\"><title>Entrando...</title></head><body><p>Entrando com o Google...</p><script>try{localStorage.setItem(\"quiz_account_token\"," + JSON.stringify(token) + ");}catch(e){}location.replace(\"/?google=ok\");</script></body></html>");
  } catch (e) {
    console.error("[google] erro no callback:", e && e.message);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(googlePage("Não consegui entrar com o Google", String(e && e.message || "Erro no login com Google.").replace(/</g, "&lt;") + " Por enquanto, crie a conta com o seu e-mail do Gmail no campo de e-mail do menu."));
  }
}

let accountsData = { users: [], payments: [] };
let revokedTokens = [];
function loadAccounts() {
  try {
    const raw = fs.readFileSync(ACCOUNTS_FILE, "utf8");
    const d = JSON.parse(raw);
    if (d && Array.isArray(d.users)) accountsData = { users: d.users, payments: Array.isArray(d.payments) ? d.payments : [] };
    if (d && Array.isArray(d.revokedTokens)) revokedTokens = d.revokedTokens;
  } catch (_) { accountsData = { users: [], payments: [] }; revokedTokens = []; }
}
function saveAccounts() {
  try {
    const tmp = ACCOUNTS_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ ...accountsData, revokedTokens }, null, 2));
    fs.renameSync(tmp, ACCOUNTS_FILE);
  } catch (e) { console.error("AVISO: nao consegui gravar accounts.json:", e && e.message); }
}
loadAccounts();

// ---------- SESSAO QUE SOBREVIVE A REINICIO/DEPLOY ----------
// BUG QUE O CLEITON ACHOU (2026-12-08): a conta era criada, mas ao
// voltar o login nao era reconhecido. Dois motivos:
//  1) accounts.json fica no disco do Render, que some a cada deploy ou
//     reinicio do servico gratis — conta, sessao e plano sumiam juntos.
//  2) a tela de entrada apagava o token salvo no navegador em qualquer
//     falha de rede (ex.: o servidor ainda acordando), mesmo com o
//     token valido.
// Correcao: a sessao agora e um token ASSINADO (HMAC-SHA256) que carrega
// a conta dentro dele (id, nome, contato, plano, validade, tempo gratis
// e o hash da senha, para o Entrar com senha tambem voltar a funcionar).
// A chave da assinatura e SESSION_SECRET no Render (recomendado: criar
// um valor aleatorio e colocar la); sem ela, usa SIGN_API_KEY, que ja
// esta no Render e nao muda nos deploys. Sem nenhuma das duas, volta ao
// token aleatorio antigo, que so vale enquanto accounts.json existir.
// Quando o servidor nao acha a conta no arquivo, ele reconstrói a conta
// a partir do token assinado valido e grava de novo — login e plano
// (1h, 7d e 30d) continuam reconhecidos depois de deploy/reinicio.
// Validade da sessao: 90 dias. Sair da conta revoga o token.
const SESSION_SECRET = String(process.env.SESSION_SECRET || "").trim();
function sessionSecret() { return SESSION_SECRET || String(process.env.SIGN_API_KEY || "").trim(); }
function b64u(buf) { return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function b64uDec(s) { return Buffer.from(String(s || "").replace(/-/g, "+").replace(/_/g, "/"), "base64"); }
const SESSION_TTL_MS = 90 * 24 * 3600 * 1000;
function signSessionToken(user) {
  const secret = sessionSecret();
  if (!secret) return null;
  const payload = { v: 1, id: user.id, name: user.name, contact: user.contact, contactType: user.contactType || "email", googleId: user.googleId || "", authProvider: user.authProvider || "password", createdAt: user.createdAt || Date.now(), freeUsedSec: user.freeUsedSec || 0, freeDay: user.freeDay || "", paidUntil: user.paidUntil || 0, plan: user.plan || null, tiktokRoom: user.tiktokRoom || "", salt: user.salt || "", passHash: user.passHash || "", exp: Date.now() + SESSION_TTL_MS };
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(crypto.createHmac("sha256", secret).update(body).digest());
  return "s1." + body + "." + sig;
}
function verifySessionToken(token) {
  try {
    if (!token || typeof token !== "string" || !token.startsWith("s1.")) return null;
    const secret = sessionSecret();
    if (!secret) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const expect = b64u(crypto.createHmac("sha256", secret).update(parts[1]).digest());
    const a = Buffer.from(parts[2]), b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const p = JSON.parse(b64uDec(parts[1]).toString("utf8"));
    if (!p || p.v !== 1 || !p.id || !p.contact || !p.exp || p.exp < Date.now()) return null;
    return p;
  } catch (_) { return null; }
}
function sessionPayloadStale(u, p) {
  if (!p) return false;
  return (p.plan || null) !== (u.plan || null) || (p.paidUntil || 0) !== (u.paidUntil || 0) || (p.freeUsedSec || 0) !== (u.freeUsedSec || 0) || (p.tiktokRoom || "") !== (u.tiktokRoom || "");
}
function freshTokenIfStale(u, presentedToken) {
  // Se a conta mudou no servidor depois que o token foi emitido (ex.:
  // o plano foi aprovado), devolve um token novo com os dados atuais
  // para o navegador guardar — senao, uma recuperacao futura usaria
  // dados velhos e o plano sumiria.
  const p = verifySessionToken(presentedToken);
  if (!p || !sessionPayloadStale(u, p)) return null;
  return newSession(u);
}
function findUserByContact(contact) { return accountsData.users.find((u) => u.contact === contact) || null; }
function findUserById(id) { return accountsData.users.find((u) => u.id === id) || null; }
function findUserByToken(token) {
  if (!token) return null;
  if (revokedTokens.includes(token)) return null;
  const found = accountsData.users.find((u) => Array.isArray(u.sessions) && u.sessions.some((x) => x.token === token));
  if (found) return found;
  // A conta sumiu do arquivo (deploy/reinicio no Render): reconstrói a
  // conta a partir do token assinado válido, com plano e validade dentro
  // dele — login e plano continuam valendo sem digitar nada de novo.
  const p = verifySessionToken(token);
  if (!p) return null;
  let u = accountsData.users.find((x) => x.id === p.id || x.contact === p.contact) || null;
  if (u) {
    if ((p.paidUntil || 0) > (u.paidUntil || 0)) { u.paidUntil = p.paidUntil; u.plan = p.plan; }
    if (!u.passHash && p.passHash) { u.salt = p.salt || u.salt; u.passHash = p.passHash; }
    if (!u.googleId && p.googleId) u.googleId = p.googleId;
    if (!u.name && p.name) u.name = p.name;
    if (!u.tiktokRoom && p.tiktokRoom) u.tiktokRoom = p.tiktokRoom;
    if ((p.freeUsedSec || 0) > (u.freeUsedSec || 0)) u.freeUsedSec = p.freeUsedSec;
  } else {
    u = { id: p.id, name: p.name, contact: p.contact, contactType: p.contactType || "email", salt: p.salt || "", passHash: p.passHash || "", googleId: p.googleId || "", authProvider: p.authProvider || "password", createdAt: p.createdAt || Date.now(), freeUsedSec: p.freeUsedSec || 0, freeDay: p.freeDay || "", paidUntil: p.paidUntil || 0, plan: p.plan || null, tiktokRoom: p.tiktokRoom || "", sessions: [] };
    accountsData.users.push(u);
    console.log("[conta] conta reconstruida do token assinado apos perda de accounts.json: " + u.name + " (" + u.contact + ")");
  }
  u.sessions = Array.isArray(u.sessions) ? u.sessions : [];
  if (!u.sessions.some((x) => x.token === token)) { u.sessions.push({ token, createdAt: Date.now() }); if (u.sessions.length > 10) u.sessions = u.sessions.slice(-10); }
  saveAccounts();
  return u;
}
function accountByRoom(room) {
  if (!room) return null;
  return accountsData.users.find((u) => u.tiktokRoom === room) || null;
}
function hashPassword(pw, salt) { return crypto.scryptSync(String(pw), salt, 64).toString("hex"); }
function newSession(user) {
  const signed = signSessionToken(user);
  const token = signed || crypto.randomBytes(32).toString("hex");
  user.sessions = Array.isArray(user.sessions) ? user.sessions : [];
  user.sessions.push({ token, createdAt: Date.now() });
  if (user.sessions.length > 10) user.sessions = user.sessions.slice(-10);
  return token;
}
function publicUser(u) {
  return { id: u.id, name: u.name, contact: u.contact, contactType: u.contactType, createdAt: u.createdAt, freeUsedSec: u.freeUsedSec || 0, paidUntil: u.paidUntil || 0, plan: u.plan || null, tiktokRoom: u.tiktokRoom || "", criador: ehCriador(u) };
}
function todayBR() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function ensureFreeDay(u) {
  const hoje = todayBR();
  if (u.freeDay !== hoje) { u.freeDay = hoje; u.freeUsedSec = 0; }
  return u;
}
const CRIADOR_ROOMS = ["boquenilceoficial.com"];
const CRIADOR_EMAILS = ["cleitonlinharestributos@gmail.com", "mariamadalenaalvesaraujo71@gmail.com"];
function ehCriador(u) {
  return CRIADOR_ROOMS.includes(String(u.tiktokRoom || "").toLowerCase()) || CRIADOR_EMAILS.includes(String(u.contact || "").toLowerCase());
}
function accessStatus(u) {
  ensureFreeDay(u);
  const rem = Math.max(0, TRIAL_SECONDS - (u.freeUsedSec || 0));
  if (ehCriador(u)) return { status: "paid", tier: "premium", mundoAllowed: true, paidUntil: Date.now() + 3650 * 86400000, plan: "criador", criador: true, freeUsedSec: u.freeUsedSec || 0, freeRemainingSec: rem };
  const now = Date.now();
  if (u.paidUntil && u.paidUntil > now) {
    const tier = planTier(u.plan);
    // Plus usa o Mundo 3D so dentro dos 30 min gratis do dia.
    return { status: "paid", criador: false, tier, mundoAllowed: tier === "premium" || rem > 0, paidUntil: u.paidUntil, plan: u.plan || null, freeUsedSec: u.freeUsedSec || 0, freeRemainingSec: rem };
  }
  if (rem > 0) return { status: "trial", criador: false, tier: "free", mundoAllowed: true, paidUntil: 0, plan: null, freeUsedSec: u.freeUsedSec || 0, freeRemainingSec: rem };
  return { status: "expired", criador: false, tier: "free", mundoAllowed: false, paidUntil: 0, plan: null, freeUsedSec: u.freeUsedSec || 0, freeRemainingSec: 0 };
}
const MUNDO_PREMIUM_MSG = "Seu Plano Plus libera os jogos 2D; o Mundo 3D entra nos 30 minutos grátis do dia.";
function mundoAccess(u) {
  if (!u) return { allowed: false, reason: "login", message: "Faça login no menu e libere o acesso para usar o Mundo 3D." };
  const st = accessStatus(u);
  if (st.mundoAllowed) return { allowed: true, status: st };
  if (st.status === "paid") return { allowed: false, reason: "plus", message: MUNDO_PREMIUM_MSG, status: st };
  return { allowed: false, reason: "expired", message: "Tempo grátis de hoje (30 minutos) acabou. Amanhã renova para usar o Mundo 3D de novo.", status: st };
}
function normalizeContact(raw) {
  const c = String(raw || "").trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c)) return { contact: c, type: "email" };
  const digits = c.replace(/\D/g, "");
  if (/^\d{10,15}$/.test(digits)) return { contact: digits, type: "phone" };
  return null;
}
// --- BR Code Pix (EMV) com o valor do plano ---
function emv(id, val) { return id + String(val.length).padStart(2, "0") + val; }
function crc16(str) {
  let crc = 0xffff;
  for (let n = 0; n < str.length; n++) {
    crc ^= str.charCodeAt(n) << 8;
    for (let k = 0; k < 8; k++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}
function buildPixBRCode(key, amount, txid) {
  const gui = emv("00", "br.gov.bcb.pix") + emv("01", key);
  let code = emv("00", "02") + emv("26", gui) + emv("52", "0000") + emv("53", "986")
    + emv("54", Number(amount).toFixed(2)) + emv("58", "BR") + emv("59", "Quiz Live")
    + emv("60", "BRASIL") + emv("62", emv("05", txid)) + "6304";
  return code + crc16(code);
}
function adminOk(req, body) {
  if (!ADMIN_KEY) return true; // sem ADMIN_KEY no Render, a aprovacao fica aberta - coloque ADMIN_KEY la
  const q = new URL(req.url, "http://x").searchParams;
  return (body && body.key === ADMIN_KEY) || q.get("key") === ADMIN_KEY;
}
function authToken(req, body) {
  const h = req.headers.authorization || "";
  if (h.startsWith("Bearer ")) return h.slice(7).trim();
  const q = new URL(req.url, "http://x").searchParams;
  return (body && body.token) || q.get("token") || "";
}
function readJson(req) {
  return new Promise((resolve) => {
    let buf = "";
    req.on("data", (c) => { buf += c; if (buf.length > 200000) req.destroy(); });
    req.on("end", () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (_) { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}
function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

// ---------- VOZES DA BOQUENILCE, DA MAINHA E DO PINTOR ----------
// POST /api/voz { texto, speaker? } -> audio/mpeg. Cadeia de voz:
// 1) ElevenLabs (voz oficial da personagem; speaker "mainha" usa
//    ELEVENLABS_API_KEY_MAINHA/ELEVENLABS_VOICE_ID_MAINHA, "pintor"
//    (narrador masculino do Desenha sua foto) usa
//    ELEVENLABS_VOICE_ID_PINTOR com ELEVENLABS_API_KEY_PINTOR ou,
//    se ausente, uma das chaves ja configuradas, ausente/
//    "boquenilce" usa ELEVENLABS_API_KEY/ELEVENLABS_VOICE_ID);
// 2) Microsoft Edge TTS GRATIS (neural pt-BR, sem chave nem credito)
//    quando a ElevenLabs falha/acaba o credito ou nao esta
//    configurada — a personagem continua falando sem custo;
// 3) Microsoft Azure Speech (camada gratuita) se AZURE_SPEECH_KEY e
//    AZURE_SPEECH_REGION estiverem no Render e o Edge recusar;
// 4) 503: a pagina tenta uma vez curta e depois fica em silencio
//    (sem Google TTS e sem voz robotica do aparelho).
// Chaves so nas variaveis de ambiente do Render, nunca logadas.
// GET /api/voz diz o que esta configurado. Cache em memoria por
// personagem+provedor+texto e limite por IP compartilhado.
const vozCache = new Map(); // "speaker:provedor:texto" -> { buf, at }
const VOZ_CACHE_MAX = 200;
const VOZ_CACHE_TTL_MS = 60 * 60 * 1000;
const vozRate = new Map(); // ip -> [timestamps] (compartilhado)
const vozInFlight = new Map(); // "speaker:texto" -> Promise (pedidos iguais juntos = 1 geracao so)
const VOZ_RATE_MAX = 150; // por minuto, por IP (live cheia: narrador + prefetch; 30 fazia falar um pouco e parar)
function vozCredenciais(speaker) {
  if (speaker === "narrador") {
    // Narrador dos jogos 2D e do "Testar a voz": pt-BR normal e
    // humanizado, SEM sotaque cearense (esse e so da Boquenilce).
    // Sem ElevenLabs aqui p/ nunca sair a voz dela; vai direto no Edge.
    return { apiKey: "", voiceId: "", settings: {} };
  }
  if (speaker === "pintor") {
    return {
      // So usa ElevenLabs se houver uma voz MASCULINA configurada p/ ele;
      // sem ELEVENLABS_VOICE_ID_PINTOR, cai direto no Edge masculino.
      apiKey: String(process.env.ELEVENLABS_API_KEY_PINTOR || process.env.ELEVENLABS_API_KEY_MAINHA || process.env.ELEVENLABS_API_KEY || "").trim(),
      voiceId: String(process.env.ELEVENLABS_VOICE_ID_PINTOR || "").trim(),
      settings: { stability: 0.55, similarity_boost: 0.8, style: 0.3, use_speaker_boost: true },
    };
  }
  if (speaker === "mainha") {
    return {
      apiKey: String(process.env.ELEVENLABS_API_KEY_MAINHA || "").trim(),
      voiceId: String(process.env.ELEVENLABS_VOICE_ID_MAINHA || "").trim(),
      settings: { stability: 0.5, similarity_boost: 0.8, style: 0.35, use_speaker_boost: true },
    };
  }
  return {
    apiKey: String(process.env.ELEVENLABS_API_KEY || "").trim(),
    voiceId: String(process.env.ELEVENLABS_VOICE_ID || "").trim(),
    settings: { stability: 0.45, similarity_boost: 0.8, style: 0.35, use_speaker_boost: true },
  };
}
function vozConfigurada(speaker) {
  const c = vozCredenciais(speaker);
  return !!(c.apiKey && c.voiceId);
}
// Vozes neurais Microsoft (Edge e Azure) por personagem (prosodia SSML).
const VOZ_EDGE = {
  boquenilce: { voice: "pt-BR-FranciscaNeural", rate: "+12%", pitch: "-8Hz" },
  mainha: { voice: "pt-BR-ThalitaMultilingualNeural", rate: "-5%", pitch: "-18Hz" },
  // Pintor: homem adulto, caloroso e natural, ritmo de conversa.
  pintor: { voice: "pt-BR-AntonioNeural", rate: "+6%", pitch: "-6Hz" },
  // Narrador dos outros jogos: normal, sem sotaque regional marcado.
  narrador: { voice: "pt-BR-FranciscaNeural", rate: "+10%", pitch: "+0Hz" },
};
// Laboratório de Vozes: perfis gratuitos selecionáveis (allowlist fechada;
// cliente nunca manda voiceId/chave/URL). Perfil vale p/ narradores de
// todos os jogos; sem perfil, comportamento atual por personagem.
const VOZ_PERFIS = {
  "edge-animada": { edge: { voice: "pt-BR-FranciscaNeural", rate: "+22%", pitch: "+14Hz" } },
  "edge-francisca": { edge: { voice: "pt-BR-FranciscaNeural", rate: "+10%", pitch: "+0Hz" } },
  "edge-francisca-calma": { edge: { voice: "pt-BR-FranciscaNeural", rate: "-8%", pitch: "-6Hz" } },
  "edge-francisca-grave": { edge: { voice: "pt-BR-FranciscaNeural", rate: "+2%", pitch: "-18Hz" } },
  "edge-francisca-alegre": { edge: { voice: "pt-BR-FranciscaNeural", rate: "+16%", pitch: "+28Hz" } },
  "edge-francisca-rapida": { edge: { voice: "pt-BR-FranciscaNeural", rate: "+32%", pitch: "+8Hz" } },
  "edge-francisca-suave": { edge: { voice: "pt-BR-FranciscaNeural", rate: "-14%", pitch: "+4Hz" } },
  "edge-thalita": { edge: { voice: "pt-BR-ThalitaMultilingualNeural", rate: "+4%", pitch: "+6Hz" } },
  "edge-thalita-animada": { edge: { voice: "pt-BR-ThalitaMultilingualNeural", rate: "+20%", pitch: "+16Hz" } },
  "edge-thalita-calma": { edge: { voice: "pt-BR-ThalitaMultilingualNeural", rate: "-10%", pitch: "-4Hz" } },
  "edge-thalita-grave": { edge: { voice: "pt-BR-ThalitaMultilingualNeural", rate: "+0%", pitch: "-16Hz" } },
  "edge-thalita-jovem": { edge: { voice: "pt-BR-ThalitaMultilingualNeural", rate: "+14%", pitch: "+24Hz" } },
  "edge-antonio": { edge: { voice: "pt-BR-AntonioNeural", rate: "+6%", pitch: "+0Hz" } },
  "edge-locutor": { edge: { voice: "pt-BR-AntonioNeural", rate: "+18%", pitch: "-4Hz" } },
  "edge-antonio-calmo": { edge: { voice: "pt-BR-AntonioNeural", rate: "-8%", pitch: "-8Hz" } },
  "edge-antonio-grave": { edge: { voice: "pt-BR-AntonioNeural", rate: "+4%", pitch: "-24Hz" } },
  "edge-antonio-animado": { edge: { voice: "pt-BR-AntonioNeural", rate: "+26%", pitch: "+10Hz" } },
  "edge-antonio-rapido": { edge: { voice: "pt-BR-AntonioNeural", rate: "+36%", pitch: "-2Hz" } },
  "edge-antonio-suave": { edge: { voice: "pt-BR-AntonioNeural", rate: "-14%", pitch: "+2Hz" } },
  "edge-antonio-radio": { edge: { voice: "pt-BR-AntonioNeural", rate: "+12%", pitch: "-36Hz" } },
  "piper-faber": { local: true }, "piper-edresson": { local: true },
  "coqui-ptcv": { local: true }, "espeak-ptbr": { local: true }, "espeak-f3": { local: true },
};
// Demais acessos: somente as 4 nomeadas; criador: todas acima.
const MIGRACAO_VOZ_PUBLICA = { "edge-animada":"edge-francisca-rapida","edge-francisca":"edge-francisca-rapida","edge-francisca-calma":"edge-thalita-grave","edge-francisca-grave":"edge-thalita-grave","edge-francisca-alegre":"edge-francisca-rapida","edge-francisca-suave":"edge-thalita-grave","edge-thalita":"edge-thalita-grave","edge-thalita-animada":"edge-francisca-rapida","edge-thalita-calma":"edge-thalita-grave","edge-thalita-jovem":"edge-francisca-rapida","edge-antonio":"edge-antonio-animado","edge-locutor":"edge-antonio-rapido","edge-antonio-calmo":"edge-antonio-animado","edge-antonio-grave":"edge-antonio-rapido","edge-antonio-suave":"edge-antonio-animado","edge-antonio-radio":"edge-antonio-rapido","piper-faber":"edge-antonio-animado","piper-edresson":"edge-antonio-animado","coqui-ptcv":"edge-antonio-animado","espeak-f3":"edge-thalita-grave" };
const VOZ_PERFIS_PUBLICOS = ["edge-francisca-rapida","edge-thalita-grave","edge-antonio-rapido","edge-antonio-animado"];
let vozesLocal = null;
try { vozesLocal = require("./vozes-local"); } catch (e) { console.error("[voz] vozes-local indisponivel:", e && e.message); }
function vozCacheGet(key) {
  const c = vozCache.get(key);
  return c && Date.now() - c.at < VOZ_CACHE_TTL_MS ? c.buf : null;
}
function vozCacheSet(key, buf) {
  if (vozCache.size >= VOZ_CACHE_MAX) vozCache.delete(vozCache.keys().next().value);
  vozCache.set(key, { buf, at: Date.now() });
}
function vozAudioValido(buf) {
  if (!buf || buf.length < 500) return false;
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE") return true;
  if (buf.toString("ascii", 0, 3) === "ID3") return true;
  // MP3: sync de frame no byte 0 (FF Ex/Fx), camada e bitrate validos.
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0 && (buf[2] & 0xf0) !== 0xf0 && (buf[2] & 0xf0) !== 0;
}
function vozEnviar(res, buf, provedor) {
  const wav = buf.length > 4 && buf.toString("ascii", 0, 4) === "RIFF";
  res.writeHead(200, { "Content-Type": wav ? "audio/wav" : "audio/mpeg", "Content-Length": buf.length, "Cache-Control": "private, max-age=3600", "X-Voz-Provedor": provedor });
  res.end(buf);
}
// ElevenLabs: resolve Buffer mp3 ou rejeita (status/erro/timeout 12s).
function vozElevenLabs(speaker, texto) {
  const cred = vozCredenciais(speaker);
  return new Promise((resolve, reject) => {
    if (!cred.apiKey || !cred.voiceId) return reject(new Error("sem configuracao"));
    const payload = JSON.stringify({
      text: texto,
      model_id: String(process.env.ELEVENLABS_MODEL_ID || "eleven_multilingual_v2").trim(),
      voice_settings: cred.settings,
    });
    const upstream = https.request({
      hostname: "api.elevenlabs.io",
      path: "/v1/text-to-speech/" + encodeURIComponent(cred.voiceId) + "?output_format=mp3_44100_128",
      method: "POST",
      timeout: 7000,
      headers: {
        "xi-api-key": cred.apiKey,
        "Content-Type": "application/json",
        "Accept": "audio/mpeg",
        "Content-Length": Buffer.byteLength(payload),
      },
    }, (up) => {
      const chunks = [];
      up.on("data", (c) => chunks.push(c));
      up.on("end", () => {
        const buf = Buffer.concat(chunks);
        if (up.statusCode !== 200) {
          console.error("[voz:" + speaker + "] ElevenLabs respondeu " + up.statusCode + " " + buf.toString("utf8").slice(0, 300) + " (tentando voz gratis)");
          return reject(new Error("elevenlabs " + up.statusCode));
        }
        resolve(buf);
      });
    });
    const deadline = setTimeout(() => upstream.destroy(new Error("timeout")), 6000);
    upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
    upstream.on("error", (e) => { clearTimeout(deadline); reject(e); });
    upstream.on("close", () => clearTimeout(deadline));
    upstream.end(payload);
  });
}
// Edge TTS gratis: protocolo websocket do "Ler em voz alta" do Edge,
// direto com o pacote ws ja instalado (sem dependencia nova).
// ATENCAO (out/2026): a Microsoft tornou o token Sec-MS-GEC v2
// obrigatorio; o v1 (sha256 puro, versao "1-...") leva 403 no
// handshake. O v2 e "<16 hex CS64>-<64 hex SHA256 modificado>",
// versao "2-143.0.3650.75" — port fiel do drm.py do edge-tts 7.3.1
// (conferido contra a implementacao Python em varios horarios).
// Tambem sao exigidos Cookie muid e os headers do cliente Edge.
const EDGE_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
let edgeClockSkewMs = 0; // correcao pelo header Date num 403 (relogio torto)
const _GEC_K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
const _GEC_INIT = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
const _GEC_STATE = [0xfd9fbea2,0x91243ce7,0xbe499094,0xcd2e1e0a,0x6c006f49,0x04bd35ab,0xfeb0a7e4,0x03effbd2];
const _GEC_SCHED = [0xeb24bf9e,0x1558691f,0xa0c09ee2,0x0cfa32ba,0xa622ee8c,0xd1dd9491,0xc0dd25a0,0xf9e70ab6,0xf0c31573,0x7058ce4e,0x7188e606,0x00e5ab33,0xd258b060,0x72766564];
const _GEC_ADJ = 0xc9dc06a7;
const _GEC_BLOCK_K = _GEC_K.slice(0, 14).concat([_GEC_ADJ], _GEC_K.slice(15));
const _GEC_COEF = [[0xe82e91b1,0xb32700d0],[0x44de24c6,0x88dff51d],[0x3beb65bc,0x29514038],[0xc89c5933,0xb328cbdf],[0x8d1ec211,0xd405b4d5],[0x314ef5d5,0x26e55f3c],[0xe92491b1,0x607801c6],[0xf0a5b9d5,0x82b2c1fb],[0x06064cf3,0xfa51a3da],[0xda79fa60,0x207cc464],[0xbed20560,0x3c3c74f3],[0x89f9c9f8,0xd2d14b61],[0x35fa38c6,0xbb04a2c1],[0xcb49e3c6,0xc5626167]];
const _rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
const _rol16 = (x) => (((x << 16) | (x >>> 16)) >>> 0);
const _sigma0 = (x) => (_rotr(x, 7) ^ _rotr(x, 18) ^ (x >>> 3)) >>> 0;
const _sigma1 = (x) => (_rotr(x, 17) ^ _rotr(x, 19) ^ (x >>> 10)) >>> 0;
function _gecRounds(state, words, first) {
  let [a, b, c, d, e, f, g, h] = state;
  const constants = first === 14 ? _GEC_BLOCK_K : _GEC_K;
  for (let i = first; i < 64; i++) {
    const t1 = (h + (_rotr(e, 6) ^ _rotr(e, 11) ^ _rotr(e, 25)) + ((e & f) ^ (~e & g)) + constants[i] + words[i]) >>> 0;
    const t2 = ((_rotr(a, 2) ^ _rotr(a, 13) ^ _rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
    h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}
function _gecExpand(words, first) {
  for (let i = first; i < 64; i++) words.push((_sigma1(words[i - 2]) + words[i - 7] + _sigma0(words[i - 15]) + words[i - 16]) >>> 0);
}
function _gecShaInit(data) {
  const words = new Array(14).fill(0);
  words.push(data.readUIntBE(0, 3));
  words.push(data.readUInt32BE(3));
  for (let i = 16; i < 30; i++) {
    let v = _GEC_SCHED[i - 16];
    if (i - 2 >= 14) v += (i === 16) ? ((_sigma1(words[i - 2]) ^ 0x000b92c0) >>> 0) : _sigma1(words[i - 2]);
    if (i - 7 >= 14) v += words[i - 7];
    if (i - 15 >= 14) v += (i === 29) ? ((_sigma0(words[i - 15]) ^ 0x059c0b80) >>> 0) : _sigma0(words[i - 15]);
    words.push(v >>> 0);
  }
  words.push((_sigma1(words[28]) + words[23] + _sigma0(words[15]) + words[14] + _GEC_ADJ - _GEC_K[14]) >>> 0);
  _gecExpand(words, 31);
  const w = _gecRounds(_GEC_STATE, words, 14);
  return _GEC_INIT.map((x, i) => (x + w[i]) >>> 0);
}
function _gecShaDigest(data) {
  const length = 57 + data.length;
  const tail = data.subarray(7);
  const zeros = (((55 - length) % 64) + 64) % 64;
  const padded = Buffer.alloc(tail.length + 1 + zeros + 8);
  tail.copy(padded, 0);
  padded[tail.length] = 0x80;
  padded.writeBigUInt64BE(BigInt(length * 8), padded.length - 8);
  let state = _gecShaInit(data.subarray(0, 7));
  for (let off = 0; off < padded.length; off += 64) {
    const words = [];
    for (let i = 0; i < 16; i++) words.push(padded.readUInt32BE(off + i * 4));
    _gecExpand(words, 16);
    const w = _gecRounds(state, words, 0);
    state = state.map((x, i) => (x + w[i]) >>> 0);
  }
  const out = Buffer.alloc(32);
  state.forEach((x, i) => out.writeUInt32BE(x, i * 4));
  return out;
}
function _gecCs64(data, digest) {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
  const factors = [Math.imul(keyA, 0x82893933) >>> 0, Math.imul(keyB, 0x82893933) >>> 0];
  const terms = _GEC_COEF.map(([coef], i) => Math.imul(coef, factors[i % 2]) >>> 0);
  const offsets = _GEC_COEF.map(([, off]) => off);
  const comZero = Buffer.concat([Buffer.from([0]), data]);
  const pad = (4 - (comZero.length % 4)) % 4;
  const buf = pad ? Buffer.concat([comZero, Buffer.alloc(pad)]) : comZero;
  const words = [];
  for (let i = 0; i < buf.length; i += 4) words.push(buf.readUInt32LE(i));
  if (words.length % 2) words.push(0);
  words.forEach((word, index) => {
    let term = Math.imul(word, index % 2 === 0 ? keyA : keyB) >>> 0;
    let offset = Math.imul(_rol16(word), index % 2 === 0 ? 0xef0569fb : 0xc31713db) >>> 0;
    if (index === 0) {
      term = (term + Math.imul(0xf2f90b1a, factors[0])) >>> 0;
      offset = (offset + 0x0b1a0000) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  });
  let swapAcc = 0, swapLast = 0, state = 0, acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i], y = terms[i + 1];
    let t = _rol16((offsets[i] + x) >>> 0);
    let q = Math.imul(t, 0x76f50f34) >>> 0;
    swapAcc = (swapAcc + ((Math.imul(_rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;
    t = _rol16((offsets[i + 1] + y) >>> 0);
    q = Math.imul(t, 0x1881ce3c) >>> 0;
    swapLast = (Math.imul(_rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;
    state = (Math.imul(state, keyA) + x) >>> 0;
    state = Math.imul(_rol16(state), 0xcf98b111) >>> 0;
    state = Math.imul(_rol16(state), 0x87085b9f) >>> 0;
    state = Math.imul(_rol16(state), 0x12ceb96d) >>> 0;
    state = Math.imul(_rol16(state), 0x257e1d83) >>> 0;
    acc = (acc + state) >>> 0;
    t = (Math.imul(state, keyB) + y) >>> 0;
    t = Math.imul(_rol16(t), 0xa27416f5) >>> 0;
    t = Math.imul(_rol16(t), 0xd38396ff) >>> 0;
    state = Math.imul(_rol16(Math.imul(_rol16(t), 0x7c932b89) >>> 0), 0xbfa49f69) >>> 0;
    acc = (acc + state) >>> 0;
  }
  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}
function edgeSecMsGec() {
  // Ticks do Windows (100ns desde 1601) arredondados a 5 min + token.
  let ticks = (Date.now() + edgeClockSkewMs) / 1000 + 11644473600;
  ticks -= ticks % 300;
  const data = Buffer.from(String(Math.round(ticks * 10000000)) + EDGE_TOKEN, "ascii");
  const digest = _gecShaDigest(data);
  const [a, b] = _gecCs64(data, digest);
  const cs = Buffer.alloc(8);
  cs.writeUInt32LE(a, 0);
  cs.writeUInt32LE(b, 4);
  return cs.toString("hex").toUpperCase() + "-" + digest.toString("hex").toUpperCase();
}
function vozEdgeTentativa(speaker, texto, cfgOverride) {
  const cfg = cfgOverride || VOZ_EDGE[speaker] || VOZ_EDGE.boquenilce;
  return new Promise((resolve, reject) => {
    let WebSocketClient;
    try { WebSocketClient = require("ws"); } catch (e) { return reject(e); }
    const url = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1"
      + "?TrustedClientToken=" + EDGE_TOKEN
      + "&ConnectionId=" + crypto.randomUUID().replace(/-/g, "")
      + "&Sec-MS-GEC=" + edgeSecMsGec()
      + "&Sec-MS-GEC-Version=2-143.0.3650.75";
    const ws = new WebSocketClient(url, {
      headers: {
        "Pragma": "no-cache",
        "Cache-Control": "no-cache",
        "Origin": "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "Sec-WebSocket-Version": "13",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
        "Accept-Encoding": "gzip, deflate, br, zstd",
        "Accept-Language": "en-US,en;q=0.9",
        "Cookie": "muid=" + crypto.randomBytes(16).toString("hex").toUpperCase() + ";",
      },
    });
    const chunks = [];
    let done = false;
    const finish = (err, buf) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      try { ws.close(); } catch (_) {}
      if (err) reject(err); else resolve(buf);
    };
    const deadline = setTimeout(() => finish(new Error("edge timeout apos 5s (" + chunks.length + " trechos de audio)")), 5000);
    // Formato que o Edge manda: "Tue Dec 13 2026 12:00:00 GMT+0000
    // (Coordinated Universal Time)"; no ssml vai um Z a mais (bug do Edge).
    const stamp = () => {
      const d = new Date();
      const dias = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const meses = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const p2 = (n) => String(n).padStart(2, "0");
      return dias[d.getUTCDay()] + " " + meses[d.getUTCMonth()] + " " + p2(d.getUTCDate()) + " " + d.getUTCFullYear()
        + " " + p2(d.getUTCHours()) + ":" + p2(d.getUTCMinutes()) + ":" + p2(d.getUTCSeconds())
        + " GMT+0000 (Coordinated Universal Time)";
    };
    ws.on("open", () => {
      ws.send("X-Timestamp:" + stamp() + "\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n"
        + '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n');
      const esc = texto.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      const ssml = "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>"
        + "<voice name='" + cfg.voice + "'><prosody pitch='" + cfg.pitch + "' rate='" + cfg.rate + "' volume='+0%'>"
        + esc + "</prosody></voice></speak>";
      ws.send("X-RequestId:" + crypto.randomUUID().replace(/-/g, "") + "\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:" + stamp() + "Z\r\nPath:ssml\r\n\r\n" + ssml);
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        // Binario: 2 bytes com o tamanho do cabecalho, cabecalho
        // (headerLen JA inclui o \r\n final) e o audio logo depois.
        // Cortar +2 a mais comia o sync FF F3 do 1o frame MP3 e o
        // aparelho recusava: EncodingError/NotSupportedError.
        if (data.length < 2) return;
        const headerLen = data.readUInt16BE(0);
        const header = data.slice(2, 2 + headerLen).toString("utf8");
        if (header.includes("Path:audio")) chunks.push(data.slice(2 + headerLen));
        return;
      }
      const msg = String(data);
      if (msg.includes("Path:turn.end")) {
        const buf = Buffer.concat(chunks);
        if (buf.length) finish(null, buf); else finish(new Error("edge turn.end sem audio"));
      }
    });
    ws.on("unexpected-response", (req, res) => {
      // Handshake recusado (ex.: 403): guarda status + Date p/ corrigir
      // o relogio e tentar de novo; o log mostra o motivo de verdade.
      const err = new Error("edge handshake HTTP " + res.statusCode);
      err.statusCode = res.statusCode;
      err.serverDate = res.headers && res.headers.date;
      try { res.resume(); } catch (_) {}
      finish(err);
    });
    ws.on("error", (e) => finish(new Error("edge ws: " + (e && e.message))));
    ws.on("close", (code) => {
      if (chunks.length) finish(null, Buffer.concat(chunks));
      else finish(new Error("edge fechou sem audio (codigo " + code + ")"));
    });
  });
}
async function vozEdge(speaker, texto, cfgOverride) {
  try {
    return await vozEdgeTentativa(speaker, texto, cfgOverride);
  } catch (e) {
    // 403 com Date do servidor: relogio do servidor torto quebra o
    // token (janela de 5 min). Corrige o skew e tenta UMA vez.
    const serverMs = e && e.serverDate ? Date.parse(e.serverDate) : NaN;
    if (e && e.statusCode === 403 && Number.isFinite(serverMs)) {
      const skew = serverMs - Date.now();
      if (Math.abs(skew - edgeClockSkewMs) > 1000) {
        edgeClockSkewMs = skew;
        console.error("[voz:" + speaker + "] Edge 403; relogio corrigido em " + Math.round(skew / 1000) + "s pelo Date do servidor, tentando de novo");
        return vozEdgeTentativa(speaker, texto, cfgOverride);
      }
    }
    // Falha passageira de rede/websocket: tenta mais uma vez antes de
    // desistir (importante p/ o pintor, que nao usa o fallback feminino).
    await new Promise((r) => setTimeout(r, 400));
    return vozEdgeTentativa(speaker, texto, cfgOverride);
  }
}
// Reserva gratuita oficial: Azure Speech REST. So entra se a chave e
// a regiao estiverem nas variaveis do Render; sem elas, falha de forma
// graciosa e a cadeia termina em 503 (silencio curto no cliente).
function azureConfig() {
  const key = String(process.env.AZURE_SPEECH_KEY || "").trim();
  const region = String(process.env.AZURE_SPEECH_REGION || "").trim().toLowerCase();
  return { key, region, ok: !!key && /^[a-z0-9-]+$/.test(region) };
}
function vozAzure(speaker, texto, cfgOverride) {
  const cfg = azureConfig();
  const voz = cfgOverride || VOZ_EDGE[speaker] || VOZ_EDGE.boquenilce;
  return new Promise((resolve, reject) => {
    if (!cfg.ok) return reject(new Error("azure sem configuracao"));
    const esc = texto.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const ssml = "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='pt-BR'>"
      + "<voice name='" + voz.voice + "'><prosody pitch='" + voz.pitch + "' rate='" + voz.rate + "' volume='+0%'>"
      + esc + "</prosody></voice></speak>";
    const req = https.request({
      hostname: cfg.region + ".tts.speech.microsoft.com",
      path: "/cognitiveservices/v1",
      method: "POST",
      timeout: 6000,
      headers: {
        "Ocp-Apim-Subscription-Key": cfg.key,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3",
        "User-Agent": "live-interativa-ttk",
        "Content-Length": Buffer.byteLength(ssml),
      },
    }, (up) => {
      const chunks = [];
      up.on("data", (c) => chunks.push(c));
      up.on("end", () => {
        const buf = Buffer.concat(chunks);
        if (up.statusCode !== 200 || !buf.length) return reject(new Error("azure HTTP " + up.statusCode + " (" + buf.length + " bytes)"));
        resolve(buf);
      });
    });
    const deadline = setTimeout(() => req.destroy(new Error("azure timeout")), 6000);
    req.on("timeout", () => req.destroy(new Error("azure timeout")));
    req.on("error", (e) => { clearTimeout(deadline); reject(e); });
    req.on("close", () => clearTimeout(deadline));
    req.end(ssml);
  });
}
async function handleVoz(req, res, method, body) {
  if (method === "GET") return sendJson(res, 200, { ok: true, configurada: !!(findUserByToken(authToken(req, null)) && ehCriador(findUserByToken(authToken(req, null)))) && vozConfigurada("boquenilce"), mainhaConfigurada: !!(findUserByToken(authToken(req, null)) && ehCriador(findUserByToken(authToken(req, null)))) && vozConfigurada("mainha"), pintorConfigurada: vozConfigurada("pintor"), fallbackGratis: true, edgeGratis: true, azureConfigurada: azureConfig().ok, perfis: (findUserByToken(authToken(req, null)) && ehCriador(findUserByToken(authToken(req, null)))) ? Object.keys(VOZ_PERFIS) : VOZ_PERFIS_PUBLICOS.slice(), local: vozesLocal ? vozesLocal.statusLocal() : null });
  if (method !== "POST") return sendJson(res, 405, { ok: false, error: "Metodo nao permitido." });
  let texto = String((body && body.texto) || "").trim();
  const spk = String((body && body.speaker) || "").trim().toLowerCase();
  const _uVoz = findUserByToken(authToken(req, body));
  const _criadorVoz = !!(_uVoz && ehCriador(_uVoz));
  if (!_criadorVoz) texto = texto.replace(/\bBoquenilce\b/gi, "a narradora").replace(/\bMainha\b/gi, "a narradora").replace(/\bBebenilce\b/gi, "a narradora").replace(/\bOxente\b/gi, "Eita").replace(/\bÔ derrota\b/gi, "Eita");
  const speaker = _criadorVoz ? (spk === "mainha" || spk === "pintor" || spk === "narrador" ? spk : "boquenilce") : "narrador";
  if (!texto || texto.length > 200) return sendJson(res, 400, { ok: false, error: "Texto invalido (1 a 200 caracteres)." });
  const perfilPedido = String((body && body.perfil) || "").trim().toLowerCase();
  const perfilId = _criadorVoz ? perfilPedido : (MIGRACAO_VOZ_PUBLICA[perfilPedido] || perfilPedido);
  const perfil = (speaker==="narrador"||speaker==="pintor")&&VOZ_PERFIS[perfilId]&&(_criadorVoz||VOZ_PERFIS_PUBLICOS.includes(perfilId)||perfilId==="espeak-ptbr") ? perfilId : ""; // criador: todas; demais: 4 nomeadas (+ eSpeak so reserva interna); Boquenilce/Mainha sempre na voz propria
  const cfgPerfil = perfil && VOZ_PERFIS[perfil].edge ? VOZ_PERFIS[perfil].edge : null;

  // Cache e pedido igual ja em andamento NAO contam no limite: em live
  // cheia, cair no 429 jogava toda fala pra voz do aparelho (bugando).
  for (const provedor of ["elevenlabs", "local", "edge", "azure"]) {
    const cached = vozCacheGet(speaker + ":" + perfil + ":" + provedor + ":" + texto);
    if (cached && vozAudioValido(cached)) return vozEnviar(res, cached, provedor);
  }
  const flightKey = speaker + ":" + perfil + ":" + texto;
  if (vozInFlight.has(flightKey)) {
    const r = await vozInFlight.get(flightKey).catch(() => null);
    if (r) return vozEnviar(res, r.buf, r.provedor);
    return sendJson(res, 503, { ok: false, error: "A voz nao respondeu agora." });
  }
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?").split(",")[0].trim();
  const now = Date.now();
  const hits = (vozRate.get(ip) || []).filter((t) => now - t < 60000);
  const perfilLocal = !!(perfil && VOZ_PERFIS[perfil].local);
  if (!perfilLocal && hits.length >= VOZ_RATE_MAX) return sendJson(res, 429, { ok: false, error: "Muitas falas seguidas. Espera um pouquinho." });
  if (!perfilLocal) hits.push(now);
  vozRate.set(ip, hits);
  if (vozRate.size > 500) { for (const [k, v] of vozRate) if (!v.length || now - v[v.length - 1] > 60000) vozRate.delete(k); }

  const gerar = (async () => {
    if (perfil && VOZ_PERFIS[perfil].local) {
      try {
        if (!vozesLocal) throw new Error("modulo local ausente");
        const buf = await vozesLocal.vozLocal(perfil, texto);
        vozCacheSet(speaker + ":" + perfil + ":local:" + texto, buf);
        return { buf, provedor: "local:" + perfil };
      } catch (e) {
        console.error("[voz:" + speaker + "] motor local " + perfil + " falhou (" + (e && e.message) + "); caindo no Edge gratis");
      }
    }
    if (!perfil) {
      try {
        const buf = await vozElevenLabs(speaker, texto);
        vozCacheSet(speaker + ":" + perfil + ":elevenlabs:" + texto, buf);
        return { buf, provedor: "elevenlabs" };
      } catch (e) {
        console.error("[voz:" + speaker + "] ElevenLabs indisponivel (" + (e && e.message) + "); usando voz gratis Edge");
      }
    }
    try {
      const buf = await vozEdge(speaker, texto, cfgPerfil);
      if (!vozAudioValido(buf)) throw new Error("edge audio invalido " + buf.length + "B magic " + buf.slice(0, 4).toString("hex"));
      vozCacheSet(speaker + ":" + perfil + ":edge:" + texto, buf);
      return { buf, provedor: "edge" };
    } catch (e) {
      console.error("[voz:" + speaker + "] voz gratis Edge falhou: " + (e && e.message) + "; tentando Azure Speech");
    }
    try {
      if (!vozesLocal) throw new Error("modulo local ausente");
      const buf = await vozesLocal.vozLocal("espeak-ptbr", texto);
      vozCacheSet(speaker + ":" + perfil + ":local:" + texto, buf);
      return { buf, provedor: "local:espeak-ptbr" };
    } catch (e) {
      console.error("[voz:" + speaker + "] eSpeak reserva falhou: " + (e && e.message) + "; tentando Azure Speech");
    }
    try {
      const buf = await vozAzure(speaker, texto, cfgPerfil);
      vozCacheSet(speaker + ":" + perfil + ":azure:" + texto, buf);
      return { buf, provedor: "azure" };
    } catch (e) {
      console.error("[voz:" + speaker + "] Azure Speech indisponivel: " + (e && e.message));
      return null;
    }
  })();
  vozInFlight.set(flightKey, gerar);
  try {
    const r = await gerar;
    if (!r) return sendJson(res, 503, { ok: false, error: "A voz nao respondeu agora." });
    return vozEnviar(res, r.buf, r.provedor);
  } finally {
    if (vozInFlight.get(flightKey) === gerar) vozInFlight.delete(flightKey);
  }
}

// ---------- AVATAR 3D IA: cérebro conversacional da Boquenilce ----------
// POST /api/avatar-ia { nome, texto, contexto:[{nome,texto,resposta}], personalidade }
//   -> { ok, configured, resposta }
// GET  /api/avatar-ia -> { ok, configured }
// Provedor: qualquer API compatível com OpenAI (chat/completions).
// Configurar no Render (NUNCA no código/chat):
//   AVATAR_IA_API_KEY   (obrigatória p/ ligar)
//   AVATAR_IA_BASE_URL  (padrão https://api.openai.com/v1)
//   AVATAR_IA_MODEL     (padrão gpt-4o-mini)
// Sem chave: configured:false e a página usa as frases prontas dela —
// ela nunca fica muda. Moderação aqui também (defesa em profundidade):
// link/dado pessoal/palavrão não viram resposta de IA.
const avatarIaRate = new Map(); // ip -> [timestamps]
function avatarIaConfig() {
  return {
    apiKey: String(process.env.AVATAR_IA_API_KEY || "").trim(),
    baseUrl: String(process.env.AVATAR_IA_BASE_URL || "https://api.openai.com/v1").trim().replace(/\/+$/, ""),
    model: String(process.env.AVATAR_IA_MODEL || "gpt-4o-mini").trim(),
  };
}
const AVATAR_IA_BLOQUEIO = /(https?:|www\.|\.(com|net|br)\b)|[^\s@]+@[^\s@]+\.[^\s@]+|(\d[\s.\-]?){8,}|\b(porra|caralho|merda|puta|puto|foda|foder|buceta|piroca|vagabunda|safada|desgraca|bosta|cacete|arrombado|xereca|punheta)\b/i;
async function handleAvatarIa(req, res, method, body) {
  const cfg = avatarIaConfig();
  if (method === "GET") return sendJson(res, 200, { ok: true, configured: !!cfg.apiKey, model: cfg.apiKey ? cfg.model : null });
  if (method !== "POST") return sendJson(res, 405, { ok: false, error: "Metodo nao permitido." });
  if (!cfg.apiKey) return sendJson(res, 200, { ok: false, configured: false });
  const nome = String((body && body.nome) || "meu bem").replace(/[^\p{L} ]/gu, "").trim().slice(0, 30) || "meu bem";
  const texto = String((body && body.texto) || "").trim().slice(0, 300);
  if (!texto) return sendJson(res, 400, { ok: false, error: "Texto vazio." });
  if (AVATAR_IA_BLOQUEIO.test(texto)) return sendJson(res, 200, { ok: false, configured: true, moderado: true });
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?").split(",")[0].trim();
  const now = Date.now();
  const hits = (avatarIaRate.get(ip) || []).filter((t) => now - t < 60000);
  if (hits.length >= 20) return sendJson(res, 429, { ok: false, error: "Muitas perguntas seguidas." });
  hits.push(now); avatarIaRate.set(ip, hits);
  const personalidade = String((body && body.personalidade) || "").trim().slice(0, 160);
  const contexto = Array.isArray(body && body.contexto) ? body.contexto.slice(-8) : [];
  const messages = [{
    role: "system",
    content: [
      "Você é a Boquenilce, personagem fictícia de 28 anos do interior do Ceará, apresentadora de uma live interativa no TikTok.",
      "Personalidade: engraçada, dramática, espontânea, expressiva e carinhosa; sotaque cearense natural, sem caricatura. Bordões ocasionais: 'Oxente!', 'Minha gente!', 'Ô derrota!'.",
      personalidade ? "Ajuste de personalidade pedido pelo dono da live: " + personalidade : "",
      "Responda em português brasileiro, em 1 ou 2 frases curtas (máximo 180 caracteres), chamando a pessoa pelo nome quando souber.",
      "Mantenha o contexto da conversa. Se não souber algo, admita com humor — nunca invente fatos, preços, datas ou promessas.",
      "Nunca peça presentes, dinheiro, Pix ou dados pessoais. Nunca fale de preço. Não repita a pergunta. Sem palavrão, sem ofensa, sem conteúdo perigoso ou discriminatório; se provocarem, responda com leveza e mude de assunto.",
      "Você está passeando com sua mãe, a Mainha, por uma cidade 3D durante a live.",
    ].filter(Boolean).join(" "),
  }];
  for (const c of contexto) {
    if (c && c.texto) messages.push({ role: "user", content: String(c.nome || "alguém") + ": " + String(c.texto).slice(0, 200) });
    if (c && c.resposta) messages.push({ role: "assistant", content: String(c.resposta).slice(0, 200) });
  }
  messages.push({ role: "user", content: nome + ": " + texto });
  try {
    const r = await fetch(cfg.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.apiKey },
      body: JSON.stringify({ model: cfg.model, messages, max_tokens: 90, temperature: 0.85 }),
      signal: AbortSignal.timeout(9000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error("[avatar-ia] provedor HTTP " + r.status); return sendJson(res, 200, { ok: false, configured: true }); }
    let resposta = String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "").trim();
    resposta = resposta.replace(/\s+/g, " ").slice(0, 180); // cabe no limite da voz (200)
    if (!resposta || AVATAR_IA_BLOQUEIO.test(resposta)) return sendJson(res, 200, { ok: false, configured: true, moderado: true });
    return sendJson(res, 200, { ok: true, configured: true, resposta });
  } catch (e) {
    console.error("[avatar-ia] falha:", e && e.message);
    return sendJson(res, 200, { ok: false, configured: true });
  }
}

// Proxy opcional para o tráfego do TikTok (Render -> TikTok):
// se TIKTOK_PROXY estiver definida no Render (ex.: http://usuario:senha@host:8080),
// TODA a ligação com o TikTok (HTML, assinatura Euler e o websocket do chat)
// passa por esse proxy, com outro IP de saída. Sem a variável, liga direto.
// O pacote https-proxy-agent já vem instalado como dependência transitória;
// se ele sumir, o servidor avisa no log e segue ligando direto.
const PROXY_URL = String(process.env.TIKTOK_PROXY || "").trim();
let proxyAgents = null;
if (PROXY_URL) {
  try {
    const { HttpsProxyAgent } = require("https-proxy-agent");
    proxyAgents = {
      webClientOptions: { agent: { http: new HttpsProxyAgent(PROXY_URL), https: new HttpsProxyAgent(PROXY_URL) } },
      wsClientOptions: { agent: new HttpsProxyAgent(PROXY_URL) },
    };
    console.log("Proxy do TikTok ativado (TIKTOK_PROXY configurada)");
  } catch (e) {
    console.error("AVISO: TIKTOK_PROXY definida, mas https-proxy-agent não está instalado — ligando direto:", e && e.message);
  }
}

// Versão real da biblioteca do TikTok instalada (a que o diagnóstico mostra).
// O package.json fixa "2.5.0" (a mais recente em dez/2026); versões antigas
// da biblioteca falham nas conexões que o TikTok mudou em setembro/2026,
// por isso o deploy no Render precisa ser "Clear build cache & deploy".
let CONNECTOR_VERSION = "?";
try { CONNECTOR_VERSION = require("tiktok-live-connector/package.json").version; } catch (_) {}
let DECLARED_CONNECTOR = "?";
try { DECLARED_CONNECTOR = require("./package.json").dependencies["tiktok-live-connector"] || "?"; } catch (_) {}

const rooms = new Map();

// ---------- atualizacao sem derrubar quem esta em live ----------
// Quem ja esta jogando continua na tela que abriu (nada recarrega sozinho);
// quem abrir depois pega a versao nova (paginas sem cache + aviso injetado
// pelo servidor em todo HTML). O aviso de atualizacao e ligado pelo Cleiton
// na area admin (?admin) antes de subir a atualizacao.
const APP_VERSION = String(process.env.APP_VERSION || process.env.RENDER_GIT_COMMIT || "2026-12-24-sem-derrubar").slice(0, 80);
const APK_FILE = "live-interativa-ttk.apk";
const APK_VERSION = "2026.12.24";
function mensagemAtualizacao(msg) {
  return String(msg || "Atualização rapidinha. Continue na live, não precisa sair.")
    .replace(/manuten[cç][aã]o/gi, "atualização")
    .slice(0, 220);
}
let manutencao = {
  active: !!String(process.env.MAINTENANCE_MESSAGE || "").trim(),
  message: mensagemAtualizacao(process.env.MAINTENANCE_MESSAGE),
  until: 0,
};
function atualizacaoInfo() {
  const active = manutencao.active && (!manutencao.until || manutencao.until > Date.now());
  return { ok: true, version: versaoAtual(), baseVersion: APP_VERSION, apkVersion: APK_VERSION, apkUrl: "/baixar-apk",
    maintenance: { active, message: active ? manutencao.message : "", until: active ? manutencao.until : 0 },
    subida: subidaResumo(), serverTime: Date.now() };
}
function avisarAtualizacao() {
  try {
    const data = JSON.stringify({ type: "atualizacao", ...atualizacaoInfo() });
    for (const ws of wss.clients) if (ws.readyState === 1) ws.send(data);
  } catch (_) {}
}
// Aviso injetado em toda pagina HTML servida (menu e todos os jogos, sem
// precisar editar cada jogo): consulta a versao de tempos em tempos e so
// MOSTRA o aviso — nunca recarrega a tela de quem esta em live.
function avisoAtualizacaoHtml() {
  return `<script>(function(){try{
var minha=${JSON.stringify(versaoAtual())},fechado="";
var box=document.createElement("div");box.id="avisoAtualizacao";box.setAttribute("role","status");
box.style.cssText="position:fixed;left:50%;top:calc(8px + env(safe-area-inset-top,0px));transform:translateX(-50%);z-index:2147483000;max-width:min(94vw,560px);background:rgba(12,14,20,.96);color:#fff;border:1px solid rgba(255,214,0,.65);border-radius:14px;padding:10px 12px;font:700 14px/1.35 system-ui,-apple-system,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.5);display:none;align-items:center;gap:10px;text-align:left";
box.innerHTML='<span style="flex:1"></span><button type="button" style="flex:none;border:0;border-radius:10px;padding:8px 11px;font:inherit;font-weight:800;background:#ffd600;color:#111;cursor:pointer"></button><button type="button" aria-label="Fechar aviso" style="flex:none;border:0;background:transparent;color:#fff;font-size:18px;cursor:pointer;padding:2px 4px">×</button>';
function monta(){if(document.body&&!box.parentNode)document.body.appendChild(box);}
if(document.body)monta();else document.addEventListener("DOMContentLoaded",monta);
var txt=box.children[0],btn=box.children[1],x=box.children[2];
x.onclick=function(){fechado=txt.textContent;box.style.display="none";};
function mostra(msg,rotulo,acao){if(fechado===msg)return;monta();txt.textContent=msg;
 btn.textContent=rotulo||"";btn.style.display=rotulo?"":"none";btn.onclick=acao||null;
 box.style.display="flex";}
function aplica(d){if(!d)return;
 if(d.maintenance&&d.maintenance.active){var min=d.maintenance.until?Math.max(1,Math.ceil((d.maintenance.until-Date.now())/60000)):0;
  mostra("✨ "+(d.maintenance.message||"Atualização rapidinha. Continue na live, não precisa sair.")+(min?" (uns "+min+" min)":""),"",null);return;}
 if(d.version&&d.version!==minha){mostra("✨ Atualização pronta! Continue jogando: ela entra sozinha quando você abrir de novo.","Atualizar agora",function(){location.reload();});return;}
 box.style.display="none";}
window.__avisoAtualizacao=aplica;
var q=new URLSearchParams(location.search);
if(q.get("aviso")==="atualizacao"||q.get("aviso")==="manutencao"){aplica({version:minha,maintenance:{active:true,until:Date.now()+5*60000,message:"Atualização rapidinha. Continue na live, não precisa sair."}});return;}
if(q.get("aviso")==="nova"){aplica({version:"nova"});return;}
function consulta(){fetch("/api/atualizacao",{cache:"no-store"}).then(function(r){return r.json();}).then(aplica).catch(function(){});}
consulta();setInterval(consulta,30000);
document.addEventListener("visibilitychange",function(){if(!document.hidden)consulta();});
}catch(_){}})();</script>`;
}
// ---------- subir por outro site (site de subida + previa + troca) ----------
// Pedido do Cleiton (2026-12-24): "Vamos implementar tambem a parte de subir
// por outro site" "Da forma que falamos" = trocar por tras sem derrubar
// quem esta em live; quem abrir depois pega o novo.
// Como funciona: o Cleiton abre o endereco separado /subida (so a conta de
// criador), envia os arquivos HTML novos, confere na previa /novo (ninguem
// em live ve a previa) e toca em "Trocar agora". A troca e instantanea e
// NAO reinicia o servidor: as salas/ligacoes com o TikTok nem percebem,
// quem ja esta jogando continua na tela que abriu (so recebe o aviso
// "Atualizacao pronta", sem recarregar) e quem abrir depois ja pega os
// arquivos novos. Da pra voltar pra versao anterior com um toque.
// Ressalva honesta: a troca vive neste servidor (arquivo subida-estado.json);
// se o Render reiniciar antes de os arquivos entrarem no repo, volta a
// versao do repo. Por isso, depois de trocar e aprovar, os mesmos arquivos
// entram no repo na proxima subida calma pra ficar permanente. Mudanca no
// proprio server.js continua precisando de deploy (com o aviso de sempre).
const SUBIDA_ARQUIVOS = { "index.html": "/", "jogo.html": "/jogo", "desenho.html": "/desenho",
  "arena.html": "/arena", "caca.html": "/caca", "forca.html": "/forca",
  "stop.html": "/stop", "escada.html": "/escada" };
const SUBIDA_ESTADO = path.join(__dirname, "subida-estado.json");
let subidaPrevia = null;   // { version, files:{arquivo:html}, at } aguardando troca
let subidaAtiva = null;    // { version, files, at } ja valendo pra quem abrir
let subidaAnterior = null; // pra voltar com um toque
function subidaValida(x) {
  if (!x || typeof x !== "object" || !x.files || typeof x.files !== "object") return null;
  const files = {};
  for (const [nome, html] of Object.entries(x.files)) {
    if (SUBIDA_ARQUIVOS[nome] && typeof html === "string" && html.length > 50 && html.length < 3000000) files[nome] = html;
  }
  if (!Object.keys(files).length) return null;
  return { version: String(x.version || "subida").slice(0, 80), files, at: Number(x.at) || Date.now() };
}
try {
  const salvo = JSON.parse(fs.readFileSync(SUBIDA_ESTADO, "utf8"));
  subidaPrevia = subidaValida(salvo.previa);
  subidaAtiva = subidaValida(salvo.ativa);
  subidaAnterior = subidaValida(salvo.anterior);
} catch (_) {}
function subidaSalvar() {
  try { fs.writeFileSync(SUBIDA_ESTADO, JSON.stringify({ previa: subidaPrevia, ativa: subidaAtiva, anterior: subidaAnterior })); } catch (_) {}
}
function versaoAtual() { return subidaAtiva ? subidaAtiva.version : APP_VERSION; }
function subidaResumo() {
  return { ativa: subidaAtiva ? subidaAtiva.version : null,
    previa: subidaPrevia ? { version: subidaPrevia.version, arquivos: Object.keys(subidaPrevia.files), at: subidaPrevia.at } : null,
    anterior: subidaAnterior ? subidaAnterior.version : null, urlSubida: "/subida", urlPrevia: "/novo" };
}
function podeSubir(req, body) {
  const u = findUserByToken(authToken(req, body || {}));
  return !!((u && ehCriador(u)) || (ADMIN_KEY && adminOk(req, body || {})));
}

// ---------- controle remoto da narradora (Cleiton 2026-12-25) ----------
// Pagina separada /controle, so conta de criador: ele digita (ou toca numa
// frase pronta) em outro aparelho/aba, o servidor repassa pra sala do jogo
// aberto e a narradora fala na live, prioridade alta sem cortar a fala
// atual. Nada muda na tela do jogo. Sem microfone.
let controleUltimoEnvio = 0;
let controlePresenteSeq = 0;
const controlePresentes = []; // {id,room,user,nick,pic,giftName,count,coins,at,agradecido}
function controleRegistrarPresente(room, w, giftName, count, coins) {
  controlePresentes.unshift({ id: ++controlePresenteSeq, room: room.name, user: w.id, nick: w.nick || w.id, pic: w.pic || "", giftName: giftName || "", count, coins: Number.isFinite(coins) ? coins : null, at: Date.now(), agradecido: false });
  if (controlePresentes.length > 80) controlePresentes.length = 80;
}
function controleSalas() {
  return [...rooms.values()].map((r) => ({ room: r.name, status: r.status, telas: r.clients.size }));
}
function paginaControleHtml() {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><title>Controle da narradora — Live Interativa TTK</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;color:#fff;font:16px/1.45 system-ui,-apple-system,sans-serif;padding:18px 14px 40px;background:radial-gradient(900px 500px at 50% -10%,#3b1470 0%,#141b3d 45%,#05060f 100%)}
.wrap{max-width:560px;margin:0 auto}h1{font-size:26px;margin:6px 0 4px;text-shadow:0 0 18px rgba(190,90,255,.8)}.sub{color:#cfd2ff;margin:0 0 18px}
.card{background:linear-gradient(165deg,rgba(38,28,86,.92),rgba(13,17,40,.95));border:1px solid rgba(170,110,255,.55);border-radius:18px;padding:16px;margin:12px 0;box-shadow:0 0 24px rgba(130,60,255,.35),0 12px 30px rgba(0,0,0,.45)}
label{display:block;font-weight:800;font-size:13px;letter-spacing:.06em;color:#d9c8ff;margin:10px 0 6px}
input[type=text],textarea{width:100%;padding:13px;border-radius:12px;border:1px solid rgba(170,110,255,.5);background:rgba(8,10,26,.85);color:#fff;font:inherit;outline:none}
textarea{min-height:86px;resize:vertical}input:focus,textarea:focus{border-color:#ff5ad2;box-shadow:0 0 0 3px rgba(255,90,210,.25)}
button{border:0;border-radius:14px;padding:15px;font:800 17px system-ui,sans-serif;cursor:pointer}
#falar{display:block;width:100%;margin:12px 0 4px;color:#fff;background:linear-gradient(90deg,#ff7a18,#ff2e88,#8b3dff);box-shadow:0 0 22px rgba(255,46,136,.55)}
.frases{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.frase{border:1px solid rgba(255,255,255,.3);background:rgba(255,255,255,.08);color:#fff;border-radius:999px;padding:10px 14px;font-size:14px;font-weight:700}
.frase:active{background:rgba(255,90,210,.4)}
#status{white-space:pre-wrap;background:rgba(8,10,26,.85);border:1px solid rgba(170,110,255,.4);border-radius:12px;padding:12px;min-height:52px}
.ok{color:#5ee38d}.erro{color:#ff8fa3}small{color:#b9bce0}
.presente{display:flex;align-items:center;gap:12px;width:100%;text-align:left;margin:8px 0;color:#fff;background:linear-gradient(90deg,rgba(255,122,24,.25),rgba(255,46,136,.25),rgba(139,61,255,.25));border:1px solid rgba(255,255,255,.35)}
.presente img{width:46px;height:46px;border-radius:50%;object-fit:cover;background:#222;flex:0 0 auto}
.presente .pn{font-size:18px;font-weight:900}.presente .pg{font-size:14px;color:#ffd6ea;font-weight:700}
.presente.agradecido{opacity:.45}.presente:active{transform:scale(.98)}</style></head>
<body><div class="wrap">
<h1>🎙️ Controle da narradora</h1>
<p class="sub">Responda o pessoal sem microfone e sem atrapalhar o jogo: digite aqui, em outro aparelho ou aba, e a narradora fala na live.</p>
<div class="card">
<label for="sala">SALA DA LIVE (SEU @ DO TIKTOK)</label>
<input type="text" id="sala" value="boquenilceoficial.com" autocomplete="off" autocapitalize="none">
<label for="texto">O QUE A NARRADORA VAI FALAR</label>
<textarea id="texto" maxlength="200" placeholder="Digita aqui que a narradora fala na live..."></textarea>
<button id="falar" type="button">🗣️ Falar na live</button>
<label>FRASES PRONTAS (TOCOU, FALOU)</label>
<div class="frases" id="frases"></div>
</div>
<div class="card">
<label>🎁 QUEM MANDOU PRESENTE (APERTE NO NOME PRA AGRADECER)</label>
<div id="presentes"><small>Nenhum presente ainda. Quando alguém mandar, o nome aparece aqui sozinho.</small></div>
</div>
<div class="card"><div id="status">Conferindo o jogo aberto…</div>
<p><small>Só a conta de criador consegue usar. Se aparecer erro de permissão, entre com sua conta no site principal neste aparelho e volte aqui. A fala entra com prioridade, logo que a fala atual da narradora terminar — ela não corta ninguém no meio.</small></p></div>
</div><script>
var FRASES=["Oi, minha gente!","Obrigado pelo carinho!","Bora brincar, minha gente!",
 "Já volto, minha gente!","Quem chegou agora, seja bem-vindo!",
 "Comenta a palavra no chat, minha gente!","Tap tap na tela, minha gente!"];
var token="";try{token=localStorage.getItem("quiz_account_token")||"";}catch(_){}
var $=function(id){return document.getElementById(id);};
try{var salaSalva=localStorage.getItem("controle_sala");if(salaSalva)$("sala").value=salaSalva;}catch(_){}
var mostraAte=0;
function mostra(msg,classe){var s=$("status");s.textContent=msg;s.className=classe||"";mostraAte=Date.now()+6000;}
function api(rota,body){body=body||{};body.token=token;
 return fetch(rota,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})
  .then(function(r){return r.json().then(function(j){if(!r.ok||j.ok===false)throw new Error(j.error||("Erro "+r.status));return j;});});}
function sala(){return $("sala").value.trim().replace(/^@/,"").toLowerCase();}
function esc(s){return String(s||"").replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
function renderPresentes(lista){
 var box=$("presentes");
 if(!lista||!lista.length){box.innerHTML="<small>Nenhum presente ainda. Quando alguém mandar, o nome aparece aqui sozinho.</small>";return;}
 box.innerHTML="";
 lista.forEach(function(p){
  var b=document.createElement("button");b.type="button";b.className="presente"+(p.agradecido?" agradecido":"");
  var gift=p.giftName?((p.count>1?p.count+"x ":"")+p.giftName):(p.count>1?p.count+" presentes":"presente");
  b.innerHTML=(p.pic?'<img src="'+esc(p.pic)+'" alt="">':"🎁")+'<span><span class="pn">'+esc(p.nick)+'</span><br><span class="pg">🎁 '+esc(gift)+(p.agradecido?" · agradecido ✅":" · aperte pra agradecer")+"</span></span>";
  b.onclick=function(){agradecer(p);};
  box.appendChild(b);
 });
}
function agradecer(p){
 api("/api/controle/agradecer",{room:sala(),id:p.id}).then(function(st){
  mostra("🗣️ A narradora vai agradecer: "+st.texto,"ok");carrega();
 }).catch(function(e){mostra("⚠️ "+e.message,"erro");});
}
function carrega(){
 api("/api/controle/status",{room:sala()}).then(function(st){
  renderPresentes(st.presentes||[]);
  if(Date.now()<mostraAte)return;
  var abertas=(st.salas||[]).filter(function(r){return r.telas>0;});
  if(!abertas.length){mostra("Nenhum jogo aberto agora. Abra o Caça-Palavras na live e volte aqui.","erro");return;}
  var minha=abertas.filter(function(r){return r.room===sala();})[0];
  mostra(minha?("✅ Jogo aberto na sala @"+minha.room+" ("+minha.telas+" tela). Pode falar!")
    :("Jogo aberto em: "+abertas.map(function(r){return "@"+r.room;}).join(", ")+". Confira a sala acima."),minha?"ok":"erro");
 }).catch(function(e){mostra("⚠️ "+e.message,"erro");});
}
function falar(texto){
 texto=String(texto||"").trim().slice(0,200);
 if(!texto){mostra("Digite alguma coisa primeiro.","erro");return;}
 try{localStorage.setItem("controle_sala",sala());}catch(_){}
 mostra("Mandando pra narradora…");
 api("/api/controle/falar",{room:sala(),texto:texto}).then(function(st){
  mostra("🗣️ A narradora vai falar: "+texto,"ok");$("texto").value="";
 }).catch(function(e){mostra("⚠️ "+e.message,"erro");});
}
FRASES.forEach(function(f){var b=document.createElement("button");b.type="button";b.className="frase";b.textContent=f;
 b.onclick=function(){falar(f);};$("frases").appendChild(b);});
$("falar").onclick=function(){falar($("texto").value);};
$("texto").addEventListener("keydown",function(e){if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();falar($("texto").value);}});
$("sala").addEventListener("change",carrega);
carrega();setInterval(carrega,3000);
</script><!-- FUNDO_VIVO_V2: fundo vivo VISIVEL em todos os modos/jogos/home/Escada, movendo infinitamente sem repetir (Cleiton 2026-12-31: "Quero em todos", site inteiro). Camada translucida acima do fundo/paineis e abaixo de HUD/modais/botoes, sem capturar clique. -->
<script>
(function(){
 if(window.__fundoVivo)return; window.__fundoVivo=2;
 var escada=/escada/.test(location.pathname)||!!document.getElementById('gl');
 var cv=document.createElement('canvas'); cv.id='fundoVivo'; cv.setAttribute('aria-hidden','true');
 /* z2: acima de .stage/.game (z0/z1) e do #gl da Escada, abaixo de HUD (z5+),
    confete (z3), modais e botoes. Assim aparece em QUALQUER modo/tema/grade,
    clean ou nao, sem esconder atras de painel opaco. */
 cv.style.cssText='position:fixed;inset:0;width:100%;height:100%;z-index:2;pointer-events:none';
 function mount(){if(!cv.isConnected&&document.body)document.body.appendChild(cv);}
 mount(); setInterval(mount,2000);
 var ctx=cv.getContext('2d'); if(!ctx)return;
 var W=0,H=0,DPR=1;
 function resize(){DPR=Math.min(1.5,window.devicePixelRatio||1);W=innerWidth;H=innerHeight;cv.width=Math.round(W*DPR);cv.height=Math.round(H*DPR);ctx.setTransform(DPR,0,0,DPR,0,0);}
 addEventListener('resize',resize); addEventListener('orientationchange',resize); resize();
 var seed=(Date.now()%2147483647)||12345;
 function rnd(){seed=(seed*48271)%2147483647;return seed/2147483647;}
 /* Escada: dourado/branco/ciano celestial sobre o ceu azul. Resto: neon do site. */
 var PAL=escada?[[255,210,62],[255,255,255],[34,211,238],[255,157,46],[255,107,157],[168,85,247]]
               :[[255,45,149],[168,85,247],[34,211,238],[255,210,62],[34,197,94],[255,107,157]];
 var parts=[],i;
 for(i=0;i<90;i++)parts.push({x:rnd(),y:rnd(),r:1.2+rnd()*2.6,sp:.035+rnd()*.075,drift:(rnd()-.5)*.05,ph:rnd()*6.28,tw:.8+rnd()*2.2,c:(rnd()*PAL.length)|0,layer:rnd()});
 var orbs=[]; for(i=0;i<8;i++)orbs.push({x:rnd(),y:rnd(),r:.16+rnd()*.24,sp:.02+rnd()*.03,ph:rnd()*6.28,c:(rnd()*PAL.length)|0});
 var shapes=[]; for(i=0;i<16;i++)shapes.push({x:rnd(),y:rnd(),s:10+rnd()*20,rot:rnd()*6.28,vr:(rnd()-.5)*.9,sp:.025+rnd()*.05,ph:rnd()*6.28,c:(rnd()*PAL.length)|0,k:(rnd()*3)|0});
 var shoot=null,nextShoot=performance.now()+1500+rnd()*4000;
 var t0=performance.now(),last=0,frames=0;
 function col(c,a){return 'rgba('+c[0]+','+c[1]+','+c[2]+','+a+')';}
 function frame(now){
  requestAnimationFrame(frame);
  if(document.hidden||now-last<33)return; /* ~30fps, leve no celular */
  var dt=Math.min(.05,(now-last)/1000||.033); last=now; frames++;
  var t=(now-t0)/1000;
  ctx.clearRect(0,0,W,H);
  /* nebulosas grandes vagando rapido o bastante pra ver em 2 segundos */
  for(var j=0;j<orbs.length;j++){var o=orbs[j];
   var ox=(o.x+Math.sin(t*o.sp*6.28+o.ph)*.20)*W, oy=(o.y+Math.cos(t*o.sp*5.1+o.ph*1.7)*.17)*H,
       orad=o.r*Math.max(W,H)*(1+.16*Math.sin(t*.5+o.ph));
   var g=ctx.createRadialGradient(ox,oy,0,ox,oy,orad);
   g.addColorStop(0,col(PAL[(o.c+((t/35)|0))%PAL.length],escada?.22:.24)); g.addColorStop(1,'rgba(0,0,0,0)');
   ctx.fillStyle=g; ctx.beginPath(); ctx.arc(ox,oy,orad,0,6.29); ctx.fill();}
  /* ondas de luz subindo, fase sempre mudando */
  ctx.lineWidth=2;
  for(var wv=0;wv<3;wv++){ctx.beginPath();
   for(var x=0;x<=W;x+=16){var y=H*(.16+.32*wv)+Math.sin(x*.009+t*(.9+.3*wv)+wv*2.1)*30+Math.sin(x*.023-t*.6)*12;
    x===0?ctx.moveTo(x,y):ctx.lineTo(x,y);}
   ctx.strokeStyle=col(PAL[(wv+((t/25)|0))%PAL.length],.20); ctx.stroke();}
  /* formas flutuando e girando, sobem e renascem em outro lugar */
  for(j=0;j<shapes.length;j++){var s=shapes[j]; s.y-=s.sp*dt; s.rot+=s.vr*dt;
   if(s.y<-.06){s.y=1.06;s.x=rnd();s.c=(rnd()*PAL.length)|0;s.k=(rnd()*3)|0;s.s=10+rnd()*20;}
   var sx=(s.x+Math.sin(t*.8+s.ph)*.03)*W, sy=s.y*H;
   ctx.save(); ctx.translate(sx,sy); ctx.rotate(s.rot);
   ctx.strokeStyle=col(PAL[s.c],.38); ctx.lineWidth=2; ctx.beginPath();
   if(s.k===0)ctx.arc(0,0,s.s*.55,0,6.29);
   else if(s.k===1){ctx.moveTo(0,-s.s*.6);ctx.lineTo(s.s*.55,s.s*.45);ctx.lineTo(-s.s*.55,s.s*.45);ctx.closePath();}
   else ctx.rect(-s.s*.45,-s.s*.45,s.s*.9,s.s*.9);
   ctx.stroke(); ctx.restore();}
  /* particulas grandes com halo, 3 camadas, subindo sem parar */
  for(j=0;j<parts.length;j++){var p=parts[j];
   p.y-=p.sp*dt*(0.6+p.layer); p.x+=p.drift*dt+Math.sin(t*1.1+p.ph)*.0004;
   if(p.y<-.03){p.y=1.03;p.x=rnd();p.c=(rnd()*PAL.length)|0;}
   if(p.x<-.03)p.x=1.03; if(p.x>1.03)p.x=-.03;
   var a=.45+.40*Math.abs(Math.sin(t*p.tw+p.ph)), px=p.x*W, py=p.y*H, pr=p.r*(0.7+p.layer);
   ctx.fillStyle=col(PAL[p.c],a*.20); ctx.beginPath(); ctx.arc(px,py,pr*2.6,0,6.29); ctx.fill();
   ctx.fillStyle=col(PAL[p.c],a); ctx.beginPath(); ctx.arc(px,py,pr,0,6.29); ctx.fill();}
  /* estrela cadente em hora imprevisivel */
  if(!shoot&&now>nextShoot)shoot={x:rnd()*.7+.15,y:rnd()*.3,vx:(.35+rnd()*.35)*(rnd()<.5?-1:1),vy:.3+rnd()*.25,life:0};
  if(shoot){shoot.life+=dt; shoot.x+=shoot.vx*dt; shoot.y+=shoot.vy*dt;
   var hx=shoot.x*W,hy=shoot.y*H,tx=hx-shoot.vx*W*.18,ty=hy-shoot.vy*H*.18;
   var lg=ctx.createLinearGradient(hx,hy,tx,ty); lg.addColorStop(0,'rgba(255,255,255,.95)'); lg.addColorStop(1,'rgba(255,255,255,0)');
   ctx.strokeStyle=lg; ctx.lineWidth=3; ctx.beginPath(); ctx.moveTo(hx,hy); ctx.lineTo(tx,ty); ctx.stroke();
   if(shoot.life>1.1||shoot.y>1){shoot=null;nextShoot=now+3000+rnd()*7000;}}
 }
 requestAnimationFrame(frame);
 window.__fundoVivoTest={canvas:function(){return cv;},frames:function(){return frames;},escada:escada};
})();
</script>
</body></html>`;
}
function previaBannerHtml() {
  return `<div id="previaBanner" style="position:fixed;left:50%;bottom:calc(10px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:2147483001;max-width:94vw;background:#7a1020;color:#fff;border:1px solid #ff5a6e;border-radius:12px;padding:8px 14px;font:800 13px/1.3 system-ui,sans-serif;text-align:center;box-shadow:0 8px 24px rgba(0,0,0,.5)">👀 PRÉVIA do site novo — ninguém em live está vendo isto</div>`
    + `<script>(function(){try{var rotas=${JSON.stringify(Object.values(SUBIDA_ARQUIVOS))};`
    + `document.addEventListener("click",function(e){var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;if(!a)return;`
    + `try{var u=new URL(a.href,location.href);if(u.origin===location.origin&&rotas.indexOf(u.pathname)>=0){e.preventDefault();location.href="/novo"+(u.pathname==="/"?"":u.pathname)+u.search;}}catch(_){}},true);}catch(_){}})();</script>`;
}
function paginaSubidaHtml() {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><title>Subir atualização — Live Interativa TTK</title>
<style>*{box-sizing:border-box}body{margin:0;background:#0b0b10;color:#fff;font:16px/1.45 system-ui,-apple-system,sans-serif;padding:18px 14px 40px}
.wrap{max-width:560px;margin:0 auto}h1{font-size:26px;margin:6px 0 4px}.sub{color:#c9c9d4;margin:0 0 18px}
.card{background:#15151e;border:1px solid #2b2b3a;border-radius:18px;padding:16px;margin:12px 0;box-shadow:0 12px 30px rgba(0,0,0,.35)}
.passo{display:inline-block;background:#c81e2b;color:#fff;font-weight:900;border-radius:999px;padding:2px 11px;font-size:13px;margin-bottom:8px}
h2{font-size:19px;margin:0 0 6px}p{margin:6px 0;color:#d8d8e2}small{color:#a8a8b8}
input[type=file],input[type=text]{width:100%;margin:10px 0;padding:12px;border-radius:12px;border:1px solid #3a3a4d;background:#0f0f16;color:#fff;font:inherit}
button,.btn{display:block;width:100%;text-align:center;border:0;border-radius:14px;padding:15px;font:800 17px system-ui,sans-serif;cursor:pointer;text-decoration:none;margin:10px 0}
.vermelho{background:#c81e2b;color:#fff}.verde{background:#128a43;color:#fff}.escuro{background:#262633;color:#fff}.dourado{background:#ffd600;color:#111}
button:disabled{opacity:.45;cursor:default}#status{white-space:pre-wrap;background:#0f0f16;border:1px solid #2b2b3a;border-radius:12px;padding:12px;min-height:52px}
.ok{color:#5ee38d}.erro{color:#ff7b8a}.arquivos{color:#ffd600;font-weight:700;word-break:break-word}</style></head>
<body><div class="wrap">
<h1>⬆️ Subir atualização</h1>
<p class="sub">Pelo site de subida, sem derrubar quem está em live. Quem já está jogando continua; quem abrir depois pega o novo.</p>
<div class="card"><span class="passo">PASSO 1</span><h2>Enviar os arquivos novos</h2>
<p>Escolha os arquivos <b>.html</b> novos (site e/ou jogos). Eles vão só para a prévia — ninguém em live vê ainda.</p>
<label class="btn escuro" for="arquivos">📁 Escolher arquivos .html</label><input type="file" id="arquivos" accept=".html,text/html" multiple style="display:none"><p id="escolhidos"><small>Nenhum arquivo escolhido ainda.</small></p>
<input type="text" id="versao" placeholder="Nome da versão (opcional, ex.: caca-tema-novo)" maxlength="60">
<button class="vermelho" id="enviar" type="button">Enviar para o site novo</button>
<small>Arquivos aceitos: index.html, jogo.html, desenho.html, arena.html, caca.html, forca.html, stop.html, escada.html.</small></div>
<div class="card"><span class="passo">PASSO 2</span><h2>Conferir na prévia</h2>
<p>Abra o site novo do jeitinho que ele vai ficar, sem mexer no que está no ar.</p>
<a class="btn escuro" href="/novo" target="_blank" rel="noopener">👀 Abrir a prévia (/novo)</a>
<p id="previaInfo"><small>Nenhuma prévia enviada ainda.</small></p></div>
<div class="card"><span class="passo">PASSO 3</span><h2>Trocar por trás</h2>
<p>A troca é na hora e <b>não reinicia nada</b>: quem está em live continua jogando e só recebe o aviso de atualização pronta; quem abrir depois já entra no novo.</p>
<button class="verde" id="trocar" type="button" disabled>✅ Trocar agora</button>
<button class="dourado" id="voltar" type="button" disabled>↩️ Voltar para a versão anterior</button>
<button class="escuro" id="descartar" type="button" disabled>Descartar a prévia</button></div>
<div class="card"><h2>Como está agora</h2><div id="status">Carregando…</div>
<p><small>Só a conta de criador consegue subir. Se aparecer erro de permissão, entre com sua conta no site principal neste aparelho e volte aqui. Depois de trocar e aprovar, os mesmos arquivos entram no repositório na próxima subida calma para ficar permanente se o servidor reiniciar.</small></p></div>
</div><script>
var token="";try{token=localStorage.getItem("quiz_account_token")||"";}catch(_){}
var $=function(id){return document.getElementById(id);};
function mostra(msg,classe){var s=$("status");s.textContent=msg;s.className=classe||"";}
function api(rota,body){body=body||{};body.token=token;
 return fetch(rota,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})
  .then(function(r){return r.json().then(function(j){if(!r.ok||j.ok===false)throw new Error(j.error||("Erro "+r.status));return j;});});}
function pinta(st){
 var linhas=["Versão valendo pra quem abrir: "+st.version];
 if(st.subida&&st.subida.ativa)linhas.push("Troca ativa pelo site de subida: "+st.subida.ativa);
 if(st.subida&&st.subida.previa){linhas.push("Prévia aguardando troca: "+st.subida.previa.version+" ("+st.subida.previa.arquivos.join(", ")+")");
  $("previaInfo").innerHTML="Prévia pronta: <span class='arquivos'>"+st.subida.previa.arquivos.join(", ")+"</span>";}
 else{$("previaInfo").innerHTML="<small>Nenhuma prévia enviada ainda.</small>";}
 if(st.subida&&st.subida.anterior)linhas.push("Versão anterior guardada: "+st.subida.anterior);
 mostra(linhas.join("\\n"),"ok");
 $("trocar").disabled=!(st.subida&&st.subida.previa);
 $("descartar").disabled=!(st.subida&&st.subida.previa);
 $("voltar").disabled=!(st.subida&&(st.subida.anterior||st.subida.ativa));
}
function carrega(){api("/api/subida/status").then(pinta).catch(function(e){mostra("⚠️ "+e.message,"erro");});}
$("enviar").onclick=function(){
 var lista=$("arquivos").files;if(!lista||!lista.length){mostra("Escolha pelo menos um arquivo .html primeiro.","erro");return;}
 mostra("Enviando para a prévia…");var files={},pendentes=lista.length;
 Array.prototype.forEach.call(lista,function(f){var r=new FileReader();
  r.onload=function(){files[f.name]=String(r.result||"");if(--pendentes===0){
   api("/api/subida/enviar",{version:$("versao").value,files:files}).then(function(st){
    pinta(st);mostra("✅ Enviado para a prévia! Confira no Passo 2 e depois toque em Trocar agora.\\n\\n"+$("status").textContent,"ok");
   }).catch(function(e){mostra("⚠️ "+e.message,"erro");});}};
  r.onerror=function(){mostra("Não consegui ler o arquivo "+f.name,"erro");};
  r.readAsText(f);});};
$("trocar").onclick=function(){if(!confirm("Trocar agora? Quem está em live continua jogando; quem abrir depois pega o novo."))return;
 mostra("Trocando por trás…");api("/api/subida/trocar").then(function(st){pinta(st);
  mostra("🎉 Trocado! Quem abrir agora já pega a versão nova. Quem está em live continua sem cair.\\n\\n"+$("status").textContent,"ok");
 }).catch(function(e){mostra("⚠️ "+e.message,"erro");});};
$("voltar").onclick=function(){if(!confirm("Voltar para a versão anterior? Quem está em live continua jogando."))return;
 api("/api/subida/voltar").then(function(st){pinta(st);mostra("↩️ Voltou para a versão anterior.\\n\\n"+$("status").textContent,"ok");})
 .catch(function(e){mostra("⚠️ "+e.message,"erro");});};
$("descartar").onclick=function(){api("/api/subida/descartar").then(function(st){pinta(st);mostra("Prévia descartada. O site no ar não mudou.\\n\\n"+$("status").textContent,"ok");})
 .catch(function(e){mostra("⚠️ "+e.message,"erro");});};
$("arquivos").onchange=function(){var n=[];Array.prototype.forEach.call(this.files,function(f){n.push(f.name);});$("escolhidos").innerHTML=n.length?"Escolhidos: <span class='arquivos'>"+n.join(", ")+"</span>":"<small>Nenhum arquivo escolhido ainda.</small>";};
carrega();
</script><!-- FUNDO_VIVO_V2: fundo vivo VISIVEL em todos os modos/jogos/home/Escada, movendo infinitamente sem repetir (Cleiton 2026-12-31: "Quero em todos", site inteiro). Camada translucida acima do fundo/paineis e abaixo de HUD/modais/botoes, sem capturar clique. -->
<script>
(function(){
 if(window.__fundoVivo)return; window.__fundoVivo=2;
 var escada=/escada/.test(location.pathname)||!!document.getElementById('gl');
 var cv=document.createElement('canvas'); cv.id='fundoVivo'; cv.setAttribute('aria-hidden','true');
 /* z2: acima de .stage/.game (z0/z1) e do #gl da Escada, abaixo de HUD (z5+),
    confete (z3), modais e botoes. Assim aparece em QUALQUER modo/tema/grade,
    clean ou nao, sem esconder atras de painel opaco. */
 cv.style.cssText='position:fixed;inset:0;width:100%;height:100%;z-index:2;pointer-events:none';
 function mount(){if(!cv.isConnected&&document.body)document.body.appendChild(cv);}
 mount(); setInterval(mount,2000);
 var ctx=cv.getContext('2d'); if(!ctx)return;
 var W=0,H=0,DPR=1;
 function resize(){DPR=Math.min(1.5,window.devicePixelRatio||1);W=innerWidth;H=innerHeight;cv.width=Math.round(W*DPR);cv.height=Math.round(H*DPR);ctx.setTransform(DPR,0,0,DPR,0,0);}
 addEventListener('resize',resize); addEventListener('orientationchange',resize); resize();
 var seed=(Date.now()%2147483647)||12345;
 function rnd(){seed=(seed*48271)%2147483647;return seed/2147483647;}
 /* Escada: dourado/branco/ciano celestial sobre o ceu azul. Resto: neon do site. */
 var PAL=escada?[[255,210,62],[255,255,255],[34,211,238],[255,157,46],[255,107,157],[168,85,247]]
               :[[255,45,149],[168,85,247],[34,211,238],[255,210,62],[34,197,94],[255,107,157]];
 var parts=[],i;
 for(i=0;i<90;i++)parts.push({x:rnd(),y:rnd(),r:1.2+rnd()*2.6,sp:.035+rnd()*.075,drift:(rnd()-.5)*.05,ph:rnd()*6.28,tw:.8+rnd()*2.2,c:(rnd()*PAL.length)|0,layer:rnd()});
 var orbs=[]; for(i=0;i<8;i++)orbs.push({x:rnd(),y:rnd(),r:.16+rnd()*.24,sp:.02+rnd()*.03,ph:rnd()*6.28,c:(rnd()*PAL.length)|0});
 var shapes=[]; for(i=0;i<16;i++)shapes.push({x:rnd(),y:rnd(),s:10+rnd()*20,rot:rnd()*6.28,vr:(rnd()-.5)*.9,sp:.025+rnd()*.05,ph:rnd()*6.28,c:(rnd()*PAL.length)|0,k:(rnd()*3)|0});
 var shoot=null,nextShoot=performance.now()+1500+rnd()*4000;
 var t0=performance.now(),last=0,frames=0;
 function col(c,a){return 'rgba('+c[0]+','+c[1]+','+c[2]+','+a+')';}
 function frame(now){
  requestAnimationFrame(frame);
  if(document.hidden||now-last<33)return; /* ~30fps, leve no celular */
  var dt=Math.min(.05,(now-last)/1000||.033); last=now; frames++;
  var t=(now-t0)/1000;
  ctx.clearRect(0,0,W,H);
  /* nebulosas grandes vagando rapido o bastante pra ver em 2 segundos */
  for(var j=0;j<orbs.length;j++){var o=orbs[j];
   var ox=(o.x+Math.sin(t*o.sp*6.28+o.ph)*.20)*W, oy=(o.y+Math.cos(t*o.sp*5.1+o.ph*1.7)*.17)*H,
       orad=o.r*Math.max(W,H)*(1+.16*Math.sin(t*.5+o.ph));
   var g=ctx.createRadialGradient(ox,oy,0,ox,oy,orad);
   g.addColorStop(0,col(PAL[(o.c+((t/35)|0))%PAL.length],escada?.22:.24)); g.addColorStop(1,'rgba(0,0,0,0)');
   ctx.fillStyle=g; ctx.beginPath(); ctx.arc(ox,oy,orad,0,6.29); ctx.fill();}
  /* ondas de luz subindo, fase sempre mudando */
  ctx.lineWidth=2;
  for(var wv=0;wv<3;wv++){ctx.beginPath();
   for(var x=0;x<=W;x+=16){var y=H*(.16+.32*wv)+Math.sin(x*.009+t*(.9+.3*wv)+wv*2.1)*30+Math.sin(x*.023-t*.6)*12;
    x===0?ctx.moveTo(x,y):ctx.lineTo(x,y);}
   ctx.strokeStyle=col(PAL[(wv+((t/25)|0))%PAL.length],.20); ctx.stroke();}
  /* formas flutuando e girando, sobem e renascem em outro lugar */
  for(j=0;j<shapes.length;j++){var s=shapes[j]; s.y-=s.sp*dt; s.rot+=s.vr*dt;
   if(s.y<-.06){s.y=1.06;s.x=rnd();s.c=(rnd()*PAL.length)|0;s.k=(rnd()*3)|0;s.s=10+rnd()*20;}
   var sx=(s.x+Math.sin(t*.8+s.ph)*.03)*W, sy=s.y*H;
   ctx.save(); ctx.translate(sx,sy); ctx.rotate(s.rot);
   ctx.strokeStyle=col(PAL[s.c],.38); ctx.lineWidth=2; ctx.beginPath();
   if(s.k===0)ctx.arc(0,0,s.s*.55,0,6.29);
   else if(s.k===1){ctx.moveTo(0,-s.s*.6);ctx.lineTo(s.s*.55,s.s*.45);ctx.lineTo(-s.s*.55,s.s*.45);ctx.closePath();}
   else ctx.rect(-s.s*.45,-s.s*.45,s.s*.9,s.s*.9);
   ctx.stroke(); ctx.restore();}
  /* particulas grandes com halo, 3 camadas, subindo sem parar */
  for(j=0;j<parts.length;j++){var p=parts[j];
   p.y-=p.sp*dt*(0.6+p.layer); p.x+=p.drift*dt+Math.sin(t*1.1+p.ph)*.0004;
   if(p.y<-.03){p.y=1.03;p.x=rnd();p.c=(rnd()*PAL.length)|0;}
   if(p.x<-.03)p.x=1.03; if(p.x>1.03)p.x=-.03;
   var a=.45+.40*Math.abs(Math.sin(t*p.tw+p.ph)), px=p.x*W, py=p.y*H, pr=p.r*(0.7+p.layer);
   ctx.fillStyle=col(PAL[p.c],a*.20); ctx.beginPath(); ctx.arc(px,py,pr*2.6,0,6.29); ctx.fill();
   ctx.fillStyle=col(PAL[p.c],a); ctx.beginPath(); ctx.arc(px,py,pr,0,6.29); ctx.fill();}
  /* estrela cadente em hora imprevisivel */
  if(!shoot&&now>nextShoot)shoot={x:rnd()*.7+.15,y:rnd()*.3,vx:(.35+rnd()*.35)*(rnd()<.5?-1:1),vy:.3+rnd()*.25,life:0};
  if(shoot){shoot.life+=dt; shoot.x+=shoot.vx*dt; shoot.y+=shoot.vy*dt;
   var hx=shoot.x*W,hy=shoot.y*H,tx=hx-shoot.vx*W*.18,ty=hy-shoot.vy*H*.18;
   var lg=ctx.createLinearGradient(hx,hy,tx,ty); lg.addColorStop(0,'rgba(255,255,255,.95)'); lg.addColorStop(1,'rgba(255,255,255,0)');
   ctx.strokeStyle=lg; ctx.lineWidth=3; ctx.beginPath(); ctx.moveTo(hx,hy); ctx.lineTo(tx,ty); ctx.stroke();
   if(shoot.life>1.1||shoot.y>1){shoot=null;nextShoot=now+3000+rnd()*7000;}}
 }
 requestAnimationFrame(frame);
 window.__fundoVivoTest={canvas:function(){return cv;},frames:function(){return frames;},escada:escada};
})();
</script>
</body></html>`;
}
function servirHtml(res, arquivo, fonte) {
  const doMapa = fonte === "novo" ? (subidaPrevia && subidaPrevia.files[arquivo])
    : fonte === "ativo" ? (subidaAtiva && subidaAtiva.files[arquivo]) : null;
  const entrega = (html) => {
    let out = html;
    const extra = avisoAtualizacaoHtml() + (fonte === "novo" ? previaBannerHtml() : "");
    out = out.includes("</body>") ? out.replace("</body>", extra + "</body>") : out + extra;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, must-revalidate", "Pragma": "no-cache",
      "X-App-Version": fonte === "novo" && subidaPrevia ? subidaPrevia.version : versaoAtual(),
      "X-Site-Fonte": fonte === "novo" ? "previa" : (doMapa ? "subida" : "repo") });
    res.end(out);
  };
  if (doMapa) return entrega(doMapa);
  fs.readFile(path.join(__dirname, arquivo), "utf8", (err, html) => {
    if (err) { res.writeHead(404).end("not found"); return; }
    entrega(html);
  });
}

// ---------- servidor HTTP (serve o jogo) ----------
const pages = { "/": "index.html", "/index.html": "index.html", "/jogo": "jogo.html", "/desenho": "desenho.html", "/arena": "arena.html", "/caca": "caca.html", "/forca": "forca.html", "/stop": "stop.html", "/escada": "escada.html", "/live-prototipo": "live-prototipo.html", "/laboratorio-vozes": "laboratorio-vozes.html" };
const server = http.createServer((req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  // Logo Boquenilce/Mainha fora pra TODOS (Cleiton 2026-12-26).
  if (p === "/logo.png" || p === "/card-caca.jpg") { res.writeHead(404).end("not found"); return; }
  // Resto da Boquenilce/Mainha (fotos, modelos 3D) so no acesso do
  // Cleiton: sem token de conta criadora, 404.
  const arquivoDoCriador = /^\/(boquenilce|mainha)[a-z0-9._-]*$/i.test(p);
  if (arquivoDoCriador) {
    const _uc = findUserByToken(authToken(req, null));
    if (!(_uc && ehCriador(_uc))) { res.writeHead(404).end("not found"); return; }
  }
  // SEO: robots.txt e sitemap.xml para o Google achar e indexar o site.
  if (p === "/robots.txt") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" });
    res.end("User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /auth/\nDisallow: /diag\nDisallow: /test\nDisallow: /controle\nDisallow: /subida\n\nSitemap: https://live-interativa-ttk.onrender.com/sitemap.xml\n");
    return;
  }
  if (p === "/sitemap.xml") {
    const base = "https://live-interativa-ttk.onrender.com";
    const hoje = new Date().toISOString().slice(0, 10);
    const urls = [["/", "1.0"], ["/caca", "0.9"], ["/jogo", "0.8"], ["/arena", "0.8"], ["/desenho", "0.7"], ["/forca", "0.7"], ["/stop", "0.7"], ["/escada", "0.8"]];
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      urls.map(([u, pr]) => "  <url><loc>" + base + u + "</loc><lastmod>" + hoje + "</lastmod><changefreq>weekly</changefreq><priority>" + pr + "</priority></url>").join("\n") +
      "\n</urlset>\n";
    res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" });
    res.end(xml);
    return;
  }
  if (p === "/index.html") { // endereço oficial único (canonical): /index.html -> /
    res.writeHead(301, { Location: "/" });
    res.end();
    return;
  }
  if (p === "/auth/google") { handleGoogleStart(req, res); return; }
  if (p === "/auth/google/callback") { handleGoogleCallback(req, res); return; }
  if (p.startsWith("/api/")) { handleApi(req, res, p); return; }
  if (p === "/baixar-apk" || p === "/" + APK_FILE) {
    // APK atualizado: abre sempre a versao mais nova do site (WebView),
    // entao nao fica desatualizado quando o site muda.
    const apkPath = path.join(__dirname, APK_FILE);
    if (!fs.existsSync(apkPath)) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("APK ainda nao publicado"); return; }
    res.writeHead(200, { "Content-Type": "application/vnd.android.package-archive", "Content-Disposition": 'attachment; filename="' + APK_FILE + '"', "Content-Length": fs.statSync(apkPath).size, "Cache-Control": "no-cache, must-revalidate", "X-Apk-Version": APK_VERSION });
    fs.createReadStream(apkPath).pipe(res);
    return;
  }
  if (p === "/subida" || p === "/subida/") {
    // Site de subida: endereco separado, so pra conta de criador enviar,
    // conferir na previa e trocar por tras sem derrubar quem esta em live.
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
    res.end(paginaSubidaHtml());
    return;
  }
  if (p === "/controle" || p === "/controle/") {
    // Controle remoto da narradora: endereco separado, so conta de criador.
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
    res.end(paginaControleHtml());
    return;
  }
  if (p === "/novo" || p === "/novo/") { servirHtml(res, "index.html", "novo"); return; }
  if (p.startsWith("/novo/") && pages[p.slice(5)]) { servirHtml(res, pages[p.slice(5)], "novo"); return; }
  if (pages[p]) {
    servirHtml(res, pages[p], "ativo");
  } else if (p === "/logo.svg") {
    res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8" });
    fs.createReadStream(path.join(__dirname, "logo.svg")).pipe(res);
  } else if (p === "/manifest.json") {
    res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8" });
    fs.createReadStream(path.join(__dirname, "manifest.json")).pipe(res);  } else if (p === "/vozes.js") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache, must-revalidate" });
    fs.createReadStream(path.join(__dirname, "vozes.js")).pipe(res);
  } else if (/^\/voz-amostras\/[a-z0-9._-]+\.wav$/i.test(p)) {
    res.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "public, max-age=86400" });
    fs.createReadStream(path.join(__dirname, p.slice(1))).pipe(res);
  } else if (p === "/sw.js") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache, must-revalidate" });
    fs.createReadStream(path.join(__dirname, "sw.js")).pipe(res);
  } else if (/^\/musicas\/[a-z0-9-]+\.mp3$/.test(p)) {
    // Tocador Natal (2026-12-20): musicas baixadas no app/celular (cache do PWA).
    res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "public, max-age=86400" });
    fs.createReadStream(path.join(__dirname, p.slice(1))).pipe(res);
  } else if (p === "/icon-192.png" || p === "/icon-512.png") {
    res.writeHead(200, { "Content-Type": "image/png" });
    fs.createReadStream(path.join(__dirname, p.slice(1))).pipe(res);
  } else if (/^\/card-(arena|caca|caca-generico|desenho|escada|forca|quiz|stop|variados)\.jpg$/.test(p)) {
    res.writeHead(200, { "Content-Type": "image/jpeg" });
    fs.createReadStream(path.join(__dirname, p.slice(1))).pipe(res);
  } else if (p === "/desenha-fundo.jpg") {
    res.writeHead(200, { "Content-Type": "image/jpeg" });
    fs.createReadStream(path.join(__dirname, "desenha-fundo.jpg")).pipe(res);
  } else if (/^\/(desenha-teste-(mulher|homem|cachorro|gato)|obra-(paris|praia|montanhas|noite))\.jpg$/.test(p)) {
    res.writeHead(200, { "Content-Type": "image/jpeg" });
    fs.createReadStream(path.join(__dirname, p.slice(1))).pipe(res);
  } else if (p === "/presente-rosa.png" || p === "/presente-gg.png" || p === "/presente-amo-voce.png" || p === "/pista-predios.webp") {
    // Presentes reais do TikTok recortados das fotos do Cleiton (PNG sem
    // fundo): faixa de presentes do Caça-Palavras (rosa + GG, 10 pontos).
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" });
    fs.createReadStream(path.join(__dirname, p.slice(1))).pipe(res);
  } else if (/^\/lanchas-[a-z0-9-]+\.(mp4|png|jpg)$/.test(p)) {
    // Corrida de Lanchas: videos reais de fundo + lanchas/presentes/cenarios.
    const ct = p.endsWith(".mp4") ? "video/mp4" : (p.endsWith(".png") ? "image/png" : "image/jpeg");
    res.writeHead(200, { "Content-Type": ct, "Cache-Control": "public, max-age=86400" });
    fs.createReadStream(path.join(__dirname, p.slice(1))).pipe(res);
  } else if (p === "/desenha-pintor.png") {
    res.writeHead(200, { "Content-Type": "image/png" });
    fs.createReadStream(path.join(__dirname, "desenha-pintor.png")).pipe(res);
  } else if (p === "/boquenilce-animada.png") {
    // Boquenilce animada do Caca (2026-12-31): recorte exato, so criador (gate acima).
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "private, max-age=86400" });
    fs.createReadStream(path.join(__dirname, "boquenilce-animada.png")).pipe(res);
  } else if (p === "/boquenilce-rosto.png") {
    res.writeHead(200, { "Content-Type": "image/png" });
    fs.createReadStream(path.join(__dirname, "boquenilce-rosto.png")).pipe(res);
  } else if (p === "/boquenilce-foto.jpg") {
    res.writeHead(200, { "Content-Type": "image/jpeg" });
    fs.createReadStream(path.join(__dirname, "boquenilce-foto.jpg")).pipe(res);
  } else if (p === "/logo.png") {
    res.writeHead(200, { "Content-Type": "image/png" });
    fs.createReadStream(path.join(__dirname, "logo.png")).pipe(res);
  } else if (p === "/boquenilce.glb") {
    // Modelo 3D da Boquenilce (GLB do imageto3d/Tripo, 45,6 MB): servido
    // direto para o mundo3d.html carregar com GLTFLoader. Arquivo pesado
    // e ignorado no git (.gitignore) — nunca subir para o GitHub.
    res.writeHead(200, { "Content-Type": "model/gltf-binary" });
    fs.createReadStream(path.join(__dirname, "boquenilce.glb")).pipe(res);
  } else if (p === "/boquenilce-alt.glb") {
    // Modelo alternativo da Boquenilce (outra versão do imageto3d/Tripo):
    // pronto para trocar, se o Cleiton não gostar da primeira versão.
    res.writeHead(200, { "Content-Type": "model/gltf-binary" });
    fs.createReadStream(path.join(__dirname, "boquenilce-alt.glb")).pipe(res);
  } else if (p === "/boquenilce-rigged-opt.glb") {
    // Modelo rigado da Boquenilce (esqueleto + 9 clipes, 4,24 MB, otimizado):
    // usado pelo mundo3d.html desde 2026-12-09. Subido ao GitHub pelo fluxo
    // do navegador, como o boquenilce.glb.
    res.writeHead(200, { "Content-Type": "model/gltf-binary" });
    fs.createReadStream(path.join(__dirname, "boquenilce-rigged-opt.glb")).pipe(res);
  } else if (p === "/boquenilce-tpose-rigged-opt.glb") {
    // Modelo NOVO da pose T, rigado no Blender (esqueleto 21 juntas + 9
    // clipes, 3,47 MB, otimizado, SEM a laje do modelo anterior): usado pelo
    // mundo3d.html desde 2026-12-09 até 2026-12-10. Rota mantida para
    // compatibilidade; o mundo3d.html atual usa o modelo de frente.
    res.writeHead(200, { "Content-Type": "model/gltf-binary" });
    fs.createReadStream(path.join(__dirname, "boquenilce-tpose-rigged-opt.glb")).pipe(res);
  } else if (p === "/boquenilce-frente-rigged-opt.glb") {
    // Modelo NOVO de frente, braços pra baixo, rigado no Blender
    // (esqueleto 21 juntas + neutral_bone e os mesmos 9 clipes, 3,26 MB,
    // otimizado, laje ZERO): usado pelo mundo3d.html desde 2026-12-10.
    // Subir ao GitHub pelo fluxo do navegador (NÃO subir o .glb sem
    // compressão boquenilce-frente-rigged.glb, 11,78 MB).
    res.writeHead(200, { "Content-Type": "model/gltf-binary" });
    fs.createReadStream(path.join(__dirname, "boquenilce-frente-rigged-opt.glb")).pipe(res);
  } else if (p === "/boquenilce-neutra-rigged-opt.glb") {
    // Modelo NOVO de pose neutra, rigado no Blender (esqueleto 21 juntas
    // + os mesmos 9 clipes, 3,14 MB, otimizado, pernas simétricas e
    // caminhada/corrida recriadas por IK — sem o arrastar de perna do
    // modelo de frente): usado pelo mundo3d.html desde 2026-12-10.
    // Subir ao GitHub pelo fluxo do navegador (NÃO subir o .glb sem
    // compressão boquenilce-neutra-rigged.glb, 11,51 MB).
    res.writeHead(200, { "Content-Type": "model/gltf-binary" });
    fs.createReadStream(path.join(__dirname, "boquenilce-neutra-rigged-opt.glb")).pipe(res);
  } else if (p === "/boquenilce-sem-bolsa-rigged-opt.glb") {
    // Modelo SEM BOLSA de pose neutra (3D Valley 2026-12-11), rigado no
    // Blender com o mesmo processo do neutro (esqueleto 21 juntas + os
    // mesmos 9 clipes, 2,70 MB, otimizado): usado pelo mundo3d.html
    // desde 2026-12-11. A bolsa foi removida a pedido do Cleiton; o
    // rasgo do braço no aceno era do skinning (peso do quadril na
    // mão/manga), corrigido nos pesos — ver fix_weights_sem_bolsa.py.
    // Subir ao GitHub pelo fluxo do navegador (NÃO subir o .glb sem
    // compressão boquenilce-sem-bolsa-rigged.glb, 10,82 MB).
    res.writeHead(200, { "Content-Type": "model/gltf-binary" });
    fs.createReadStream(path.join(__dirname, "boquenilce-sem-bolsa-rigged-opt.glb")).pipe(res);
  } else if (p === "/mainha-rigged-opt.glb") {
    // Mainha rigada (3D Valley da foto original sem vassoura, 21 juntas,
    // Walk/Run/Idle/Wave/Talk/React, 2,6 MB otimizado): anda ao lado da
    // Boquenilce no mundo3d.html desde 2026-12-13. Subir ao GitHub junto
    // com o mundo3d.html e este server.js (NAO subir mainha-rigged.glb
    // sem compressao, 8,4 MB, nem mainha-3dvalley.glb, 9,7 MB).
    res.writeHead(200, { "Content-Type": "model/gltf-binary" });
    fs.createReadStream(path.join(__dirname, "mainha-rigged-opt.glb")).pipe(res);
  } else if (/^\/assets\/[a-z0-9_-]+\.glb$/.test(p) && fs.existsSync(path.join(__dirname, p.slice(1)))) {
    // Modelos GLB do cenário (carro, poste, árvore — ver assets/ASSETS.md):
    // servidos para o mundo3d.html carregar com GLTFLoader. Só aceita .glb
    // dentro de assets/ (nada de atravessar diretórios).
    res.writeHead(200, { "Content-Type": "model/gltf-binary" });
    fs.createReadStream(path.join(__dirname, p.slice(1))).pipe(res);
  } else if (p === "/health") {
    res.writeHead(200).end("ok");
  } else if (p === "/diag") {
    // Diagnóstico sem segredos: estado de cada sala (para conferir sem abrir os Logs do Render).
    // Os contadores provam onde o chat se perde:
    //  - decodedTotal/wsFrames = 0 com status "connected" -> o TikTok aceitou a
    //    ligação mas nunca mandou nenhum evento (push mudo/bloqueado).
    //  - decodedTotal > 0 e chat = 0 -> eventos chegam, mas nenhum é de chat.
    //  - chat = nº de mensagens de chat RECEBIDAS do TikTok; chatBroadcast =
    //    nº REPASSADO às telas do jogo; chatDropped = recebidas e descartadas
    //    (sem usuário ou sem texto). Se chat > 0 e chatBroadcast = 0, o
    //    problema está no servidor, não no TikTok nem no navegador.
    const out = [...rooms.values()].map((r) => ({ room: r.name, status: r.status, message: r.statusMessage || "", clients: r.clients.size, retryInSec: r.retryInSec || 0, stats: r.stats }));
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ now: new Date().toISOString(), connectorVersion: CONNECTOR_VERSION, declaredVersion: DECLARED_CONNECTOR, signApiKeySet: !!process.env.SIGN_API_KEY, proxyConfigured: !!proxyAgents, pixConfigured: !!pixKey(), googleConfigured: googleConfigured(), vozConfigurada: vozConfigurada(), accounts: accountsData.users.length, pendingPayments: accountsData.payments.filter((x) => x.status === "aguardando confirmacao").length, node: process.version, rooms: out }));
  } else if (p === "/test") {
    // "Testar conexão" da página inicial: testa a ligação com a live de
    // verdade e devolve a versão da biblioteca + o erro real, sem abrir
    // sala persistente e sem gastar a sessão do jogo.
    const q = new URL(req.url, "http://x").searchParams;
    const name = String(q.get("room") || "").replace(/^@/, "").toLowerCase();
    if (!NAME_RE.test(name)) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, room: name, error: "Digite um @ válido, sem espaços." }));
      return;
    }
    testConnection(name)
      .then((out) => { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(out)); })
      .catch((err) => { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ ok: false, room: name, isLive: null, connectorVersion: CONNECTOR_VERSION, declaredVersion: DECLARED_CONNECTOR, signApiKeySet: !!process.env.SIGN_API_KEY, message: classifyError(err), error: errText(err), at: new Date().toISOString() })); });
  } else if (/^\/[a-z0-9_-]+\.html$/.test(p) && fs.existsSync(path.join(__dirname, p.slice(1)))) {
    // O servidor acha os endereços dos jogos sozinho: qualquer arquivo
    // .html da pasta abre na rota do mesmo nome, sem precisar editar o mapa.
    servirHtml(res, p.slice(1));
  } else {
    res.writeHead(404).end("not found");
  }
});

// Proxy da foto de perfil do TikTok para o jogo Desenha sua foto:
// o CDN do TikTok não manda CORS, então o canvas do jogo não consegue
// desenhar a foto direto. Só aceita https de domínios do TikTok, só
// imagem, com teto de tamanho — não é proxy aberto.
const FOTO_HOSTS = /(^|\.)(tiktokcdn(-[a-z]+)?\.com|tiktokcdn\.com|muscdn\.com|musical\.ly|tiktok\.com|tiktokv\.com|ibyteimg\.com|byteimg\.com)$/i;
function fotoUrlOk(u){return u.protocol==="https:"&&FOTO_HOSTS.test(u.hostname);}
async function fetchFoto(u){
  // CDN assinado às vezes recusa com Referer ou sem; tenta as duas formas.
  // Redirect é seguido na mão, validando o host de cada salto (sem virar proxy aberto).
  const variants=[
    { "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36", Referer: "https://www.tiktok.com/" },
    { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36", Accept: "image/avif,image/webp,image/*,*/*" },
  ];
  let lastErr=null;
  for(const headers of variants){
    try{
      let cur=u;
      for(let hop=0;hop<4;hop++){
        const r=await fetch(cur,{headers,redirect:"manual",signal:AbortSignal.timeout(8000)});
        if(r.status>=300&&r.status<400&&r.headers.get("location")){
          const nxt=new URL(r.headers.get("location"),cur);
          if(!fotoUrlOk(nxt))throw new Error("redirect fora do TikTok");
          cur=nxt;continue;
        }
        if(r.ok)return r;
        lastErr=new Error("http "+r.status);break;
      }
    }catch(e){lastErr=e;}
  }
  throw lastErr||new Error("foto nao carregou");
}
async function handleFoto(req, res) {
  try {
    const raw=new URL(req.url, "http://x").searchParams.get("url") || "";
    const u = new URL(raw.replace(/^http:\/\//i,"https://"));
    if (!fotoUrlOk(u)) {
      console.log("[foto] host recusado:", u.hostname);
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: "url invalida" }));
    }
    const r = await fetchFoto(u);
    const ct = String(r.headers.get("content-type") || "");
    if (!ct.startsWith("image/")) {
      console.log("[foto] nao e imagem:", u.hostname, ct);
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: "foto nao carregou" }));
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 3 * 1024 * 1024) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: "foto muito grande" }));
    }
    res.writeHead(200, { "Content-Type": ct, "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" });
    return res.end(buf);
  } catch (e) {
    console.log("[foto] falhou:", String(e&&e.message||e));
    res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ ok: false, error: "foto nao carregou" }));
  }
}

// ---------- API de contas, acesso e Pix direto ----------
function readJsonGrande(req, teto) {
  return new Promise((resolve) => {
    let buf = "", estourou = false;
    req.on("data", (c) => { buf += c; if (buf.length > teto) { estourou = true; req.destroy(); } });
    req.on("end", () => { if (estourou) return resolve(null); try { resolve(buf ? JSON.parse(buf) : {}); } catch (_) { resolve(null); } });
    req.on("error", () => resolve(null));
  });
}
async function handleApi(req, res, p) {
  const method = req.method || "GET";
  const body = method === "POST" ? (p.startsWith("/api/subida/") ? await readJsonGrande(req, 14 * 1024 * 1024) : await readJson(req)) : {};
  if (p.startsWith("/api/controle/")) {
    if (!podeSubir(req, body)) return sendJson(res, 403, { ok: false, error: "So a conta de criador pode usar o controle. Entre com sua conta no site principal neste aparelho e volte aqui." });
    if (p === "/api/controle/status") {
      const roomName = String(body.room || "").replace(/^@/, "").toLowerCase();
      const presentes = controlePresentes.filter((x) => !roomName || x.room === roomName).slice(0, 30);
      return sendJson(res, 200, { ok: true, salas: controleSalas(), presentes });
    }
    if (p === "/api/controle/agradecer") {
      const roomName = String(body.room || "").replace(/^@/, "").toLowerCase();
      const item = controlePresentes.find((x) => x.id === Number(body.id) && x.room === roomName);
      if (!item) return sendJson(res, 404, { ok: false, error: "Esse presente nao esta mais na lista." });
      const room = rooms.get(roomName);
      if (!room || room.clients.size === 0)
        return sendJson(res, 404, { ok: false, error: "Nenhum jogo aberto na sala @" + roomName + " agora." });
      const agora = Date.now();
      if (agora - controleUltimoEnvio < 700)
        return sendJson(res, 429, { ok: false, error: "Calma, uma fala de cada vez. Espera um segundinho." });
      controleUltimoEnvio = agora;
      item.agradecido = true;
      const giftTxt = item.giftName ? (item.count > 1 ? item.count + " presentes " + item.giftName : "um presente " + item.giftName) : (item.count > 1 ? item.count + " presentes" : "um presente");
      const texto = "Obrigado, " + item.nick + "! Você mandou " + giftTxt + ", muito bem-vindo! A gente agradece de coração pelo carinho!";
      broadcast(room, { type: "controle", texto });
      return sendJson(res, 200, { ok: true, room: roomName, texto, presente: item });
    }
    if (p === "/api/controle/falar") {
      const roomName = String(body.room || "").replace(/^@/, "").toLowerCase();
      const texto = String(body.texto || "").replace(/\s+/g, " ").trim().slice(0, 200);
      if (!NAME_RE.test(roomName)) return sendJson(res, 400, { ok: false, error: "Sala invalida. Confira o @ da live." });
      if (!texto) return sendJson(res, 400, { ok: false, error: "Digite alguma coisa primeiro." });
      const room = rooms.get(roomName);
      if (!room || room.clients.size === 0)
        return sendJson(res, 404, { ok: false, error: "Nenhum jogo aberto na sala @" + roomName + " agora. Abra o jogo na live e tente de novo." });
      const agora = Date.now();
      if (agora - controleUltimoEnvio < 700)
        return sendJson(res, 429, { ok: false, error: "Calma, uma fala de cada vez. Espera um segundinho." });
      controleUltimoEnvio = agora;
      broadcast(room, { type: "controle", texto });
      console.log("[controle] narradora fala na sala", roomName + ":", texto.slice(0, 80));
      return sendJson(res, 200, { ok: true, room: roomName, telas: room.clients.size, texto });
    }
    return sendJson(res, 404, { ok: false, error: "Rota de controle nao encontrada." });
  }
  if (p.startsWith("/api/subida/")) {
    if (!body) return sendJson(res, 413, { ok: false, error: "Arquivos grandes demais ou envio invalido. Envie so os .html do site/jogos." });
    if (!podeSubir(req, body)) return sendJson(res, 403, { ok: false, error: "So a conta de criador pode subir atualizacao. Entre com sua conta no site principal neste aparelho e volte aqui." });
    if (p === "/api/subida/status") return sendJson(res, 200, atualizacaoInfo());
    if (p === "/api/subida/enviar") {
      const files = {};
      let total = 0;
      for (const [nome, html] of Object.entries(body.files || {})) {
        if (!SUBIDA_ARQUIVOS[nome]) return sendJson(res, 400, { ok: false, error: "Arquivo nao aceito: " + nome + ". Aceitos: " + Object.keys(SUBIDA_ARQUIVOS).join(", ") });
        if (typeof html !== "string" || html.length < 50 || !/<(!doctype|html)[\s>]/i.test(html.slice(0, 500)))
          return sendJson(res, 400, { ok: false, error: "O arquivo " + nome + " nao parece uma pagina HTML completa." });
        total += html.length;
        if (html.length > 3000000 || total > 10000000) return sendJson(res, 413, { ok: false, error: "Arquivo grande demais: " + nome });
        files[nome] = html;
      }
      if (!Object.keys(files).length) return sendJson(res, 400, { ok: false, error: "Nenhum arquivo enviado." });
      let version = String(body.version || "").trim().replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 60);
      if (!version) version = "subida-" + new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14);
      if (version === versaoAtual()) version += "-" + Date.now().toString(36);
      subidaPrevia = { version, files, at: Date.now() };
      subidaSalvar();
      console.log("[subida] previa enviada:", version, Object.keys(files).join(","));
      return sendJson(res, 200, atualizacaoInfo());
    }
    if (p === "/api/subida/trocar") {
      if (!subidaPrevia) return sendJson(res, 400, { ok: false, error: "Nenhuma previa enviada pra trocar. Envie os arquivos primeiro." });
      // Troca por tras: sem reiniciar, sem fechar sala/ligacao. Quem ja
      // esta jogando continua na tela aberta (so recebe o aviso); quem
      // abrir depois ja recebe os arquivos novos.
      subidaAnterior = subidaAtiva;
      subidaAtiva = subidaPrevia;
      subidaPrevia = null;
      subidaSalvar();
      console.log("[subida] trocado por tras para:", subidaAtiva.version);
      avisarAtualizacao();
      return sendJson(res, 200, atualizacaoInfo());
    }
    if (p === "/api/subida/voltar") {
      if (!subidaAtiva && !subidaAnterior) return sendJson(res, 400, { ok: false, error: "Nao ha versao anterior guardada." });
      const atual = subidaAtiva;
      subidaAtiva = subidaAnterior;
      subidaAnterior = atual;
      subidaSalvar();
      console.log("[subida] voltou para:", versaoAtual());
      avisarAtualizacao();
      return sendJson(res, 200, atualizacaoInfo());
    }
    if (p === "/api/subida/descartar") {
      subidaPrevia = null;
      subidaSalvar();
      return sendJson(res, 200, atualizacaoInfo());
    }
    return sendJson(res, 404, { ok: false, error: "Rota de subida nao encontrada." });
  }
  if (p === "/api/voz") return handleVoz(req, res, method, body); // voz da Boquenilce (sem login; limite por IP)
  if (p === "/api/avatar-ia") { const _ua = findUserByToken(authToken(req, body)); if (!(_ua && ehCriador(_ua))) return sendJson(res, 403, { ok: false, error: "Recurso do criador." }); return handleAvatarIa(req, res, method, body); } // avatar-ia so criador // cérebro IA do avatar (sem login; limite por IP)
  if (p === "/api/foto") return handleFoto(req, res); // proxy da foto de perfil (Desenha sua foto; sem login)
  if (p === "/api/semana") { // ranking da semana compartilhado (todos aparelhos)
    const q = new URL(req.url, "http://x").searchParams;
    const key = String(body.key || q.get("key") || "").slice(0, 120);
    if (!key) return sendJson(res, 200, { ok: false });
    global.__semana = global.__semana || {};
    // Disco do Render gratis some no reinicio/deploy (conferido 2026-12-18:
    // ledger vazio de manha). Com SEMANA_GITHUB_TOKEN no Render, a semana
    // tambem mora em semana-data.json no repo e sobrevive. Sem o token,
    // comportamento igual ao de antes (so arquivo local).
    if (!global.__semanaLoaded) {
      global.__semanaLoaded = 1;
      try { global.__semana = JSON.parse(fs.readFileSync(path.join(__dirname, "semana.json"), "utf8")) || {}; } catch (_) {}
      const ghTok = String(process.env.SEMANA_GITHUB_TOKEN || "").trim();
      if (ghTok) {
        try {
          const repo = String(process.env.SEMANA_GITHUB_REPO || "cleitonlinharestributos-cloud/live-interativa-dados").trim();
          const r = await fetch("https://api.github.com/repos/" + repo + "/contents/semana-data.json", { headers: { Authorization: "Bearer " + ghTok, Accept: "application/vnd.github+json", "User-Agent": "live-interativa-ttk" } });
          if (r.ok) {
            const j = await r.json();
            global.__semanaSha = j.sha || "";
            const remoto = JSON.parse(Buffer.from(String(j.content || ""), "base64").toString("utf8")) || {};
            for (const [k, led] of Object.entries(remoto)) {
              const dest = global.__semana[k] = global.__semana[k] || {};
              for (const [u, o] of Object.entries(led || {})) if (!dest[u] || (Number(o.pts) || 0) > (Number(dest[u].pts) || 0)) dest[u] = o;
            }
          }
        } catch (_) {}
      }
    }
    const cur = global.__semana[key] = global.__semana[key] || {};
    if (method === "POST" && body.ledger && typeof body.ledger === "object") {
      for (const [u, o] of Object.entries(body.ledger).slice(0, 300)) {
        if (!o || /^dm\d+$/.test(u)) continue;
        const pts = Number(o.pts) || 0;
        if (!cur[u] || pts > (Number(cur[u].pts) || 0)) cur[u] = { nick: String(o.nick || u).slice(0, 60), pic: String(o.pic || "").slice(0, 300), pts, reachedAt: Number(o.reachedAt) || 0, reachedSeq: Number(o.reachedSeq) || 0 };
      }
      try { fs.writeFileSync(path.join(__dirname, "semana.json"), JSON.stringify(global.__semana)); } catch (_) {}
      const ghTok2 = String(process.env.SEMANA_GITHUB_TOKEN || "").trim();
      if (ghTok2 && !global.__semanaSaveTimer) {
        global.__semanaSaveTimer = setTimeout(async () => {
          global.__semanaSaveTimer = null;
          try {
            const repo = String(process.env.SEMANA_GITHUB_REPO || "cleitonlinharestributos-cloud/live-interativa-dados").trim();
            const url = "https://api.github.com/repos/" + repo + "/contents/semana-data.json";
            const headers = { Authorization: "Bearer " + ghTok2, Accept: "application/vnd.github+json", "User-Agent": "live-interativa-ttk", "Content-Type": "application/json" };
            for (let tent = 0; tent < 2; tent++) {
              const payload = { message: "semana: ranking atualizado", content: Buffer.from(JSON.stringify(global.__semana)).toString("base64") };
              if (global.__semanaSha) payload.sha = global.__semanaSha;
              const r = await fetch(url, { method: "PUT", headers, body: JSON.stringify(payload) });
              if (r.ok) { const j = await r.json(); global.__semanaSha = (j.content && j.content.sha) || global.__semanaSha; break; }
              const g = await fetch(url, { headers }); // sha velho: reler e tentar de novo
              if (g.ok) global.__semanaSha = (await g.json()).sha || "";
              else break;
            }
          } catch (_) {}
        }, 45000);
        if (global.__semanaSaveTimer.unref) global.__semanaSaveTimer.unref();
      }
    }
    return sendJson(res, 200, { ok: true, ledger: cur });
  }
  const token = authToken(req, body);
  const me = () => findUserByToken(token);

  if (p === "/api/atualizacao" && method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    return sendJson(res, 200, atualizacaoInfo());
  }
  if (p === "/api/atualizacao/manutencao" && method === "POST") {
    const u = me();
    const pode = (u && ehCriador(u)) || (ADMIN_KEY && adminOk(req, body));
    if (!pode) return sendJson(res, 403, { ok: false, error: "So o Cleiton pode ligar o aviso de atualizacao." });
    const minutos = Math.min(120, Math.max(1, Number(body.minutes) || 5));
    manutencao = {
      active: body.active !== false,
      message: mensagemAtualizacao(body.message),
      until: body.active === false ? 0 : Date.now() + minutos * 60000,
    };
    avisarAtualizacao();
    return sendJson(res, 200, atualizacaoInfo());
  }

  if (p === "/api/access/status") {
    const u = me();
    if (!u) return sendJson(res, 200, { ok: false, loggedIn: false, pixConfigured: !!pixKey(), plans: PLANS, trialSeconds: TRIAL_SECONDS });
    const fresh = freshTokenIfStale(u, token);
    if (fresh) saveAccounts();
    return sendJson(res, 200, { ok: true, loggedIn: true, user: publicUser(u), ...accessStatus(u), pixConfigured: !!pixKey(), plans: PLANS, trialSeconds: TRIAL_SECONDS, ...(fresh ? { token: fresh } : {}) });
  }
  if (p === "/api/auth/register" && method === "POST") {
    if (body.token) findUserByToken(String(body.token)); // recupera a conta se accounts.json foi perdido
    const name = String(body.name || "").trim().slice(0, 60);
    const nc = normalizeContact(body.contact);
    const pw = String(body.password || "");
    if (name.length < 2) return sendJson(res, 400, { ok: false, error: "Digite seu nome." });
    if (!nc) return sendJson(res, 400, { ok: false, error: "Digite um e-mail valido ou um celular com DDD (so numeros)." });
    if (pw.length < 4) return sendJson(res, 400, { ok: false, error: "Crie uma senha com pelo menos 4 letras/numeros." });
    if (findUserByContact(nc.contact)) return sendJson(res, 400, { ok: false, error: "Essa conta ja existe. Toque em Entrar." });
    const salt = crypto.randomBytes(16).toString("hex");
    const u = { id: "u_" + crypto.randomBytes(8).toString("hex"), name, contact: nc.contact, contactType: nc.type, salt, passHash: hashPassword(pw, salt), createdAt: Date.now(), freeUsedSec: 0, paidUntil: 0, plan: null, tiktokRoom: "", sessions: [] };
    accountsData.users.push(u);
    const tok = newSession(u); saveAccounts();
    console.log(`[conta] nova conta: ${u.name} (${u.contactType})`);
    return sendJson(res, 200, { ok: true, token: tok, user: publicUser(u), ...accessStatus(u) });
  }
  if (p === "/api/auth/google/status") {
    return sendJson(res, 200, { ok: true, configured: googleConfigured(), redirectUri: GOOGLE_REDIRECT_URI });
  }
  if (p === "/api/auth/login" && method === "POST") {
    if (body.token) findUserByToken(String(body.token)); // recupera a conta se accounts.json foi perdido, antes de procurar por contato
    const nc = normalizeContact(body.contact);
    if (!nc) return sendJson(res, 400, { ok: false, error: "Digite um e-mail valido ou um celular." });
    const u = findUserByContact(nc.contact);
    if (!u || !u.passHash || hashPassword(body.password || "", u.salt) !== u.passHash) return sendJson(res, 401, { ok: false, error: "E-mail/celular ou senha errados." });
    const tok = newSession(u); saveAccounts();
    return sendJson(res, 200, { ok: true, token: tok, user: publicUser(u), ...accessStatus(u) });
  }
  if (p === "/api/auth/logout" && method === "POST") {
    const u = me();
    if (u) { u.sessions = (u.sessions || []).filter((x) => x.token !== token); saveAccounts(); }
    if (token) { if (!revokedTokens.includes(token)) revokedTokens.push(token); if (revokedTokens.length > 200) revokedTokens = revokedTokens.slice(-200); saveAccounts(); }
    return sendJson(res, 200, { ok: true });
  }
  if (p === "/api/auth/me") {
    const u = me();
    if (!u) return sendJson(res, 200, { ok: false, loggedIn: false });
    const fresh = freshTokenIfStale(u, token);
    if (fresh) saveAccounts();
    return sendJson(res, 200, { ok: true, loggedIn: true, user: publicUser(u), ...accessStatus(u), ...(fresh ? { token: fresh } : {}) });
  }
  if (p === "/api/access/link" && method === "POST") {
    const u = me();
    const room = String(body.room || "").replace(/^@/, "").toLowerCase();
    if (!u) return sendJson(res, 401, { ok: false, error: "Faca login primeiro." });
    if (!NAME_RE.test(room)) return sendJson(res, 400, { ok: false, error: "Conta do TikTok invalida." });
    u.tiktokRoom = room; saveAccounts();
    return sendJson(res, 200, { ok: true, user: publicUser(u), ...accessStatus(u) });
  }
  if (p === "/api/pay/request" && method === "POST") {
    const u = me();
    if (!u) return sendJson(res, 401, { ok: false, error: "Faca login primeiro." });
    const plan = PLANS[String(body.plan || "")];
    if (!plan || plan.id === "premium30") return sendJson(res, 400, { ok: false, error: "Plano invalido." }); // Premium fora de venda (2026-12-20); quem ja pagou mantem acesso
    // Prioridade (Cleiton 2026-12-12): PushinPay primeiro (nome dele nao aparece
    // pro pagador, Pix direto na tela); InfinitePay e reserva se Pushin falhar/nao tiver token.
    if (pushinToken()) {
      try {
        const base = BASE_URL || ("https://" + (req.headers.host || ""));
        const j = await pushinApi("POST", "/api/pix/cashIn", { value: Math.round(plan.price * 100), webhook_url: base + "/api/pay/webhook", description: "Live Interativa TTK - plano " + plan.label, expires_in: 1800 });
        const d0 = j.data || j;
        const pay = { id: "p_" + crypto.randomBytes(8).toString("hex"), accountId: u.id, plan: plan.id, amount: plan.price, status: "aguardando pagamento", createdAt: Date.now(), decidedAt: 0, pushinId: String(d0.id || ""), auto: true };
        pay.brcode = String(d0.qr_code || d0.qrCode || d0.emv || d0.pix_code || "");
        accountsData.payments.push(pay); saveAccounts();
        let qr = String(d0.qr_code_base64 || d0.qrCodeBase64 || "");
        if (qr && !qr.startsWith("data:")) qr = "data:image/png;base64," + qr;
        if (!qr && pay.brcode) { try { if (QRCode) qr = await QRCode.toDataURL(pay.brcode, { margin: 1, width: 320 }); } catch (_) {} }
        return sendJson(res, 200, { ok: true, configured: true, payment: { id: pay.id, plan: plan.id, label: plan.label, amount: plan.price, status: pay.status, brcode: pay.brcode, qr, auto: true } });
      } catch (e) { console.log("[pushin] criar cobranca falhou:", e.message); }
    }
    if (infiniteHandle()) {
      try {
        const base = BASE_URL || ("https://" + (req.headers.host || ""));
        const pay = { id: "p_" + crypto.randomBytes(8).toString("hex"), accountId: u.id, plan: plan.id, amount: plan.price, status: "aguardando pagamento", createdAt: Date.now(), decidedAt: 0, auto: true, infinite: true };
        const infKey = String(process.env.INFINITEPAY_API_KEY || "").trim();
        const infHeaders = { "Content-Type": "application/json", Accept: "application/json" };
        const infBody = { handle: infiniteHandle(), items: [{ description: "Live Interativa TTK - plano " + plan.label, quantity: 1, price: Math.round(plan.price * 100) }], order_nsu: pay.id, redirect_url: base + "/", webhook_url: base + "/api/pay/webhook" };
        if (infKey) { infHeaders["X-Api-Key"] = infKey; infBody.options = { single_payment: true, valid_until: new Date(Date.now() + 2 * 3600 * 1000).toISOString() }; }
        const r = await fetch("https://api.checkout.infinitepay.io/links", { method: "POST", headers: infHeaders, body: JSON.stringify(infBody) });
        const j = await r.json().catch(() => ({}));
        const url = j.url || j.link || (j.data && j.data.url) || "";
        if (!r.ok || !url) throw new Error("InfinitePay " + r.status);
        pay.checkoutUrl = url;
        accountsData.payments.push(pay); saveAccounts();
        return sendJson(res, 200, { ok: true, configured: true, payment: { id: pay.id, plan: plan.id, label: plan.label, amount: plan.price, status: pay.status, checkoutUrl: url, auto: true } });
      } catch (e) { console.log("[infinite] criar link falhou:", e.message); }
    }
    const key = pixKey();
    if (!key) return sendJson(res, 200, { ok: false, configured: false, error: "Pagamento via Pix ainda nao configurado." });
    const pay = { id: "p_" + crypto.randomBytes(8).toString("hex"), accountId: u.id, plan: plan.id, amount: plan.price, status: "aguardando pagamento", createdAt: Date.now(), decidedAt: 0 };
    pay.txid = ("QL" + pay.id.slice(2, 12)).toUpperCase().replace(/[^A-Z0-9]/g, "X");
    pay.brcode = buildPixBRCode(key, plan.price, pay.txid);
    accountsData.payments.push(pay); saveAccounts();
    let qr = "";
    try { if (QRCode) qr = await QRCode.toDataURL(pay.brcode, { margin: 1, width: 320 }); } catch (_) {}
    return sendJson(res, 200, { ok: true, configured: true, payment: { id: pay.id, plan: plan.id, label: plan.label, amount: plan.price, status: pay.status, brcode: pay.brcode, qr } });
  }
  if (p === "/api/pay/webhook" && method === "POST") {
    const d0 = (body && (body.data || body)) || {};
    const pid = String(d0.id || d0.transaction_id || "");
    const pay = accountsData.payments.find((x) => x.pushinId && x.pushinId === pid);
    if (pay) { pay.lastCheck = 0; await confirmarPushin(pay); }
    const onsu = String(d0.order_nsu || "");
    const ipay = onsu && accountsData.payments.find((x) => x.id === onsu && x.infinite);
    if (ipay) { ipay.transactionNsu = String(d0.transaction_nsu || ""); ipay.slug = String(d0.slug || d0.invoice_slug || ""); saveAccounts(); await confirmarInfinite(ipay, ipay.transactionNsu, ipay.slug); }
    return sendJson(res, 200, { ok: true });
  }
  if (p === "/api/pay/history") {
    if (!adminOk(req, body)) return sendJson(res, 401, { ok: false, error: "Chave de admin errada." });
    const list = accountsData.payments.slice().reverse().map((x) => { const u2 = findUserById(x.accountId); return { id: x.id, plan: x.plan, amount: x.amount, status: x.status, createdAt: x.createdAt, decidedAt: x.decidedAt, auto: !!x.auto, name: u2 ? u2.name : "?", contact: u2 ? u2.contact : "?" }; });
    const aprovados = list.filter((x) => x.status === "aprovado");
    return sendJson(res, 200, { ok: true, totalRecebido: aprovados.reduce((a, x) => a + x.amount, 0), aprovados: aprovados.length, pendentes: list.filter((x) => x.status.startsWith("aguardando")).length, recusadosExpirados: list.filter((x) => ["recusado", "expirado", "estornado"].includes(x.status)).length, payments: list });
  }
  if (p === "/api/pay/status") {
    const u = me();
    const q = new URL(req.url, "http://x").searchParams;
    const pay = accountsData.payments.find((x) => x.id === q.get("id"));
    if (!pay) return sendJson(res, 404, { ok: false, error: "Pagamento nao encontrado." });
    if (u && pay.accountId !== u.id && !adminOk(req, body)) return sendJson(res, 403, { ok: false, error: "Sem permissao." });
    if (pay.auto && pay.status !== "aprovado" && pay.pushinId) await confirmarPushin(pay);
    // InfinitePay: a consulta da tela tambem confirma (nao so o webhook),
    // com freio de 15s para nao martelar a API a cada poll de 6s.
    if (pay.infinite && pay.status !== "aprovado" && Date.now() - (pay.lastCheck || 0) > 15000) { pay.lastCheck = Date.now(); await confirmarInfinite(pay); }
    return sendJson(res, 200, { ok: true, payment: { id: pay.id, plan: pay.plan, amount: pay.amount, status: pay.status } });
  }
  if (p === "/api/pay/confirm-return" && method === "POST") {
    // Volta do checkout InfinitePay: a URL traz order_nsu/slug/transaction_nsu.
    // Guarda e confirma direto na API (cobre webhook atrasado/perdido).
    const u = me();
    if (!u) return sendJson(res, 401, { ok: false, error: "Faca login primeiro." });
    const pay = accountsData.payments.find((x) => x.id === String(body.id || "") && x.infinite && x.accountId === u.id);
    if (!pay) return sendJson(res, 404, { ok: false, error: "Pagamento nao encontrado." });
    if (body.transaction_nsu) pay.transactionNsu = String(body.transaction_nsu);
    if (body.slug) pay.slug = String(body.slug);
    saveAccounts();
    if (pay.status !== "aprovado") await confirmarInfinite(pay, pay.transactionNsu, pay.slug);
    return sendJson(res, 200, { ok: true, payment: { id: pay.id, status: pay.status } });
  }
  if (p === "/api/pay/paid" && method === "POST") {
    const u = me();
    if (!u) return sendJson(res, 401, { ok: false, error: "Faca login primeiro." });
    const pay = accountsData.payments.find((x) => x.id === body.id && x.accountId === u.id);
    if (!pay) return sendJson(res, 404, { ok: false, error: "Pagamento nao encontrado." });
    if (pay.status === "aguardando pagamento") { pay.status = "aguardando confirmacao"; saveAccounts(); }
    return sendJson(res, 200, { ok: true, payment: { id: pay.id, status: pay.status } });
  }
  if (p === "/api/access/users") {
    if (!adminOk(req, body)) return sendJson(res, 401, { ok: false, error: "Chave de admin errada. Coloque ADMIN_KEY no Render ou deixe sem para liberar." });
    return sendJson(res, 200, { ok: true, users: accountsData.users.map((u) => ({ ...publicUser(u), ...accessStatus(u), payments: accountsData.payments.filter((x) => x.accountId === u.id).map((x) => ({ id: x.id, plan: x.plan, amount: x.amount, status: x.status, createdAt: x.createdAt })) })) });
  }
  if (p === "/api/pay/pending") {
    if (!adminOk(req, body)) return sendJson(res, 401, { ok: false, error: "Chave de admin errada." });
    return sendJson(res, 200, { ok: true, payments: accountsData.payments.filter((x) => x.status === "aguardando confirmacao" || x.status === "aguardando pagamento").map((x) => { const u = findUserById(x.accountId); return { ...x, name: u ? u.name : "?", contact: u ? u.contact : "?" }; }) });
  }
  if ((p === "/api/pay/approve" || p === "/api/pay/reject") && method === "POST") {
    if (!adminOk(req, body)) return sendJson(res, 401, { ok: false, error: "Chave de admin errada." });
    const pay = accountsData.payments.find((x) => x.id === body.id);
    if (!pay) return sendJson(res, 404, { ok: false, error: "Pagamento nao encontrado." });
    const u = findUserById(pay.accountId);
    if (p === "/api/pay/reject") { pay.status = "recusado"; pay.decidedAt = Date.now(); saveAccounts(); return sendJson(res, 200, { ok: true, payment: { id: pay.id, status: pay.status } }); }
    const plan = PLANS[pay.plan];
    if (!plan || !u) return sendJson(res, 400, { ok: false, error: "Plano ou conta invalidos." });
    pay.status = "aprovado"; pay.decidedAt = Date.now();
    const eraPremium = u.paidUntil > Date.now() && planTier(u.plan) === "premium";
    u.paidUntil = Math.max(Date.now(), u.paidUntil || 0) + plan.seconds * 1000;
    u.plan = eraPremium && plan.tier === "plus" ? u.plan : plan.id; saveAccounts();
    console.log(`[pagamento] aprovado: ${u.name} - plano ${plan.label} ate ${new Date(u.paidUntil).toISOString()}`);
    return sendJson(res, 200, { ok: true, payment: { id: pay.id, status: pay.status }, paidUntil: u.paidUntil });
  }
  if (p === "/api/access/test-set" && method === "POST") {
    if (process.env.ACCESS_TEST !== "1") return sendJson(res, 403, { ok: false, error: "Teste desativado (ACCESS_TEST != 1)." });
    const u = me();
    if (!u) return sendJson(res, 401, { ok: false, error: "Faca login primeiro." });
    u.freeUsedSec = Math.max(0, Number(body.freeUsedSec || 0)); saveAccounts();
    return sendJson(res, 200, { ok: true, user: publicUser(u), ...accessStatus(u) });
  }
  return sendJson(res, 404, { ok: false, error: "rota desconhecida" });
}

// Contagem do teste gratis NO SERVIDOR: a cada tick, cada sala com
// cliente de jogo conectado e conta em teste soma o tempo ao
// freeUsedSec da conta. Apagar os dados do navegador nao zera nada,
// porque a conta (e o tempo usado) esta no servidor. Quando o tempo
// acaba no meio da live, o servidor fecha a ligacao do jogo (o chat
// para de chegar) - sem mostrar nada de pagamento na tela do jogo.
function countUsageTick() {
  let changed = false;
  for (const room of rooms.values()) {
    const gameClients = [...room.clients].filter((ws) => ws.isGame && ws.readyState === 1);
    if (!gameClients.length) continue;
    const acc = accountByRoom(room.name);
    if (!acc) continue;
    const st = accessStatus(acc);
    const mundoClients = gameClients.filter((ws) => ws.isMundo);
    // Conta tempo gratis: em teste (qualquer jogo) ou Plus usando o
    // Mundo 3D (Plus pago nao conta nos jogos 2D).
    const contaGratis = st.status === "trial" || (st.status === "paid" && st.tier === "plus" && mundoClients.length > 0);
    if (!contaGratis) continue;
    acc.freeUsedSec = Math.min(TRIAL_SECONDS, (acc.freeUsedSec || 0) + ACCESS_TICK_MS / 1000);
    changed = true;
    if (acc.freeUsedSec >= TRIAL_SECONDS) {
      if (st.status === "trial") {
        for (const ws of gameClients) {
          try { ws.send(JSON.stringify({ type: "status", state: "error", message: "Tempo gratis de hoje (30 minutos) acabou. Amanha renova, ou escolha um plano no menu para continuar." })); } catch (_) {}
          setTimeout(() => { try { ws.close(1008, "tempo gratis acabou"); } catch (_) {} }, 300);
        }
        console.log(`[${room.name}] tempo gratis acabou para ${acc.name} - jogo travado (pagamento no menu)`);
      } else {
        // Plus: fecha so o Mundo 3D; os jogos 2D continuam liberados.
        for (const ws of mundoClients) {
          try { ws.send(JSON.stringify({ type: "status", state: "error", message: MUNDO_PREMIUM_MSG })); } catch (_) {}
          setTimeout(() => { try { ws.close(1008, "mundo3d premium"); } catch (_) {} }, 300);
        }
        console.log(`[${room.name}] Plus sem tempo gratis no Mundo 3D para ${acc.name} - Mundo travado, 2D segue`);
      }
    }
  }
  if (changed) saveAccounts();
}
setInterval(countUsageTick, ACCESS_TICK_MS);

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server });

wss.on("connection", (ws, req) => {
  const q = new URL(req.url, "http://x").searchParams;
  const name = String(q.get("room") || "").replace(/^@/, "").toLowerCase();

  if (!NAME_RE.test(name)) return ws.close(1008, "usuario invalido");
  if (!rooms.has(name) && rooms.size >= MAX_ROOMS) {
    send(ws, { type: "status", state: "error", message: "Servidor lotado" });
    return ws.close(1013);
  }

  // Se criar a sala falhar (ex: erro no construtor do conector do TikTok),
  // o cliente nunca pode ficar sem resposta: avisa o erro e fecha.
  let room;
  try {
    room = rooms.get(name) || createRoom(name);
  } catch (err) {
    console.error(`[${name}] erro ao criar sala:`, errText(err));
    send(ws, { type: "status", state: "error", message: "Erro ao conectar com o TikTok — tente de novo" });
    return ws.close(1011, "erro ao criar sala");
  }
  clearTimeout(room.idleTimer);
  if (q.get("text") === "1") room.wantsText = true;   // jogos de digitar palpites
  room.clients.add(ws);
  send(ws, { type: "atualizacao", ...atualizacaoInfo() });
  send(ws, { type: "status", state: room.status, message: room.statusMessage || undefined, retryIn: room.retryInSec || undefined });
  if (room.totalLikes > 0) send(ws, { type: "likes", totalLikeCount: room.totalLikes });
  // Tela nova (clicou Conectar / abriu o jogo) com a sala aguardando ou em
  // erro e retry longe: sondar AGORA em vez de esperar o backoff acabar —
  // é exatamente o momento em que a pessoa acabou de entrar ao vivo.
  if ((room.status === "waiting" || room.status === "error") && room.retryTimer && Date.now() - (room.lastProbeAt || 0) > 4000) {
    clearTimeout(room.retryTimer); room.retryTimer = null; room.retryInSec = 0;
    setStatus(room, "connecting");
    connectRoom(room);
  }

  ws.on("close", () => {
    room.clients.delete(ws);
    if (room.clients.size === 0) {
      room.idleTimer = setTimeout(() => destroyRoom(room), IDLE_MS);
    }
  });
  ws.on("error", () => {});
  // Cliente de jogo (o jogo aberto na live) so recebe o chat se a sala
  // estiver ligada a uma conta com teste gratis ou plano pago. O menu
  // (sem text=1) nao e travado, para o dono poder entrar e pagar.
  // Demo (?demo=1) nao abre WebSocket, entao nao e afetado.
  ws.isMundo = q.get("game") === "mundo3d";
  ws.isGame = q.get("text") === "1" || ws.isMundo;
  if (ws.isGame) {
    const acc = accountByRoom(name);
    if (ws.isMundo) {
      const ma = mundoAccess(acc);
      if (!ma.allowed) {
        send(ws, { type: "status", state: "error", message: ma.message });
        setTimeout(() => { try { ws.close(1008, "mundo3d sem acesso"); } catch (_) {} }, 300);
      }
    } else if (!acc) {
      send(ws, { type: "status", state: "error", message: "Faca login no menu e libere o acesso para usar os jogos." });
      setTimeout(() => { try { ws.close(1008, "sem acesso"); } catch (_) {} }, 300);
    } else if (accessStatus(acc).status === "expired") {
      send(ws, { type: "status", state: "error", message: "Tempo gratis de hoje (30 minutos) acabou. Amanha renova, ou escolha um plano no menu para continuar." });
      setTimeout(() => { try { ws.close(1008, "tempo gratis acabou"); } catch (_) {} }, 300);
    }
  }
});

// ---------- salas ----------
function createRoom(name) {
  const room = {
    name, conn: null, clients: new Set(), lastVote: new Map(), greeted: new Set(),
    status: "connecting", statusMessage: "", retryInSec: 0, totalLikes: 0, retries: 0, retryTimer: null, connectTimer: null, idleTimer: null, closed: false, lastProbeAt: 0, lastConnectAttemptAt: 0, intentionalDisconnect: false,
    // Contadores do que REALMENTE chegou do TikTok (para o /diag e os Logs):
    // decodedTotal conta TODOS os eventos decodificados (chat, entrada,
    // presente, contagem de espectadores, controle...). Se ele fica em 0
    // com status "connected", o push do TikTok está mudo — a ligação abriu,
    // mas nenhum evento flui. Na live de 2026-12-06 22:59 os eventos
    // CHEGARAM (26 frames, 7 decodificados, 1 chat) e mesmo assim a tela
    // mostrou 0: o "B" morreu dentro do onChat, que lia d.comment e
    // d.user.uniqueId — campos que não existem no proto cru (é
    // d.content e d.user.displayId). Ver who()/onChat() abaixo.
    stats: { connects: 0, disconnects: 0, wsFrames: 0, decodedTotal: 0, decodedByType: {}, chat: 0, chatBroadcast: 0, chatDropped: 0, member: 0, gift: 0, like: 0, follow: 0, share: 0, social: 0, giftSeen: {}, decodeErrors: 0, realEvents: 0, lastRealEventAt: null, silentRechecks: 0, lastEventAt: null, lastEventType: null, lastControlAction: null, lastWsFrameAt: null, connectedAt: null, enterRoomAt: null, lastDisconnect: null, noEventsWarning: false, connectAttempts: 0, lastProbe: null },
    watchdogTimer: null,
  };
  rooms.set(name, room);
  try {
    connectRoom(room);
  } catch (err) {
    // Não deixa uma sala quebrada no mapa: remove e repassa o erro
    // para o handler do WebSocket avisar o cliente.
    rooms.delete(name);
    throw err;
  }
  return room;
}

// ---------- diagnóstico da conexão ----------
function errText(err) {
  if (!err) return "erro desconhecido";
  if (typeof err === "string") return err;
  const parts = [];
  if (err.message) parts.push(String(err.message));
  if (err.info && err.info !== err.message) parts.push(typeof err.info === "string" ? err.info : JSON.stringify(err.info));
  if (err.code && String(err.code) !== String(err.message)) parts.push("code=" + err.code);
  return parts.join(" | ") || String(err);
}
function classifyError(err) {
  const t = errText(err).toLowerCase();
  if (t.includes("timeout") || t.includes("timed out") || t.includes("etimedout")) return "TikTok não respondeu — possível bloqueio do Render";
  if (t.includes("401") || t.includes("anonymous access") || t.includes("api key")) return "Chave Euler inválida ou expirada — crie uma nova chave grátis em eulerstream.com e coloque em SIGN_API_KEY no Render";
  if (t.includes("business plan") || t.includes("402")) return "Euler pediu plano pago para essa consulta — a assinatura do chat segue pela chave configurada";
  if (t.includes("captcha") || t.includes("sigi_state") || t.includes("blocked") || t.includes("bloque") || t.includes("403") || t.includes("forbidden")) return "TikTok bloqueou a consulta do servidor (Render) — tentando de novo";
  if (t.includes("429") || t.includes("rate limit")) return "Limite de consultas atingido (TikTok/Euler) — aguardando para tentar de novo";
  if (t.includes("sign")) return "Falha na assinatura Euler da conexão — tentando de novo";
  if (t.includes("room id") || t.includes("roomid")) return "Não consegui achar a sala da live ainda — tentando de novo";
  if (t.includes("offline") || t.includes("isn't online") || t.includes("not online")) return "Live não encontrada ou offline";
  // NUNCA mascarar erro desconhecido como "offline": era isso que fazia a
  // tela dizer "live offline" com a live no ar, escondendo o motivo real.
  return "Erro ao conectar com o TikTok — tentando de novo";
}

// Sonda "está ao vivo?" em duas fontes INDEPENDENTES em paralelo:
// HTML da página /live (SIGI_STATE) e API api-live/user/room. Se QUALQUER
// uma disser ao vivo (status != 4), está ao vivo — e devolve o roomId
// dessa fonte, para o connect() não depender da fonte atrasada.
// (A 3ª fonte da biblioteca, Euler fetchRoomId, exige plano Business —
// medido: 401 "requires a Business plan" — por isso não entra na sonda;
// quem prova de verdade é a tentativa de conexão assinada, ver abaixo.)

// Total REAL de curtidas da live, onde quer que ele venha: evento de
// curtida (totalLikeCount) ou info da sala (stats.like_count/digg_count).
// Era o bug de 2026-12-14: a tela somava so os eventos esparsos e mostrava
// 162/500 com a live ja em 2,0K curtidas.
function extractLikeTotal(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 6) return 0;
  let best = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (/^(totalLikeCount|total_like_count|like_count|digg_count|diggCount)$/.test(k)) {
      const n = Number(v); if (Number.isFinite(n) && n > best) best = n;
    } else if (v && typeof v === "object" && !/^(user|owner|anchor)$/i.test(k)) {
      const n = extractLikeTotal(v, depth + 1); if (n > best) best = n;
    }
  }
  return best;
}
function noteLikeTotal(room, total) {
  const n = Math.floor(Number(total) || 0);
  if (n > (room.totalLikes || 0)) {
    room.totalLikes = n;
    broadcast(room, { type: "likes", totalLikeCount: n });
  }
  return room.totalLikes || 0;
}

async function probeLive(conn, name) {
  const args = { webClient: conn.webClient, apiClient: conn.apiClient, uniqueId: name };
  const one = async (fn, pick) => {
    if (typeof fn !== "function") return { error: "rota indisponível nesta versão da biblioteca" };
    try {
      const r = await Promise.race([
        fn(args),
        new Promise((_, rej) => setTimeout(() => rej(new Error("probe timeout")), ISLIVE_TIMEOUT_MS)),
      ]);
      const { status, roomId, likes } = pick(r);
      return { status: status ?? null, roomId: roomId ? String(roomId) : null, likes: likes || 0, live: status != null && status !== 4 };
    } catch (err) { return { error: errText(err) }; }
  };
  const [html, api] = await Promise.all([
    one(fetchRoomInfoFromHtmlRoute, (r) => ({ status: r?.liveRoom?.status, roomId: r?.user?.roomId, likes: extractLikeTotal(r?.liveRoom) })),
    one(fetchRoomInfoFromApiLiveRoute, (r) => ({ status: r?.data?.liveRoom?.status, roomId: r?.data?.user?.roomId, likes: extractLikeTotal(r?.data?.liveRoom) })),
  ]);
  // Fallback p/ biblioteca sem as rotas individuais: fetchIsLive antigo.
  if (html.error && api.error && /indisponível/.test(html.error)) {
    try {
      const live = await Promise.race([conn.fetchIsLive(), new Promise((_, rej) => setTimeout(() => rej(new Error("isLive timeout")), ISLIVE_TIMEOUT_MS))]);
      return { live: !!live, roomId: null, sources: { fetchIsLive: { live: !!live } } };
    } catch (err) { return { live: null, roomId: null, sources: { fetchIsLive: { error: errText(err) } } }; }
  }
  const winner = [api, html].find((x) => x.live);
  const answered = [html, api].some((x) => x.status != null);
  return {
    live: winner ? true : answered ? false : null,
    roomId: winner?.roomId || api.roomId || html.roomId || null,
    totalLikes: Math.max(api.likes || 0, html.likes || 0),
    sources: { html, api },
  };
}
function probeSummary(probe) {
  const f = (x) => !x ? "?" : x.error ? "erro" : `status=${x.status}`;
  return `html:${f(probe.sources.html)} api:${f(probe.sources.api)}`;
}

// Teste de conexão usado pelo botão "Testar conexão" da página inicial e
// pelo endpoint /test: checa se a live está no ar, sem abrir sala e sem
// tocar no jogo. Devolve a versão da biblioteca + o erro real, para o
// Cleiton mandar o texto exato se ainda falhar.
async function testConnection(name) {
  const base = { room: name, connectorVersion: CONNECTOR_VERSION, declaredVersion: DECLARED_CONNECTOR, node: process.version, signApiKeySet: !!process.env.SIGN_API_KEY, proxyConfigured: !!proxyAgents, at: new Date().toISOString() };
  const conn = new TikTokLiveConnection(name, { signApiKey: process.env.SIGN_API_KEY, fetchRoomInfoOnConnect: false, ...(proxyAgents || {}) });
  try {
    const probe = await probeLive(conn, name);
    const sources = probe.sources;
    if (probe.live) return { ...base, ok: true, isLive: true, roomId: probe.roomId, sources, message: "Live no ar ✅ — dá para conectar e receber o chat", error: "" };
    if (probe.live === false) return { ...base, ok: false, isLive: false, roomId: probe.roomId, sources, message: "As fontes do TikTok ainda mostram offline — se você acabou de entrar ao vivo, aguarde alguns segundos; o botão Conectar tenta mesmo assim e fica aguardando a live aparecer", error: `sonda offline (${probeSummary(probe)})` };
    return { ...base, ok: false, isLive: null, sources, message: "Não consegui confirmar se está ao vivo (consultas ao TikTok falharam) — o botão Conectar tenta a conexão mesmo assim", error: `sonda sem resposta (${probeSummary(probe)})` };
  } catch (err) {
    return { ...base, ok: false, isLive: null, message: classifyError(err), error: errText(err) };
  } finally {
    try { conn.disconnect(); } catch (_) {}
  }
}

const REAL_EVENT_METHODS = new Set(["WebcastChatMessage","WebcastGiftMessage","WebcastMemberMessage","WebcastLikeMessage","WebcastSocialMessage","WebcastFollowMessage","WebcastShareMessage"]);
const SILENT_RECHECK_MS = 45_000; // sala conectada mas sem evento real: resondar
const SILENT_LIMIT_MS = 60_000;   // sem chat/presente/entrada/curtida por 60s = suspeita
function armSilentCheck(room, conn) {
  clearTimeout(room.watchdogTimer);
  room.watchdogTimer = setTimeout(async () => {
    room.watchdogTimer = null;
    if (room.closed || room.conn !== conn || room.status !== "connected") return;
    const lastReal = room.stats.lastRealEventAt ? Date.parse(room.stats.lastRealEventAt) : 0;
    const connectedAt = room.stats.connectedAt ? Date.parse(room.stats.connectedAt) : 0;
    if (Date.now() - Math.max(lastReal, connectedAt) < SILENT_LIMIT_MS) { armSilentCheck(room, conn); return; }
    room.stats.silentRechecks++;
    const probe = await probeLive(conn, room.name).catch(() => ({ live: null, roomId: null }));
    if (room.closed || room.conn !== conn) return;
    room.stats.lastProbe = { at: new Date().toISOString(), live: probe.live, roomId: probe.roomId, silentRecheck: true };
    const curRoomId = conn.roomId ? String(conn.roomId) : null;
    if (probe.live && probe.roomId && curRoomId && String(probe.roomId) !== curRoomId) {
      console.error(`[${room.name}] sala silenciosa era antiga (${curRoomId}); live nova e ${probe.roomId} - reconectando na sala certa`);
      room.intentionalDisconnect = true;
      try { conn.disconnect(); } catch (_) {}
      room.stats.lastRealEventAt = null;
      setStatus(room, "connecting", "Reconectando na live…");
      connectRoom(room);
      return;
    }
    if (probe.live === false) {
      console.error(`[${room.name}] conectado sem evento real e fontes dizem offline - voltando a aguardar a live aparecer`);
      room.stats.noEventsWarning = true;
      room.intentionalDisconnect = true;
      try { conn.disconnect(); } catch (_) {}
      setStatus(room, "waiting", "⏳ Aguardando a live aparecer no TikTok…");
      scheduleRetry(room, PROBE_RETRY_MS);
      return;
    }
    // Live confirmada na mesma sala mas push mudo: nao reconecta em loop
    // (cota Euler), avisa no /diag e resonda de novo depois.
    room.stats.noEventsWarning = true;
    console.error(`[${room.name}] AVISO: conectado ha ${Math.round((Date.now()-Math.max(lastReal,connectedAt))/1000)}s sem evento REAL (chat/presente/entrada/curtida); decoded=${room.stats.decodedTotal} tipos=${JSON.stringify(room.stats.decodedByType)} - push do TikTok mudo/bloqueado p/ este servidor. Veja /diag, considere TIKTOK_PROXY.`);
    armSilentCheck(room, conn);
  }, SILENT_RECHECK_MS);
}
function connectRoom(room) {
  if (room.closed) return;
  // tiktok-live-connector 2.5.0: o construtor faz `options.processInitialData ?? true`
  // sem checar se options existe, então chamar sem options quebra com
  // TypeError e a sala ficava presa em "connecting". Passar o objeto (mesmo
  // com signApiKey undefined) evita o crash. A chave de assinatura Euler
  // vai em process.env.SIGN_API_KEY no Render — sem ela o serviço de
  // assinatura retorna 401 para acesso anônimo.
  //
  // CAUSA RAIZ DA FALHA AO VIVO (dez/2026, medida com testes reais):
  // com fetchRoomInfoOnConnect:true (padrão), o connect() primeiro roda o
  // passo fetchRoomInfo, que levou 7s a 22s nos testes. O timeout antigo de
  // 15s matava TODA tentativa antes desse passo terminar, então a sala
  // nunca chegava em "connected": o jogo até rodava no botão Iniciar, mas
  // nenhum evento do chat chegava e os votos ficavam em 0 a live inteira.
  // Correção: desligar o fetchRoomInfo (não é preciso para receber o chat)
  // e checar "está ao vivo?" com fetchIsLive(), que é rápido (~3s).
  const conn = new TikTokLiveConnection(room.name, { signApiKey: process.env.SIGN_API_KEY, fetchRoomInfoOnConnect: false, ...(proxyAgents || {}) });
  room.conn = conn;

  // --- Observabilidade do conector (a parte que faltava) ---
  // O connect() do conector só prova que o websocket ABRIU — não prova que
  // o TikTok está mandando eventos. Estes ouvintes contam tudo que chega:
  conn.on("decodedData", (method, decoded) => {
    const s = room.stats;
    s.decodedTotal++;
    s.decodedByType[method] = (s.decodedByType[method] || 0) + 1;
    s.lastEventAt = new Date().toISOString();
    s.lastEventType = method;
    // A ação da mensagem de controle diz se a live acabou (action 3/4 =
    // stream encerrado/suspenso -> o próprio conector desconecta): gravar
    // separa "a live acabou" de "o websocket morreu sozinho".
    if (method === "WebcastControlMessage" && decoded && decoded.data) s.lastControlAction = decoded.data.action ?? null;
    // CORRECAO 2026-12-20 (palavra/presente nao liam): evento de CONTROLE
    // (RoomMessage, GiftPanelUpdate, LinkMicFanTicket) NAO prova live viva.
    // Antes qualquer decoded limpava o watchdog: servidor conectava numa
    // sala antiga/offline, recebia so controle, ficava "connected" para
    // sempre e nunca resondava a live nova -> chat=0 gift=0 no /diag.
    if (REAL_EVENT_METHODS.has(method)) {
      s.realEvents++; s.lastRealEventAt = s.lastEventAt;
      if (s.noEventsWarning) { s.noEventsWarning = false; console.log(`[${room.name}] eventos reais do TikTok voltaram a chegar (${method})`); }
    }
  });
  conn.on("websocketData", () => {
    room.stats.wsFrames++;
    room.stats.lastWsFrameAt = new Date().toISOString();
  });
  conn.on("websocketConnected", () => console.log(`[${room.name}] websocket do TikTok aberto (push server)`));
  conn.on("enterRoom", () => {
    room.stats.enterRoomAt = new Date().toISOString();
    console.log(`[${room.name}] entrada na sala confirmada pelo TikTok ✅ (im_enter_room)`);
  });
  // (Obs.: "messageDecodingFailed" é emitido pelo websocket interno e o
  // conector o converte em evento "error" — por isso o contador de erros
  // de decodificação vive no handler de ERROR abaixo, não aqui.)

  conn.on(WebcastEvent.CHAT, (d) => onChat(room, d));
  conn.on(WebcastEvent.GIFT, (d) => onGift(room, d));
  conn.on(WebcastEvent.MEMBER, (d) => onJoin(room, d));
  // ETAPA 6 (Mundo 3D): curtidas chegam como WebcastLikeMessage (só de
  // vez em quando, não a cada curtida — o contador do mundo3d soma o que
  // chega, por isso é aproximado, não o total exato do TikTok).
  conn.on(WebcastEvent.LIKE, (d) => onLike(room, d));
  // Seguiu/compartilhou a live (Cleiton 2026-12-15): no conector 2.5.0
  // o WebcastSocialMessage vira WebcastEvent.FOLLOW ("follow") ou
  // WebcastEvent.SHARE ("share") pelo displayText; o que nao e
  // reconhecido cai em WebcastEvent.SOCIAL ("social"). Ouvimos os tres
  // (com fallback por string se o enum mudar) e o onSocial classifica
  // + deduplica, entao o mesmo evento nunca conta duas vezes.
  const evFollow = WebcastEvent.FOLLOW || "follow";
  const evShare = WebcastEvent.SHARE || "share";
  const evSocial = WebcastEvent.SOCIAL || "social";
  conn.on(evFollow, (d) => onSocial(room, d, "follow"));
  conn.on(evShare, (d) => onSocial(room, d, "share"));
  if (evSocial !== evFollow && evSocial !== evShare) conn.on(evSocial, (d) => onSocial(room, d, ""));
  // ANTES: na desconexão só agendava o retry e o status ficava em
  // "connected" para sempre — a tela mentia "ao vivo ✅ conectado" com o
  // websocket morto. AGORA: avisa na tela e no log, com o motivo.
  conn.on(ControlEvent.DISCONNECTED, (info) => {
    if (room.intentionalDisconnect) { room.intentionalDisconnect = false; return; }
    room.stats.disconnects++;
    room.stats.lastDisconnect = { at: new Date().toISOString(), code: info && info.code, reason: info && info.reason != null ? String(info.reason) : "" };
    console.error(`[${room.name}] websocket do TikTok desconectou: code=${room.stats.lastDisconnect.code} reason=${room.stats.lastDisconnect.reason || "(vazio)"}`);
    setStatus(room, "connecting", "Conexão com o TikTok caiu — reconectando…");
    scheduleRetry(room);
  });
  if (ControlEvent.ERROR) conn.on(ControlEvent.ERROR, (e) => {
    const t = errText(e && e.exception || e);
    if (/decod/i.test(t)) room.stats.decodeErrors++;
    console.error(`[${room.name}] aviso:`, t);
  });

  setStatus(room, "connecting");
  connectRoomAsync(room, conn);
}

async function connectRoomAsync(room, conn) {
  // Sonda em duas fontes (HTML + API). Se qualquer uma disser ao vivo,
  // conecta já com o roomId dela. Se as duas disserem offline, NÃO barra
  // a conexão para sempre (era o bug: live no ar, site "offline", nenhuma
  // tentativa real): tenta conectar mesmo assim 1x a cada 45s — a
  // assinatura Euler é quem sabe a verdade — e entre tentativas fica em
  // "waiting" sondando a cada 6s, para pegar a live assim que ela
  // aparecer nas fontes (começo de live demora a propagar).
  room.lastProbeAt = Date.now();
  const probe = await probeLive(conn, room.name).catch((err) => ({ live: null, roomId: null, sources: {}, error: errText(err) }));
  if (room.closed || room.conn !== conn) return;
  room.stats.lastProbe = { at: new Date().toISOString(), live: probe.live, roomId: probe.roomId, sources: probe.sources };
  if (probe.totalLikes) noteLikeTotal(room, probe.totalLikes);
  console.log(`[${room.name}] sonda ao vivo: live=${probe.live} (${probeSummary(probe)}) roomId=${probe.roomId || "?"}`);
  let overrideOffline = false;
  if (!probe.live) {
    const sinceAttempt = Date.now() - (room.lastConnectAttemptAt || 0);
    if (sinceAttempt < CONNECT_OVERRIDE_MS) {
      setStatus(room, "waiting", "⏳ Aguardando a live aparecer no TikTok…");
      scheduleRetry(room, PROBE_RETRY_MS);
      return;
    }
    overrideOffline = true;
    console.log(`[${room.name}] fontes dizem offline, mas tentando conectar mesmo assim (assinatura Euler decide)`);
  }
  room.lastConnectAttemptAt = Date.now();
  room.stats.connectAttempts++;
  let settled = false;
  room.connectTimer = setTimeout(() => {
    if (settled || room.closed) return;
    settled = true;
    const msg = "TikTok não respondeu — possível bloqueio do Render";
    console.error(`[${room.name}] erro:`, "timeout 60s aguardando o TikTok responder", "| info:", msg);
    try { conn.disconnect(); } catch (_) {}
    setStatus(room, "error", msg);
    scheduleRetry(room);
  }, CONNECT_TIMEOUT_MS);
  conn.connect(probe.roomId || undefined)
    .then(() => {
      if (settled) return;
      settled = true; clearTimeout(room.connectTimer); room.connectTimer = null;
      room.retries = 0; room.retryInSec = 0;
      room.stats.connects++;
      room.stats.connectedAt = new Date().toISOString();
      setStatus(room, "connected");
      console.log(`[${room.name}] ao vivo ✅ conectado — chat liberado (sala ${conn.roomId || "?"})`);
      if (overrideOffline) {
        // Conectou contra as fontes: confirmar pela info da sala. Se ela
        // disser status=4 (offline de verdade), desconecta e volta a
        // aguardar — sem mentir "conectado" numa sala morta. Se a
        // consulta falhar, mantém a conexão (o cão de guarda abaixo
        // derruba se nenhum evento chegar).
        conn.fetchRoomInfo().then((info) => {
          if (room.closed || room.conn !== conn) return;
          noteLikeTotal(room, extractLikeTotal(info?.data || info));
          if (info?.data?.status === 4) {
            console.log(`[${room.name}] sala confirmada offline (status=4) — voltando a aguardar a live`);
            room.intentionalDisconnect = true;
            try { conn.disconnect(); } catch (_) {}
            setStatus(room, "waiting", "⏳ Aguardando a live aparecer no TikTok…");
            scheduleRetry(room, PROBE_RETRY_MS);
          } else {
            console.log(`[${room.name}] sala confirmada ao vivo (status=${info?.data?.status}) apesar das fontes — chat liberado ✅`);
          }
        }).catch((err) => console.error(`[${room.name}] aviso: fetchRoomInfo de confirmação falhou, mantendo conexão:`, errText(err)));
      }
      // CÃO DE GUARDA: "connected" só diz que o websocket abriu. Se em 30s
      // nenhum evento decodificado chegar (nem chat, nem entrada, nem
      // contagem de espectadores), o push está mudo — avisa no log e no
      // /diag em vez de deixar a tela mentindo "chat: 0 msgs" para sempre.
      // 30s é seguro: numa live com gente, o TikTok manda eventos de
      // espectador/controle bem antes disso. Não reconecta sozinho: cada
      // reconexão gasta a cota da chave Euler (429) e o diagnóstico é o
      // que o Cleiton precisa ver primeiro.
      armSilentCheck(room, conn);
    })
    .catch((err) => {
      if (settled) return;
      settled = true; clearTimeout(room.connectTimer); room.connectTimer = null;
      // Log completo (message + info) para aparecer nos Logs do Render.
      console.error(`[${room.name}] erro:`, errText(err));
      const msg = classifyError(err);
      if (msg === "Live não encontrada ou offline") {
        setStatus(room, "waiting", "⏳ Aguardando a live aparecer no TikTok…");
        scheduleRetry(room, PROBE_RETRY_MS);
      } else {
        setStatus(room, "error", msg);
        scheduleRetry(room);
      }
    });
}

function scheduleRetry(room, fixedWaitMs) {
  if (room.closed || room.retryTimer || room.clients.size === 0) return;
  const wait = fixedWaitMs || Math.min(30_000, 2000 * 2 ** room.retries++);
  room.retryInSec = Math.ceil(wait / 1000);
  room.retryTimer = setTimeout(() => { room.retryTimer = null; room.retryInSec = 0; connectRoom(room); }, wait);
  // Avisa o cliente quanto tempo falta, sem mudar a mensagem base do erro.
  if ((room.status === "error" || room.status === "waiting") && room.statusMessage) {
    broadcast(room, { type: "status", state: room.status, message: room.statusMessage, retryIn: room.retryInSec });
  }
}

function destroyRoom(room) {
  room.closed = true;
  clearTimeout(room.retryTimer);
  clearTimeout(room.connectTimer);
  clearTimeout(room.watchdogTimer);
  try { room.conn && room.conn.disconnect(); } catch (_) {}
  rooms.delete(room.name);
  console.log(`[${room.name}] sala encerrada`);
}

// ---------- eventos do TikTok ----------
// ATENÇÃO — formato REAL que o TikTokLiveConnection 2.5.0 entrega (classe
// nova, SEM simplificação): o objeto do evento é o proto cru.
//   - WebcastChatMessage: { content: "B", user: { displayId, nickname,
//     id, avatarLarge: { urlList: [...] } } } — NÃO tem "comment" nem
//     "uniqueId" nem "profilePictureUrl" (esses nomes só existiam na
//     classe legada, que achatava o usuário).
// O código antigo lia d.comment (undefined -> texto vazio) e
// d.user.uniqueId (undefined -> sem id) e descartava TODA mensagem real
// no `if (!w.id || !raw) return;` — mas o contador chat++ já tinha
// rodado antes, então o /diag mostrava chat:1 e a tela 0. Foi exatamente
// o que aconteceu na live de 2026-12-06 22:59: 1 WebcastChatMessage
// chegou (o "B" do CORTES MILIONÁRIO) e morreu aqui dentro. Por isso
// os testes locais passavam: o chat simulado usava o formato antigo
// ({comment, user:{uniqueId}}) e nunca o formato real do proto.
function bigAvatarVariants(s) {
  // NITIDEZ: variantes grandes do avatar (1080 -> 720 -> jpeg -> sem
  // query assinada). O jogo prova todas e fica com a MAIOR que carregar;
  // se a assinatura recusar, cai pra original.
  const out = [];
  const add = (v) => { if (v && v !== s && !out.includes(v)) out.push(v); };
  for (const sz of [1440, 1080, 720]) {
    add(s.replace(/\/aweme\/\d+x\d+\//, `/aweme/${sz}x${sz}/`));
    add(s.replace(/c5_\d+x\d+/, `c5_${sz}x${sz}`));
    add(s.replace(/cropcenter:\d+:\d+/, `cropcenter:${sz}:${sz}`));
    add(s.replace(/_\d+x\d+(?=\.)/, `_${sz}x${sz}`));
    add(s.replace(/\/(?:\d{2,4})x(?:\d{2,4})\//, `/${sz}x${sz}/`));
    add(s.replace(/~tplv-[^/]*?(?=\.(?:jpe?g|webp|png))/, (m) =>
      m.replace(/\d{2,4}x\d{2,4}/g, `${sz}x${sz}`)));
  }
  for (const v of [...out]) add(v.replace(/\.webp(?=\?|$)/, ".jpeg"));
  add(s.split("?")[0]); // sem query: alguns CDNs servem a foto cheia
  return out;
}
function picCandidates(u, d) {
  // Foto de perfil pode vir em vários campos/formatos conforme o evento:
  // avatarLarge/Medium/Thumb {urlList:[...]}, profilePictureUrl string,
  // profilePicture {url|urlList}, avatarUrl... Junta TODAS as candidatas
  // (a 1ª pode ser webp assinado expirado; o jogo tenta as outras).
  const out = [];
  const push = (v) => {
    if (!v) return;
    if (Array.isArray(v)) return v.forEach(push);
    if (typeof v === "object") { push(v.urlList); push(v.url_list); push(v.urls); push(v.url); return; }
    let s = String(v).trim();
    if (s.startsWith("//")) s = "https:" + s;
    if (/^http:\/\//i.test(s)) s = "https://" + s.slice(7); // CDN aceita https; antes http era descartado e a foto sumia
    if (/^https:\/\//i.test(s) && !out.includes(s)) out.push(s);
  };
  for (const src of [u, d]) {
    if (!src) continue;
    push(src.avatarLarge); push(src.avatarMedium); push(src.avatarThumb); push(src.avatarJpg);
    push(src.profilePictureUrl); push(src.profilePictureUrls); push(src.profilePicture);
    push(src.avatarUrl); push(src.avatar);
  }
  // Variantes grandes primeiro (o jogo escolhe a maior que carregar);
  // originais depois como reserva. pic (avatar na tela) segue a original.
  const pics = [];
  for (const u2 of out) for (const v of bigAvatarVariants(u2)) if (!pics.includes(v)) pics.push(v);
  for (const u2 of out) if (!pics.includes(u2)) pics.push(u2);
  return { pic: out[0] || "", pics: pics.slice(0, 18) };
}
function who(d) {
  const u = (d && d.user) || d || {};
  const id = u.displayId || u.idStr || u.secUid || u.id || d.uniqueId || u.uniqueId || "";
  const nick = u.nickname || d.nickname || id;
  const { pic, pics } = picCandidates(u, d);
  return { id: String(id || ""), nick: String(nick || "").slice(0, 30), pic, pics };
}

function onChat(room, d) {
  room.stats.chat++; // mensagem de chat RECEBIDA do TikTok (ainda não repassada)
  const w = who(d);
  const raw = String(d.content ?? d.comment ?? "").trim(); // proto cru: "content"
  if (!w.id || !raw) {
    room.stats.chatDropped++;
    console.log(`[${room.name}] chat descartado (sem ${!w.id ? "usuário" : "texto"}): chaves=${Object.keys(d || {}).join(",")}`);
    return;
  }
  // Normaliza o voto: "A", "a", "!a", "A!", "(b)", "c)", "B 🔥" viram
  // a letra sozinha. Formatos com palavra ("letra C", "alternativa d")
  // seguem como texto cru e o jogo reconhece com o parseVote dele.
  const vote = raw.toUpperCase().replace(/^!/, "").replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/g, "");
  const isVote = /^[A-D]$/.test(vote);
  // Repassa TUDO que couber em 40 letras (voto ou palavra), sem depender
  // de o cliente ter pedido texto livre: o portão antigo (wantsText) era
  // mais um lugar onde a mensagem se perdia — uma página em cache ou um
  // link direto sem text=1 fazia o servidor descartar "letra C" e "carro"
  // antes de chegarem no jogo. Cada jogo filtra o que é dele (o Quiz só
  // aceita A–D, o Desenho só aceita a palavra do desenho).
  if (!isVote && raw.length > 40) return;

  const now = Date.now();
  if (now - (room.lastVote.get(w.id) || 0) < MIN_GAP_MS) return;
  room.lastVote.set(w.id, now);
  if (room.lastVote.size > 5000) room.lastVote.clear();

  room.stats.chatBroadcast++;
  // Prova no log de que a mensagem saiu do servidor para as telas (só
  // apelido + 1ª letra, sem gravar o conteúdo inteiro).
  console.log(`[${room.name}] chat ${w.nick}: ${isVote ? vote : raw.slice(0, 1)} foto=${w.pic ? (()=>{try{return new URL(w.pic).hostname}catch(_){return "?"}})() : "SEM FOTO"}`);
  broadcast(room, { type: "chat", user: w.id, nick: w.nick, pic: w.pic, pics: w.pics, comment: isVote ? vote : raw });
}

function onJoin(room, d) {
  room.stats.member++;
  const w = who(d);
  if (!w.id) return;
  if (room.greeted.has(w.id)) return;           // cumprimenta cada pessoa uma vez só
  room.greeted.add(w.id);
  if (room.greeted.size > 5000) room.greeted.clear();
  broadcast(room, { type: "join", user: w.id, nick: w.nick, pic: w.pic, pics: w.pics });
}

// Presente: é repassado a TODAS as telas da sala (o mesmo evento
// {type:"gift"} chega em todos os jogos abertos da live), então cada
// jogo aplica a sua vantagem — Quiz +10s, Desenho +1 pt, Arena +50/CRIT — e a voz agradece na hora.
// ETAPA 6 (Mundo 3D): o repasse agora inclui a IDENTIFICAÇÃO do presente
// (giftId numérico e giftName como vem do TikTok), porque o mundo3d
// precisa saber QUAL presente foi enviado para escolher a animação.
// Campos no proto cru (tiktok-live-proto v2/v3): WebcastGiftMessage tem
// giftId, giftDetails: Gift { id, giftName, giftType, diamondCount },
// repeatEnd (0/1) e repeatCount. Os fallbacks legados (d.gift.*) ficam
// só por segurança — o formato que vale é o do proto.
function onGift(room, d) {
  room.stats.gift++;
  const giftId = Number(d.giftId ?? d.giftDetails?.id ?? d.gift?.id ?? NaN);
  const giftName = String(d.giftDetails?.giftName ?? d.gift?.giftName ?? d.gift?.name ?? "");
  const giftType = Number(d.giftType ?? d.giftDetails?.giftType ?? d.gift?.type ?? NaN);
  const repeatEnd = !!(d.repeatEnd ?? d.gift?.repeatEnd);
  const repeatCount = Number(d.repeatCount ?? 0);
  // Presentes em sequência (streak): o TikTok manda um evento por
  // repetição (repeatCount 1..N, repeatEnd=0) e só no fim repeatEnd=1.
  // Repassar cada repetição encheria a fila do mundo3d com o mesmo
  // presente várias vezes — só conta quando a sequência termina (ou
  // quando é presente único). A intenção já existia (giftType===1), mas
  // com o campo errado ela nunca disparava no proto cru.
  if (!repeatEnd && (giftType === 1 || repeatCount > 1)) return;
  const w = who(d);
  if (!w.id) return;
  // Valor do presente em moedas (diamondCount no proto cru): os jogos
  // novos usam as faixas 30+ / 300+ moedas (Forca revela letra/escudo,
  // Stop ponto em dobro/STOP!). Sem valor, o jogo usa só o caso base.
  // O mundo3d soma esse valor no Apoio quando ele vem.
  const coins = Number(d.diamondCount ?? d.giftDetails?.diamondCount ?? d.gift?.diamondCount ?? d.gift?.diamond_count ?? NaN);
  // Registro dos presentes que REALMENTE chegaram (para o /diag e para
  // afinar a tabela do mundo3d): giftId → nome e quantidade. Limitado a
  // 50 ids para o /diag não crescer sem fim. Os 10 primeiros também vão
  // para o log do Render, com nome e valor, para conferir na live real.
  if (Number.isFinite(giftId)) {
    const seen = room.stats.giftSeen;
    if (!seen[giftId] && Object.keys(seen).length < 50) seen[giftId] = { name: giftName || "", n: 0 };
    if (seen[giftId]) {
      seen[giftId].n++;
      if (seen[giftId].n <= 10) console.log(`[${room.name}] presente: giftId=${giftId} giftName=${giftName || "(vazio)"} coins=${Number.isFinite(coins) ? coins : "?"} de ${w.nick}`);
    }
  }
  // Quantidade da sequencia (ex.: 5 rosas = repeatCount 5 no evento
  // final): repassa para o jogo somar/revelar por unidade.
  const count = Math.max(1, Math.floor(repeatCount) || 1);
  controleRegistrarPresente(room, w, giftName, count, coins);
  broadcast(room, { type: "gift", user: w.id, nick: w.nick, pic: w.pic, pics: w.pics, count, repeatCount: count, ...(Number.isFinite(giftId) ? { giftId } : {}), ...(giftName ? { giftName } : {}), ...(Number.isFinite(coins) ? { coins } : {}) });
}

// Curtida: o evento traz likeCount (deste evento) E totalLikeCount
// (TOTAL acumulado da live). A meta usa o total real — somar so os
// eventos esparsos subcontava feio (162/500 com a live em 2,0K).
function onLike(room, d) {
  room.stats.like++;
  const w = who(d);
  // Proto v3 (conector 2.5.0): o evento vem como {count, total:"3400"} —
  // NAO likeCount/totalLikeCount (v1/v2). Era o bug de 2026-12-14:
  // somava 1 por evento esparso e mostrava 45/500 com a live em 3,4K.
  const n = Math.max(1, Number(d.count ?? d.likeCount ?? 1) || 1);
  const real = Math.max(extractLikeTotal(d), Number(d.total) || 0);
  if (real > 0) room.totalLikes = Math.max(room.totalLikes || 0, real);
  else room.totalLikes = (room.totalLikes || 0) + n;
  room.stats.totalLikes = room.totalLikes;
  broadcast(room, { type: "like", user: w.id, nick: w.nick, pic: w.pic, pics: w.pics, count: n, totalLikeCount: room.totalLikes });
}

// Seguiu / compartilhou: repassa {type:"follow"|"share"} para as telas
// da sala (mesmo padrao de chat/gift/like/join). O Caça-Palavras da
// +5 pontos (follow so na 1a vez; share 1x por rodada) — a regra de
// nao repetir fica no jogo, aqui so repassa sem duplicar o mesmo
// evento (FOLLOW/SHARE e SOCIAL podem vir os dois pelo mesmo ato).
function onSocial(room, d, kindHint) {
  room.stats.social = (room.stats.social || 0) + 1;
  let kind = kindHint || "";
  if (!kind) {
    const key = String(
      d?.common?.displayText?.key ?? d?.displayType ?? d?.action ?? d?.shareType ?? ""
    ).toLowerCase();
    if (key.includes("follow")) kind = "follow";
    else if (key.includes("share")) kind = "share";
    else return; // social nao reconhecido: nao inventa ponto
  }
  const w = who(d);
  if (!w.id) return;
  if (!room.socialSeen) room.socialSeen = new Map();
  const now = Date.now();
  const dedupeKey = kind + ":" + w.id;
  if (now - (room.socialSeen.get(dedupeKey) || 0) < 4000) return;
  room.socialSeen.set(dedupeKey, now);
  if (room.socialSeen.size > 5000) room.socialSeen.clear();
  room.stats[kind] = (room.stats[kind] || 0) + 1;
  console.log(`[${room.name}] ${kind === "follow" ? "seguiu" : "compartilhou"}: ${w.nick}`);
  broadcast(room, { type: kind, user: w.id, nick: w.nick, pic: w.pic, pics: w.pics });
}

// ---------- utilidades ----------
function setStatus(room, state, message) {
  room.status = state;
  room.statusMessage = message || "";
  if (state !== "error" && state !== "waiting") room.retryInSec = 0;
  broadcast(room, { type: "status", state, message: message || undefined, retryIn: room.retryInSec || undefined });
}
function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(room, obj) {
  const data = JSON.stringify(obj);
  for (const ws of room.clients) if (ws.readyState === 1) ws.send(data);
}

// nunca derrubar o servidor por causa de um erro de uma live
process.on("uncaughtException", (e) => console.error("erro não tratado:", e && e.message));
process.on("unhandledRejection", (e) => console.error("promessa rejeitada:", e && e.message));
process.on("SIGINT", () => { for (const r of rooms.values()) destroyRoom(r); process.exit(0); });
// Atualizacao no Render: avisa quem esta em live, fecha a ligacao com codigo
// de reinicio (os jogos reconectam sozinhos em segundos, sem recarregar a
// tela) e encerra limpo. Quem abrir depois ja pega a versao nova.
let encerrando = false;
process.on("SIGTERM", () => {
  if (encerrando) return; encerrando = true;
  manutencao = { active: true, message: "Atualizando rapidinho por trás. Continue na live: a ligação volta sozinha em segundos.", until: Date.now() + 5 * 60000 };
  avisarAtualizacao();
  setTimeout(() => {
    try { for (const ws of wss.clients) { try { ws.close(1012, "atualizando"); } catch (_) {} } } catch (_) {}
    try { server.close(() => process.exit(0)); } catch (_) { process.exit(0); }
    setTimeout(() => process.exit(0), 4000).unref();
  }, 350);
});
if (require.main === module) {
  server.listen(PORT, () => console.log(`Quiz rodando em http://localhost:${PORT}/`));
}
// Exportado só para teste local (o teste injeta eventos de chat simulados
// e confere o repasse); rodando com `node server.js` o servidor sobe normal.
module.exports = { server, rooms, atualizacaoInfo, versaoAtual, subidaResumo, APP_VERSION, APK_VERSION, armSilentCheck, REAL_EVENT_METHODS, onChat, onJoin, onGift, onLike, onSocial, extractLikeTotal, classifyError, errText, testConnection, probeLive, probeSummary, CONNECTOR_VERSION, DECLARED_CONNECTOR, PLANS, TRIAL_SECONDS, buildPixBRCode, accessStatus, mundoAccess, planTier, findUserByToken, controleSalas, controlePresentes };
