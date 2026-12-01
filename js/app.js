import { preparerDeconnexion } from "./acces.js";
import { createEcran } from "./ecran.js";
import { afficherCouts } from "./couts.js";
import { loadSettings, saveSettings } from "./settings.js";
import { t, tErreur, langue, enTeteLangue, traduirePage, APPAREIL } from "./i18n.js";
import { createCaster, defaultRoles, fallbackVoiceFor, castVoiceOptions, sansVoixRetirees, voixPourGenre } from "./voices.js";
import { analyzeImage, enBase64 } from "./claude.js";
import { synthesize, listVoices, listLibrary, ttsText } from "./tts.js";
import { createPlayer } from "./player.js";
import { loadImage, cropAndResize } from "./image.js";
import { initialRect, moveRect, resizeRect, rescaleRect, toNaturalCrop } from "./crop.js";
import { jeuxApi } from "./api.js";
import { createLecteur, createDecoupeur, textePourVoix } from "./vocal.js";
import { createTranscription, createVeille, createPorte, createConfirmation, seuilParole, createVoixDirecte, ouvrirSon, sansEcho, estArret, assezPourCouper } from "./direct.js";
import { entrer, ouvrir, fermer, fenetreDouce, createFlot, parImage, boutonFichier } from "./mouvement.js";
import { blocReferences, preparerVuePage, aSurprises } from "./references.js";
import { createAmbiance } from "./ambiance.js";
import { createBlob } from "./blob.js";

const $ = (id) => document.getElementById(id);
/** Défilement doux, sauf si le téléphone demande moins de mouvement. */
const doux = () => (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
const CASTER_KEY = "narrateur-jeux:personnages";

traduirePage();
let settings = loadSettings();
/** Thème, grand texte et contraste renforcé : des classes sur la page, réglées sur chaque téléphone. */
const sombreTelephone = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
function appliquerAffichage() {
  const clair = settings.theme === "clair" || (settings.theme === "auto" && sombreTelephone && !sombreTelephone.matches);
  document.documentElement.classList.toggle("theme-clair", clair);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", clair ? "#e7e2d6" : "#1d3b33");
  document.documentElement.classList.toggle("texte-grand", Boolean(settings.grandTexte));
  document.documentElement.classList.toggle("contraste", Boolean(settings.contraste));
}
appliquerAffichage();
sombreTelephone?.addEventListener?.("change", () => { if (settings.theme === "auto") appliquerAffichage(); });
if (settings.langue !== langue) { settings.langue = langue; saveSettings(settings); }
// Distribution française par défaut (voir js/voices.js) ; les choix des réglages la remplacent rôle par rôle.
if (!settings.voices.narrateur) { settings.voices = defaultRoles(langue); saveSettings(settings); }
// Voix retirées (trop faible, supprimée) : remplacées une fois pour toutes sur ce téléphone.
{
  const voix = sansVoixRetirees(settings.voices);
  if (JSON.stringify(voix) !== JSON.stringify(settings.voices)) { settings.voices = voix; saveSettings(settings); }
}
let analysis = null;
let segmentVoices = [];
let lastJob = null; // { img, crop } pour « Réessayer »
let voiceList = [];
let currentGame = null; // profil du jeu actif (glossaire, livret, parties), partagé par le serveur
let cropTarget = "carte"; // "carte" : traduire ; "livret" : ajouter une page au livret
let narrationRun = 0;
const ambiance = createAmbiance();
const ecran = createEcran(); // reste allumé pendant une lecture, une attente ou une conversation
// Groupe actif de ce téléphone pour le jeu en cours (le premier groupe par défaut).
const currentGroupe = () => currentGame?.groupes.find((g) => g.id === settings.groupes?.[currentGame.id]) || currentGame?.groupes[0] || null;
const currentPartie = () => currentGroupe()?.parties.at(-1) || null;

const audio = $("audio");
audio.playbackRate = settings.rate;

let caster = makeCaster();

const player = createPlayer(audio, {
  fetchAudio: async (i) => {
    await passagePret(i); // carte reçue au fil de l'écriture : on attend que ce passage soit écrit
    return speakWithFallback(ttsText(analysis.segments[i]), segmentVoices[i]);
  },
  onEtat(etat) {
    ecran.garder("lecture", etat === "lecture");
    if (etat === "fini") oublierLecture();
    $("btn-pause").hidden = etat === "fini";
    $("btn-pause").textContent = etat === "pause" ? t("Reprendre") : t("Pause");
    $("btn-replay").textContent = etat === "fini" ? t("Réécouter") : t("Au début");
  },
  // Courte respiration entre deux voix, presque rien quand la même voix continue.
  gapBefore: (i) => (segmentVoices[i] !== segmentVoices[i - 1] ? 350 : 80),
  onState(i, state, err) {
    const li = $("segments").children[i];
    if (!li) return;
    // Un seul passage en cours : celui qu'on quitte en touchant un autre s'éteint.
    if (state === "chargement") for (const x of $("segments").children) x.classList.remove("chargement", "lecture");
    li.classList.remove("chargement", "lecture", "fini", "erreur");
    li.classList.add(state);
    if (state === "lecture") { li.scrollIntoView({ behavior: doux(), block: "center" }); sauverLecture(i); }
    if (state === "erreur" && err) showError(t("{erreur}. Le texte reste affiché.", { erreur: err.message.replace(/.$/, "") }), false);
  },
});

// Si une voix de la bibliothèque est refusée (forfait, voix retirée), on bascule sur une voix premade.
async function speakWithFallback(text, voiceId, options) {
  try {
    return await synthesize(text, voiceId, options);
  } catch (err) {
    const fallback = [402, 403, 404].includes(err.code) ? fallbackVoiceFor(voiceId) : null;
    if (!fallback) throw err;
    return synthesize(text, fallback, options);
  }
}

// ---------- Personnages (mémoire de la partie) ----------
function makeCaster() {
  let saved = currentGroupe()?.personnages?.assigned ? currentGroupe().personnages : null;
  if (!currentGame) {
    try { saved = JSON.parse(localStorage.getItem(CASTER_KEY) || "null"); } catch { saved = null; }
  }
  return createCaster(settings.voices, saved);
}
function saveCaster() {
  if (currentGame) {
    const groupe = currentGroupe();
    groupe.personnages = caster.toJSON();
    jeuxApi.personnages(currentGame.id, { groupe: groupe.id, ...groupe.personnages }).catch(() => {});
    return;
  }
  try { localStorage.setItem(CASTER_KEY, JSON.stringify(caster.toJSON())); } catch { /* stockage bloqué */ }
}

// ---------- Vues ----------
const TABS = ["home", "regles", "historique", "jeu"];
let resultReturn = "home"; // écran où « Retour » ramène depuis une carte lue
const VUES = ["home", "crop", "loading", "result", "jeu", "historique", "regles", "reglages", "aide", "apprendre"];
const PROFONDEUR = { crop: 1, loading: 2, result: 3, reglages: 4, aide: 1, apprendre: 2 }; // au-dessus des onglets
const defilement = {}; // position gardée pour chaque onglet
let vueActuelle = null;
const TITRES = { crop: t("Cadre le texte"), loading: "", result: t("Lecture"), reglages: t("Réglages"), aide: t("Mon tour"), apprendre: t("Apprendre le jeu") };
let titreLecture = t("Lecture");
function sensVers(view) {
  const a = PROFONDEUR[vueActuelle] || 0, b = PROFONDEUR[view] || 0;
  if (a || b) return view === "loading" || vueActuelle === "loading" ? 0 : Math.sign(b - a);
  return Math.sign(TABS.indexOf(view) - TABS.indexOf(vueActuelle));
}
function show(view) {
  const change = vueActuelle !== view;
  if (change && vueActuelle === "aide") arreterAide();
  if (change && vueActuelle === "apprendre") arreterLecon();
  if (change && TABS.includes(vueActuelle)) defilement[vueActuelle] = window.scrollY;
  ecran.garder("attente", view === "loading");
  const sens = vueActuelle ? sensVers(view) : 0;
  for (const v of VUES) $(`view-${v}`).hidden = v !== view;
  $("controls").hidden = view !== "result";
  $("crop-controls").hidden = view !== "crop";
  $("chat-form").hidden = view !== "regles";
  // Les onglets restent visibles sur les écrans principaux ; la lecture et le recadrage ont leur propre barre.
  const tab = TABS.includes(view) ? view : null;
  $("tabbar").hidden = !tab;
  majEntete(view);
  majBarreGroupe();
  for (const b of document.querySelectorAll(".tab")) {
    if (b.dataset.tab === tab) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  if (tab) $("tabbar").style.setProperty("--i", TABS.indexOf(tab));
  document.body.classList.toggle("has-controls", ["result", "crop"].includes(view));
  document.body.classList.toggle("has-tabbar", !$("tabbar").hidden);
  document.body.classList.toggle("has-chat", view === "regles");
  document.body.classList.toggle("cropping", view === "crop");
  if (change) window.scrollTo(0, (tab && defilement[tab]) || 0);
  if (change) entrer($(`view-${view}`), sens);
  vueActuelle = view;
}
/** Écrans principaux : le jeu. Ailleurs : une flèche de retour et le nom de l'écran. */
function majEntete(view) {
  const profond = !TABS.includes(view);
  $("btn-jeu").hidden = profond;
  $("titre-vue").hidden = !profond;
  $("titre-vue").textContent = view === "result" ? titreLecture : TITRES[view] ?? "";
  $("btn-retour").hidden = !profond || view === "loading";
  $("btn-settings").hidden = ["crop", "loading", "reglages"].includes(view);
  $("btn-nouvelle-discussion").hidden = view !== "regles" || !discussionVisible().length;
}
const RETOURS = { reglages: () => closeSettings(), aide: () => retourAide(), apprendre: () => ouvrirAide(), result: () => retourLecture(), crop: () => { hideError(); if (cropTarget === "livret" && currentGame) return ouvrirJeu(); if (cropTarget === "question" && currentGame) return openRegles(); show("home"); } };
$("btn-retour").addEventListener("click", () => RETOURS[vueActuelle]?.());

// Question dans l'app : rend true ou le texte saisi, null si on annule.
let repondre = null;
function demander({ titre, texte = "", oui, danger = false, champ = null, max = 60 }) {
  repondre?.(null);
  $("demande-titre").textContent = frenchSpacing(titre);
  $("demande-texte").textContent = frenchSpacing(texte);
  $("demande-texte").hidden = !texte;
  $("demande-bloc").hidden = champ === null;
  $("demande-champ").maxLength = max;
  $("demande-champ").value = champ ?? "";
  $("demande-champ").setAttribute("aria-label", titre);
  $("demande-oui").textContent = oui;
  $("demande-oui").classList.toggle("btn-danger", danger);
  ouvrir($("demande"));
  $(champ === null ? "demande-titre" : "demande-champ").focus();
  return new Promise((r) => { repondre = (v) => { repondre = null; r(v); }; });
}
$("demande-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const valeur = $("demande-bloc").hidden ? true : $("demande-champ").value.trim();
  if (!valeur) return $("demande-champ").focus();
  repondre?.(valeur);
  fermer($("demande"));
});
$("demande-non").addEventListener("click", () => fermer($("demande")));
$("demande").addEventListener("close", () => repondre?.(null));

let avisFin = null;
/** Petite confirmation en bas de l'écran. */
function avis(texte) {
  clearTimeout(avisFin);
  $("avis").textContent = frenchSpacing(texte);
  $("avis").classList.add("la");
  avisFin = setTimeout(() => $("avis").classList.remove("la"), 2600);
}
// Le sélecteur de groupe n'apparaît que sur les écrans principaux, quand un jeu est choisi.
function majBarreGroupe() {
  $("groupe-bar").hidden = !(currentGame || apercu) || $("tabbar").hidden;
}
function showError(message, withRetry = true) {
  $("error-text").textContent = frenchSpacing(message);
  $("btn-retry").hidden = !withRetry;
  $("error").hidden = false;
}
function hideError() { $("error").hidden = true; }
$("btn-error-fermer").addEventListener("click", hideError);

// ---------- iOS : débloquer l'audio pendant le geste de l'utilisateur ----------
const SILENCE = (() => {
  // WAV silencieux de 0,05 s, généré pour éviter un fichier externe.
  const rate = 8000, n = 400, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + n, true); w(8, "WAVEfmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate, true);
  v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, "data"); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
})();
let unlocked = false;
function unlockAudio() {
  ambiance.unlock();
  if (unlocked) return;
  audio.src = SILENCE;
  audio.play().then(() => { unlocked = true; }).catch(() => {});
}
for (const id of ["photo-input", "photo-input-library", "photo-input-2", "photo-input-3", "photo-input-suite"]) {
  $(id).addEventListener("click", unlockAudio);
  $(id).addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    // La suite d'un long passage : la photo cadrée attend, la nouvelle s'ajoute après.
    if (id === "photo-input-suite") suite.push({ img: cropImg, crop: cadreActuel() });
    // « Reprendre » garde la destination en cours (carte ou page du livret) et les photos déjà prises.
    else if (id !== "photo-input-3") suite = [];
    handlePhoto(file, ["photo-input-3", "photo-input-suite"].includes(id) ? cropTarget : "carte");
  });
}

// ---------- Photo → sélection du texte ----------
let cropImg = null;
let cropBounds = null; // zone où la photo est affichée, en px dans la scène
let cropRect = null;
let suite = []; // photos déjà cadrées d'un long passage, lues avant celle-ci
const MAX_PHOTOS = 4;
const cadreActuel = () => (cropBounds ? toNaturalCrop(cropRect, cropBounds, { w: cropImg.naturalWidth, h: cropImg.naturalHeight }) : null);
function majSuite() {
  const n = suite.length;
  $("crop-pile").hidden = !n || cropTarget !== "carte";
  $("crop-pile").textContent = frenchSpacing(t("Photo {n} : les {n} photos seront lues comme un seul texte", { n: n + 1 }));
  $("crop-suite").hidden = cropTarget !== "carte" || n + 1 >= MAX_PHOTOS;
}

async function handlePhoto(file, target = "carte") {
  cropTarget = target;
  $("btn-crop-all").textContent = target === "livret" ? t("Page entière") : t("Photo entière");
  $("btn-crop-ok").textContent = target === "livret" ? t("Ajouter") : target === "question" ? t("Joindre") : t("Traduire");
  hideError();
  player.clear();
  let img;
  try {
    img = await loadImage(file);
  } catch (err) {
    showError(err.message);
    return;
  }
  if (cropImg && !suite.some((p) => p.img === cropImg)) URL.revokeObjectURL(cropImg.src);
  cropImg = img;
  majSuite();
  $("crop-img").src = img.src;
  cropBounds = null; // le ResizeObserver place le cadre dès que la scène a sa vraie taille
  show("crop");
  layoutCrop();
}

