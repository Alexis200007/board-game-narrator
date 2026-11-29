import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandler } from "../server/app.mjs";
import { createStore } from "../server/store.mjs";
import { createAudioCache } from "../server/audio-cache.mjs";
import { PDFDocument, StandardFonts } from "pdf-lib";

async function makePdf(pages) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const page = doc.addPage([612, 792]);
    if (text) page.drawText(text, { x: 50, y: 700, size: 12, font });
  }
  return Buffer.from(await doc.save());
}

const carte = (texte, extra = {}) => ({
  type: "histoire",
  texte_original: "x",
  segments: [{ role: "narrateur", personnage: "", genre: "inconnu", ton: "", texte_fr: texte }],
  glossaire: [],
  ambiance: "aucune",
  ...extra,
});

async function withApp(opts, fn) {
  const dir = mkdtempSync(join(tmpdir(), "narrateur-"));
  const store = createStore(dir);
  const audioCache = createAudioCache(join(dir, "audio"));
  const srv = createServer(createHandler({ root: process.cwd(), store, audioCache, ...opts }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const api = async (path, init = {}) => {
    const res = await fetch(base + path, init);
    const type = res.headers.get("content-type") || "";
    return { status: res.status, body: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  const post = (path, obj) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) });
  try { await fn({ api, post, store, base }); } finally { srv.closeAllConnections?.(); srv.close(); }
}

test("jeux : créer puis lister", async () => {
  await withApp({}, async ({ api, post }) => {
    const c = await post("/api/jeux", { nom: "Gloomhaven" });
    assert.equal(c.status, 200);
    assert.equal(c.body.id, "gloomhaven");
    const l = await api("/api/jeux");
    assert.deepEqual(l.body.jeux.map((j) => j.nom), ["Gloomhaven"]);
    assert.equal((await api("/api/jeux/inconnu")).status, 404);
    assert.equal((await post("/api/jeux", { nom: "  " })).status, 400);
  });
});

test("analyser avec un jeu : glossaire transmis, carte enregistrée, glossaire fusionné", async () => {
  const seen = [];
  const runClaude = async (b64, model, glossaire) => {
    seen.push(glossaire);
    return { ok: true, data: carte("Piochez.", { glossaire: [{ en: "Exhaust", fr: "Épuiser" }, { en: "Loot", fr: "AUTRE" }] }) };
  };
  await withApp({ runClaude }, async ({ api, post, store }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    await store.update(jeu.id, (g) => { g.glossaire.Loot = "Butin"; return g; });
    const r = await api(`/api/analyser?jeu=${jeu.id}&partie=${jeu.groupes[0].parties[0].id}`, { method: "POST", body: "img" });
    assert.equal(r.status, 200);
    assert.deepEqual(seen[0], { Loot: "Butin" });
    const g = (await api(`/api/jeux/${jeu.id}`)).body;
    assert.equal(g.glossaire.Exhaust, "Épuiser");
    assert.equal(g.glossaire.Loot, "Butin", "une traduction existante n'est jamais remplacée");
    assert.equal(g.groupes[0].parties[0].cartes.length, 1);
    assert.equal(g.groupes[0].parties[0].cartes[0].analyse.segments[0].texte_fr, "Piochez.");
  });
});

test("glossaire : retirer une entrée", async () => {
  await withApp({}, async ({ api, post, store }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    await store.update(jeu.id, (g) => { g.glossaire["Attack Modifier"] = "Modificateur"; return g; });
    const r = await api(`/api/jeux/${jeu.id}/glossaire/${encodeURIComponent("Attack Modifier")}`, { method: "DELETE" });
    assert.equal(r.status, 200);
    assert.deepEqual((await api(`/api/jeux/${jeu.id}`)).body.glossaire, {});
  });
});

test("personnages : voix enregistrées dans le jeu", async () => {
  await withApp({}, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    await api(`/api/jeux/${jeu.id}/personnages`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ groupe: jeu.groupes[0].id, assigned: { elara: "V1" }, counters: { homme: 0, femme: 1 } }) });
    assert.deepEqual((await api(`/api/jeux/${jeu.id}`)).body.groupes[0].personnages, { assigned: { elara: "V1" }, counters: { homme: 0, femme: 1 } });
  });
});

test("livret : photo lue par Claude", async () => {
  const calls = [];
  const runTask = async (opts) => { calls.push(opts); return { ok: true, text: "COMBAT RULES\nEach hero attacks once." }; };
  await withApp({ runTask }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    const r1 = await api(`/api/jeux/${jeu.id}/livret?titre=Page%201`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: "img" });
    assert.equal(r1.status, 200);
    assert.equal(calls[0].content[0].type, "image");
    const g = (await api(`/api/jeux/${jeu.id}`)).body;
    assert.deepEqual(g.livret.map((p) => p.titre), ["Page 1"]);
    assert.equal(g.livret[0].texte, undefined, "le texte complet du livret n'est pas renvoyé à la page");
    const del = await api(`/api/jeux/${jeu.id}/livret/${g.livret[0].id}`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal((await api(`/api/jeux/${jeu.id}`)).body.livret.length, 0);
  });
});

