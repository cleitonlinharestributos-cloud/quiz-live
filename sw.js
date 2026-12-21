/* Service worker preparado no gatilho (2026-12-20): músicas baixadas no celular.
   Páginas: rede primeiro (jogo sempre atualizado), cache só como reserva.
   Músicas (/musicas/*.mp3): cache primeiro — baixou uma vez, toca sem internet.
   Pacote 2026-12-20: este E o sw.js final (fundido com o sw.js atual do site,
   que so permitia instalar o PWA). Servidor serve /sw.js (rota ja existente)
   e /musicas/*.mp3 (rota nova no server.js do pacote). */
const CACHE_MUSICAS = "ttk-musicas-v4"; /* Modelo 2 natalino 2026-12-21: sw novo forca o aparelho a pegar a versao nova; cache de musicas mantido */
const FAIXAS = [
  "musicas/natal-sinos.mp3",
  "musicas/natal-noite.mp3",
  "musicas/animada-live.mp3",
  "musicas/festa-jogo.mp3",
  "musicas/suspense-quiz.mp3",
  "musicas/calma-fundo.mp3",
  "musicas/eletronica-animada.mp3",
  "musicas/batida-da-live.mp3",
  "musicas/festa-eletronica.mp3",
  "musicas/turbo-eletronico.mp3",
  "musicas/forro-animado.mp3",
  "musicas/xote-da-live.mp3",
  "musicas/forro-pe-de-serra.mp3",
  "musicas/pisadinha-do-jogo.mp3"
];
self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE_MUSICAS)
      .then((c) => c.addAll(FAIXAS))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    // Apaga caches velhos (paginas nunca foram cacheadas; so musicas).
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE_MUSICAS).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (/\/musicas\/[^/]+\.mp3$/.test(url.pathname)) {
    e.respondWith(
      caches.open(CACHE_MUSICAS).then((c) =>
        c.match(e.request, { ignoreSearch: true }).then((hit) => {
          if (hit) return hit;
          return fetch(e.request).then((resp) => {
            if (resp && resp.ok) c.put(e.request, resp.clone());
            return resp;
          });
        })
      )
    );
    return;
  }
  e.respondWith(fetch(e.request));
});