// Calcule où la photo est dessinée (object-fit: contain) et replace le cadre.
function layoutCrop() {
  if (!cropImg || $("view-crop").hidden) return;
  const stage = $("crop-stage").getBoundingClientRect();
  if (stage.width < 10 || stage.height < 10) return;
  const k = Math.min(stage.width / cropImg.naturalWidth, stage.height / cropImg.naturalHeight);
  const w = cropImg.naturalWidth * k, h = cropImg.naturalHeight * k;
  const next = { x: (stage.width - w) / 2, y: (stage.height - h) / 2, w, h };
  // Nouvelle photo : cadre par défaut. Simple changement de taille (barre Safari, rotation) : on garde la sélection.
  cropRect = cropBounds && cropRect ? rescaleRect(cropRect, cropBounds, next) : initialRect(next);
  cropBounds = next;
  drawFrame();
}
function drawFrame() {
  const f = $("crop-frame").style;
  f.transform = `translate3d(${cropRect.x}px, ${cropRect.y}px, 0)`; f.width = `${cropRect.w}px`; f.height = `${cropRect.h}px`;
}
const dessinerCadre = parImage(drawFrame);
new ResizeObserver(layoutCrop).observe($("crop-stage"));

// Au doigt : un coin redimensionne, l'intérieur du cadre le déplace.
let drag = null;
$("crop-frame").addEventListener("pointerdown", (e) => {
  e.preventDefault();
  drag = { handle: e.target.dataset.h || null, x: e.clientX, y: e.clientY, id: e.pointerId };
  $("crop-frame").setPointerCapture(e.pointerId);
});
$("crop-frame").addEventListener("pointermove", (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  drag.x = e.clientX; drag.y = e.clientY;
  cropRect = drag.handle ? resizeRect(cropRect, drag.handle, dx, dy, cropBounds, 50) : moveRect(cropRect, dx, dy, cropBounds);
  dessinerCadre();
});
for (const ev of ["pointerup", "pointercancel"]) $("crop-frame").addEventListener(ev, () => { drag = null; });

$("btn-crop-ok").addEventListener("click", () => {
  unlockAudio();
  actionCadre()({ img: cropImg, crop: cadreActuel(), suite: [...suite] });
});
$("btn-crop-all").addEventListener("click", () => {
  unlockAudio();
  actionCadre()({ img: cropImg, crop: null, suite: [...suite] });
});
const actionCadre = () => (cropTarget === "livret" ? addLivretPhoto : cropTarget === "question" ? joindrePhoto : translate);

// « Qu'est-ce que c'est ? » : une photo de carte ou de jeton jointe à une question sur les règles.
let photoJointe = null; // { blob, url }
$("photo-question").addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (file) { suite = []; handlePhoto(file, "question"); }
});
async function joindrePhoto(job) {
  const blob = await cropAndResize(job.img, job.crop, 1600);
  retirerPhoto();
  photoJointe = { blob, url: URL.createObjectURL(blob) };
  $("chat-photo-img").src = photoJointe.url;
  $("chat-photo").hidden = false;
  openRegles();
  majEnvoi();
  input.focus();
}
function retirerPhoto() {
  photoJointe = null; // l'image reste affichée dans la bulle envoyée
  $("chat-photo").hidden = true;
  majEnvoi();
}
$("chat-photo-retirer").addEventListener("click", () => { if (photoJointe) URL.revokeObjectURL(photoJointe.url); retirerPhoto(); });

// ---------- Sélection → analyse → narration ----------
let traduction = 0; // « Annuler » : la réponse en retard n'ouvre rien
$("btn-annuler").addEventListener("click", () => { traduction++; $("btn-annuler").hidden = true; show("crop"); });
// ---------- Carte lue pendant que Claude l'écrit ----------
// Le premier passage est lu dès qu'il est traduit ; les suivants arrivent pendant qu'il parle.
let enEcriture = null; // { fini, attentes: Map(index → [ok, ko]) } pendant l'écriture de la carte
function passagePret(i) {
  if (analysis?.segments[i]) return Promise.resolve();
  if (!enEcriture || enEcriture.fini) return Promise.reject(Object.assign(new Error("fin"), { fin: true }));
  return new Promise((ok, ko) => enEcriture.attentes.set(i, [...(enEcriture.attentes.get(i) || []), [ok, ko]]));
}
function finEcriture() {
  if (!enEcriture) return;
  enEcriture.fini = true;
  for (const [i, liste] of enEcriture.attentes) for (const [ok, ko] of liste) (analysis?.segments[i] ? ok() : ko(Object.assign(new Error("fin"), { fin: true })));
  enEcriture.attentes.clear();
}
function premierPassage(ambianceCarte) {
  enEcriture = { fini: false, attentes: new Map() };
  analysis = { type: "mixte", texte_original: "", segments: [], glossaire: [], ambiance: ambianceCarte || "aucune" };
  segmentVoices = [];
  resultReturn = "home";
  titreLecture = t("Lecture");
  $("btn-annuler").hidden = true;
  renderResult();
  $("original").textContent = t("Traduction en cours");
  show("result");
  narrationRun++;
  if (settings.ambiance && ambianceCarte && ambianceCarte !== "aucune") ambiance.play(ambianceCarte);
  else ambiance.fadeOut();
  const run = narrationRun;
  player.playFrom(0, Infinity).then(() => { setTimeout(() => { if (run === narrationRun) ambiance.fadeOut(3000); }, 2500); });
}
function passageRecu(s) {
  const i = analysis.segments.length;
  analysis.segments.push(s);
  segmentVoices.push(caster.voiceFor(s));
  $("segments").append(lignePassage(s, i));
  for (const [ok] of enEcriture.attentes.get(i) || []) ok();
  enEcriture.attentes.delete(i);
}

async function translate(job) {
  const moi = ++traduction;
  lastJob = job;
  hideError();
  player.clear();
  show("loading");
  $("btn-annuler").hidden = false;
  $("loading-text").textContent = t("Lecture de la carte");
  try {
    const photos = [...(job.suite || []), { img: job.img, crop: job.crop }];
    const images = [];
    for (const p of photos) images.push(await cropAndResize(p.img, p.crop));
    if (moi !== traduction) return;
    $("loading-text").textContent = t("Traduction en cours");
    let ambianceCarte = null, commence = false;
    const a = await analyzeImage(images.length > 1 ? images : images[0], settings.model, { jeu: currentGame?.id, groupe: currentGroupe()?.id, partie: currentPartie()?.id }, {
      onAmbiance: (am) => { ambianceCarte = am; },
      onSegment: (s) => {
        if (moi !== traduction) return;
        if (!commence) { commence = true; premierPassage(ambianceCarte); }
        passageRecu(s);
      },
    });
    if (moi !== traduction) { if (currentGame) refreshGame(); return; }
    suite = [];
    if (commence) {
      // La lecture a déjà commencé : la carte complète remplace celle écrite au fil de l'eau (mêmes passages).
      const voix = segmentVoices;
      analysis = a;
      segmentVoices = a.segments.map((s, i) => voix[i] || caster.voiceFor(s));
      // Claude a pu se reprendre en cours d’écriture : si un passage déjà montré a changé, la liste est refaite.
      const ecrits = [...$("segments").children].length;
      if (a.segments.slice(0, ecrits).some((s, i) => s.texte_fr !== $("segments").children[i].querySelector("p").textContent.replace(/ /g, " "))) renderResult();
      else for (let i = ecrits; i < a.segments.length; i++) $("segments").append(lignePassage(a.segments[i], i));
      $("original").textContent = a.texte_original || t("Texte original indisponible.");
      finEcriture();
      saveCaster();
    } else {
      $("btn-annuler").hidden = true;
      playAnalysis(a);
    }
  } catch (err) {
    if (moi !== traduction) return;
    finEcriture();
    $("btn-annuler").hidden = true;
    if (vueActuelle === "result") { showError(err.message || t("Une erreur est survenue."), false); return; }
    show("crop"); // on revient à la sélection pour réessayer ou recadrer
    showError(err.message || t("Une erreur est survenue."));
    return;
  }
  if (currentGame) refreshGame(); // glossaire et historique mis à jour par le serveur
}

// ---------- Lecture coupée ----------
// L'app fermée par le téléphone en pleine lecture : l'accueil propose de reprendre au passage coupé.
const LECTURE_KEY = "narrateur-jeux:lecture";
const LECTURE_MAX_MS = 3 * 3600_000;
function sauverLecture(i) {
  try { localStorage.setItem(LECTURE_KEY, JSON.stringify({ jeu: currentGame?.id || "", a: analysis, i, titre: titreLecture, date: Date.now() })); } catch { /* stockage bloqué */ }
}
function oublierLecture() {
  try { localStorage.removeItem(LECTURE_KEY); } catch { /* stockage bloqué */ }
  $("btn-reprendre-lecture").hidden = true;
}
function lectureCoupee() {
  try {
    const l = JSON.parse(localStorage.getItem(LECTURE_KEY) || "null");
    return l && Date.now() - l.date < LECTURE_MAX_MS && l.a?.segments?.[l.i] && l.jeu === (currentGame?.id || "") ? l : null;
  } catch { return null; }
}
function majReprise() {
  const l = vueActuelle === "result" ? null : lectureCoupee();
  $("btn-reprendre-lecture").hidden = !l;
  if (l) $("reprendre-texte").textContent = frenchSpacing(l.a.segments[l.i].texte_fr).slice(0, 110);
}
$("btn-reprendre-lecture").addEventListener("click", () => {
  const l = lectureCoupee();
  if (!l) return majReprise();
  unlockAudio();
  hideError();
  playAnalysis(l.a, "home", l.titre, l.i);
});
// Appel, autre app : la lecture attend en pause, puis repart quand on revient, un peu avant l'endroit coupé.
function reprendreSiCoupee() {
  if (document.hidden || !player.coupee) return;
  setTimeout(async () => {
    if (document.hidden || !player.coupee || $("view-result").hidden) return;
    if (!(await player.resume())) avis(t("Touche « Reprendre » pour continuer la lecture"));
  }, 600);
}
document.addEventListener("visibilitychange", reprendreSiCoupee);
window.addEventListener("pageshow", reprendreSiCoupee);
window.addEventListener("focus", reprendreSiCoupee);

// ---------- Suivre la table : les cartes lues sur les autres téléphones du groupe ----------
let fluxTable = null, fluxCle = "";
function majSuivre() {
  const groupe = currentGroupe();
  $("suivre-bloc").hidden = !currentGame;
  $("set-suivre").checked = Boolean(settings.suivre);
  $("set-suivre-voix").checked = Boolean(settings.suivreVoix);
  $("suivre-voix-ligne").hidden = !settings.suivre;
  const cle = settings.suivre && currentGame && groupe ? `${currentGame.id} ${groupe.id}` : "";
  if (cle === fluxCle) return;
  fluxTable?.close();
  fluxTable = null;
  fluxCle = cle;
  if (!cle || typeof EventSource === "undefined") return;
  const [jeu, gid] = cle.split(" ");
  fluxTable = new EventSource(`api/jeux/${jeu}/suivre?groupe=${encodeURIComponent(gid)}`);
  fluxTable.onmessage = (e) => { let lue = null; try { lue = JSON.parse(e.data); } catch { /* ligne illisible */ } if (lue) carteDeLaTable(jeu, lue); };
}
async function carteDeLaTable(jeu, lue) {
  if (lue.auteur && lue.auteur === APPAREIL) return; // la mienne
  if (currentGame?.id !== jeu) return;
  refreshGame();
  // En train de cadrer ou de traduire sa propre carte : on ne l'interrompt pas.
  if (["crop", "loading"].includes(vueActuelle)) return avis(t("Une carte a été lue à la table : elle est dans l'historique"));
  try {
    const a = await jeuxApi.carteTraduite(jeu, lue.groupe, lue.partie, lue.index, settings.model);
    if (currentGame?.id !== jeu || ["crop", "loading"].includes(vueActuelle)) return;
    playAnalysis(a, "home", t("Carte de la table"), 0, { muet: !settings.suivreVoix });
  } catch (err) { showError(err.message, false); }
}
$("set-suivre").addEventListener("change", (e) => { settings.suivre = e.target.checked; saveSettings(settings); majSuivre(); });
$("set-suivre-voix").addEventListener("change", (e) => { settings.suivreVoix = e.target.checked; saveSettings(settings); });

/** Affiche une carte traduite et la raconte, avec son ambiance. debut : passage où commencer. muet : texte seulement. */
function playAnalysis(a, from = "home", titre = t("Lecture"), debut = 0, { muet = false } = {}) {
  enEcriture = null;
  resultReturn = from;
  titreLecture = titre;
  analysis = a;
  segmentVoices = analysis.segments.map((s) => caster.voiceFor(s));
  saveCaster();
  renderResult();
  show("result");
  const run = ++narrationRun;
  if (muet) { player.stop(); ambiance.fadeOut(); return; }
  if (settings.ambiance) ambiance.play(analysis.ambiance);
  else ambiance.fadeOut();
  player.playFrom(debut, analysis.segments.length - debut).then(() => {
    // L'ambiance s'éteint doucement un peu après la fin, sauf si une autre lecture a commencé.
    setTimeout(() => { if (run === narrationRun) ambiance.fadeOut(3000); }, 2500);
  });
}

// Typographie française : espace fine insécable avant ? ! ; : et dans les guillemets.
const frenchSpacing = (t) => langue !== "fr" ? t : t.replace(/\s+([?!;:»])/g, " $1").replace(/«\s+/g, "« ");

// Couleurs de pions classiques : une couleur par voix.
const PAWNS = ["#b8322a", "#2c64a8", "#d9a521", "#3a8a4c", "#7b4b9c", "#d8742a", "#4a4a4a", "#2a9a9a"];
function pawnColor(voiceId) {
  const v = settings.voices;
  const all = [...new Set([...(v.homme || []), ...(v.femme || []), v.creature].filter(Boolean))];
  const i = all.indexOf(voiceId);
  return PAWNS[(i < 0 ? 0 : i) % PAWNS.length];
}

function renderResult() {
  const ol = $("segments");
  ol.replaceChildren(...analysis.segments.map((s, i) => lignePassage(s, i)));
  $("original").textContent = analysis.texte_original || t("Texte original indisponible.");
  showOriginal(false);
}
/** Un passage de la carte : qui parle, le texte (termes touchables), et un toucher le relit. */
function lignePassage(s, i) {
    const li = document.createElement("li");
    li.className = `line ${s.role}`;
    if (s.role !== "narrateur") {
      // Un personnage nommé : toucher son nom change sa voix.
      const who = document.createElement(s.role === "personnage" && s.personnage.trim() ? "button" : "span");
      who.className = "who";
      if (s.role === "personnage") {
        const pawn = document.createElement("span");
        pawn.className = "pawn";
        pawn.style.setProperty("--pawn", pawnColor(segmentVoices[i]));
        who.append(pawn, s.personnage || t("Personnage"));
        if (who.tagName === "BUTTON") {
          who.type = "button";
          who.classList.add("who-btn");
          who.setAttribute("aria-label", t("{nom} : changer sa voix", { nom: s.personnage }));
          who.addEventListener("click", (e) => { e.stopPropagation(); choisirVoix(s.personnage, s.genre, i); });
        }
      } else {
        who.textContent = t("Règle");
      }
      li.append(who);
    }
    const p = document.createElement("p");
    p.append(avecTermes(s.texte_fr));
    li.append(p);
    li.addEventListener("click", () => player.playFrom(i, 1));
    return li;
}