test("livret PDF : texte lu sur place, pages sans texte envoyées à Claude, en arrière-plan", async () => {
  const calls = [];
  const runTask = async (opts) => { calls.push(opts); return { ok: true, text: "SCANNED PAGE TEXT" }; };
  await withApp({ runTask }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    const pdf = await makePdf(["COMBAT RULES Each hero may attack once per turn during the fight.", "", "SETUP Shuffle the monster deck and place it near the board."]);
    const r = await api(`/api/jeux/${jeu.id}/livret?titre=Livret`, { method: "POST", headers: { "Content-Type": "application/pdf" }, body: pdf });
    assert.equal(r.status, 202);
    let travail;
    for (let i = 0; i < 250; i++) { // jusqu'à 10 s : la lecture du PDF est plus lente quand toute la suite tourne
      travail = (await api(`/api/jeux/${jeu.id}/travaux`)).body.travaux.find((t) => t.id === r.body.travail);
      if (travail.etat !== "en cours") break;
      await new Promise((res) => setTimeout(res, 40));
    }
    assert.equal(travail.etat, "fini", travail.erreur || "");
    assert.equal(travail.faites, 3);
    assert.equal(travail.total, 3);
    assert.equal(calls.length, 1, "seule la page vide part à Claude");
    assert.equal(calls[0].content[0].type, "document");
    const g = (await api(`/api/jeux/${jeu.id}`)).body;
    assert.deepEqual(g.livret.map((p) => p.titre), ["Livret, p. 1", "Livret, p. 2", "Livret, p. 3"]);
  });
});

test("livret PDF illisible : erreur immédiate", async () => {
  await withApp({ runTask: async () => ({ ok: true, text: "x" }) }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    const r = await api(`/api/jeux/${jeu.id}/livret?titre=X`, { method: "POST", headers: { "Content-Type": "application/pdf" }, body: "pas un pdf" });
    assert.equal(r.status, 400);
    assert.match(r.body.erreur, /PDF/);
  });
});

test("question : livret, glossaire et dernière carte envoyés ; discussion enregistrée", async () => {
  const calls = [];
  const runTask = async (opts) => { calls.push(opts); return { ok: true, text: opts.system.includes("Recopie") ? "COMBAT RULES" : "Non, il ne peut pas." }; };
  const runClaude = async () => ({ ok: true, data: carte("Le héros est épuisé.") });
  await withApp({ runTask, runClaude }, async ({ api, post, store }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    const partie = jeu.groupes[0].parties[0].id;
    await store.update(jeu.id, (g) => { g.glossaire.Exhaust = "Épuiser"; return g; });
    await api(`/api/jeux/${jeu.id}/livret?titre=Combat`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: "img" });
    await api(`/api/analyser?jeu=${jeu.id}&partie=${partie}`, { method: "POST", body: "img" });
    const r = await post(`/api/jeux/${jeu.id}/question`, { partie, question: "Un héros épuisé peut-il attaquer ?" });
    assert.equal(r.status, 200);
    assert.equal(r.body.reponse, "Non, il ne peut pas.");
    const q = calls.at(-1).content[0].text;
    assert.match(q, /COMBAT RULES/);
    assert.match(q, /Exhaust → Épuiser/);
    assert.match(q, /Le héros est épuisé\./);
    assert.match(q, /Un héros épuisé peut-il attaquer \?/);
    assert.equal(calls.at(-1).effort, "medium");
    const disc = (await api(`/api/jeux/${jeu.id}`)).body.groupes[0].parties[0].discussion;
    assert.deepEqual(disc.map((m) => m.role), ["joueur", "aide"]);
    assert.equal((await post(`/api/jeux/${jeu.id}/question`, { partie, question: " " })).status, 400);
  });
});

test("résumé : 409 sans partie précédente, sinon texte enregistré", async () => {
  const calls = [];
  const runTask = async (opts) => { calls.push(opts); return { ok: true, text: "Précédemment… Les héros ont fui le dragon." }; };
  const runClaude = async () => ({ ok: true, data: carte("Le dragon rugit.") });
  await withApp({ runTask, runClaude }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    assert.equal((await post(`/api/jeux/${jeu.id}/resume`, {})).status, 409);
    assert.equal(calls.length, 0);
    await api(`/api/analyser?jeu=${jeu.id}&partie=${jeu.groupes[0].parties[0].id}`, { method: "POST", body: "img" });
    const p2 = await post(`/api/jeux/${jeu.id}/parties`, {});
    assert.equal(p2.status, 200);
    const r = await post(`/api/jeux/${jeu.id}/resume`, {});
    assert.equal(r.status, 200);
    assert.match(r.body.texte, /^Précédemment/);
    assert.match(calls[0].content[0].text, /Le dragon rugit\./);
    const g = (await api(`/api/jeux/${jeu.id}`)).body;
    assert.equal(g.groupes[0].parties.at(-1).resume, r.body.texte);
  });
});

test("parole : mise en cache, une seule génération", async () => {
  let n = 0;
  const tts = { speak: async () => { n++; return Buffer.from([1, 2]); } };
  await withApp({ tts }, async ({ post }) => {
    const a = await post("/api/parole", { text: "Bonjour", voiceId: "V" });
    const b = await post("/api/parole", { text: "Bonjour", voiceId: "V" });
    assert.deepEqual([...a.body], [1, 2]);
    assert.deepEqual([...b.body], [1, 2]);
    assert.equal(n, 1);
  });
});

test("ambiance : générée une fois, inconnue refusée, échec signalé", async () => {
  let n = 0;
  const tts = { ambiance: async () => { n++; return Buffer.from([5]); } };
  await withApp({ tts }, async ({ api }) => {
    assert.deepEqual([...(await api("/api/ambiance/foret")).body], [5]);
    assert.deepEqual([...(await api("/api/ambiance/foret")).body], [5]);
    assert.equal(n, 1);
    assert.equal((await api("/api/ambiance/disco")).status, 404);
    assert.equal((await api("/api/ambiance/aucune")).status, 404);
  });
  const broken = { ambiance: async () => { throw Object.assign(new Error("x"), { statusCode: 429 }); } };
  await withApp({ tts: broken }, async ({ api }) => {
    assert.equal((await api("/api/ambiance/mer")).status, 502);
  });
});

