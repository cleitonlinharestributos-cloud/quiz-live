// Backend do Quiz do Milhão: uma "sala" por streamer.
// Cada sala abre UMA conexão com a live do TikTok, não importa quantas telas estejam abertas.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { TikTokLiveConnection, WebcastEvent, ControlEvent } = require("tiktok-live-connector");

const PORT = process.env.PORT || 8080;
const MAX_ROOMS = 50;          // limite de lives simultâneas
const IDLE_MS = 30_000;        // fecha a sala 30s depois da última tela sair
const MIN_GAP_MS = 200;        // 1 comando a cada 0,2s por usuário (anti-spam; a janela de voto é 60s)
const CONNECT_TIMEOUT_MS = 15_000; // se o TikTok não responder em 15s, desiste e avisa o motivo
const NAME_RE = /^[a-z0-9_.]{2,24}$/;

const rooms = new Map();

// ---------- servidor HTTP (serve o jogo) ----------
const pages = { "/": "index.html", "/index.html": "index.html", "/jogo": "jogo.html", "/desenho": "desenho.html", "/bingo": "bingo.html", "/roda": "roda.html", "/barata": "barata.html", "/batata": "barata.html" };
const server = http.createServer((req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  if (pages[p]) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    fs.createReadStream(path.join(__dirname, pages[p])).pipe(res);
  } else if (p === "/health") {
    res.writeHead(200).end("ok");
  } else {
    res.writeHead(404).end("not found");
  }
});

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
  send(ws, { type: "status", state: room.status, message: room.statusMessage || undefined, retryIn: room.retryInSec || undefined });

  ws.on("close", () => {
    room.clients.delete(ws);
    if (room.clients.size === 0) {
      room.idleTimer = setTimeout(() => destroyRoom(room), IDLE_MS);
    }
  });
  ws.on("error", () => {});
});