function showOriginal(on) {
  $("segments").hidden = on;
  $("original").hidden = !on;
  $("btn-toggle-original").textContent = on ? t("Revenir à la traduction") : t("Voir le texte anglais");
}
$("btn-toggle-original").addEventListener("click", () => showOriginal($("original").hidden));

$("btn-pause").addEventListener("click", () => {
  if (player.enPause) player.resume();
  else player.pause();
});
$("btn-replay").addEventListener("click", () => analysis && player.playFrom(0, analysis.segments.length));
$("btn-retry").addEventListener("click", () => {
  hideError();
  if (lastJob) (lastJob.livret ? addLivretPhoto : translate)(lastJob);
});

// ---------- Terme de jeu touché dans une carte : sa règle ----------
const echapper = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Texte d'un passage, avec les termes du glossaire touchables (« Épuiser (Exhaust) »). */
function avecTermes(texte) {
  const frag = document.createDocumentFragment();
  const termes = Object.entries(currentGame?.glossaire || {}).filter(([en, fr]) => en && fr).sort((a, b) => b[1].length - a[1].length);
  if (!termes.length) { frag.append(frenchSpacing(texte)); return frag; }
  const motif = new RegExp(`(^|[^\\p{L}])(${termes.map(([, fr]) => echapper(fr)).join("|")})(\\s*\\([^)]{1,60}\\))?(?![\\p{L}])`, "giu");
  let fin = 0;
  for (const m of texte.matchAll(motif)) {
    const debut = m.index + m[1].length;
    frag.append(frenchSpacing(texte.slice(fin, debut)));
    const trouve = termes.find(([, fr]) => fr.toLowerCase() === m[2].toLowerCase());
    const b = Object.assign(document.createElement("button"), { type: "button", className: "terme", textContent: frenchSpacing(m[2] + (m[3] || "")) });
    b.setAttribute("aria-label", t("{terme} : voir la règle", { terme: m[2] }));
    b.addEventListener("click", (e) => { e.stopPropagation(); ouvrirTerme(trouve[0], trouve[1]); });
    frag.append(b);
    fin = debut + m[2].length + (m[3] || "").length;
  }
  frag.append(frenchSpacing(texte.slice(fin)));
  return frag;
}
let termeOuvert = 0, termeTexte = "";
async function ouvrirTerme(en, fr) {
  const moi = ++termeOuvert;
  if (!player.enPause) player.pause();
  termeTexte = "";
  $("terme-titre").textContent = fr.toLowerCase() === en.toLowerCase() ? fr : `${fr} (${en})`;
  $("terme-texte").textContent = t("Je cherche dans le livret…");
  $("terme-refs").replaceChildren();
  $("terme-ecouter").disabled = true;
  $("terme-ecouter").textContent = t("Écouter");
  ouvrir($("terme-dialog"));
  try {
    const r = await jeuxApi.terme(currentGame.id, en, fr, settings.model);
    if (moi !== termeOuvert) return;
    termeTexte = r.texte;
    $("terme-texte").textContent = frenchSpacing(r.texte);
    if (r.refs?.length) $("terme-refs").replaceChildren(blocPages(r.refs, { ajouter: null }));
    $("terme-ecouter").disabled = false;
  } catch (err) {
    if (moi === termeOuvert) $("terme-texte").textContent = err.message;
  }
}
$("terme-ecouter").addEventListener("click", async () => {
  if (!termeTexte) return;
  unlockAudio();
  const b = $("terme-ecouter");
  if (b.dataset.lit) { lecteurAide.couper(); return; }
  b.dataset.lit = "1";
  b.textContent = t("Arrêter");
  lecteurAide.dire(termeTexte);
  await lecteurAide.attendre();
  delete b.dataset.lit;
  b.textContent = t("Écouter");
});
function fermerTerme() { termeOuvert++; lecteurAide.couper(); delete $("terme-ecouter").dataset.lit; fermer($("terme-dialog")); }
$("terme-fermer").addEventListener("click", fermerTerme);
$("terme-dialog").addEventListener("cancel", (e) => { e.preventDefault(); fermerTerme(); });

// ---------- Voix d'un personnage, choisie à la main ----------
const nomAffiche = (cle) => cle.replace(/(^|[\s-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
const nomDeVoix = (id) => castVoiceOptions(voiceList, langue).find((v) => v.voice_id === id)?.name || t("Voix du compte");
/** ligne : passage de la carte affichée à rejouer avec la nouvelle voix. */
async function choisirVoix(nom, genre = null, ligne = null) {
  const actuelle = caster.toJSON().assigned[nom.trim().toLowerCase()];
  $("voix-titre").textContent = t("Voix de {nom}", { nom: nomAffiche(nom) });
  const liste = $("voix-list");
  const remplir = () => liste.replaceChildren(...voixPourGenre(genre, voiceList, langue).map((v) => {
    const li = document.createElement("li");
    if (v.voice_id === actuelle) li.className = "actif";
    const b = Object.assign(document.createElement("button"), { type: "button", className: "link", textContent: v.name });
    if (v.voice_id === actuelle) b.setAttribute("aria-current", "true");
    b.addEventListener("click", () => {
      fermer($("voix-dialog"));
      if (v.voice_id === actuelle) return;
      caster.choisir(nom, v.voice_id);
      saveCaster();
      renderVoixPersonnages();
      avis(t("{nom} parle maintenant avec {voix}", { nom: nomAffiche(nom), voix: v.name }));
      if (ligne === null || !analysis || $("view-result").hidden) return;
      segmentVoices = analysis.segments.map((s) => caster.voiceFor(s));
      player.clear();
      renderResult();
      unlockAudio();
      player.playFrom(ligne, 1);
    });
    li.append(b);
    return li;
  }));
  remplir();
  ouvrir($("voix-dialog"));
  if (!voiceList.length) { await ensureVoices().catch(() => {}); if ($("voix-dialog").open) remplir(); }
}
$("voix-fermer").addEventListener("click", () => fermer($("voix-dialog")));

/** « Le jeu » : les personnages déjà rencontrés par le groupe et leur voix. */
function renderVoixPersonnages() {
  const assigned = Object.entries(caster.toJSON().assigned).sort(([a], [b]) => a.localeCompare(b));
  $("jeu-voix").replaceChildren(...(assigned.length ? assigned.map(([cle, id]) => {
    const li = document.createElement("li");
    const b = Object.assign(document.createElement("button"), { type: "button", className: "link grow" });
    b.append(Object.assign(document.createElement("span"), { className: "nom", textContent: nomAffiche(cle) }),
      Object.assign(document.createElement("span"), { className: "meta", textContent: nomDeVoix(id) }));
    b.setAttribute("aria-label", t("{nom} : changer sa voix", { nom: nomAffiche(cle) }));
    b.addEventListener("click", () => choisirVoix(cle));
    li.append(b, Object.assign(document.createElement("span"), { className: "changer", textContent: t("Changer"), ariaHidden: "true" }));
    return li;
  }) : [emptyItem(t("Les personnages apparaissent ici après leur première réplique."))]));
}

// ---------- Réglages ----------
// Les voix du compte, puis les voix natives de la bibliothèque pour la langue de l'app.
async function ensureVoices() {
  const [compte, biblio] = await Promise.all([listVoices(), listLibrary().catch(() => [])]);
  const ids = new Set(compte.map((v) => v.voice_id));
  voiceList = [...compte, ...biblio.filter((v) => !ids.has(v.voice_id)).map((v) => ({ ...v, name: `${v.name} · ${t("bibliothèque")}` }))];
}

function fillVoiceSelects() {
  const status = $("voices-status");
  for (const role of ["narrateur", "regle", "creature"]) {
    const sel = $(`voice-${role}`);
    sel.replaceChildren(...castVoiceOptions(voiceList, langue).map((v) => {
      const o = document.createElement("option");
      o.value = v.voice_id;
      const g = v.labels?.gender ? ` (${v.labels.gender === "female" ? t("femme") : v.labels.gender === "male" ? t("homme") : v.labels.gender})` : "";
      o.textContent = `${v.name}${g}`;
      return o;
    }));
    sel.value = settings.voices[role] || "";
    sel.disabled = false;
  }
  status.textContent = t("Voix françaises par défaut. Les personnages reçoivent automatiquement une voix selon leur genre.");
}

async function refreshVoices() {
  $("voices-status").textContent = t("Chargement des voix…");
  try {
    await ensureVoices();
    fillVoiceSelects();
  } catch (err) {
    voiceList = [];
    fillVoiceSelects();
    $("voices-status").textContent = t("{erreur}. Les voix françaises par défaut restent disponibles.", { erreur: err.message.replace(/.$/, "") });
  }
}

const fmtVitesse = (v) => `${langue === "fr" ? v.toFixed(2).replace(".", ",") : v.toFixed(2)}×`;
let retourReglages = "home"; // écran d'où l'on vient
function openSettings() {
  const courant = ["home", "regles", "historique", "jeu", "result", "aide"].find((v) => !$(`view-${v}`).hidden);
  if (courant) retourReglages = courant;
  hideError();
  $("set-langue").value = langue;
  $("set-model").value = settings.model;
  $("set-rate").value = settings.rate;
  $("set-ambiance").checked = settings.ambiance;
  $("set-grand").checked = Boolean(settings.grandTexte);
  $("set-theme").value = settings.theme || "sombre";
  $("set-contraste").checked = Boolean(settings.contraste);
  $("rate-out").textContent = fmtVitesse(Number(settings.rate));
  fillVoiceSelects();
  show("reglages");
  afficherCouts($("couts"), jeuxApi.couts);
  if (voiceList.length === 0) refreshVoices();
}
function closeSettings() {
  if (retourReglages === "result" && analysis) return show("result");
  if (retourReglages === "regles" && currentGame) return openRegles();
  if (retourReglages === "historique" && currentGame) return openHistorique();
  if (retourReglages === "aide" && currentGame) return ouvrirAide();
  if (retourReglages === "jeu" && currentGame) { renderJeu(); return show("jeu"); }
  show("home");
}

// Chaque réglage s'enregistre dès qu'il change.
function enregistrer() { saveSettings(settings); }
$("btn-settings").addEventListener("click", openSettings);
$("set-rate").addEventListener("input", (e) => {
  settings.rate = Number(e.target.value);
  $("rate-out").textContent = fmtVitesse(settings.rate);
  audio.playbackRate = settings.rate;
  enregistrer();
});
$("set-ambiance").addEventListener("change", (e) => {
  settings.ambiance = e.target.checked;
  if (!settings.ambiance) ambiance.fadeOut();
  enregistrer();
});
$("set-theme").addEventListener("change", (e) => { settings.theme = e.target.value; appliquerAffichage(); enregistrer(); });
$("set-grand").addEventListener("change", (e) => { settings.grandTexte = e.target.checked; appliquerAffichage(); enregistrer(); });
$("set-contraste").addEventListener("change", (e) => { settings.contraste = e.target.checked; appliquerAffichage(); enregistrer(); });
$("set-langue").addEventListener("change", (e) => {
  // Chaque langue garde ses voix ; la page repart dans la nouvelle langue.
  const voixPar = { ...(settings.voixPar || {}), [langue]: settings.voices };
  settings = { ...settings, langue: e.target.value, voixPar, voices: voixPar[e.target.value] || defaultRoles(e.target.value) };
  enregistrer();
  location.reload();
});
$("set-model").addEventListener("change", (e) => { settings.model = e.target.value; enregistrer(); });
for (const role of ["narrateur", "regle", "creature"]) {
  $(`voice-${role}`).addEventListener("change", (e) => {
    if (!e.target.value) return;
    settings.voices = { ...settings.voices, [role]: e.target.value };
    enregistrer();
    caster = makeCaster();
  });
}
$("btn-new-game").addEventListener("click", async () => {
  if (!await demander({ titre: t("Oublier les voix ?"), texte: t("Les personnages de ce groupe recevront de nouvelles voix à la prochaine carte."), oui: t("Oublier"), danger: true })) return;
  caster.reset();
  saveCaster();
  if (currentGame) renderVoixPersonnages();
  avis(t("Voix des personnages oubliées"));
});

// Le débit est réinitialisé par iOS à chaque nouvelle source.
audio.addEventListener("loadedmetadata", () => { audio.playbackRate = settings.rate; });

// ---------- Profil de jeu ----------
const LOCALE = langue === "fr" ? "fr-CA" : navigator.language?.startsWith(langue) ? navigator.language : { en: "en-US", es: "es-ES", de: "de-DE" }[langue];
const fmtDate = (iso) => new Date(iso).toLocaleDateString(LOCALE, { day: "numeric", month: "long" });
const fmtHeure = (iso) => new Date(iso).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });
const firstLine = (a) => frenchSpacing(a.segments[0]?.texte_fr || "").slice(0, 140);

let jeuPret = Promise.resolve();
let choixJeu = 0; // le dernier jeu choisi l'emporte, même si une réponse plus ancienne arrive après
async function selectGame(id, { quiet = false } = {}) {
  const choix = ++choixJeu;
  let jeu = null, erreur = null;
  try {
    jeu = id ? await jeuxApi.get(id) : null;
  } catch (err) {
    erreur = err;
  }
  if (choix !== choixJeu) return;
  hideError();
  currentGame = jeu;
  settings.jeuActif = currentGame?.id || "";
  saveSettings(settings);
  caster = makeCaster();
  updateHome();
  redessinerVue();
  if (erreur && !quiet) showError(erreur.message, false);
}

/** Après un changement de jeu : l'écran ouvert montre tout de suite le nouveau jeu. */
function redessinerVue() {
  for (const t of TABS) delete defilement[t]; // nouveau contenu : on repart du haut
  const avant = vueActuelle;
  dessinerVue();
  if (avant === vueActuelle) {
    if (avant !== "regles") window.scrollTo(0, 0);
    entrer($(`view-${avant}`));
  }
}
function dessinerVue() {
  const vue = ["regles", "historique", "jeu", "result", "aide"].find((v) => !$(`view-${v}`).hidden);
  if (!vue) return;
  if (vue === "result") { player.stop(); ambiance.fadeOut(); return show("home"); } // carte de l'ancien jeu
  if (!currentGame) return show("home");
  if (vue === "regles") return openRegles();
  if (vue === "historique") return openHistorique();
  if (vue === "aide") return ouvrirAide();
  ouvrirJeu();
}
function ouvrirJeu() {
  $("jeu-travaux").replaceChildren(); // ceux du nouveau jeu arrivent avec suivreTravaux
  renderJeu();
  show("jeu");
  refreshGame();
  suivreTravaux();
}

async function refreshGame() {
  if (!currentGame) return;
  const id = currentGame.id;
  try {
    const jeu = await jeuxApi.get(id);
    if (currentGame?.id !== id) return; // on a changé de jeu entre-temps
    currentGame = jeu;
    updateHome();
    if (!$("view-jeu").hidden) renderJeu();
  } catch { /* on garde la version en mémoire */ }
}

// Dernier nom de jeu et de groupe affichés : l'en-tête est déjà en place à l'ouverture, rien ne saute.
const APERCU_KEY = "narrateur-jeux:apercu";
let apercu = null;
try { apercu = settings.jeuActif ? JSON.parse(localStorage.getItem(APERCU_KEY) || "null") : null; } catch { /* stockage bloqué */ }
function afficherApercu() {
  if (!apercu) return;
  $("titre-jeu").textContent = apercu.jeu;
  $("titre-groupe").textContent = apercu.groupe;
  majBarreGroupe();
}

function updateHome() {
  apercu = null;
  $("titre-jeu").textContent = currentGame ? currentGame.nom : t("Choisir un jeu");
  const groupe = currentGroupe();
  try { localStorage.setItem(APERCU_KEY, JSON.stringify(currentGame ? { jeu: currentGame.nom, groupe: groupe.nom } : null)); } catch { /* stockage bloqué */ }
  $("titre-groupe").textContent = groupe?.nom || "";
  $("btn-groupe").setAttribute("aria-label", t("Groupe : {nom}. Changer de groupe", { nom: groupe?.nom || "" }));
  majBarreGroupe();
  const parties = currentGroupe()?.parties || [];
  const precedente = parties.length >= 2 ? parties.at(-2) : null;
  // « Précédemment… » au début d'une partie, s'il y a une partie précédente à raconter.
  $("btn-precedemment").hidden = !(precedente?.cartes.length && currentPartie().cartes.length === 0);
  majReprise();
  majSuivre();
}

// Choix du jeu : la dernière liste connue s'affiche tout de suite, puis se met à jour.
for (const id of ["jeux-dialog", "groupes-dialog", "demande", "voix-dialog", "terme-dialog"]) fenetreDouce($(id));
preparerVuePage();
preparerDeconnexion($("btn-deconnexion"));
$("jeux-dialog").querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); fermer($("jeux-dialog")); });
let derniersJeux = null;
function openGamePicker() {
  $("jeu-nom").value = "";
  if (derniersJeux) afficherJeux(derniersJeux);
  else $("jeux-list").replaceChildren(Object.assign(document.createElement("li"), { className: "empty", textContent: t("Chargement…") }));
  ouvrir($("jeux-dialog"));
  jeuxApi.list().then((jeux) => {
    if (JSON.stringify(jeux) === JSON.stringify(derniersJeux)) return;
    derniersJeux = jeux;
    afficherJeux(jeux);
  }).catch((err) => {
    if (derniersJeux) return;
    $("jeux-list").replaceChildren(Object.assign(document.createElement("li"), { className: "empty", textContent: err.message }));
  });
}
function afficherJeux(jeux) {
    const items = jeux.map((j) => {
      const li = document.createElement("li");
      if (j.id === currentGame?.id) li.className = "actif";
      const b = Object.assign(document.createElement("button"), { type: "button", className: "link", textContent: j.nom });
      b.addEventListener("click", () => { fermer($("jeux-dialog")); if (j.id !== currentGame?.id) selectGame(j.id); });
      if (j.id === currentGame?.id) b.setAttribute("aria-current", "true");
      li.append(b);
      return li;
    });
    if (currentGame) {
      const li = document.createElement("li");
      const b = Object.assign(document.createElement("button"), { type: "button", className: "link", textContent: t("Sans jeu (traduction seulement)") });
      b.style.fontFamily = "var(--ui)";
      b.addEventListener("click", () => { fermer($("jeux-dialog")); selectGame(""); });
      li.append(b);
      items.push(li);
    }
    $("jeux-list").replaceChildren(...(items.length ? items : [Object.assign(document.createElement("li"), { className: "empty", textContent: t("Aucun jeu pour l'instant. Crée le premier ci-dessous.") })]));
}
$("btn-jeu").addEventListener("click", openGamePicker);
$("btn-creer-jeu").addEventListener("click", async () => {
  const nom = $("jeu-nom").value.trim();
  if (!nom) return $("jeu-nom").focus();
  try {
    const jeu = await jeuxApi.create(nom);
    fermer($("jeux-dialog"));
    await selectGame(jeu.id);
  } catch (err) {
    $("jeux-list").prepend(Object.assign(document.createElement("li"), { className: "empty", textContent: err.message }));
  }
});