test("groupes : création, historiques et résumés séparés", async () => {
  const runClaude = async () => ({ ok: true, data: carte("Le dragon rugit.") });
  const runTask = async () => ({ ok: true, text: "Précédemment… Le dragon a rugi." });
  await withApp({ runClaude, runTask }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    const a = jeu.groupes[0];
    assert.equal((await post(`/api/jeux/${jeu.id}/groupes`, { nom: "  " })).status, 400);
    const b = (await post(`/api/jeux/${jeu.id}/groupes`, { nom: "Les cousins" })).body;
    assert.equal(b.nom, "Les cousins");
    assert.equal(b.parties.length, 1);

    await api(`/api/analyser?jeu=${jeu.id}&groupe=${b.id}&partie=${b.parties[0].id}`, { method: "POST", body: "img" });
    let g = (await api(`/api/jeux/${jeu.id}`)).body;
    assert.equal(g.groupes.find((x) => x.id === a.id).parties[0].cartes.length, 0, "rien dans le groupe A");
    assert.equal(g.groupes.find((x) => x.id === b.id).parties[0].cartes.length, 1);

    // Nouvelle partie pour le groupe B seulement ; le résumé du groupe A reste impossible.
    await post(`/api/jeux/${jeu.id}/parties`, { groupe: b.id });
    assert.equal((await post(`/api/jeux/${jeu.id}/resume`, { groupe: a.id })).status, 409);
    const r = await post(`/api/jeux/${jeu.id}/resume`, { groupe: b.id });
    assert.equal(r.status, 200);
    g = (await api(`/api/jeux/${jeu.id}`)).body;
    assert.equal(g.groupes.find((x) => x.id === a.id).parties.length, 1);
    assert.equal(g.groupes.find((x) => x.id === b.id).parties.length, 2);
    assert.equal((await api("/api/jeux")).body.jeux[0].groupes, 2);
  });
});

test("groupes : renommer", async () => {
  await withApp({}, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    const r = await api(`/api/jeux/${jeu.id}/groupes/${jeu.groupes[0].id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ nom: "Les amis du jeudi" }) });
    assert.equal(r.status, 200);
    assert.equal((await api(`/api/jeux/${jeu.id}`)).body.groupes[0].nom, "Les amis du jeudi");
  });
});

test("question en direct : morceaux envoyés au fil de l'eau, réponse finale enregistrée", async () => {
  const runTask = async (opts) => {
    opts.onText?.("Non, ");
    opts.onText?.("il ne peut pas.");
    return { ok: true, text: "Non, il ne peut pas." };
  };
  // Appel brut pour lire le flux ligne par ligne.
  const dir = (await import("node:fs")).mkdtempSync(join(tmpdir(), "narrateur-"));
  const store = createStore(dir);
  const srv = createServer(createHandler({ root: process.cwd(), store, runTask }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const jeu = await store.createGame("Flux");
    const res = await fetch(`${base}/api/jeux/${jeu.id}/question?flux=1`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: "Épuisé, j'attaque ?" }) });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /ndjson/);
    const lignes = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lignes.filter((l) => l.morceau).map((l) => l.morceau), ["Non, ", "il ne peut pas."]);
    assert.deepEqual(lignes.at(-1), { fin: true, reponse: "Non, il ne peut pas." });
    const g = await store.getGame(jeu.id);
    assert.deepEqual(g.groupes[0].parties[0].discussion.map((m) => m.texte), ["Épuisé, j'attaque ?", "Non, il ne peut pas."]);
  } finally { srv.close(); }
});

test("question en direct : erreur envoyée dans le flux", async () => {
  const dir = (await import("node:fs")).mkdtempSync(join(tmpdir(), "narrateur-"));
  const store = createStore(dir);
  const srv = createServer(createHandler({ root: process.cwd(), store, runTask: async () => ({ ok: false, erreur: "Limite d'usage Claude atteinte." }) }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const jeu = await store.createGame("Flux");
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/jeux/${jeu.id}/question?flux=1`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: "x" }) });
    const lignes = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lignes.at(-1), { erreur: "Limite d'usage Claude atteinte." });
    assert.equal((await store.getGame(jeu.id)).groupes[0].parties[0].discussion.length, 0, "rien d'enregistré en cas d'erreur");
  } finally { srv.close(); }
});

test("transcription : son envoyé avec les termes du glossaire, rien gardé", async () => {
  const appels = [];
  const tts = { transcribe: async (...a) => { appels.push(a); return "Un héros épuisé ?"; } };
  await withApp({ tts }, async ({ api, store }) => {
    const jeu = await store.createGame("Vocal");
    await store.update(jeu.id, (j) => { j.glossaire = { Exhausted: "Épuisé", "un terme bien trop long pour être envoyé tel quel": "X" }; return j; });
    const envoyer = (body) => api(`/api/jeux/${jeu.id}/transcription`, { method: "POST", headers: { "Content-Type": "audio/mp4" }, body });
    assert.deepEqual(await envoyer(Buffer.from([1, 2])), { status: 200, body: { texte: "Un héros épuisé ?" } });
    assert.deepEqual([...appels[0][0]], [1, 2]);
    assert.equal(appels[0][1], "audio/mp4");
    assert.deepEqual(appels[0][2], ["Exhausted", "Épuisé", "X"]);
    assert.equal((await envoyer(Buffer.alloc(0))).status, 400);
    assert.equal((await store.getGame(jeu.id)).groupes[0].parties[0].discussion.length, 0);
  });
});

