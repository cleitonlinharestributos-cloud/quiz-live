/* Service worker minimo: permite instalar como aplicativo (PWA).
   Nao guarda paginas em cache para o jogo estar sempre atualizado. */
self.addEventListener('install', (e) => { self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (e) => { e.respondWith(fetch(e.request)); });