// Onglets : Règles, Historique et Le jeu demandent d'abord de choisir un jeu.
for (const b of document.querySelectorAll(".tab")) {
  b.addEventListener("click", async () => {
    hideError();
    const tab = b.dataset.tab;
    if (tab === "historique" && vueActuelle === tab && histoFiltre) return openHistorique();
    if (tab === vueActuelle) return window.scrollTo({ top: tab === "regles" ? document.documentElement.scrollHeight : 0, behavior: doux() });
    if (tab === "home") return show("home");
    if (!currentGame) await jeuPret; // jeu encore en chargement à l'ouverture
    if (!currentGame) return openGamePicker();
    if (tab === "regles") return openRegles();
    if (tab === "historique") return openHistorique();
    ouvrirJeu();
  });
}
function retourLecture() {
  hideError();
  player.stop();
  ambiance.fadeOut();
  if (resultReturn === "historique" && currentGame) openHistorique();
  else show("home");
}

// Page du jeu : parties, livret, glossaire
function removeButton(label, onClick) {
  const b = Object.assign(document.createElement("button"), { type: "button", className: "remove" });
  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
  b.setAttribute("aria-label", label);
  b.addEventListener("click", onClick);
  return b;
}
const emptyItem = (text) => Object.assign(document.createElement("li"), { className: "empty", textContent: text });

let jeuAffiche = "";
const livretsOuverts = new Set();
const cartesLues = (n) => (!n ? t("Aucune carte lue") : n === 1 ? t("1 carte lue") : t("{n} cartes lues", { n }));
const nomDePartie = (p, n) => t("Partie {n}, {date}", { n, date: fmtDate(p.debut) });
function renderJeu() {
  const g = currentGame;
  const signature = JSON.stringify([g, currentGroupe().id]);
  if (signature === jeuAffiche) return; // rien de neuf : on ne touche pas à l'écran
  jeuAffiche = signature;

  const groupeActif = currentGroupe();
  $("jeu-groupes").replaceChildren(...g.groupes.map((gr) => {
    const li = document.createElement("li");
    if (gr.id === groupeActif.id) li.className = "actif";
    const n = gr.parties.reduce((t, p) => t + p.cartes.length, 0);
    const b = Object.assign(document.createElement("button"), { type: "button", className: "link grow" });
    const nom = Object.assign(document.createElement("span"), { className: "nom", textContent: gr.nom });
    if (gr.id === groupeActif.id) nom.append(Object.assign(document.createElement("span"), { className: "tag-actif", textContent: t("actif") }));
    b.append(nom, Object.assign(document.createElement("span"), { className: "meta", textContent: `${gr.parties.length > 1 ? t("{n} parties", { n: gr.parties.length }) : t("1 partie")}, ${cartesLues(n).toLowerCase()}` }));
    b.addEventListener("click", () => selectGroupe(gr.id));
    const renommer = removeButton(t("Renommer {nom}", { nom: gr.nom }), async () => {
      const nom = await demander({ titre: t("Nom du groupe"), oui: t("Renommer"), champ: gr.nom });
      if (!nom || nom === gr.nom) return;
      try { await jeuxApi.renommerGroupe(g.id, gr.id, nom); await refreshGame(); } catch (err) { showError(err.message, false); }
    });
    renommer.classList.add("renommer");
    renommer.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 19.5l1-4.2L16 4.8a1.9 1.9 0 0 1 2.7 0l.5.5a1.9 1.9 0 0 1 0 2.7L8.7 18.5l-4.2 1ZM14 7l3 3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
    li.append(b, renommer);
    if (g.groupes.length > 1) {
      li.append(removeButton(t("Supprimer le groupe {nom}", { nom: gr.nom }), async () => {
        const parties = gr.parties.length > 1 ? t("Ses {n} parties", { n: gr.parties.length }) : t("Sa partie");
        if (!await demander({ titre: t("Supprimer « {nom} » ?", { nom: gr.nom }), texte: t("{parties}, son historique et ses voix disparaîtront de l'app. Le livret et le glossaire restent.", { parties }), oui: t("Supprimer"), danger: true })) return;
        hideError();
        try {
          await jeuxApi.supprimerGroupe(g.id, gr.id);
          avis(t("Groupe « {nom} » supprimé", { nom: gr.nom }));
          const etaitActif = currentGroupe().id === gr.id;
          await refreshGame();
          if (etaitActif && currentGame?.id === g.id) selectGroupe(currentGame.groupes[0].id);
        } catch (err) { showError(err.message, false); }
      }));
    }
    return li;
  }));
  renderVoixPersonnages();
  $("parties-titre").textContent = frenchSpacing(g.groupes.length > 1 ? t("Parties de « {nom} »", { nom: groupeActif.nom }) : t("Parties"));
  document.querySelector('.sections [data-section="jeu-extensions-bloc"]').hidden = !(g.extensions || []).length;

  $("jeu-parties").replaceChildren(...[...groupeActif.parties].reverse().map((p, idx) => {
    const li = document.createElement("li");
    const b = Object.assign(document.createElement("button"), { type: "button", className: "link grow" });
    const nomPartie = Object.assign(document.createElement("span"), { className: "nom", textContent: nomDePartie(p, groupeActif.parties.length - idx) });
    if (idx === 0) nomPartie.append(Object.assign(document.createElement("span"), { className: "tag-actif", textContent: t("en cours") }));
    b.append(nomPartie,
      Object.assign(document.createElement("span"), { className: "meta", textContent: cartesLues(p.cartes.length) }));
    b.addEventListener("click", () => openHistorique(p.id));
    li.append(b);
    return li;
  }));

  // Un livret = une ligne ; ses sections s'ouvrent au besoin.
  const livrets = new Map();
  for (const page of g.livret) {
    const cle = page.source || page.id;
    if (!livrets.has(cle)) livrets.set(cle, []);
    livrets.get(cle).push(page);
  }
  const nomExt = (id) => (g.extensions || []).find((e) => e.id === id)?.nom || "?";
  const etiquette = (page) => {
    const texte = page.genre === "faq" ? t("FAQ et errata") : page.extension ? t("Extension : {nom}", { nom: nomExt(page.extension) }) : "";
    return texte ? [Object.assign(document.createElement("span"), { className: "tag-livret", textContent: texte })] : [];
  };
  const ligneSection = (page, titre, tag = true) => {
    const li = document.createElement("li");
    const nom = Object.assign(document.createElement("span"), { className: "grow" });
    nom.append(...(tag ? etiquette(page) : []), titre);
    li.append(nom, removeButton(t("Retirer {nom}", { nom: page.titre }), async () => {
      if (!await demander({ titre: t("Retirer du livret ?"), texte: t("« {nom} » ne servira plus aux réponses.", { nom: page.titre }), oui: t("Retirer"), danger: true })) return;
      try { await jeuxApi.retirerPage(g.id, page.id); await refreshGame(); avis(t("Retiré du livret")); } catch (err) { showError(err.message, false); }
    }));
    return li;
  };
  $("jeu-livret").replaceChildren(...(g.livret.length ? [...livrets].map(([cle, pages]) => {
    if (pages.length < 2) return ligneSection(pages[0], frenchSpacing(pages[0].titre.replaceAll("_", " ")));
    const li = document.createElement("li");
    const d = Object.assign(document.createElement("details"), { className: "livret", open: livretsOuverts.has(cle) });
    d.addEventListener("toggle", () => livretsOuverts[d.open ? "add" : "delete"](cle));
    const s = document.createElement("summary");
    const nom = Object.assign(document.createElement("span"), { className: "grow" });
    nom.append(...etiquette(pages[0]), pages[0].titre.replace(/, p\. [\d–]+$/, "").replaceAll("_", " "));
    nom.append(Object.assign(document.createElement("span"), { className: "meta", textContent: t("{n} sections", { n: pages.length }) }));
    s.append(nom);
    const ol = Object.assign(document.createElement("ol"), { className: "plain-list" });
    ol.append(...pages.map((p) => ligneSection(p, p.titre.match(/p\. [\d–]+$/)?.[0].replace(/^p\. (.*)/, (_, n) => t(n.includes("–") ? "Pages {p}" : t("Page {p}"), { p: n })) ?? p.titre, false)));
    d.append(s, ol);
    li.append(d);
    return li;
  }) : [emptyItem(t("Aucune page pour l'instant."))]));
  const sansImages = new Map(g.livret.filter((p) => p.source && !p.images).map((p) => [p.source, p.titre.replace(/, p\. [\d–]+$/, "")]));
  $("jeu-images").replaceChildren(...[...sansImages].map(([source, titre]) => ligneImages(g, source, titre)));

  renderCibles(g);
  renderExtensions(g, groupeActif);
  renderMaison(g, groupeActif);
  $("jeu-surprise").checked = aSurprises(g);

  const termes = Object.entries(g.glossaire).sort(([a], [b]) => a.localeCompare(b));
  $("jeu-glossaire").replaceChildren(...(termes.length ? termes.map(([en, fr]) => {
    const li = document.createElement("li");
    li.append(Object.assign(document.createElement("span"), { className: "en", textContent: en }),
      Object.assign(document.createElement("span"), { className: "fr", textContent: fr }),
      removeButton(t("Retirer {nom}", { nom: en }), async () => {
        try { await jeuxApi.retirerTerme(g.id, en); await refreshGame(); } catch (err) { showError(err.message, false); }
      }));
    return li;
  }) : [emptyItem(t("Le glossaire se remplit tout seul au fil des cartes lues."))]));
}

// Où va le prochain ajout au livret : jeu de base, FAQ et errata, ou une extension.
let cibleLivret = "";
function renderCibles(g) {
  const choix = [["", t("Le jeu de base")], ["faq", t("FAQ et errata officiels")],
    ...(g.extensions || []).map((e) => [`ext:${e.id}`, e.secret ? t("Contenu secret : {nom}", { nom: e.nom }) : t("Extension : {nom}", { nom: e.nom })]),
    ["nouvelle", t("Nouvelle extension…")], ["secret", t("Nouveau contenu secret (enveloppe, boîte…)…")]];
  if (!choix.some(([v]) => v === cibleLivret)) cibleLivret = "";
  $("livret-cible").replaceChildren(...choix.map(([value, textContent]) => Object.assign(document.createElement("option"), { value, textContent })));
  $("livret-cible").value = cibleLivret;
}
$("livret-cible").addEventListener("change", async (e) => {
  const choix = e.target.value;
  if (choix !== "nouvelle" && choix !== "secret") { cibleLivret = choix; return; }
  e.target.value = cibleLivret;
  const secret = choix === "secret";
  const nom = await demander(secret
    ? { titre: t("Nom du contenu secret"), texte: t("Ex. Enveloppe A. Ses pages restent fermées jusqu'à ce que le groupe l'ouvre dans « Le jeu »."), oui: t("Créer"), champ: "" }
    : { titre: t("Nom de l'extension"), texte: t("Ses pages ne serviront qu'aux groupes qui l'utilisent."), oui: t("Créer"), champ: "" });
  if (!nom) return;
  try {
    const ext = await jeuxApi.creerExtension(currentGame.id, nom, currentGroupe().id, secret);
    cibleLivret = `ext:${ext.id}`;
    await refreshGame();
    renderCibles(currentGame);
    avis(t("Extension « {nom} » créée : ajoute ses pages", { nom: ext.nom }));
  } catch (err) { showError(err.message, false); }
});