test("transcription : sans ElevenLabs, 503 ; erreur ElevenLabs, 502", async () => {
  const enPanne = { transcribe: async () => { throw Object.assign(new Error(), { statusCode: 429 }); } };
  for (const [tts, status] of [[null, 503], [enPanne, 502]]) {
    await withApp({ tts }, async ({ api, store }) => {
      const jeu = await store.createGame("Vocal");
      assert.equal((await api(`/api/jeux/${jeu.id}/transcription`, { method: "POST", body: Buffer.from([1]) })).status, status);
    });
  }
});

test("question vocale : consigne orale et effort réduit", async () => {
  const taches = [];
  await withApp({ runTask: async (t) => { taches.push(t); return { ok: true, text: "Oui." }; } }, async ({ post, store }) => {
    const jeu = await store.createGame("Vocal");
    await post(`/api/jeux/${jeu.id}/question`, { question: "x", vocal: true });
    await post(`/api/jeux/${jeu.id}/question`, { question: "x" });
    assert.match(taches[0].system, /voix haute/);
    assert.equal(taches[0].effort, "low");
    assert.doesNotMatch(taches[1].system, /voix haute/);
    assert.equal(taches[1].effort, "medium");
  });
});

async function attendre(fn) {
  for (let i = 0; i < 100; i++) {
    const r = await fn();
    if (r) return r;
    await new Promise((ok) => setTimeout(ok, 10));
  }
  throw new Error("trop long");
}

test("aide-mémoire : préparé en arrière-plan, une seule fois, puis périmé si le livret change", async () => {
  const vus = [];
  let repondre;
  const runTask = (o) => { vus.push(o); return new Promise((ok) => { repondre = ok; }); };
  await withApp({ runTask }, async ({ api, post, store }) => {
    await post("/api/jeux", { nom: "Catan" });
    assert.equal((await post("/api/jeux/catan/aide", {})).status, 409); // pas de livret
    await store.update("catan", (j) => { j.livret.push({ id: "p1", titre: "P1", texte: "Roll the dice." }); j.glossaire = { robber: "voleur" }; return j; });
    assert.equal((await post("/api/jeux/catan/aide", {})).status, 202);
    assert.equal((await post("/api/jeux/catan/aide", {})).status, 202);
    assert.equal(vus.length, 1);
    assert.match(vus[0].content[0].text, /Roll the dice[\s\S]*robber → voleur/);
    assert.equal(vus[0].expect, "json");
    assert.equal((await api("/api/jeux/catan/aide")).body.etat, "en cours");
    repondre({ ok: true, data: { sections: [{ titre: "Ton tour", etapes: true, points: ["Lance les dés.", " "] }, { titre: "Vide", etapes: false, points: [] }] } });
    const r = await attendre(async () => { const { body } = await api("/api/jeux/catan/aide"); return body.etat === "fini" && body; });
    assert.deepEqual(r.aide.sections, [{ titre: "Ton tour", etapes: true, points: ["Lance les dés."] }]);
    assert.equal(r.aide.perime, false);
    await store.update("catan", (j) => { j.livret.push({ id: "p2", titre: "P2", texte: "x" }); return j; });
    assert.equal((await api("/api/jeux/catan")).body.aide.perime, true);
  });
});

test("aide-mémoire : une erreur est signalée et l'ancien est gardé", async () => {
  await withApp({ runTask: async () => ({ ok: false, erreur: "Limite" }) }, async ({ api, post, store }) => {
    await post("/api/jeux", { nom: "Catan" });
    const sections = [{ titre: "T", etapes: false, points: ["a"] }];
    await store.update("catan", (j) => { j.livret.push({ id: "p1", titre: "P1", texte: "x" }); j.aide = { sections, date: "d", version: "p1" }; return j; });
    await post("/api/jeux/catan/aide", {});
    const r = await attendre(async () => { const { body } = await api("/api/jeux/catan/aide"); return body.etat === "erreur" && body; });
    assert.equal(r.erreur, "Limite");
    assert.deepEqual(r.aide.sections, sections);
  });
});

test("groupes : suppression avec copie de secours ; le dernier groupe reste", async () => {
  await withApp({}, async ({ api, post, store }) => {
    const jeu = (await post("/api/jeux", { nom: "Groupes" })).body;
    const b = (await post(`/api/jeux/${jeu.id}/groupes`, { nom: "Cousins" })).body;
    const copies = [];
    const vraie = store.corbeille;
    store.corbeille = async (...a) => { copies.push(a[1].nom); return vraie(...a); };
    const suppr = (g) => api(`/api/jeux/${jeu.id}/groupes/${g}`, { method: "DELETE" });
    assert.equal((await suppr("absent")).status, 404);
    assert.equal((await suppr(b.id)).status, 200);
    assert.deepEqual(copies, ["Cousins"]);
    const restants = (await store.getGame(jeu.id)).groupes;
    assert.deepEqual(restants.map((g) => g.id), [jeu.groupes[0].id]);
    assert.equal((await suppr(restants[0].id)).status, 409);
  });
});

