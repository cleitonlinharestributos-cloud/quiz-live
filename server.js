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
const MIN_GAP_MS = 500;        // 1 voto a cada 0,5s por usuário
const NAME_RE = /^[a-z0-9_.]{2,24}$/;

const rooms = new Map();

// ---------- servidor HTTP (serve o jogo) ----------
const pages = { "/": "index.html", "/index.html": "index.html", "/jogo": "jogo.html", "/desenho": "desenho.html", "/bingo": "bingo.html", "/roda": "roda.html" };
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

  const room = rooms.get(name) || createRoom(name);
  clearTimeout(room.idleTimer);
  if (q.get("text") === "1") room.wantsText = true;   // jogos de digitar palpites
  room.clients.add(ws);
  send(ws, { type: "status", state: room.status });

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
    status: "connecting", retries: 0, retryTimer: null, idleTimer: null, closed: false,
  };
  rooms.set(name, room);
  connectRoom(room);
  return room;
}

function connectRoom(room) {
  if (room.closed) return;
  const conn = new TikTokLiveConnection(room.name);
  room.conn = conn;

  conn.on(WebcastEvent.CHAT, (d) => onChat(room, d));
  conn.on(WebcastEvent.GIFT, (d) => onGift(room, d));
  conn.on(WebcastEvent.MEMBER, (d) => onJoin(room, d));
  conn.on(ControlEvent.DISCONNECTED, () => scheduleRetry(room));
  if (ControlEvent.ERROR) conn.on(ControlEvent.ERROR, (e) => console.error(`[${room.name}] aviso:`, e && (e.message || e.info || e)));

  setStatus(room, "connecting");
  conn.connect()
    .then(() => { room.retries = 0; setStatus(room, "connected"); })
    .catch((err) => {
      console.error(`[${room.name}] erro:`, err && err.message);
      setStatus(room, "error", "Live não encontrada ou offline");
      scheduleRetry(room);
    });
}

function scheduleRetry(room) {
  if (room.closed || room.retryTimer || room.clients.size === 0) return;
  const wait = Math.min(30_000, 2000 * 2 ** room.retries++);
  room.retryTimer = setTimeout(() => { room.retryTimer = null; connectRoom(room); }, wait);
}

function destroyRoom(room) {
  room.closed = true;
  clearTimeout(room.retryTimer);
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
  const vote = raw.toUpperCase().replace(/^!/, "");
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
  broadcast(room, { type: "status", state, message });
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