$("jeu-surprise").addEventListener("change", async (e) => {
  try {
    await jeuxApi.reglagesJeu(currentGame.id, { sansSurprise: e.target.checked });
    await refreshGame();
    avis(e.target.checked ? t("Aucune surprise ne sera gâchée") : t("Surprises : réponses complètes"));
  } catch (err) { e.target.checked = !e.target.checked; showError(err.message, false); }
});

// Raccourcis de la page « Le jeu ».
for (const b of document.querySelectorAll(".sections button")) {
  b.addEventListener("click", () => {
    const cible = $(b.dataset.section);
    cible?.scrollIntoView({ behavior: doux(), block: "start" });
    cible?.querySelector("h3")?.setAttribute("tabindex", "-1");
    cible?.querySelector("h3")?.focus({ preventScroll: true });
  });
}

/** Extensions du jeu, activées ou non pour le groupe actif. */
function renderExtensions(g, groupe) {
  const exts = g.extensions || [];
  $("jeu-extensions-bloc").hidden = !exts.length;
  $("extensions-titre").textContent = frenchSpacing(g.groupes.length > 1 ? t("Extensions de « {nom} »", { nom: groupe.nom }) : t("Extensions"));
  $("jeu-extensions").replaceChildren(...exts.map((e) => {
    const li = document.createElement("li");
    const label = Object.assign(document.createElement("label"), { className: "grow bascule" });
    const n = new Set(g.livret.filter((p) => p.extension === e.id).map((p) => p.source || p.id)).size;
    const nom = Object.assign(document.createElement("span"), { className: "grow" });
    if (e.secret) nom.append(Object.assign(document.createElement("span"), { className: "tag-livret", textContent: t("Secret") }));
    nom.append(e.nom, Object.assign(document.createElement("span"), { className: "meta", textContent: `${n ? t(n > 1 ? "{n} documents" : "1 document", { n }) : t("Aucune page encore")}${e.secret ? ` · ${(groupe.extensions || []).includes(e.id) ? t("ouvert par ce groupe") : t("fermé : à ouvrir quand le jeu le dit")}` : ""}` }));
    const caseExt = Object.assign(document.createElement("input"), { type: "checkbox", checked: (groupe.extensions || []).includes(e.id) });
    caseExt.setAttribute("role", "switch");
    caseExt.addEventListener("change", async () => {
      const actives = new Set(currentGroupe().extensions || []);
      if (caseExt.checked) actives.add(e.id); else actives.delete(e.id);
      try {
        await jeuxApi.extensionsGroupe(g.id, currentGroupe().id, [...actives]);
        await refreshGame();
        avis(caseExt.checked ? t("« {nom} » utilisée par ce groupe", { nom: e.nom }) : t("« {nom} » mise de côté pour ce groupe", { nom: e.nom }));
      } catch (err) { caseExt.checked = !caseExt.checked; showError(err.message, false); }
    });
    label.append(nom, caseExt);
    li.append(label);
    return li;
  }));
}

/** Règles maison du groupe actif. */
function renderMaison(g, groupe) {
  const regles = groupe.reglesMaison || [];
  $("maison-titre").textContent = frenchSpacing(g.groupes.length > 1 ? t("Règles maison de « {nom} »", { nom: groupe.nom }) : t("Règles maison"));
  $("jeu-maison").replaceChildren(...(regles.length ? regles.map((r) => {
    const li = document.createElement("li");
    const nom = Object.assign(document.createElement("span"), { className: "grow" });
    if (r.decision) nom.append(Object.assign(document.createElement("span"), { className: "tag-livret", textContent: t("Décision") }));
    nom.append(frenchSpacing(r.texte));
    li.append(nom, removeButton(t("Retirer {nom}", { nom: r.texte }), async () => {
      if (!await demander({ titre: t("Retirer cette règle maison ?"), texte: r.texte, oui: t("Retirer"), danger: true })) return;
      try { await jeuxApi.retirerMaison(g.id, groupe.id, r.id); await refreshGame(); avis(t("Règle maison retirée")); } catch (err) { showError(err.message, false); }
    }));
    return li;
  }) : [emptyItem(t("Aucune règle maison pour l'instant."))]));
}
$("maison-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const texte = $("maison-texte").value.trim();
  if (!texte) return $("maison-texte").focus();
  try {
    await jeuxApi.ajouterMaison(currentGame.id, currentGroupe().id, texte);
    $("maison-texte").value = "";
    $("maison-texte").blur();
    await refreshGame();
    avis(t("Règle maison ajoutée"));
  } catch (err) { showError(err.message, false); }
});

/** Livret lu avant que l'app garde les pages : on ajoute le même PDF, sans relecture. */
function choixPdf(g, source, fini = () => {}) {
  const b = boutonFichier(Object.assign(document.createElement("label"), { className: "small-btn" }));
  const champ = Object.assign(document.createElement("input"), { type: "file", accept: "application/pdf", hidden: true });
  const mot = Object.assign(document.createElement("span"), { textContent: t("Choisir le PDF") });
  b.append(champ, mot);
  champ.addEventListener("change", async () => {
    const f = champ.files?.[0];
    if (!f) return;
    hideError();
    mot.textContent = t("Envoi…");
    champ.disabled = true;
    try { await jeuxApi.ajouterImages(g.id, source, f); await refreshGame(); await fini(); }
    catch (err) { mot.textContent = t("Choisir le PDF"); champ.disabled = false; champ.value = ""; showError(err.message, false); }
  });
  return b;
}
function ligneImages(g, source, titre) {
  const li = document.createElement("li");
  const texte = Object.assign(document.createElement("span"), { className: "grow", textContent: t("Montrer les pages dans les réponses") });
  texte.append(Object.assign(document.createElement("span"), { className: "meta", textContent: t("Choisis de nouveau le PDF « {titre} »", { titre }) }));
  li.append(texte, choixPdf(g, source));
  return li;
}

// Lecture d'un livret PDF en arrière-plan : progression affichée dans « Le jeu ».
let suiviTravaux = null;
async function suivreTravaux() {
  if (!currentGame || suiviTravaux) return;
  const tick = async () => {
    const id = currentGame?.id;
    if (!id) { clearInterval(suiviTravaux); suiviTravaux = null; return; }
    let travaux = [];
    try { travaux = await jeuxApi.travaux(id); } catch { /* on réessaie au prochain tour */ }
    if (currentGame?.id !== id) return; // jeu changé : le prochain tour suivra le nouveau
    const box = $("jeu-travaux");
    // Les lignes restent en place d'un tour à l'autre : la barre avance en douceur.
    const anciens = new Map([...box.children].map((li) => [li.dataset.id, li]));
    const visibles = travaux.filter((t) => t.etat !== "fini");
    for (const [cle, li] of anciens) if (!visibles.some((t) => t.id === cle)) li.remove();
    for (const tr of visibles) {
      const li = anciens.get(tr.id) || document.createElement("li");
      li.dataset.id = tr.id;
      const texte = li.firstChild || li.appendChild(document.createTextNode(""));
      li.className = tr.etat === "erreur" ? "travail erreur" : "travail";
      texte.data = tr.etat === "erreur"
        ? t("« {titre} » : {erreur}", { titre: tr.titre, erreur: tErreur(tr.erreur) })
        : t("Lecture de « {titre} » : {faites} sur {total} pages", tr);
      let bar = li.querySelector(".barre");
      if (tr.etat === "en cours") {
        if (!bar) li.append(bar = Object.assign(document.createElement("span"), { className: "barre" }));
        bar.style.setProperty("--p", (tr.faites / Math.max(1, tr.total)).toFixed(3));
      } else bar?.remove();
      if (!li.isConnected) box.append(li);
    }
    const enCours = travaux.some((t) => t.etat === "en cours");
    await refreshGame();
    if (!enCours) { clearInterval(suiviTravaux); suiviTravaux = null; }
  };
  suiviTravaux = setInterval(tick, 2500);
  tick();
}

// Groupes : chaque téléphone retient le sien, par jeu.
function selectGroupe(id) {
  settings.groupes = { ...(settings.groupes || {}), [currentGame.id]: id };
  saveSettings(settings);
  caster = makeCaster(); // chaque groupe a les voix de ses propres personnages
  updateHome();
  if (!$("view-jeu").hidden) renderJeu(); // on garde la position dans la page
  else redessinerVue();
}

// Sélecteur de groupe (sous le nom du jeu)
$("btn-groupe").addEventListener("click", async () => {
  await jeuPret;
  if (!currentGame) return openGamePicker();
  $("groupes-nom").value = "";
  $("groupes-erreur").hidden = true;
  $("groupes-jeu").textContent = t("Pour {jeu}. Chaque groupe a ses parties, son historique et sa discussion.", { jeu: currentGame.nom });
  const actif = currentGroupe().id;
  $("groupes-list").replaceChildren(...currentGame.groupes.map((gr) => {
    const li = document.createElement("li");
    if (gr.id === actif) li.className = "actif";
    const b = Object.assign(document.createElement("button"), { type: "button", className: "link", textContent: gr.nom });
    if (gr.id === actif) b.setAttribute("aria-current", "true");
    b.addEventListener("click", () => { fermer($("groupes-dialog")); if (gr.id !== actif) selectGroupe(gr.id); });
    li.append(b);
    return li;
  }));
  ouvrir($("groupes-dialog"));
});
$("btn-groupes-fermer").addEventListener("click", () => fermer($("groupes-dialog")));
$("groupes-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const nom = $("groupes-nom").value.trim();
  if (!nom) return $("groupes-nom").focus();
  try {
    const groupe = await jeuxApi.creerGroupe(currentGame.id, nom);
    await refreshGame();
    fermer($("groupes-dialog"));
    selectGroupe(groupe.id);
    avis(t("Groupe « {nom} » créé", { nom: groupe.nom }));
  } catch (err) {
    $("groupes-erreur").textContent = err.message;
    $("groupes-erreur").hidden = false;
  }
});
$("groupe-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const nom = $("groupe-nom").value.trim();
  if (!nom) return $("groupe-nom").focus();
  try {
    const groupe = await jeuxApi.creerGroupe(currentGame.id, nom);
    $("groupe-nom").value = "";
    $("groupe-nom").blur();
    await refreshGame();
    selectGroupe(groupe.id);
    avis(t("Groupe « {nom} » créé", { nom: groupe.nom }));
  } catch (err) { showError(err.message, false); }
});

$("btn-nouvelle-partie").addEventListener("click", async () => {
  const titre = currentGame.groupes.length > 1 ? t("Nouvelle partie pour « {nom} » ?", { nom: currentGroupe().nom }) : t("Nouvelle partie ?");
  if (!await demander({ titre, texte: t("La partie actuelle reste dans l'historique."), oui: t("Commencer") })) return;
  try {
    await jeuxApi.nouvellePartie(currentGame.id, currentGroupe().id);
    await refreshGame();
    show("home");
    avis(t("Nouvelle partie commencée"));
  } catch (err) { showError(err.message, false); }
});

// Livret : photo (avec le cadre de sélection) ou PDF
$("livret-photo").addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (file) handlePhoto(file, "livret");
});
$("livret-pdf").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  await uploadLivret(file, file.name.replace(/\.pdf$/i, ""), "application/pdf");
});

async function addLivretPhoto(job) {
  lastJob = { ...job, livret: true };
  const blob = await cropAndResize(job.img, job.crop, 2000); // plus grand : le texte du livret est petit
  await uploadLivret(blob, t("Page {n}", { n: currentGame.livret.length + 1 }), "image/jpeg", true);
}

async function uploadLivret(blob, titre, type, fromCrop = false) {
  hideError();
  show("loading");
  const isPdf = type === "application/pdf";
  $("loading-text").textContent = isPdf ? t("Envoi du livret") : t("Lecture de la page du livret");
  try {
    await jeuxApi.ajouterPage(currentGame.id, blob, titre, type, settings.model, cibleLivret);
    await refreshGame();
    renderJeu();
    show("jeu");
    if (isPdf) suivreTravaux(); // la lecture continue en arrière-plan sur le PC
  } catch (err) {
    show(fromCrop ? "crop" : "jeu");
    showError(err.message, fromCrop);
  }
}