test("anglais : glossaire, aide et voix séparés du français", async () => {
  const recus = [];
  const runTask = async (o) => { recus.push(o); return { ok: true, text: "Yes." }; };
  await withApp({ runTask }, async ({ api, post, store }) => {
    const en = { headers: { "X-Langue": "en", "Content-Type": "application/json" } };
    const jeu = (await post("/api/jeux", { nom: "Deux langues" })).body;
    await store.update(jeu.id, (g) => { g.glossaire = { Exhaust: "Épuiser" }; g.glossaireEn = { Erschöpfen: "Exhaust" }; return g; });
    const vueEn = (await api(`/api/jeux/${jeu.id}`, en)).body, vueFr = (await api(`/api/jeux/${jeu.id}`)).body;
    assert.deepEqual(vueEn.glossaire, { Erschöpfen: "Exhaust" });
    assert.deepEqual(vueFr.glossaire, { Exhaust: "Épuiser" });
    assert.ok(!("glossaireEn" in vueFr));
    await api(`/api/jeux/${jeu.id}/personnages`, { method: "PUT", ...en, body: JSON.stringify({ groupe: "", assigned: { orc: "v1" } }) });
    assert.deepEqual((await api(`/api/jeux/${jeu.id}`)).body.groupes[0].personnages, {});
    assert.equal((await api(`/api/jeux/${jeu.id}`, en)).body.groupes[0].personnages.assigned.orc, "v1");
    await api(`/api/jeux/${jeu.id}/question`, { method: "POST", ...en, body: JSON.stringify({ question: "How many dice?" }) });
    assert.match(recus[0].system, /Answer in English/);
    assert.match(recus[0].content[0].text, /PLAYER'S QUESTION/);
  });
});

test("FAQ, extensions et règles maison : choisies par groupe, toujours étiquetées", async () => {
  const calls = [];
  let texteLivret = "";
  const runTask = async (opts) => {
    calls.push(opts);
    if (opts.system.includes("Recopie")) return { ok: true, text: texteLivret };
    return { ok: true, text: "Officiellement, une carte. Avec votre règle maison, deux.\n[[M1]]\n[[L1 | draw one card]]" };
  };
  await withApp({ runTask }, async ({ api, post, store }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    const g1 = jeu.groupes[0].id;
    const g2 = (await post(`/api/jeux/${jeu.id}/groupes`, { nom: "Cousins" })).body.id;
    const page = (titre, query) => { texteLivret = titre.toUpperCase(); return api(`/api/jeux/${jeu.id}/livret?titre=${titre}${query}`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: "img" }); };
    await page("Base", "");
    await page("Faq", "&genre=faq");
    const ext = (await post(`/api/jeux/${jeu.id}/extensions`, { nom: "Les Profondeurs", groupe: g1 })).body;
    assert.equal((await post(`/api/jeux/${jeu.id}/extensions`, { nom: " " })).status, 400);
    await page("Abysses", `&extension=${ext.id}`);
    await page("Inconnue", "&extension=nexistepas"); // extension inconnue : jeu de base

    const vue = (await api(`/api/jeux/${jeu.id}`)).body;
    assert.deepEqual(vue.livret.map((p) => [p.titre, p.genre || "", p.extension || ""]), [["Base", "", ""], ["Faq", "faq", ""], ["Abysses", "", ext.id], ["Inconnue", "", ""]]);
    assert.deepEqual(vue.extensions, [ext]);
    assert.deepEqual(vue.groupes.find((g) => g.id === g1).extensions, [ext.id]); // active pour le groupe qui l'a créée
    assert.equal(vue.groupes.find((g) => g.id === g2).extensions, undefined);

    assert.equal((await post(`/api/jeux/${jeu.id}/maison`, { groupe: g1, texte: "  " })).status, 400);
    const regle = (await post(`/api/jeux/${jeu.id}/maison`, { groupe: g1, texte: "On pioche deux cartes." })).body;

    // Groupe 1 : extension et règle maison ; la FAQ passe en premier.
    const r = await post(`/api/jeux/${jeu.id}/question`, { groupe: g1, question: "Combien de cartes ?" });
    const q = calls.at(-1).content[0].text;
    assert.ok(q.indexOf("FAQ / ERRATA OFFICIELS : Faq") < q.indexOf("] Base ==="));
    assert.match(q, /EXTENSION « Les Profondeurs » : Abysses/);
    assert.match(q, /RÈGLES MAISON DU GROUPE[^\n]*\n\[M1\] On pioche deux cartes\./);
    assert.match(calls.at(-1).system, /FAQ \/ ERRATA OFFICIELS[^]*règle maison/);
    assert.equal(r.body.reponse, "Officiellement, une carte. Avec votre règle maison, deux.");
    assert.deepEqual(r.body.maison, ["On pioche deux cartes."]);
    const disc = (await api(`/api/jeux/${jeu.id}`)).body.groupes[0].parties[0].discussion;
    assert.deepEqual(disc.at(-1).maison, ["On pioche deux cartes."]);

    // Groupe 2 : ni l'extension ni la règle maison du groupe 1 ; mêmes codes de livret.
    const r2 = await post(`/api/jeux/${jeu.id}/question`, { groupe: g2, question: "Combien ?" });
    const q2 = calls.at(-1).content[0].text;
    assert.doesNotMatch(q2, /Abysses|RÈGLES MAISON/);
    assert.match(q2, /\[L4\] Inconnue/);
    assert.equal(r2.body.maison, undefined);

    // Le groupe 2 active l'extension ; une extension inconnue est ignorée.
    const act = await api(`/api/jeux/${jeu.id}/groupes/${g2}/extensions`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ actives: [ext.id, "x"] }) });
    assert.deepEqual(act.body.actives, [ext.id]);
    await post(`/api/jeux/${jeu.id}/question`, { groupe: g2, question: "Et maintenant ?" });
    assert.match(calls.at(-1).content[0].text, /Abysses/);

    // L'aide-mémoire vaut pour tous les groupes : sans extension.
    await post(`/api/jeux/${jeu.id}/aide`, {});
    await new Promise((ok) => setTimeout(ok, 50));
    const aide = calls.find((c) => c.schema);
    assert.match(aide.content[0].text, /FAQ \/ ERRATA/);
    assert.doesNotMatch(aide.content[0].text, /Abysses/);

    await api(`/api/jeux/${jeu.id}/maison/${regle.id}?groupe=${g1}`, { method: "DELETE" });
    assert.deepEqual((await store.getGame(jeu.id)).groupes[0].reglesMaison, []);
  });
});

