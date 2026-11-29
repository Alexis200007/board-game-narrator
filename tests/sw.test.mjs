import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// sw.js chargé dans un faux navigateur : réseau d'abord, copie gardée si le réseau ne répond pas.
function charger() {
  const ecouteurs = {};
  const stock = new Map();
  let reseau = true;
  const self = {
    location: new URL("https://app.test/"),
    registration: { scope: "https://app.test/" },
    addEventListener: (t, f) => { ecouteurs[t] = f; },
    skipWaiting() {}, clients: { claim() {} },
  };
  const caches = {
    open: async () => ({ put: async (req, res) => stock.set(typeof req === "string" ? req : req.url, res) }),
    match: async (req) => stock.get(typeof req === "string" ? req : req.url),
  };
  const fetch = async (req) => {
    if (!reseau) throw new TypeError("Failed to fetch");
    const url = new URL(req.url);
    if (url.pathname === "/connexion") return { ok: true, redirected: true, type: "basic", clone() { return this; }, corps: "connexion" };
    return { ok: !url.pathname.includes("erreur"), redirected: false, type: "basic", clone() { return { ...this }; }, corps: `reseau ${url.pathname}` };
  };
  vm.runInNewContext(readFileSync(new URL("../sw.js", import.meta.url), "utf8"), { self, caches, fetch, URL });
  async function demander(chemin, { method = "GET", mode = "cors" } = {}) {
    let reponse = null, attendus = [];
    const e = { request: { url: new URL(chemin, "https://app.test/").href, method, mode }, respondWith: (p) => { reponse = p; }, waitUntil: (p) => attendus.push(p) };
    ecouteurs.fetch(e);
    if (!reponse) return null; // pas pris en charge : le navigateur fait la demande lui-même
    const r = await reponse.catch((err) => err);
    await Promise.all(attendus);
    return r;
  }
  return { demander, stock, coupe: () => { reseau = false; } };
}

test("hors connexion : l'app et l'historique viennent de la copie gardée", async () => {
  const sw = charger();
  assert.equal((await sw.demander("/js/app.js")).corps, "reseau /js/app.js");
  assert.equal((await sw.demander("/api/jeux/gloom")).corps, "reseau /api/jeux/gloom");
  await sw.demander("/", { mode: "navigate" });
  sw.coupe();
  assert.equal((await sw.demander("/js/app.js")).corps, "reseau /js/app.js");
  assert.equal((await sw.demander("/api/jeux/gloom")).corps, "reseau /api/jeux/gloom");
  assert.equal((await sw.demander("/?x=1", { mode: "navigate" })).corps, "reseau /"); // page d'accueil
  assert.ok((await sw.demander("/api/jeux/autre")) instanceof TypeError); // jamais vu : erreur normale
});

test("hors connexion : rien de privé ni de faux n'est gardé", async () => {
  const sw = charger();
  assert.equal(await sw.demander("/api/parole", { method: "POST" }), null);
  assert.equal(await sw.demander("/api/couts"), null);
  assert.equal(await sw.demander("/api/jeux/gloom/travaux"), null);
  assert.equal(await sw.demander("https://ailleurs.test/x.js"), null);
  await sw.demander("/connexion");
  await sw.demander("/erreur.js");
  assert.deepEqual([...sw.stock.keys()], []);
});