// Aide-mémoire : le déroulement du tour, tiré du livret une fois pour toutes
let aideRetour = "home";
let aideLue = null; // numéro de la section lue à voix haute
let aideEcoute = 0;
let aideParle = false; // faux tant que la voix se prépare
let aideTour = 0; // un seul suivi de préparation à la fois
const lecteurAide = createLecteur(audio, (t) => speakWithFallback(t, settings.voices.regle));
function arreterAide() {
  aideEcoute++;
  if (aideLue !== null) lecteurAide.couper();
  aideLue = null;
  majBoutonsAide();
}
function majBoutonsAide() {
  ecran.garder("aide", aideLue !== null);
  [...$("aide-sections").querySelectorAll(".aide-ecouter")].forEach((b, i) => { b.textContent = i !== aideLue ? t("Écouter") : aideParle ? t("Arrêter") : t("Un instant…"); });
}
async function lireAide(i, section) {
  const couper = i === aideLue;
  arreterAide();
  if (couper) return;
  hideError();
  player.stop();
  ambiance.fadeOut();
  unlockAudio();
  const moi = aideEcoute;
  aideLue = i;
  aideParle = false;
  majBoutonsAide();
  // Sans les mots anglais entre parenthèses. Une seule lecture par section : la voix enchaîne naturellement, sans trou entre les points.
  lecteurAide.dire([section.titre, ...section.points].map((t) => t.replace(/\s*\([^)]*\)/g, "")).map((t) => (/[.!?…]$/.test(t) ? t : `${t}.`)).join("\n"), () => { aideParle = true; majBoutonsAide(); });
  const err = await lecteurAide.attendre();
  if (moi !== aideEcoute) return;
  aideLue = null;
  majBoutonsAide();
  if (err) showError(err.message, false);
}
function ouvrirAide() {
  hideError();
  if (TABS.includes(vueActuelle)) aideRetour = vueActuelle;
  arreterAide();
  renderAide();
  show("aide");
  suivreAide();
}
function renderAide(etat = "", erreur = null) {
  const { aide, livret } = currentGame;
  const enCours = etat === "en cours";
  $("aide-etat").textContent = frenchSpacing(
    enCours ? t("Je lis le livret pour préparer l'aide-mémoire. Ça prend une minute ou deux ; tu peux continuer à jouer.")
    : erreur ? tErreur(erreur)
    : !livret.length ? t("Ajoute d'abord le livret de règles dans « Le jeu ».")
    : !aide ? t("Le déroulement du tour, les actions et la fin de partie de {jeu}, en français, à partir du livret.", { jeu: currentGame.nom })
    : aide.perime ? t("Le livret a changé depuis : tu peux refaire l'aide-mémoire.") : "");
  const b = $("btn-aide-preparer");
  b.hidden = enCours;
  b.textContent = !livret.length ? t("Ajouter le livret") : erreur ? t("Réessayer") : aide ? t("Refaire l'aide-mémoire") : t("Préparer l'aide-mémoire");
  b.classList.toggle("btn-primary", !aide || aide.perime || Boolean(erreur));
  $("aide-pied").hidden = !aide;
  $("view-aide").classList.toggle("a-fiche", Boolean(aide) && !aide.perime && !erreur);
  const cle = JSON.stringify([currentGame.id, aide?.date]);
  if ($("aide-sections").dataset.cle === cle) return; // fiche déjà affichée
  $("aide-sections").dataset.cle = cle;
  arreterAide();
  $("aide-sections").replaceChildren(...(aide?.sections || []).map((s, i) => {
    const art = Object.assign(document.createElement("article"), { className: "sheet panel aide-fiche" });
    const tete = Object.assign(document.createElement("div"), { className: "aide-tete" });
    const ecouter = Object.assign(document.createElement("button"), { type: "button", className: "small-btn aide-ecouter", textContent: t("Écouter") });
    ecouter.addEventListener("click", () => lireAide(i, s));
    tete.append(Object.assign(document.createElement("h3"), { textContent: frenchSpacing(s.titre) }), ecouter);
    const liste = document.createElement(s.etapes ? "ol" : "ul");
    liste.append(...s.points.map((p) => Object.assign(document.createElement("li"), { textContent: frenchSpacing(p) })));
    art.append(tete, liste);
    return art;
  }));
}
/** Suit la préparation tant que l'écran est ouvert ; elle continue sur l'ordinateur même si on le quitte. */
async function suivreAide() {
  const id = currentGame.id, moi = ++aideTour;
  for (;;) {
    let r = null;
    try { r = await jeuxApi.aide(id); } catch { /* on réessaie */ }
    if (moi !== aideTour || currentGame?.id !== id) return;
    if (r) currentGame.aide = r.aide;
    if (vueActuelle !== "aide") return;
    if (r) renderAide(r.etat, r.etat === "erreur" ? r.erreur : null);
    if (r && r.etat !== "en cours") return;
    if (!r) $("aide-etat").textContent = t("L'ordinateur ne répond pas. Je réessaie…");
    await new Promise((ok) => setTimeout(ok, 2500));
    if (moi !== aideTour || vueActuelle !== "aide") return;
  }
}
$("btn-aide").addEventListener("click", async () => {
  await jeuPret;
  if (!currentGame) return openGamePicker();
  ouvrirAide();
});
function retourAide() {
  hideError();
  if (aideRetour === "regles" && currentGame) return openRegles();
  if (aideRetour === "historique" && currentGame) return openHistorique();
  if (aideRetour === "jeu" && currentGame) return ouvrirJeu();
  show("home");
}
$("btn-aide-preparer").addEventListener("click", async () => {
  if (!currentGame.livret.length) return ouvrirJeu();
  const id = currentGame.id;
  aideTour++;
  renderAide("en cours");
  try {
    await jeuxApi.preparerAide(id, settings.model);
    if (currentGame?.id === id && vueActuelle === "aide") suivreAide();
  } catch (err) {
    if (currentGame?.id === id && vueActuelle === "aide") renderAide("erreur", err.message);
  }
});

// Apprendre le jeu : mise en place pas à pas, avec les pages, et une leçon parlée.
let apprendreTour = 0, leconLue = 0;
const CLE_ETAPES = () => `narrateur-jeux:mise-en-place:${currentGame.id}`;
function etapesFaites() { try { return new Set(JSON.parse(localStorage.getItem(CLE_ETAPES()) || "[]")); } catch { return new Set(); } }
function arreterLecon() {
  leconLue++;
  lecteurAide.couper();
  ecran.garder("aide", false);
  $("apprendre-ecouter").textContent = t("Tout écouter");
  for (const x of $("apprendre-lecon").querySelectorAll(".lu")) x.classList.remove("lu");
}
function ouvrirApprendre() {
  hideError();
  arreterAide();
  renderApprendre();
  show("apprendre");
  suivreApprendre();
}
$("btn-apprendre").addEventListener("click", () => { if (currentGame) ouvrirApprendre(); });
function renderApprendre(etat = "", erreur = null) {
  const a = currentGame.apprendreVue || null;
  const enCours = etat === "en cours";
  $("apprendre-etat").textContent = frenchSpacing(
    enCours ? t("Je lis le livret pour préparer la mise en place et la leçon. Ça prend une minute ou deux.")
    : erreur ? tErreur(erreur)
    : !currentGame.livret.length ? t("Ajoute d'abord le livret de règles dans « Le jeu ».")
    : !a ? t("La mise en place pas à pas, avec les pages du livret, et une leçon à écouter avant la première partie.")
    : a.perime ? t("Le livret a changé depuis : tu peux refaire la leçon.") : "");
  const b = $("btn-apprendre-preparer");
  b.hidden = enCours || (a && !a.perime && !erreur);
  b.textContent = !currentGame.livret.length ? t("Ajouter le livret") : erreur ? t("Réessayer") : a ? t("Refaire la leçon") : t("Préparer la leçon");
  $("apprendre-contenu").hidden = !a;
  if (!a) return;
  const cle = JSON.stringify([currentGame.id, a.date]);
  if ($("apprendre-contenu").dataset.cle === cle) return;
  $("apprendre-contenu").dataset.cle = cle;
  $("apprendre-lecon").replaceChildren(...a.lecon.flatMap((p) => [
    Object.assign(document.createElement("h4"), { textContent: frenchSpacing(p.titre) }),
    Object.assign(document.createElement("p"), { textContent: frenchSpacing(p.texte) }),
  ]));
  const faites = etapesFaites();
  $("apprendre-etapes").replaceChildren(...a.miseEnPlace.map((e, i) => {
    const li = Object.assign(document.createElement("li"), { className: faites.has(i) ? "fait" : "" });
    const label = document.createElement("label");
    const c = Object.assign(document.createElement("input"), { type: "checkbox", checked: faites.has(i) });
    c.addEventListener("change", () => {
      const f = etapesFaites();
      if (c.checked) f.add(i); else f.delete(i);
      li.classList.toggle("fait", c.checked);
      try { localStorage.setItem(CLE_ETAPES(), JSON.stringify([...f])); } catch { /* stockage bloqué */ }
    });
    label.append(c, Object.assign(document.createElement("span"), { textContent: frenchSpacing(e.texte) }));
    li.append(label);
    if (e.refs?.length) li.append(blocPages(e.refs, { ajouter: null }));
    return li;
  }));
}
async function suivreApprendre() {
  const id = currentGame.id, moi = ++apprendreTour;
  for (;;) {
    let r = null;
    try { r = await jeuxApi.apprendre(id); } catch { /* on réessaie */ }
    if (moi !== apprendreTour || currentGame?.id !== id || vueActuelle !== "apprendre") return;
    if (r) { currentGame.apprendreVue = r.apprendre; renderApprendre(r.etat, r.etat === "erreur" ? r.erreur : null); }
    if (r && r.etat !== "en cours") return;
    await new Promise((ok) => setTimeout(ok, 2500));
  }
}
$("btn-apprendre-preparer").addEventListener("click", async () => {
  if (!currentGame.livret.length) return ouvrirJeu();
  const id = currentGame.id;
  apprendreTour++;
  renderApprendre("en cours");
  try {
    await jeuxApi.preparerApprendre(id, settings.model);
    if (currentGame?.id === id && vueActuelle === "apprendre") suivreApprendre();
  } catch (err) {
    if (currentGame?.id === id && vueActuelle === "apprendre") renderApprendre("erreur", err.message);
  }
});
$("apprendre-ecouter").addEventListener("click", async () => {
  const a = currentGame?.apprendreVue;
  if (!a) return;
  if ($("apprendre-ecouter").textContent === t("Arrêter")) return arreterLecon();
  arreterLecon();
  unlockAudio();
  player.stop();
  const moi = leconLue;
  $("apprendre-ecouter").textContent = t("Arrêter");
  ecran.garder("aide", true);
  const titres = $("apprendre-lecon").querySelectorAll("h4");
  for (const [i, p] of a.lecon.entries()) {
    if (moi !== leconLue) return;
    titres[i]?.classList.add("lu");
    titres[i]?.scrollIntoView({ behavior: doux(), block: "center" });
    lecteurAide.dire(`${p.titre}.\n${p.texte}`);
    const err = await lecteurAide.attendre();
    titres[i]?.classList.remove("lu");
    if (err) { if (moi === leconLue) showError(err.message, false); break; }
  }
  if (moi === leconLue) arreterLecon();
});

// Historique : toutes les parties, la plus récente d'abord
let histoFiltre = null;
function openHistorique(partieId = null) {
  histoFiltre = partieId;
  hideError();
  if (partieId) delete defilement.historique;
  const box = $("historique");
  box.replaceChildren();
  const toutes = currentGroupe().parties;
  if (partieId && toutes.length > 1) {
    const b = Object.assign(document.createElement("button"), { type: "button", className: "reessayer histo-toutes", textContent: t("Voir toutes les parties") });
    b.addEventListener("click", () => { openHistorique(); window.scrollTo(0, 0); });
    box.append(b);
  }
  if (!partieId && !toutes.some((p) => p.cartes.length)) {
    const v = Object.assign(document.createElement("div"), { className: "vide" });
    const b = Object.assign(document.createElement("button"), { type: "button", className: "btn", textContent: t("Lire une carte") });
    b.addEventListener("click", () => show("home"));
    v.append(Object.assign(document.createElement("h3"), { textContent: t("Aucune carte lue") }),
      Object.assign(document.createElement("p"), { textContent: t("Chaque carte photographiée se range ici. Tu pourras la relire et la réécouter.") }), b);
    box.append(v);
    return show("historique");
  }
  if (!partieId) box.append(blocJournal());
  for (const [i, p] of [...toutes.entries()].reverse()) {
    if (partieId && p.id !== partieId) continue;
    box.append(Object.assign(document.createElement("h3"), { className: "histo-partie", textContent: nomDePartie(p, i + 1) }));
    if (p.cartes.length) box.append(boutonsExport(p, i + 1));
    if (!p.cartes.length) box.append(Object.assign(document.createElement("p"), { className: "histo-vide", textContent: t("Aucune carte lue pour l'instant.") }));
    for (const c of [...p.cartes].reverse()) {
      const b = Object.assign(document.createElement("button"), { type: "button", className: "histo-carte" });
      b.append(Object.assign(document.createElement("time"), { textContent: fmtHeure(c.date) }), firstLine(c.analyse));
      b.addEventListener("click", () => { unlockAudio(); playAnalysis(c.analyse, "historique"); });
      box.append(b);
    }
  }
  show("historique");
}

// Exporter une partie : le texte (cartes, résumé, questions) ou l'audio des cartes, en souvenir.
const nomFichier = (p, n, ext) => `${`${currentGame.nom}-${t("partie")}-${n}`.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w-]+/g, "-").replace(/-+/g, "-").toLowerCase()}.${ext}`;
async function partager(blob, nom) {
  const fichier = new File([blob], nom, { type: blob.type });
  if (navigator.canShare?.({ files: [fichier] })) {
    try { await navigator.share({ files: [fichier], title: nom }); return; } catch (err) { if (err?.name === "AbortError") return; }
  }
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: nom });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}
function texteDePartie(p, n) {
  const lignes = [`${currentGame.nom} : ${nomDePartie(p, n)}`, ""];
  if (p.resume) lignes.push(t("Précédemment…"), p.resume, "");
  for (const c of p.cartes) {
    lignes.push(`[${fmtHeure(c.date)}]`);
    for (const s of c.analyse.segments) lignes.push(s.role === "personnage" ? `${s.personnage || t("Personnage")} : ${s.texte_fr}` : s.role === "regle" ? `${t("Règle")} : ${s.texte_fr}` : s.texte_fr);
    lignes.push("");
  }
  const disc = p.discussion || [];
  if (disc.length) {
    lignes.push(t("Aide aux règles"));
    for (const m of disc) lignes.push(`${m.role === "joueur" ? "?" : "→"} ${m.texte}`);
  }
  return lignes.join("\n");
}
function boutonsExport(p, n) {
  const d = Object.assign(document.createElement("div"), { className: "histo-export" });
  const texte = Object.assign(document.createElement("button"), { type: "button", className: "small-btn", textContent: t("Exporter le texte") });
  texte.addEventListener("click", () => partager(new Blob([texteDePartie(p, n)], { type: "text/plain;charset=utf-8" }), nomFichier(p, n, "txt")));
  const son = Object.assign(document.createElement("button"), { type: "button", className: "small-btn", textContent: t("Exporter l'audio") });
  son.addEventListener("click", async () => {
    if (son.disabled) return;
    if (!await demander({ titre: t("Exporter l'audio de la partie ?"), texte: t("Les répliques jamais écoutées seront créées par ElevenLabs et utiliseront des crédits. Garde le fichier pour un usage privé."), oui: t("Exporter") })) return;
    son.disabled = true;
    hideError();
    try {
      const morceaux = [];
      let k = 0;
      for (const c of p.cartes) {
        son.textContent = t("Audio : {n} sur {total} cartes…", { n: ++k, total: p.cartes.length });
        for (const s of c.analyse.segments) morceaux.push(await speakWithFallback(ttsText(s), caster.voiceFor(s)));
      }
      saveCaster();
      // Des MP3 mis bout à bout se lisent comme un seul fichier.
      await partager(new Blob(morceaux, { type: "audio/mpeg" }), nomFichier(p, n, "mp3"));
    } catch (err) {
      showError(err.message, false);
    } finally {
      son.disabled = false;
      son.textContent = t("Exporter l'audio");
    }
  });
  d.append(texte, son);
  return d;
}