test("analyse : plusieurs photos d'un même passage envoyées ensemble, dans l'ordre", async () => {
  const recus = [];
  const runClaude = async (images) => { recus.push(images); return { ok: true, data: carte("Suite du texte.") }; };
  await withApp({ runClaude }, async ({ api }) => {
    const photo = (c) => c.repeat(200);
    const json = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await api("/api/analyser", json({ images: [photo("A"), photo("B"), photo("C"), photo("D"), photo("E")] }))).status, 200);
    assert.deepEqual(recus.at(-1), [photo("A"), photo("B"), photo("C"), photo("D")]); // 4 au plus
    await api("/api/analyser", json({ images: [photo("A")] }));
    assert.equal(recus.at(-1), photo("A"));
    assert.equal((await api("/api/analyser", json({ images: [] }))).status, 400);
    await api("/api/analyser", { method: "POST", body: "img" });
    assert.equal(recus.at(-1), Buffer.from("img").toString("base64"));
  });
});

test("question avec une photo : image jointe après le livret, discussion marquée", async () => {
  const calls = [];
  const runTask = async (opts) => { calls.push(opts); return { ok: true, text: "C'est un jeton Poison." }; };
  await withApp({ runTask }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    const image = "Q".repeat(400_000); // plus gros que la limite ordinaire d'une demande
    const r = await post(`/api/jeux/${jeu.id}/question`, { question: "C'est quoi ?", image });
    assert.equal(r.status, 200);
    const c = calls.at(-1).content;
    assert.equal(c[0].type, "text");
    assert.match(c[0].text, /C'est quoi \?\n\[Le joueur a joint la photo/);
    assert.deepEqual(c[1], { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image } });
    const disc = (await api(`/api/jeux/${jeu.id}`)).body.groupes[0].parties[0].discussion;
    assert.equal(disc[0].photo, true);
    assert.equal(JSON.stringify(disc).includes("QQQQ"), false); // la photo n'est pas gardée
    await post(`/api/jeux/${jeu.id}/question`, { question: "Sans photo" });
    assert.equal(calls.at(-1).content.length, 1);
  });
});

test("journal de campagne : seulement les cartes nouvelles, journal précédent joint, par langue", async () => {
  const calls = [];
  const runTask = async (opts) => {
    calls.push(opts);
    return { ok: true, data: { personnages: [{ nom: "Maren", note: "Aubergiste." }, { nom: " ", note: "x" }], lieux: [], promesses: ["Livrer la lettre."], questions: [] } };
  };
  let n = 0;
  const runClaude = async () => ({ ok: true, data: carte(`Texte ${++n}.`) });
  await withApp({ runTask, runClaude }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    assert.equal((await post(`/api/jeux/${jeu.id}/journal`, {})).status, 409); // aucune carte
    for (let i = 0; i < 2; i++) await api(`/api/analyser?jeu=${jeu.id}`, { method: "POST", body: "img" });
    const r = await post(`/api/jeux/${jeu.id}/journal`, {});
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.journal.personnages, [{ nom: "Maren", note: "Aubergiste." }]);
    assert.equal(r.body.journal.cartes, 2);
    assert.match(calls.at(-1).content[0].text, /JOURNAL ACTUEL :\n\(vide\)[^]*Texte 1\.[^]*Texte 2\./);
    assert.equal(calls.at(-1).schema.required.length, 4);
    assert.equal((await post(`/api/jeux/${jeu.id}/journal`, {})).status, 409); // à jour

    await api(`/api/analyser?jeu=${jeu.id}`, { method: "POST", body: "img" });
    await post(`/api/jeux/${jeu.id}/journal`, {});
    const q = calls.at(-1).content[0].text;
    assert.match(q, /"Maren"/);
    assert.doesNotMatch(q, /Texte 1\./);
    assert.match(q, /Texte 3\./);
    assert.deepEqual((await api(`/api/jeux/${jeu.id}`)).body.groupes[0].journal.promesses, ["Livrer la lettre."]);
    const en = await api(`/api/jeux/${jeu.id}`, { headers: { "X-Langue": "en" } });
    assert.equal(en.body.groupes[0].journal, null); // chaque langue a son journal
  });
});

