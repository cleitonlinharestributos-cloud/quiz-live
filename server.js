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
const CONNECT_TIMEOUT_MS = 60_000; // teto de segurança: o connect() com a chave Euler leva ~5s quando a live está no ar; sem chave dá 401 em ~3s. O valor antigo (15s) matava a conexão antes do conector terminar o passo lento fetchRoomInfo (medido: 7s a 22s), então a sala nunca chegava em "connected" — o jogo rodava no manual, mas nenhum voto do chat chegava.
const ISLIVE_TIMEOUT_MS = 12_000; // checagem rápida "está ao vivo?" antes de assinar o websocket
const NAME_RE = /^[a-z0-9_.]{2,24}$/;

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

// ---------- servidor HTTP (serve o jogo) ----------
const pages = { "/": "index.html", "/index.html": "index.html", "/jogo": "jogo.html", "/desenho": "desenho.html", "/bingo": "bingo.html", "/arena": "arena.html", "/pipas": "pipas.html", "/caca": "caca.html", "/forca": "forca.html", "/stop": "stop.html", "/corrida": "corrida.html" };
const server = http.createServer((req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  if (pages[p]) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    fs.createReadStream(path.join(__dirname, pages[p])).pipe(res);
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
    res.end(JSON.stringify({ now: new Date().toISOString(), connectorVersion: CONNECTOR_VERSION, declaredVersion: DECLARED_CONNECTOR, signApiKeySet: !!process.env.SIGN_API_KEY, proxyConfigured: !!proxyAgents, node: process.version, rooms: out }));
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
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    fs.createReadStream(path.join(__dirname, p.slice(1))).pipe(res);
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
    // Contadores do que REALMENTE chegou do TikTok (para o /diag e os Logs):
    // decodedTotal conta TODOS os eventos decodificados (chat, entrada,
    // presente, contagem de espectadores, controle...). Se ele fica em 0
    // com status "connected", o push do TikTok está mudo — a ligação abriu,
    // mas nenhum evento flui. Na live de 2026-12-06 22:59 os eventos
    // CHEGARAM (26 frames, 7 decodificados, 1 chat) e mesmo assim a tela
    // mostrou 0: o "B" morreu dentro do onChat, que lia d.comment e
    // d.user.uniqueId — campos que não existem no proto cru (é
    // d.content e d.user.displayId). Ver who()/onChat() abaixo.
    stats: { connects: 0, disconnects: 0, wsFrames: 0, decodedTotal: 0, decodedByType: {}, chat: 0, chatBroadcast: 0, chatDropped: 0, member: 0, gift: 0, decodeErrors: 0, lastEventAt: null, lastEventType: null, lastControlAction: null, lastWsFrameAt: null, connectedAt: null, enterRoomAt: null, lastDisconnect: null, noEventsWarning: false },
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
  if (t.includes("sign") || t.includes("blocked") || t.includes("bloque") || t.includes("403") || t.includes("429") || t.includes("forbidden") || t.includes("rate limit")) return "TikTok bloqueou a conexão do servidor (Render)";
  if (t.includes("offline") || t.includes("isn't online") || t.includes("not online")) return "Live não encontrada ou offline";
  return "Live não encontrada ou offline";
}

// Teste de conexão usado pelo botão "Testar conexão" da página inicial e
// pelo endpoint /test: checa se a live está no ar, sem abrir sala e sem
// tocar no jogo. Devolve a versão da biblioteca + o erro real, para o
// Cleiton mandar o texto exato se ainda falhar.
async function testConnection(name) {
  const base = { room: name, connectorVersion: CONNECTOR_VERSION, declaredVersion: DECLARED_CONNECTOR, node: process.version, signApiKeySet: !!process.env.SIGN_API_KEY, at: new Date().toISOString() };
  const conn = new TikTokLiveConnection(name, { signApiKey: process.env.SIGN_API_KEY, fetchRoomInfoOnConnect: false });
  try {
    const live = await Promise.race([
      conn.fetchIsLive(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("isLive timeout")), ISLIVE_TIMEOUT_MS)),
    ]);
    if (!live) return { ...base, ok: false, isLive: false, message: "Live não encontrada ou offline", error: "fetchIsLive=false (a conta existe, mas não está ao vivo agora)" };
    return { ...base, ok: true, isLive: true, message: "Live no ar ✅ — dá para conectar e receber o chat", error: "" };
  } catch (err) {
    return { ...base, ok: false, isLive: null, message: classifyError(err), error: errText(err) };
  } finally {
    try { conn.disconnect(); } catch (_) {}
  }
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
    if (s.noEventsWarning) { s.noEventsWarning = false; console.log(`[${room.name}] eventos do TikTok voltaram a chegar (${method})`); }
    clearTimeout(room.watchdogTimer); room.watchdogTimer = null;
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
  // ANTES: na desconexão só agendava o retry e o status ficava em
  // "connected" para sempre — a tela mentia "ao vivo ✅ conectado" com o
  // websocket morto. AGORA: avisa na tela e no log, com o motivo.
  conn.on(ControlEvent.DISCONNECTED, (info) => {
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
  // Checagem rápida: a live está no ar? Se não estiver, nem tenta assinar
  // o websocket (economiza a cota da chave Euler). Se a checagem falhar por
  // erro de rede, segue para o connect() mesmo assim — o Euler independe
  // da raspagem do HTML do TikTok.
  try {
    const live = await Promise.race([
      conn.fetchIsLive(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("isLive timeout")), ISLIVE_TIMEOUT_MS)),
    ]);
    if (room.closed || room.conn !== conn) return;
    if (!live) {
      console.error(`[${room.name}] erro:`, "usuário offline (fetchIsLive=false)");
      setStatus(room, "error", "Live não encontrada ou offline");
      scheduleRetry(room);
      return;
    }
  } catch (err) {
    if (room.closed || room.conn !== conn) return;
    console.error(`[${room.name}] aviso:`, "fetchIsLive falhou, tentando conectar mesmo assim:", errText(err));
  }
  // O conn.connect() pode travar para sempre sem resolver nem rejeitar
  // quando o TikTok bloqueia o IP do Render. Sem timeout a sala ficava
  // presa em "connecting" e o usuário só via "Conectando..." na tela.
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
  conn.connect()
    .then(() => {
      if (settled) return;
      settled = true; clearTimeout(room.connectTimer); room.connectTimer = null;
      room.retries = 0; room.retryInSec = 0;
      room.stats.connects++;
      room.stats.connectedAt = new Date().toISOString();
      setStatus(room, "connected");
      console.log(`[${room.name}] ao vivo ✅ conectado — chat liberado (sala ${conn.roomId || "?"})`);
      // CÃO DE GUARDA: "connected" só diz que o websocket abriu. Se em 30s
      // nenhum evento decodificado chegar (nem chat, nem entrada, nem
      // contagem de espectadores), o push está mudo — avisa no log e no
      // /diag em vez de deixar a tela mentindo "chat: 0 msgs" para sempre.
      // 30s é seguro: numa live com gente, o TikTok manda eventos de
      // espectador/controle bem antes disso. Não reconecta sozinho: cada
      // reconexão gasta a cota da chave Euler (429) e o diagnóstico é o
      // que o Cleiton precisa ver primeiro.
      const decodedAtConnect = room.stats.decodedTotal;
      clearTimeout(room.watchdogTimer);
      room.watchdogTimer = setTimeout(() => {
        room.watchdogTimer = null;
        if (room.closed || room.conn !== conn) return;
        if (room.stats.decodedTotal === decodedAtConnect) {
          room.stats.noEventsWarning = true;
          console.error(`[${room.name}] AVISO: conectado há 30s e o TikTok não mandou NENHUM evento (frames WS: ${room.stats.wsFrames}, decodificados: ${room.stats.decodedTotal}) — o push do TikTok está mudo/bloqueado para este servidor. Veja o /diag e considere TIKTOK_PROXY.`);
        }
      }, 30_000);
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
function who(d) {
  const u = (d && d.user) || d || {};
  const id = u.displayId || u.idStr || u.secUid || u.id || d.uniqueId || u.uniqueId || "";
  const nick = u.nickname || d.nickname || id;
  let pic = "";
  const av = u.avatarLarge || u.avatarMedium;
  if (av && Array.isArray(av.urlList)) pic = av.urlList[0] || "";
  else if (av && typeof av.url === "string") pic = av.url;
  else if (typeof u.profilePictureUrl === "string") pic = u.profilePictureUrl;
  else if (u.profilePicture && typeof u.profilePicture.url === "string") pic = u.profilePicture.url;
  else if (u.profilePicture && Array.isArray(u.profilePicture.url)) pic = u.profilePicture.url[0] || "";
  if (pic && !/^https:\/\//.test(pic)) pic = "";
  return { id: String(id || ""), nick: String(nick || "").slice(0, 30), pic };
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
  console.log(`[${room.name}] chat ${w.nick}: ${isVote ? vote : raw.slice(0, 1)}`);
  broadcast(room, { type: "chat", user: w.id, nick: w.nick, pic: w.pic, comment: isVote ? vote : raw });
}

function onJoin(room, d) {
  room.stats.member++;
  const w = who(d);
  if (!w.id) return;
  if (room.greeted.has(w.id)) return;           // cumprimenta cada pessoa uma vez só
  room.greeted.add(w.id);
  if (room.greeted.size > 5000) room.greeted.clear();
  broadcast(room, { type: "join", user: w.id, nick: w.nick, pic: w.pic });
}

// Presente: é repassado a TODAS as telas da sala (o mesmo evento
// {type:"gift"} chega em todos os jogos abertos da live), então cada
// jogo aplica a sua vantagem — Quiz +10s, Desenho +1 pt, Bingo bola
// extra, Arena +50/CRIT — e a voz agradece na hora.
function onGift(room, d) {
  room.stats.gift++;
  // Proto cru: o tipo do presente está em d.gift.type (ou
  // d.giftDetails.giftType no formato antigo); repeatEnd é número 0/1.
  const giftType = Number(d.giftType ?? d.giftDetails?.giftType ?? d.gift?.type ?? NaN);
  const repeatEnd = !!(d.repeatEnd ?? d.gift?.repeatEnd);
  // presentes em sequência: só conta quando a sequência termina
  if (giftType === 1 && !repeatEnd) return;
  const w = who(d);
  if (!w.id) return;
  // Valor do presente em moedas (diamondCount no proto cru): os jogos
  // novos usam as faixas 30+ / 300+ moedas (Forca revela letra/escudo,
  // Stop ponto em dobro/STOP!). Sem valor, o jogo usa só o caso base.
  const coins = Number(d.diamondCount ?? d.gift?.diamondCount ?? d.giftDetails?.diamondCount ?? d.gift?.diamond_count ?? NaN);
  broadcast(room, { type: "gift", user: w.id, nick: w.nick, pic: w.pic, ...(Number.isFinite(coins) ? { coins } : {}) });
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
if (require.main === module) {
  server.listen(PORT, () => console.log(`Quiz rodando em http://localhost:${PORT}/`));
}
// Exportado só para teste local (o teste injeta eventos de chat simulados
// e confere o repasse); rodando com `node server.js` o servidor sobe normal.
module.exports = { server, rooms, onChat, onJoin, onGift, classifyError, errText, testConnection, CONNECTOR_VERSION, DECLARED_CONNECTOR };