// Journal de campagne : personnages, lieux, promesses et questions ouvertes, tirés des cartes lues.
let journalEnCours = null; // groupe dont le journal s'écrit
function blocJournal() {
  const groupe = currentGroupe(), j = groupe.journal;
  const total = groupe.parties.reduce((n, p) => n + p.cartes.length, 0);
  const nouvelles = total - (j?.cartes || 0);
  const d = Object.assign(document.createElement("details"), { className: "sheet panel journal", open: Boolean(j) && settings.journalOuvert !== false });
  d.addEventListener("toggle", () => { settings.journalOuvert = d.open; saveSettings(settings); });
  const s = document.createElement("summary");
  s.append(Object.assign(document.createElement("h3"), { textContent: t("Journal de campagne") }),
    Object.assign(document.createElement("span"), { className: "meta", textContent: j ? t("Mis à jour le {date}", { date: fmtDate(j.date) }) : t("Personnages, lieux, promesses et questions ouvertes") }));
  d.append(s);
  const SECTIONS = [["personnages", t("Personnages")], ["lieux", t("Lieux")], ["promesses", t("Promesses et quêtes")], ["questions", t("Questions ouvertes")]];
  for (const [cle, titre] of SECTIONS) {
    const items = j?.[cle] || [];
    if (!items.length) continue;
    const ul = document.createElement("ul");
    ul.append(...items.map((e) => {
      const li = document.createElement("li");
      if (typeof e === "string") li.textContent = frenchSpacing(e);
      else li.append(Object.assign(document.createElement("strong"), { textContent: e.nom }), (langue === "fr" ? "\u202f: " : ": ") + frenchSpacing(e.note));
      return li;
    }));
    d.append(Object.assign(document.createElement("h4"), { textContent: titre }), ul);
  }
  if (!j) d.append(Object.assign(document.createElement("p"), { className: "hint", textContent: t("Le journal rassemble ce que vos cartes ont raconté, sans rien deviner de la suite.") }));
  const ecrit = journalEnCours === groupe.id;
  const b = Object.assign(document.createElement("button"), { type: "button", className: "btn btn-ink journal-maj", disabled: ecrit || nouvelles <= 0 });
  b.textContent = ecrit ? t("Écriture du journal…") : nouvelles <= 0 ? t("Le journal est à jour") : j ? t(nouvelles > 1 ? "Mettre à jour ({n} nouvelles cartes)" : "Mettre à jour (1 nouvelle carte)", { n: nouvelles }) : t("Écrire le journal");
  b.addEventListener("click", async () => {
    const jeu = currentGame.id, gid = groupe.id;
    journalEnCours = gid;
    b.disabled = true;
    b.textContent = t("Écriture du journal…");
    hideError();
    try {
      await jeuxApi.journal(jeu, gid, settings.model);
      await refreshGame();
      avis(t("Journal mis à jour"));
    } catch (err) {
      if (currentGame?.id === jeu) showError(err.message, false);
    } finally {
      journalEnCours = null;
      if (vueActuelle === "historique" && !histoFiltre && currentGame?.id === jeu && currentGroupe().id === gid) {
        const y = window.scrollY;
        openHistorique();
        window.scrollTo(0, y);
      }
    }
  });
  d.append(b);
  return d;
}

// Aide aux règles : une discussion en texte, comme un chat d'IA (réponse écrite en direct ; à voix haute avec le micro)
const ICONE_LIVRE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6.5C10 5 7 4.5 3.5 5v13c3.5-.5 6.5 0 8.5 1.5 2-1.5 5-2 8.5-1.5V5C17 4.5 14 5 12 6.5Zm0 0v13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
const SUGGESTIONS = [
  t("Combien d'actions je peux faire pendant mon tour ?"),
  t("Comment se déroule un combat ?"),
  t("Qu'est-ce qui se passe à la fin d'une manche ?"),
];
let chatOccupe = false;

const chat = () => $("chat");
const presDuBas = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160;
const versLeBas = (smooth = false) => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: smooth ? doux() : "auto" });

/** photo : adresse de l'image jointe, ou true si elle n'est plus sur ce téléphone. */
function msgJoueur(texte, photo = null) {
  const li = Object.assign(document.createElement("li"), { className: "msg joueur" });
  const bulle = Object.assign(document.createElement("div"), { className: "bulle" });
  if (typeof photo === "string") bulle.append(Object.assign(document.createElement("img"), { src: photo, alt: t("Photo jointe") }));
  else if (photo) bulle.append(Object.assign(document.createElement("span"), { className: "avec-photo", textContent: t("Avec une photo") }));
  bulle.append(texte);
  li.append(bulle);
  chat().append(li);
  return li;
}
/** « Réponse fausse ? » : la bonne réponse sert de test pour vérifier l'app. */
function boutonFaux(question, reponse) {
  const g = currentGame;
  const b = Object.assign(document.createElement("button"), { type: "button", className: "faux", textContent: frenchSpacing(t("Réponse fausse ?")) });
  b.addEventListener("click", async () => {
    const attendu = await demander({ titre: t("Quelle est la bonne réponse ?"), texte: t("Elle servira à tester l'app. Elle ne change pas les prochaines réponses."), oui: t("Enregistrer"), champ: "", max: 500 });
    if (!attendu) return;
    try { await jeuxApi.signaler(g.id, { question, reponse, attendu }); b.remove(); } catch (err) { return showError(err.message, false); }
    // La bonne réponse peut aussi guider les prochaines réponses du groupe, toujours signalée comme sa décision.
    const groupe = currentGroupe();
    if (!await demander({ titre: t("L'appliquer aux prochaines réponses ?"), texte: t("Elle deviendra une décision de votre groupe, toujours signalée comme telle. Tu pourras la retirer dans « Le jeu »."), oui: t("Appliquer") })) return avis(t("Merci, c'est noté"));
    try {
      await jeuxApi.ajouterMaison(g.id, groupe.id, t("« {question} » : {reponse}", { question, reponse: attendu }), true);
      await refreshGame();
      avis(t("Décision du groupe enregistrée"));
    } catch (err) { showError(err.message, false); }
  });
  return b;
}
/** Règle maison ou décision du groupe citée par une réponse : toujours montrée à part. */
function blocMaison(maison, titre = t("Règle maison de votre groupe")) {
  const d = Object.assign(document.createElement("div"), { className: "maison" });
  d.append(Object.assign(document.createElement("strong"), { textContent: titre }),
    ...maison.map((m) => Object.assign(document.createElement("p"), { textContent: frenchSpacing(m) })));
  return d;
}
const blocDecisions = (decisions) => blocMaison(decisions, t("Décision de votre groupe"));
function msgAide(texte = "", refs = [], question = "", maison = [], decisions = []) {
  const li = Object.assign(document.createElement("li"), { className: "msg aide" });
  const sig = Object.assign(document.createElement("div"), { className: "signature" });
  sig.innerHTML = `<span class="avatar">${ICONE_LIVRE}</span>`;
  sig.append(t("Aide aux règles"));
  const corps = Object.assign(document.createElement("div"), { className: "texte", textContent: frenchSpacing(texte) });
  li.append(sig, corps);
  if (maison?.length) li.append(blocMaison(maison));
  if (decisions?.length) li.append(blocDecisions(decisions));
  if (refs.length) li.append(blocPages(refs));
  if (question) li.append(boutonFaux(question, texte));
  chat().append(li);
  return li;
}
/** Sous une réponse dont le livret n'a pas encore d'images : on choisit le PDF sur place. */
function ajoutDepuisReponse(ref) {
  const g = currentGame;
  const p = Object.assign(document.createElement("div"), { className: "ref-ajout" });
  p.append(Object.assign(document.createElement("span"), { textContent: frenchSpacing(t("Pour voir la page, ajoute une fois le PDF « {titre} ».", { titre: ref.titre })) }),
    choixPdf(g, ref.source, async () => { if (!$("view-regles").hidden) openRegles(); }));
  return p;
}
/** Pages du livret citées par une réponse. */
function blocPages(refs, options = {}) {
  const disponibles = new Set(currentGame.livret.filter((p) => p.images).map((p) => p.source || p.id));
  return blocReferences(currentGame, refs, { surprise: aSurprises(currentGame), disponibles, ajouter: ajoutDepuisReponse, ...options });
}

function accueilChat() {
  const n = currentGame.livret.length;
  const li = Object.assign(document.createElement("li"), { className: "chat-accueil" });
  const av = Object.assign(document.createElement("div"), { className: "grand-avatar" });
  av.innerHTML = ICONE_LIVRE;
  li.append(av,
    Object.assign(document.createElement("h2"), { textContent: frenchSpacing(t("Une question sur les règles ?")) }),
    Object.assign(document.createElement("p"), {
      textContent: n
        ? t(n > 1 ? "Je réponds à partir du livret de {jeu} ({n} sections) et de son glossaire." : "Je réponds à partir du livret de {jeu} (1 section) et de son glossaire.", { jeu: currentGame.nom, n })
        : t("Aucun livret ajouté : je répondrai de mémoire. Ajoute le livret dans « Le jeu » pour des réponses fiables."),
    }));
  const box = Object.assign(document.createElement("div"), { className: "suggestions" });
  for (const q of SUGGESTIONS) {
    const b = Object.assign(document.createElement("button"), { type: "button", className: "suggestion", textContent: q });
    b.addEventListener("click", () => envoyerQuestion(q));
    box.append(b);
  }
  li.append(box);
  chat().append(li);
}

/** Messages de la discussion en cours (depuis la dernière « Nouvelle discussion »). */
const discussionVisible = () => { const p = currentPartie(); return p ? p.discussion.slice(p.debutDiscussion || 0) : []; };

$("btn-nouvelle-discussion").addEventListener("click", async () => {
  if (chatOccupe || !currentGame) return;
  const g = currentGame.id, partie = currentPartie();
  try {
    const { debutDiscussion } = await jeuxApi.nouvelleDiscussion(g, currentGroupe().id, partie.id);
    if (currentGame?.id !== g) return;
    partie.debutDiscussion = debutDiscussion;
    openRegles();
    avis(t("Nouvelle discussion : l'aide repart de zéro"));
    input.focus();
  } catch (err) { showError(err.message, false); }
});

function openRegles() {
  hideError();
  chat().replaceChildren();
  const discussion = discussionVisible();
  let question = "";
  for (const m of discussion) {
    if (m.role === "joueur") msgJoueur(question = m.texte, m.photo || null);
    else msgAide(m.texte, m.refs, question, m.maison, m.decisions);
  }
  if (!discussion.length) accueilChat();
  show("regles");
  versLeBas();
}

const input = $("chat-input");
function majEnvoi() {
  $("chat-send").disabled = chatOccupe || (!input.value.trim() && !photoJointe);
  $("chat-micro").disabled = chatOccupe;
}
function ajusterHauteur() { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; }
input.addEventListener("input", () => { ajusterHauteur(); majEnvoi(); });
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("chat-form").requestSubmit(); }
});
$("chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const photo = photoJointe;
  const q = input.value.trim() || (photo ? t("Qu'est-ce que c'est, et comment ça marche dans le jeu ?") : "");
  if (!q || chatOccupe) return;
  input.value = "";
  ajusterHauteur();
  retirerPhoto();
  envoyerQuestion(q, { photo });
});

/** Rend null, ou l'erreur affichée dans la discussion. */
async function envoyerQuestion(question, { flux = null, onTexte = () => {}, onRefs = () => {}, photo = null } = {}) {
  if (chatOccupe) return;
  chatOccupe = true;
  majEnvoi();
  chat().querySelector(".chat-accueil")?.remove();
  $("btn-nouvelle-discussion").hidden = false;
  const qLi = msgJoueur(question, photo?.url || null);
  const rep = msgAide();
  qLi.classList.add("nouveau");
  rep.classList.add("nouveau");
  const corps = rep.querySelector(".texte");
  corps.innerHTML = `<span class="points" aria-label="${t("Réponse en cours")}"><i></i><i></i><i></i></span>`;
  versLeBas(true);
  let commence = false;
  const flot = createFlot((t) => {
    const suivre = presDuBas();
    corps.textContent = frenchSpacing(t);
    if (suivre && !$("view-regles").hidden) versLeBas();
  });
  try {
    const image = photo ? await enBase64(photo.blob) : null;
    const envoi = flux || ((recevoir) => jeuxApi.questionFlux(currentGame.id, currentGroupe().id, currentPartie().id, question, settings.model, recevoir, image));
    const { reponse, refs, maison = [], decisions = [] } = await envoi((morceau) => {
      if (!commence) { commence = true; corps.textContent = ""; rep.classList.add("ecrit"); }
      flot.ajouter(morceau);
      onTexte(morceau);
    });
    if (!commence) flot.ajouter(reponse);
    if (refs.length) onRefs(refs);
    flot.finir().then(() => {
      rep.classList.remove("ecrit");
      corps.textContent = frenchSpacing(reponse);
      const suivre = presDuBas();
      if (maison.length) rep.append(blocMaison(maison));
      if (decisions.length) rep.append(blocDecisions(decisions));
      if (refs.length) rep.append(blocPages(refs));
      if (reponse) rep.append(boutonFaux(question, reponse));
      if (suivre && !$("view-regles").hidden) versLeBas(true);
    });
    refreshGame();
    return null;
  } catch (err) {
    await flot.finir(); // sinon la fin du texte recouvrirait le message d'erreur
    rep.classList.remove("ecrit");
    rep.classList.add("erreur");
    corps.textContent = err.message;
    const b = Object.assign(document.createElement("button"), { type: "button", className: "reessayer", textContent: t("Réessayer") });
    b.addEventListener("click", () => { qLi.remove(); rep.remove(); envoyerQuestion(question, { photo }); });
    rep.append(b);
    return err;
  } finally {
    chatOccupe = false;
    majEnvoi();
  }
}

// ---------- Conversation vocale en direct : on parle, il répond, et on peut le couper en parlant ----------
const ETATS = {
  ouverture: [t("Un instant…"), ""],
  ecoute: [t("Je t'écoute"), t("Parle quand tu veux")],
  reflexion: [t("Je cherche…"), t("Tu peux ajouter quelque chose")],
  parole: [t("Je réponds"), t("Parle pour me couper")],
  repos: [t("Touche le rond pour parler"), ""],
};
const ATTENTE_MS = 60_000; // sans parole : le micro se ferme (il coûte tant qu'il écoute)
let vocalEtat = "repos";
let direct = null; // conversation ouverte
// La bulle de verre : couleurs du thème lues à chaque changement d'état.
const bulle = createBlob(document.querySelector("#vocal-rond .bulle-verre"), {
  couleurs: () => {
    const s = getComputedStyle(document.documentElement);
    const v = (n) => s.getPropertyValue(n).trim();
    return { paper: v("--paper"), marker: v("--marker"), soft: v("--on-felt-soft"), fond: v("--felt-deep") };
  },
  reduit: () => Boolean(globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches),
});

function setVocal(etat, message = "") {
  vocalEtat = etat;
  ecran.garder("vocal", etat !== "repos");
  $("vocal-rond").dataset.etat = etat;
  bulle.etat(etat);
  $("vocal-rond").setAttribute("aria-label", { ecoute: t("Envoyer"), reflexion: t("Annuler"), parole: t("Couper la réponse") }[etat] || t("Parler"));
  $("vocal-etat").textContent = message || ETATS[etat][0];
  $("vocal-aide").textContent = message && etat === "repos" ? ETATS.repos[0] : ETATS[etat][1];
}
const niveauRond = (n, gain) => bulle.niveau(n * gain);

function fermerDirect() {
  const d = direct;
  direct = null;
  ecran.garder("vocal", false);
  if (!d) return;
  clearInterval(d.horloge);
  clearTimeout(d.attente);
  clearTimeout(d.reprise);
  d.transcription?.fermer();
  d.voix?.vider();
  if (d.son) d.son.fermer();
  else d.ctx.close().catch(() => {});
  if (d.session) jeuxApi.directFermer(d.jeu, d.session);
}
function arretDirect(message = "") {
  fermerDirect();
  if ($("vocal").open) setVocal("repos", message);
}