test("nouvelle discussion : les échanges d'avant ne sont plus envoyés, mais restent gardés", async () => {
  const calls = [];
  const runTask = async (opts) => { calls.push(opts); return { ok: true, text: `Réponse ${calls.length}.` }; };
  await withApp({ runTask }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    await post(`/api/jeux/${jeu.id}/question`, { question: "Première question ?" });
    await post(`/api/jeux/${jeu.id}/question`, { question: "Deuxième ?" });
    assert.match(calls.at(-1).content[0].text, /Première question \?/);
    const r = await post(`/api/jeux/${jeu.id}/discussion`, {});
    assert.equal(r.body.debutDiscussion, 4);
    await post(`/api/jeux/${jeu.id}/question`, { question: "Troisième ?" });
    const q = calls.at(-1).content[0].text;
    assert.doesNotMatch(q, /Première question|Réponse 1/);
    assert.match(q, /ÉCHANGES PRÉCÉDENTS :\n\(aucun\)/);
    const partie = (await api(`/api/jeux/${jeu.id}`)).body.groupes[0].parties[0];
    assert.equal(partie.discussion.length, 6);
    assert.equal(partie.debutDiscussion, 4);
  });
});

test("décision du groupe : envoyée marquée comme telle, rendue à part des règles maison", async () => {
  const calls = [];
  const runTask = async (opts) => { calls.push(opts); return { ok: true, text: "Selon votre décision, oui.\n[[M2]]" }; };
  await withApp({ runTask }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    await post(`/api/jeux/${jeu.id}/maison`, { texte: "On pioche deux cartes." });
    await post(`/api/jeux/${jeu.id}/maison`, { texte: "« Peut-on attaquer épuisé ? » : Non.", decision: true });
    const r = await post(`/api/jeux/${jeu.id}/question`, { question: "Épuisé, j'attaque ?" });
    assert.match(calls.at(-1).content[0].text, /\[M2\] DÉCISION DU GROUPE : « Peut-on attaquer épuisé \? » : Non\./);
    assert.match(calls.at(-1).system, /DÉCISION DU GROUPE/);
    assert.deepEqual(r.body.decisions, ["« Peut-on attaquer épuisé ? » : Non."]);
    assert.equal(r.body.maison, undefined);
    assert.equal((await api(`/api/jeux/${jeu.id}`)).body.groupes[0].reglesMaison[1].decision, true);
  });
});

test("terme touché : règle tirée du livret, gardée jusqu'au prochain changement du livret", async () => {
  const calls = [];
  const runTask = async (opts) => { calls.push(opts); return { ok: true, text: opts.system.includes("Recopie") ? "EXHAUST: turn the card sideways." : "Tourner la carte de côté.\n[[L1 | turn the card sideways]]" }; };
  await withApp({ runTask }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    await api(`/api/jeux/${jeu.id}/livret?titre=Base`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: "img" });
    const r = await post(`/api/jeux/${jeu.id}/terme`, { en: "Exhaust", fr: "Épuiser" });
    assert.equal(r.body.texte, "Tourner la carte de côté.");
    assert.equal(r.body.refs.length, 1);
    assert.match(calls.at(-1).content[0].text, /« Épuiser » \(écrit « Exhaust »/);
    const n = calls.length;
    await post(`/api/jeux/${jeu.id}/terme`, { en: "Exhaust", fr: "Épuiser" });
    assert.equal(calls.length, n); // gardée
    assert.equal((await api(`/api/jeux/${jeu.id}`)).body.termes, undefined); // pas envoyée à la page
    await api(`/api/jeux/${jeu.id}/livret?titre=FAQ`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: "img" });
    await post(`/api/jeux/${jeu.id}/terme`, { en: "Exhaust", fr: "Épuiser" });
    assert.equal(calls.length, n + 2); // livret changé : nouvelle explication
    assert.equal((await post(`/api/jeux/${jeu.id}/terme`, { en: " " })).status, 400);
  });
});

test("apprendre le jeu : mise en place avec pages vérifiées, leçon, par langue", async () => {
  const calls = [];
  const runTask = async (opts) => {
    calls.push(opts);
    if (opts.system.includes("Recopie")) return { ok: true, text: "=== p. 3 ===\nPlace the board in the middle of the table." };
    return { ok: true, data: { miseEnPlace: [{ texte: "Pose le plateau au centre.", source: "L1 p. 3 | Place the board in the middle" }, { texte: "Mélange les cartes.", source: "L9 p. 99 | rien" }, { texte: " ", source: "" }], lecon: [{ titre: "Le but", texte: "Gagner." }] } };
  };
  await withApp({ runTask }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    assert.equal((await post(`/api/jeux/${jeu.id}/apprendre`, {})).status, 409); // pas de livret
    await api(`/api/jeux/${jeu.id}/livret?titre=Base`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: "img" });
    assert.equal((await post(`/api/jeux/${jeu.id}/apprendre`, {})).status, 202);
    let r;
    for (let i = 0; i < 50; i++) { r = (await api(`/api/jeux/${jeu.id}/apprendre`)).body; if (r.etat !== "en cours") break; await new Promise((ok) => setTimeout(ok, 10)); }
    assert.equal(r.etat, "fini");
    assert.equal(r.apprendre.miseEnPlace.length, 2);
    assert.equal(r.apprendre.miseEnPlace[0].refs.length, 1); // page qui existe
    assert.deepEqual(r.apprendre.miseEnPlace[1].refs, []); // page inventée : ignorée
    assert.deepEqual(r.apprendre.lecon, [{ titre: "Le but", texte: "Gagner." }]);
    assert.equal(r.apprendre.perime, false);
    assert.equal((await api(`/api/jeux/${jeu.id}`)).body.apprendre, undefined);
    assert.equal((await api(`/api/jeux/${jeu.id}/apprendre`, { headers: { "X-Langue": "en" } })).body.apprendre, null);
  });
});