// ---------- salas ----------
function createRoom(name) {
  const room = {
    name, conn: null, clients: new Set(), lastVote: new Map(), greeted: new Set(),
    status: "connecting", statusMessage: "", retryInSec: 0, retries: 0, retryTimer: null, connectTimer: null, idleTimer: null, closed: false,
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
  if (t.includes("timeout") || t.includes("15s") || t.includes("timed out") || t.includes("etimedout")) return "TikTok não respondeu em 15s — possível bloqueio do Render";
  if (t.includes("sign") || t.includes("blocked") || t.includes("bloque") || t.includes("403") || t.includes("429") || t.includes("forbidden") || t.includes("rate limit")) return "TikTok bloqueou a conexão do servidor (Render)";
  return "Live não encontrada ou offline";
}

function connectRoom(room) {
  if (room.closed) return;
  // tiktok-live-connector 2.5.0: o construtor faz `options.processInitialData ?? true`
  // sem checar se options existe, então chamar sem options quebra com
  // TypeError e a sala ficava presa em "connecting". Passar o objeto (mesmo
  // com signApiKey undefined) evita o crash. A chave de assinatura Euler
  // vai em process.env.SIGN_API_KEY no Render — sem ela o serviço de
  // assinatura retorna 401 para acesso anônimo.
  const conn = new TikTokLiveConnection(room.name, { signApiKey: process.env.SIGN_API_KEY });
  room.conn = conn;

  conn.on(WebcastEvent.CHAT, (d) => onChat(room, d));
  conn.on(WebcastEvent.GIFT, (d) => onGift(room, d));
  conn.on(WebcastEvent.MEMBER, (d) => onJoin(room, d));
  conn.on(ControlEvent.DISCONNECTED, () => scheduleRetry(room));
  if (ControlEvent.ERROR) conn.on(ControlEvent.ERROR, (e) => console.error(`[${room.name}] aviso:`, errText(e)));

  setStatus(room, "connecting");
  // O conn.connect() pode travar para sempre sem resolver nem rejeitar
  // quando o TikTok bloqueia o IP do Render. Sem timeout a sala ficava
  // presa em "connecting" e o usuário só via "Conectando..." na tela.
  let settled = false;
  room.connectTimer = setTimeout(() => {
    if (settled || room.closed) return;
    settled = true;
    const msg = "TikTok não respondeu em 15s — possível bloqueio do Render";
    console.error(`[${room.name}] erro:`, "timeout 15s aguardando o TikTok responder", "| info:", msg);
    try { conn.disconnect(); } catch (_) {}
    setStatus(room, "error", msg);
    scheduleRetry(room);
  }, CONNECT_TIMEOUT_MS);
  conn.connect()
    .then(() => {
      if (settled) return;
      settled = true; clearTimeout(room.connectTimer); room.connectTimer = null;
      room.retries = 0; room.retryInSec = 0; setStatus(room, "connected");
    })
    .catch((err) => {
      if (settled) return;
      settled = true; clearTimeout(room.connectTimer); room.connectTimer = null;
      // Log completo (message + info) para aparecer nos Logs do Render.
      console.error(`[${room.name}] erro:`, errText(err));
      setStatus(room, "error", classifyError(err));
      scheduleRetry(room);
    });
}

function scheduleRetry(room) {
  if (room.closed || room.retryTimer || room.clients.size === 0) return;
  const wait = Math.min(30_000, 2000 * 2 ** room.retries++);
  room.retryInSec = Math.ceil(wait / 1000);
  room.retryTimer = setTimeout(() => { room.retryTimer = null; room.retryInSec = 0; connectRoom(room); }, wait);
  // Avisa o cliente quanto tempo falta, sem mudar a mensagem base do erro.
  if (room.status === "error" && room.statusMessage) {
    broadcast(room, { type: "status", state: "error", message: room.statusMessage, retryIn: room.retryInSec });
  }
}

function destroyRoom(room) {
  room.closed = true;
  clearTimeout(room.retryTimer);
  clearTimeout(room.connectTimer);
  try { room.conn && room.conn.disconnect(); } catch (_) {}
  rooms.delete(room.name);
  console.log(`[${room.name}] sala encerrada`);
}

// ---------- eventos do TikTok ----------
function who(d) {
  const u = d.user || d;
  const id = u.uniqueId || d.uniqueId;
  const nick = u.nickname || d.nickname || id;
  let pic = "";
  const pu = u.profilePicture && u.profilePicture.url;   // v2: lista de endereços
  if (Array.isArray(pu)) pic = pu[0] || "";
  else if (typeof pu === "string") pic = pu;
  else if (typeof u.profilePictureUrl === "string") pic = u.profilePictureUrl;
  if (pic && !/^https:\/\//.test(pic)) pic = "";
  return { id, nick: String(nick || "").slice(0, 30), pic };
}

function onChat(room, d) {
  const w = who(d);
  const raw = String(d.comment || "").trim();
  if (!w.id || !raw) return;
  const vote = raw.toUpperCase().replace(/^!/, "").replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/g, ""); // "A!", "(B)" também valem como voto
  const isVote = /^[A-D]$/.test(vote);
  // texto livre só é repassado para jogos de palpite (Adivinha o Desenho)
  if (!isVote && !(room.wantsText && raw.length <= 40)) return;

  const now = Date.now();
  if (now - (room.lastVote.get(w.id) || 0) < MIN_GAP_MS) return;
  room.lastVote.set(w.id, now);
  if (room.lastVote.size > 5000) room.lastVote.clear();

  broadcast(room, { type: "chat", user: w.id, nick: w.nick, pic: w.pic, comment: isVote ? vote : raw });
}

function onJoin(room, d) {
  const w = who(d);
  if (!w.id) return;
  if (room.greeted.has(w.id)) return;           // cumprimenta cada pessoa uma vez só
  room.greeted.add(w.id);
  if (room.greeted.size > 5000) room.greeted.clear();
  broadcast(room, { type: "join", user: w.id, nick: w.nick, pic: w.pic });
}

function onGift(room, d) {
  // presentes em sequência: só conta quando a sequência termina
  if (d.giftType === 1 && !d.repeatEnd) return;
  const w = who(d);
  broadcast(room, { type: "gift", user: w.id, nick: w.nick, pic: w.pic });
}

// ---------- utilidades ----------
function setStatus(room, state, message) {
  room.status = state;
  room.statusMessage = message || "";
  if (state !== "error") room.retryInSec = 0;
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
server.listen(PORT, () => console.log(`Quiz rodando em http://localhost:${PORT}/`));