async function commencerDirect() {
  fermerDirect();
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AC) return setVocal("repos", t("Ce navigateur ne permet pas la conversation vocale."));
  const ctx = new AC(); // pendant le geste (exigence iOS)
  ctx.resume().catch(() => {});
  const d = { ctx, jeu: currentGame.id, groupe: currentGroupe().id, partie: currentPartie().id, veille: createVeille(), porte: createPorte(), bruits: [], silenceJusque: 0, voixMs: 0, tour: 0, derniere: performance.now(), dit: "", ditFin: 0, entendait: false };
  direct = d;
  const actif = () => direct === d;
  $("vocal-muet").setAttribute("aria-pressed", "false");
  setVocal("ouverture");
  try {
    // Micro et conversation se préparent ensemble.
    const ouverture = jeuxApi.directOuvrir(d.jeu, d.groupe, d.partie).then((s) => {
      if (actif()) d.session = s;
      else jeuxApi.directFermer(d.jeu, s);
      return s;
    });
    ouverture.catch(() => {});
    const son = await ouvrirSon(ctx, {
      onPcm: (pcm) => { if (actif()) for (const p of d.porte.passer(pcm, appParle(d))) d.transcription?.envoyer(p); },
      onNiveau: (n) => { if (actif()) niveauMicro(d, n); },
      onVoix: (v) => { if (actif()) etatVoix(d, v); },
    });
    if (!actif()) return son.fermer();
    d.son = son;
    d.voix = createVoixDirecte(son.port, async (text, signal) => {
      const res = await fetch("api/parole-directe", { method: "POST", signal, headers: { "Content-Type": "application/json", ...enTeteLangue }, body: JSON.stringify({ text, voiceId: settings.voices.regle }) });
      if (!res.ok) throw new Error(tErreur((await res.json().catch(() => null))?.erreur || t("La voix n'a pas répondu")));
      return res;
    });
    await ouverture;
    if (!actif()) return;
    d.transcription = createTranscription({
      jeton: () => jeuxApi.directJeton(d.jeu, d.session),
      onPartiel: (t) => { if (actif()) paroleEntendue(d, t, false); },
      onPhrase: (t) => { if (actif()) paroleEntendue(d, t, true); },
      onErreur: (err) => { if (actif()) arretDirect(err.message); },
    });
    d.horloge = setInterval(() => {
      if (vocalEtat === "ecoute" && performance.now() - d.derniere > ATTENTE_MS) arretDirect(t("Micro fermé, pas de parole"));
    }, 2000);
    setVocal("ecoute");
  } catch (err) {
    if (actif()) arretDirect(err.message || t("Une erreur est survenue."));
  }
}

/** L'app fait du bruit : le micro n'est pas transmis. En pause (quelqu'un parle), il l'est. */
function appParle(d) {
  if (d.pause) return false;
  return performance.now() < d.silenceJusque || Boolean(d.voix?.phrases.some((p) => p.echantillons > 0));
}
const bruitPiece = (d) => (d.bruits.length ? Math.min(...d.bruits) : undefined);
function niveauMicro(d, n) {
  const maintenant = performance.now();
  // Temps de vraie parole au micro, quand l'app se tait : sans lui, une transcription est inventée.
  if (!appParle(d) && n > seuilParole(bruitPiece(d))) d.voixMs += Math.min(60, maintenant - (d.mesure ?? maintenant));
  d.mesure = maintenant;
  if (vocalEtat === "ecoute") {
    niveauRond(n, 6);
    d.bruits.push(n);
    if (d.bruits.length > 150) d.bruits.shift(); // 3 s
  }
  if (vocalEtat !== "parole" || d.muet) return;
  if (d.pause) {
    if (d.pause.humain) return;
    const avis = d.pause.controle.mesurer(n, performance.now());
    if (avis === "humain") {
      d.pause.humain = true;
      attendreConfirmation(d, 2800);
    } else if (avis === "rien" && !d.pause.valide) {
      // Personne ne parle : c'était l'écho, ou un seul mot déjà dit (« Stop »), que la transcription rendra tout de suite.
      d.pause.valide = true;
      d.transcription?.valider();
      attendreConfirmation(d, 700);
    }
    return;
  }
  // Il parle par-dessus la voix : silence tout de suite, la transcription confirmera.
  if (d.veille.mesurer(n, performance.now())) {
    d.voix.pause(true);
    d.pause = { humain: false, controle: createConfirmation({ bruit: bruitPiece(d) }) };
    setVocal("parole", t("Je t'écoute"));
  }
}
function attendreConfirmation(d, ms) {
  clearTimeout(d.reprise);
  d.reprise = setTimeout(() => {
    d.reprise = null;
    if (direct !== d || vocalEtat !== "parole") return;
    d.pause = null;
    d.porte.oublier();
    d.veille.recommencer();
    d.voixMs = 0;
    d.veille.fausseAlerte(); // un bruit : la voix reprend où elle était
    d.voix.pause(false);
    setVocal("parole");
  }, ms);
}

function etatVoix(d, { joues, vide, niveau }) {
  if (!d.voix) return;
  d.voix.progression(joues);
  if (joues > 0 && vocalEtat === "reflexion" && d.voix.phrases.length) {
    d.veille.recommencer();
    setVocal("parole");
  }
  if (vocalEtat === "parole") {
    if (!d.pause) niveauRond(niveau, 5);
    d.dit = d.voix.dit;
    d.ditFin = performance.now();
    if (vide && d.reponseFinie && d.voix.finie && !d.pause) finReponse(d);
  }
}
function finReponse(d) {
  const err = d.voix.erreur;
  d.voix.vider();
  d.porte.oublier();
  d.voixMs = 0;
  d.silenceJusque = performance.now() + 600; // le haut-parleur finit un peu après
  d.derniere = performance.now();
  if (err) $("vocal-aide").textContent = err.message;
  setVocal("ecoute");
}

/** Coupe la réponse : voix, texte et Claude. */
function couperReponse(d) {
  const entendu = d.voix.entendu();
  d.tour++;
  // Coupée au doigt : le haut-parleur vient à peine de se taire. Coupée à la voix : il se tait déjà.
  if (!d.pause) { d.porte.oublier(); d.silenceJusque = performance.now() + 300; }
  d.pause = null;
  clearTimeout(d.reprise); d.reprise = null;
  clearTimeout(d.attente);
  d.voix.vider();
  d.entendu = entendu;
  d.coupure = jeuxApi.directCouper(d.jeu, d.session, entendu).catch(() => {});
  d.derniere = performance.now();
  setVocal("ecoute");
}

function paroleEntendue(d, brut, finie) {
  let t = brut.trim();
  if (!/[\p{L}\p{N}]/u.test(t)) return;
  const enReponse = vocalEtat === "parole" || vocalEtat === "reflexion";
  // Pendant la voix, rien ne compte sans vraie parole confirmée ; seul un « stop » passe avant.
  if (vocalEtat === "parole" && !d.pause) return;
  const parole = d.voixMs;
  if (finie) d.voixMs = 0;
  // La transcription invente parfois un mot (« Parfait. ») sur du silence ou un reste d'écho.
  if (parole < 120 && !d.pause) return;
  // Écho du haut-parleur, pendant la voix ou juste après.
  if (vocalEtat === "parole" || d.vientDeCouper || performance.now() - d.ditFin < 2500) {
    const reste = sansEcho(t, d.dit);
    if (!reste) return;
    // Quelques mots communs peuvent ouvrir une vraie question (« Tu peux… ») : on les garde.
    if (estArret(reste) || t.split(/\s+/).length - reste.split(/\s+/).length >= 4) t = reste;
    if (vocalEtat === "parole" && !(d.pause.humain ? assezPourCouper(reste) : estArret(reste))) return;
  }
  if (enReponse) {
    if (!assezPourCouper(t)) return;
    couperReponse(d);
    d.vientDeCouper = true;
  }
  d.derniere = performance.now();
  $("vocal-question").textContent = frenchSpacing(t);
  $("vocal-question").classList.toggle("provisoire", !finie);
  if (!finie) return;
  if (enReponse || d.vientDeCouper) {
    d.vientDeCouper = false;
    if (estArret(t)) { $("vocal-question").textContent = ""; return; }
  }
  poserQuestion(d, t);
}

async function poserQuestion(d, question) {
  const moi = ++d.tour;
  const actif = () => direct === d && d.tour === moi;
  d.reponseFinie = false;
  d.voix.vider();
  $("vocal-reponse").textContent = "";
  $("vocal-refs").replaceChildren();
  setVocal("reflexion");
  d.attente = setTimeout(() => { if (actif() && vocalEtat === "reflexion") $("vocal-etat").textContent = t("Je cherche dans le livret…"); }, 3000);
  await d.coupure; // la réponse d'avant doit être arrêtée d'abord
  await d.enCours;
  if (!actif()) return;
  const decoupeur = createDecoupeur(12, { debutVite: true });
  const flotVocal = createFlot((t) => {
    if (!actif()) return;
    $("vocal-reponse").textContent = frenchSpacing(t);
    $("vocal-texte").scrollTop = $("vocal-texte").scrollHeight;
  });
  const dire = (phrases) => { for (const p of phrases) { const t = textePourVoix(p); if (t) d.voix.dire(t); } };
  d.enCours = envoyerQuestion(question, {
    flux: (recevoir) => jeuxApi.directQuestion(d.jeu, d.session, d.groupe, d.partie, question, recevoir),
    onTexte: (m) => {
      if (!actif()) return;
      flotVocal.ajouter(m);
      dire(decoupeur.ajouter(m));
    },
    onRefs: (refs) => { if (actif()) $("vocal-refs").replaceChildren(blocPages(refs, { ajouter: null })); },
  });
  const err = await d.enCours;
  if (!actif()) return;
  if (err) return arretDirect(err.message);
  dire(decoupeur.fin());
  d.reponseFinie = true;
  // Voix impossible : la réponse reste écrite et l'écoute reprend.
  const veiller = setInterval(() => {
    if (!actif()) return clearInterval(veiller);
    if (vocalEtat !== "reflexion") return clearInterval(veiller);
    if (d.voix.erreur || !d.voix.phrases.length) {
      clearInterval(veiller);
      const msg = d.voix.erreur?.message;
      finReponse(d);
      if (msg) $("vocal-aide").textContent = t("{erreur}. La réponse reste écrite.", { erreur: msg.replace(/.$/, "") });
    }
  }, 200);
}

$("chat-micro").addEventListener("click", () => {
  if (chatOccupe) return;
  hideError();
  input.blur();
  player.stop();
  arreterAide();
  ambiance.fadeOut(300);
  $("vocal-question").textContent = "";
  $("vocal-reponse").textContent = "";
  $("vocal-refs").replaceChildren();
  ouvrir($("vocal"));
  bulle.demarrer();
  commencerDirect();
});
$("vocal-rond").addEventListener("click", () => {
  if (direct?.ctx.state !== "running") direct?.ctx.resume?.().catch(() => {});
  if (vocalEtat === "ecoute") direct?.transcription?.valider();
  else if (vocalEtat === "parole" || vocalEtat === "reflexion") couperReponse(direct);
  else if (vocalEtat === "repos") commencerDirect();
});
$("vocal-muet").addEventListener("click", () => {
  if (!direct?.son) return;
  direct.muet = !direct.muet;
  direct.son.muet(direct.muet);
  direct.derniere = performance.now();
  $("vocal-muet").setAttribute("aria-pressed", String(direct.muet));
});
function finirVocal() {
  fermerDirect();
  fermer($("vocal"));
  bulle.arreter();
  versLeBas();
}
$("vocal-fin").addEventListener("click", finirVocal);
$("vocal").addEventListener("cancel", (e) => { e.preventDefault(); finirVocal(); });
// Écran verrouillé ou autre app : on relâche le micro.
document.addEventListener("visibilitychange", () => { if (document.hidden && $("vocal").open) finirVocal(); });

// « Précédemment… » : résumé de la partie précédente, raconté par le narrateur
$("btn-precedemment").addEventListener("click", async () => {
  unlockAudio();
  hideError();
  let texte = currentPartie().resume;
  if (!texte) {
    show("loading");
    $("loading-text").textContent = t("Le narrateur rassemble ses souvenirs");
    try {
      texte = (await jeuxApi.resume(currentGame.id, currentGroupe().id, settings.model)).texte;
      refreshGame();
    } catch (err) {
      show("home");
      showError(err.message, false);
      return;
    }
  }
  playAnalysis({
    type: "histoire",
    texte_original: t("Résumé de la partie précédente."),
    segments: [{ role: "narrateur", personnage: "", genre: "inconnu", ton: "[calm]", texte_fr: texte }],
    glossaire: [],
    ambiance: "mystere",
  }, "home", t("Précédemment…"));
});

// Hors connexion : l'app et les cartes déjà lues restent là (sw.js et js/tts.js).
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
const majReseau = () => { $("hors-ligne").hidden = navigator.onLine !== false; };
majReseau();
window.addEventListener("offline", () => { majReseau(); avis(t("Hors connexion : les cartes déjà lues se réécoutent quand même")); });
window.addEventListener("online", () => { majReseau(); avis(t("De retour en ligne")); refreshGame(); });

// Interrupteurs : leur titre comme nom, le petit texte gris comme description (VoiceOver lit les deux, dans l'ordre).
document.querySelectorAll("label input[role=switch]").forEach((inter, i) => {
  const zone = inter.parentElement.querySelector(".libelle, .grow");
  if (!zone) return;
  inter.setAttribute("aria-label", [...zone.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join(" ").trim());
  const petit = zone.querySelector("small");
  if (petit) { petit.id ||= `aide-interrupteur-${i}`; inter.setAttribute("aria-describedby", petit.id); }
});
// Libellés-boutons qui ouvrent l'appareil photo ou un fichier.
for (const champ of document.querySelectorAll("label > input[type=file]")) boutonFichier(champ.parentElement);
// Boutons dont le texte est dans des éléments enfants (icône + mot, nom + détail) : un nom explicite,
// que tout lecteur d'écran lit, mis à jour quand l'app crée ou change ces boutons.
function nommerBoutons(racine) {
  for (const b of racine.querySelectorAll?.("button, [role=button]") || []) {
    if (b.dataset.nomAuto === undefined && (b.hasAttribute("aria-label") || [...b.childNodes].some((n) => n.nodeType === 3 && n.data.trim()))) continue;
    const morceaux = [];
    const parcours = document.createTreeWalker(b, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement.closest("svg, [aria-hidden=true]") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
    while (parcours.nextNode()) { const x = parcours.currentNode.data.replace(/\s+/g, " ").trim(); if (x) morceaux.push(x); }
    const nom = morceaux.join(", ").replace(/…,/g, "…");
    if (nom && b.getAttribute("aria-label") !== nom) { b.setAttribute("aria-label", nom); b.dataset.nomAuto = ""; }
  }
}
nommerBoutons(document);
new MutationObserver((changements) => {
  for (const c of changements) nommerBoutons(c.target.nodeType === 1 ? c.target.closest("button, [role=button]")?.parentElement || c.target : c.target.parentElement);
}).observe(document.body, { childList: true, subtree: true, characterData: true });

afficherApercu();
show("home");
// Prépare les voix dès l'ouverture, pour que la première photo démarre plus vite.
ensureVoices().catch(() => {});
if (settings.jeuActif) jeuPret = selectGame(settings.jeuActif, { quiet: true });
else updateHome();