test("pas de surprise gâchée : consigne ajoutée, contenu secret fermé jusqu'à son ouverture", async () => {
  const calls = [];
  const runTask = async (opts) => { calls.push(opts); return { ok: true, text: opts.system.includes("Recopie") ? "SECRET RULE" : "Réponse." }; };
  await withApp({ runTask }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    await post(`/api/jeux/${jeu.id}/question`, { question: "x" });
    assert.doesNotMatch(calls.at(-1).system, /campagne à surprises/);
    const put = (body) => api(`/api/jeux/${jeu.id}/reglages`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await put({ sansSurprise: "oui" })).status, 400);
    await put({ sansSurprise: true });
    assert.equal((await api(`/api/jeux/${jeu.id}`)).body.sansSurprise, true);
    await post(`/api/jeux/${jeu.id}/question`, { question: "x" });
    assert.match(calls.at(-1).system, /campagne à surprises/);
    await post(`/api/jeux/${jeu.id}/question`, { question: "x" }, { headers: { "X-Langue": "en" } });

    const g = jeu.groupes[0].id;
    const env = (await post(`/api/jeux/${jeu.id}/extensions`, { nom: "Enveloppe A", groupe: g, secret: true })).body;
    assert.equal(env.secret, true);
    await api(`/api/jeux/${jeu.id}/livret?titre=Env&extension=${env.id}`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: "img" });
    assert.deepEqual((await api(`/api/jeux/${jeu.id}`)).body.groupes[0].extensions, undefined); // fermé
    await post(`/api/jeux/${jeu.id}/question`, { question: "x" });
    assert.doesNotMatch(calls.at(-1).content[0].text, /SECRET RULE/);
    await api(`/api/jeux/${jeu.id}/groupes/${g}/extensions`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ actives: [env.id] }) });
    await post(`/api/jeux/${jeu.id}/question`, { question: "x" });
    assert.match(calls.at(-1).content[0].text, /CONTENU DÉBLOQUÉ « Enveloppe A » : Env ===\nSECRET RULE/);
  });
});

test("suivre la table : la carte lue est annoncée au groupe, traduite une fois pour une autre langue", async () => {
  const calls = [];
  const runTask = async (opts) => { calls.push(opts); return { ok: true, data: carte("The innkeeper waves.") }; };
  const runClaude = async () => ({ ok: true, data: carte("L'aubergiste salue.", { texte_original: "The innkeeper waves." }) });
  await withApp({ runTask, runClaude }, async ({ api, post, base }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    const g = jeu.groupes[0].id;
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/jeux/${jeu.id}/suivre?groupe=${g}`, { signal: ctrl.signal });
    assert.match(res.headers.get("content-type"), /event-stream/);
    const lecteur = res.body.getReader();
    await lecteur.read(); // « : ok »
    await api(`/api/analyser?jeu=${jeu.id}&groupe=${g}`, { method: "POST", body: "img", headers: { "X-Appareil": "tel-1" } });
    const { value } = await lecteur.read();
    const lue = JSON.parse(new TextDecoder().decode(value).replace(/^data: /, ""));
    assert.deepEqual({ ...lue, partie: undefined }, { groupe: g, partie: undefined, index: 0, langue: "fr", auteur: "tel-1" });
    ctrl.abort();

    const demande = { groupe: g, partie: lue.partie, index: 0 };
    const fr = await post(`/api/jeux/${jeu.id}/cartes/traduire`, demande);
    assert.equal(fr.body.analyse.segments[0].texte_fr, "L'aubergiste salue.");
    assert.equal(calls.length, 0); // même langue : rien à traduire
    const en = await api(`/api/jeux/${jeu.id}/cartes/traduire`, { method: "POST", headers: { "Content-Type": "application/json", "X-Langue": "en" }, body: JSON.stringify(demande) });
    assert.equal(en.body.analyse.segments[0].texte_fr, "The innkeeper waves.");
    assert.match(calls[0].content[0].text, /No photo this time[^]*The innkeeper waves\./);
    assert.match(calls[0].system, /only reads English/);
    await api(`/api/jeux/${jeu.id}/cartes/traduire`, { method: "POST", headers: { "Content-Type": "application/json", "X-Langue": "en" }, body: JSON.stringify(demande) });
    assert.equal(calls.length, 1); // gardée
    assert.equal((await post(`/api/jeux/${jeu.id}/cartes/traduire`, { ...demande, index: 5 })).status, 404);
  });
});

test("historique : une carte lue dans une autre langue montre sa traduction, quand elle existe", async () => {
  const runTask = async () => ({ ok: true, data: carte("Le vent souffle.") });
  const runClaude = async () => ({ ok: true, data: carte("The wind blows.", { texte_original: "The wind blows." }) });
  await withApp({ runTask, runClaude }, async ({ api, post }) => {
    const jeu = (await post("/api/jeux", { nom: "Test" })).body;
    await api(`/api/analyser?jeu=${jeu.id}`, { method: "POST", body: "img", headers: { "X-Langue": "en" } });
    const premiere = () => api(`/api/jeux/${jeu.id}`).then((r) => r.body.groupes[0].parties[0].cartes[0]);
    assert.equal((await premiere()).analyse.segments[0].texte_fr, "The wind blows.");
    const p = (await premiere());
    const partie = (await api(`/api/jeux/${jeu.id}`)).body.groupes[0].parties[0].id;
    await post(`/api/jeux/${jeu.id}/cartes/traduire`, { partie, index: 0 });
    const c = await premiere();
    assert.equal(c.analyse.segments[0].texte_fr, "Le vent souffle.");
    assert.equal(c.traductions, undefined);
    assert.equal(p.langue, "en");
  });
});
