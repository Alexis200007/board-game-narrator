// Langue de l'app (français, anglais, espagnol, allemand). Le texte français sert de clé.
import { loadSettings } from "./settings.js";
import { EN } from "./en.js";
import { ES } from "./es.js";
import { DE } from "./de.js";

export const LANGUES = ["fr", "en", "es", "de"];
const DICTIONNAIRES = { en: EN, es: ES, de: DE };

/** Langue de ce téléphone : le choix des réglages, sinon celle du navigateur au premier lancement. */
function detecter() {
  if (typeof document === "undefined") return "fr";
  const { langue, voices } = loadSettings();
  if (LANGUES.includes(langue)) return langue;
  if (voices?.narrateur) return "fr"; // installations d'avant l'anglais
  const nav = (navigator.language || "").slice(0, 2).toLowerCase();
  return LANGUES.includes(nav) ? nav : "en";
}
export const langue = detecter();

/** Texte dans la langue du téléphone ; les {noms} sont remplacés par leurs valeurs. Texte manquant : l'anglais. */
export function t(cle, valeurs = {}, l = langue) {
  const texte = l === "fr" ? cle : DICTIONNAIRES[l]?.[cle] ?? EN[cle] ?? cle;
  return texte.replace(/\{(\w+)\}/g, (tout, nom) => (nom in valeurs ? valeurs[nom] : tout));
}

const MOTIFS = [
  [/^Erreur ElevenLabs \((\d+)\)$/, "Erreur ElevenLabs ({n})"],
  [/^Erreur du serveur \((\d+)\)\.?$/, "Erreur du serveur ({n})"],
  [/^La page (\d+) du PDF est trop lourde pour être lue\.$/, "La page {n} du PDF est trop lourde pour être lue."],
];
/** Les messages du serveur arrivent en français. */
export function tErreur(message, l = langue) {
  if (l === "fr") return message;
  for (const [motif, cle] of MOTIFS) {
    const m = motif.exec(message);
    if (m) return t(cle, { n: m[1] }, l);
  }
  return t(message, {}, l);
}

// Ce téléphone, pour que « Suivre la table » ne lui renvoie pas ses propres cartes.
function appareil() {
  try {
    let id = localStorage.getItem("narrateur-jeux:appareil");
    if (!id) localStorage.setItem("narrateur-jeux:appareil", (id = Math.random().toString(36).slice(2, 12)));
    return id;
  } catch { return ""; }
}
export const APPAREIL = typeof localStorage === "undefined" ? "" : appareil();
/** À joindre à chaque demande : le serveur répond dans cette langue. */
export const enTeteLangue = { "X-Langue": langue, ...(APPAREIL ? { "X-Appareil": APPAREIL } : {}) };

/** Traduit les textes fixes de la page, une fois au démarrage. */
export function traduirePage() {
  document.documentElement.lang = langue;
  if (langue === "fr") return;
  document.title = t(document.title);
  const textes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (textes.nextNode()) {
    const n = textes.currentNode, brut = n.data.replace(/\s+/g, " ").trim();
    if (brut && brut in EN) n.data = n.data.replace(n.data.trim(), () => t(brut));
  }
  // « Reprendre » : la lecture (Resume) ou la photo (Retake).
  for (const n of document.getElementById("crop-controls").firstElementChild.childNodes) if (n.nodeType === 3 && n.data.trim()) n.data = t("Reprendre la photo");
  for (const attribut of ["placeholder", "aria-label", "alt"]) {
    for (const el of document.querySelectorAll(`[${attribut}]`)) el.setAttribute(attribut, t(el.getAttribute(attribut)));
  }
}
