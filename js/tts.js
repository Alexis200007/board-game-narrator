// Narration : texte envoyé au serveur du PC, qui appelle ElevenLabs (modèle v4, balises d'émotion).
import { t, tErreur, enTeteLangue, langue } from "./i18n.js";

// Voix déjà entendues, gardées sur le téléphone : les cartes lues se réécoutent sans connexion.
const CACHE_VOIX = "narrateur-voix-v1";
export const MAX_VOIX = 800; // environ 40 Mo ; les plus anciennes partent d'abord

async function cleVoix(text, voiceId, rapide) {
  if (!globalThis.caches || !globalThis.crypto?.subtle || typeof location === "undefined") return null;
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${langue}|${rapide ? 1 : 0}|${voiceId}|${text}`));
  const hex = [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new URL(`hors-ligne/voix/${hex}`, location.href).href;
}
async function garderVoix(cle, blob) {
  const c = await caches.open(CACHE_VOIX);
  await c.put(cle, new Response(blob, { headers: { "Content-Type": blob.type || "audio/mpeg" } }));
  const cles = await c.keys();
  for (const k of cles.slice(0, Math.max(0, cles.length - MAX_VOIX))) await c.delete(k);
}

/** Texte envoyé à ElevenLabs : la balise de ton précède la phrase. Jamais de ton pour une règle. */
export function ttsText(segment) {
  const ton = segment.role === "regle" ? "" : (segment.ton || "").trim();
  return ton ? `${ton} ${segment.texte_fr}` : segment.texte_fr;
}

export function errorMessageFor(status, bodyText) {
  if (status === 429 || /quota_exceeded/.test(bodyText || "")) return "Quota ElevenLabs atteint";
  if (status === 401) return "Clé ElevenLabs invalide";
  if (status === 402) return "Voix non disponible avec ce forfait ElevenLabs";
  if (status === 404) return "Voix ElevenLabs introuvable";
  return `Erreur ElevenLabs (${status})`;
}

async function apiError(res) {
  const body = await res.json().catch(() => null);
  return Object.assign(new Error(tErreur(body?.erreur || `Erreur du serveur (${res.status})`)), { code: body?.code ?? res.status });
}

/** Voix synthétisée par le serveur du PC (qui garde la clé ElevenLabs). */
export async function synthesize(text, voiceId, { rapide = false } = {}) {
  const cle = await cleVoix(text, voiceId, rapide).catch(() => null);
  const gardee = cle && (await caches.match(cle).catch(() => null));
  if (gardee) return gardee.blob();
  let res;
  try {
    res = await fetch("api/parole", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...enTeteLangue },
      body: JSON.stringify({ text, voiceId, ...(rapide ? { rapide } : {}) }),
    });
  } catch {
    throw new Error(t("Pas de connexion, et ce passage n'a jamais été écouté sur ce téléphone."));
  }
  if (!res.ok) throw await apiError(res);
  const blob = await res.blob();
  if (cle) garderVoix(cle, blob).catch(() => {}); // stockage plein ou bloqué : tant pis
  return blob;
}

/** Voix natives de la bibliothèque ElevenLabs pour la langue de l'app. */
export async function listLibrary() {
  const res = await fetch(`api/voix/bibliotheque?langue=${langue}`);
  if (!res.ok) throw await apiError(res);
  const data = await res.json();
  return Array.isArray(data.voices) ? data.voices : [];
}

export async function listVoices() {
  const res = await fetch("api/voix");
  if (!res.ok) throw await apiError(res);
  const data = await res.json();
  return Array.isArray(data.voices) ? data.voices : [];
}
