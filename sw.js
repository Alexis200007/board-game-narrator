// Hors connexion : l'app, l'historique du jeu, les ambiances et les pages du livret déjà vus restent disponibles.
// Toujours le réseau d'abord (l'app est toujours à jour) ; la copie gardée ne sert que s'il ne répond pas.
// Les voix des cartes sont gardées par la page elle-même (js/tts.js).
const CACHE = "narrateur-app-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

const API_GARDEES = [
  /\/api\/jeux$/, // liste des jeux
  /\/api\/jeux\/[a-z0-9-]+$/, // un jeu : historique, glossaire, aide-mémoire
  /\/api\/jeux\/[a-z0-9-]+\/aide$/,
  /\/api\/jeux\/[a-z0-9-]+\/livret\/[\w-]+\/page\/\d+$/, // image d'une page citée
  /\/api\/ambiance\/\w+$/,
  /\/api\/etat$/,
];

function aGarder(url) {
  if (url.origin !== self.location.origin) return false;
  if (!url.pathname.includes("/api/")) return true; // fichiers de l'app
  return API_GARDEES.some((r) => r.test(url.pathname));
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (!aGarder(url)) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      // Jamais une page de connexion ni une erreur à la place de la vraie réponse.
      if (res.ok && !res.redirected && res.type === "basic") {
        const copie = res.clone();
        e.waitUntil(caches.open(CACHE).then((c) => c.put(req, copie)).catch(() => {}));
      }
      return res;
    } catch (err) {
      const garde = await caches.match(req);
      if (garde) return garde;
      if (req.mode === "navigate") {
        const accueil = (await caches.match(new URL("./", self.registration.scope).href)) || (await caches.match(new URL("index.html", self.registration.scope).href));
        if (accueil) return accueil;
      }
      throw err;
    }
  })());
});
