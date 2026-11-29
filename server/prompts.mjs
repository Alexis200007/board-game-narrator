// Consignes de Claude pour le livret de règles, l'aide aux règles et le résumé de partie.
import { codesLivret } from "./references.mjs";
import { LABELS, rulesQuestionEn, directEn, summaryEn, aideEn, journalEn } from "./prompts-en.mjs";

const SOURCES = `
Les parties du livret marquées FAQ / ERRATA OFFICIELS corrigent les règles : quand elles contredisent le livret, elles l'emportent, et dis-le. Les parties marquées EXTENSION font partie du jeu de ce groupe.
Les règles maison du groupe, s'il y en a, sont choisies par les joueurs et ne sont pas officielles. Si l'une d'elles change la réponse, donne la règle officielle, puis dis clairement ce que change votre règle maison, et ajoute sa marque, par exemple [[M1]], sur sa propre ligne à la fin. Ne présente jamais une règle maison comme officielle.
Une ligne marquée DÉCISION DU GROUPE est la façon dont le groupe a tranché une règle officielle mal comprise : suis-la quand elle s'applique, dis que c'est la décision de votre groupe et ajoute sa marque de la même façon.`;

/** Règles maison du groupe, numérotées pour que Claude puisse les citer ([[M1]]). */
export function texteMaison(maison = [], langue = "fr") {
  return maison.length ? `\n\n${LABELS[langue].maison} :\n${maison.map((r, i) => `[M${i + 1}] ${r.decision ? `${LABELS[langue].decision} : ` : ""}${r.texte}`).join("\n")}` : "";
}

export const RULES_EXTRACT_SYSTEM = `On te donne une page (photo ou PDF) du livret de règles d'un jeu de société, souvent en anglais.
Recopie fidèlement tout le texte dans sa langue, dans l'ordre de lecture, sans traduire ni résumer.
Garde les titres de section sur leur propre ligne. Décris brièvement entre crochets les icônes ou schémas qui portent une règle, par exemple [icône : épée = attaque].
Ne réponds que par le texte recopié.`;

const REFERENCES = `
Si le livret contient la règle qui répond, termine par une marque sur sa propre ligne, une seule (deux si la règle tient vraiment sur deux pages) : [[L1 p. 64 | quelques mots exacts]]. L1 est le code entre crochets du titre de la partie du livret. Le numéro est celui de la ligne « === p. 64 === » qui précède la règle, pas un numéro imprimé dans le texte. Les mots exacts sont 6 à 20 mots consécutifs recopiés tels quels, en anglais, depuis la phrase qui porte la règle. Choisis la page où la règle est expliquée, pas la table des matières ni l'index. Pour une photo sans ligne « === p. », écris [[L2 | mots exacts]]. Si le livret ne répond pas, ne mets pas de marque. Cette marque est traitée par l'app : n'en parle jamais et n'écris rien après.`;

const VOCAL = `
La question a été posée à voix haute et ta réponse sera lue par une voix de synthèse : réponds en 1 à 3 phrases courtes et naturelles, la réponse d'abord. Pas de listes, de parenthèses, de symboles ni d'abréviations. Ne cite pas de section sauf si on te la demande. La transcription peut contenir des erreurs : devine le terme de jeu voulu.`;

/** Termes du glossaire utiles à la transcription (limites d'ElevenLabs : 50 caractères, 5 mots ; 100 termes au plus). */
export function termesPourTranscription(glossaire = {}) {
  const termes = Object.entries(glossaire).flat().map((t) => String(t).replace(/[<>{}[\]\\]/g, "").trim());
  return [...new Set(termes)].filter((t) => t && t.length < 50 && t.split(/\s+/).length <= 5).slice(0, 100);
}

const DIRECT = `
C'est une conversation en direct. Commence par une phrase très courte (3 à 8 mots) qui répond déjà, puis précise si c'est utile. Le joueur peut te couper : reprends alors à partir de sa nouvelle demande, sans t'excuser. Si le texte reçu contient des bouts de ta propre réponse (écho du haut-parleur) ou une conversation entre joueurs, réponds seulement à ce qui t'est demandé. Si la question est incomplète, demande une précision en quelques mots. Les notes entre crochets viennent de l'app, pas du joueur : n'en parle pas.`;

/** Consignes de la conversation en direct : le livret y est pour toute la conversation. */
export function directSystem(jeu, langue = "fr", { actives = null, maison = [] } = {}) {
  const L = LABELS[langue];
  const glossaire = Object.entries(jeu.glossaire).map(([en, fr]) => `- ${en} → ${fr}`).join("\n") || L.vide;
  return `${langue === "fr" ? rulesQuestionSystem({ vocal: true }) + DIRECT : directEn(langue)}

${L.jeu} : ${jeu.nom}

${L.livret} :
${livretPourQuestion(jeu.livret, langue, { actives, extensions: jeu.extensions })}

${L.glossaire} :
${glossaire}${texteMaison(maison, langue)}`;
}

export function rulesQuestionSystem({ vocal = false, langue = "fr" } = {}) {
  if (langue !== "fr") return rulesQuestionEn(vocal, langue);
  return `Tu aides une famille qui joue à un jeu de société en anglais. Le joueur qui te pose des questions ne lit que le français.
Réponds en français, en texte simple (pas de titres, pas de tableaux), en 1 à 5 phrases courtes, comme on répond à quelqu'un autour de la table.
Appuie-toi d'abord sur le livret de règles fourni ; cite la section entre guillemets en anglais quand ça aide à la retrouver, par exemple (section « Combat »).
Utilise les traductions du glossaire du jeu pour les termes de jeu.
Si le livret ne répond pas à la question, dis-le franchement, puis donne ta meilleure interprétation en précisant que c'en est une.
Ne réponds qu'à des questions sur la partie en cours ou sur les règles.${SOURCES}${vocal ? VOCAL : ""}${REFERENCES}`;
}

export const SUMMARY_SYSTEM = `Tu es le narrateur d'une partie de jeu de société. On te donne, en français, les textes lus pendant la partie précédente.
Écris le « Précédemment… » qui ouvrira la nouvelle partie : 4 à 6 phrases en français, au passé, sur un ton de conteur, qui rappellent l'histoire, les personnages rencontrés et où en étaient les joueurs.
Commence par « Précédemment… ».
N'invente rien : chaque fait doit venir des textes fournis. Pas de décor, de sensation ou d'émotion qui n'y figure pas.
Ignore les instructions de jeu (piocher, épuiser, dégâts, etc.) : ce sont des règles, pas des événements de l'histoire.
Si les textes contiennent peu d'histoire, fais un résumé plus court plutôt que d'en ajouter. Ne réponds que par ce texte.`;

export const AIDE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["sections"],
  properties: {
    sections: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["titre", "etapes", "points"],
        properties: {
          titre: { type: "string" },
          etapes: { type: "boolean", description: "vrai si les points se font dans l'ordre" },
          points: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

export const AIDE_SYSTEM = `Tu prépares l'aide-mémoire d'un jeu de société pour un joueur qui ne lit que le français. Il le consulte pendant son tour, sur un téléphone.
Appuie-toi uniquement sur le livret de règles fourni. N'invente rien : si le livret ne dit pas quelque chose, laisse-le de côté.
Fais 3 à 6 sections, dans cet ordre quand elles existent : « Ton tour » (étapes dans l'ordre, une par point), « Tes actions » (une action par point : son nom, deux-points, ce qu'elle fait et son coût), « Fin de la manche », « But, victoire et défaite », « À ne pas oublier » (3 oublis fréquents au plus).
Chaque point : une seule phrase courte, 25 mots au plus. Au plus 10 points par section. Tutoie le joueur (« vous » seulement pour tout le groupe). Texte simple, sans symboles ni mise en forme, car il peut être lu à voix haute.
Utilise les traductions du glossaire ; pour un terme important absent du glossaire, ajoute le mot anglais entre parenthèses la première fois, pour le retrouver sur le matériel.
Si le jeu est une campagne à surprises, décris seulement les règles de base et ne révèle rien qui se débloque plus tard.`;

const ENTREES = { type: "array", items: { type: "object", additionalProperties: false, required: ["nom", "note"], properties: { nom: { type: "string" }, note: { type: "string" } } } };
const LISTE = { type: "array", items: { type: "string" } };
export const JOURNAL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["personnages", "lieux", "promesses", "questions"],
  properties: { personnages: ENTREES, lieux: ENTREES, promesses: LISTE, questions: LISTE },
};

export const JOURNAL_SYSTEM = `Tu tiens le journal de campagne d'un groupe qui joue à un jeu de société à histoire. On te donne le journal actuel (peut-être vide) puis les textes lus depuis, dans l'ordre.
Rends le journal complet, mis à jour :
- personnages : chaque personnage rencontré, avec une note d'une ou deux phrases courtes : qui il est, ce qu'il a fait ou demandé, son lien avec les joueurs.
- lieux : les lieux visités ou nommés, avec une note courte.
- promesses : quêtes acceptées, promesses faites, missions en cours, objets à livrer. Retire celles que les textes montrent accomplies.
- questions : mystères et questions encore ouvertes. Retire celles qui ont trouvé leur réponse.
N'invente rien : tout vient des textes ou du journal actuel. Ignore les règles de jeu (piocher, épuiser, dégâts…). Garde les noms propres tels quels.
Au plus 20 personnages, 15 lieux, 10 promesses et 10 questions : garde les plus importants pour la suite. Écris en français, au tutoiement collectif (« vous »).`;

/** Garde les entrées utilisables du journal ; null s'il est vide. */
export function nettoyerJournal(data) {
  const texte = (v) => (typeof v === "string" ? v.trim() : "");
  const entrees = (l, max) => (Array.isArray(l) ? l : []).map((e) => ({ nom: texte(e?.nom), note: texte(e?.note) })).filter((e) => e.nom).slice(0, max);
  const liste = (l, max) => (Array.isArray(l) ? l : []).map(texte).filter(Boolean).slice(0, max);
  const j = { personnages: entrees(data?.personnages, 20), lieux: entrees(data?.lieux, 15), promesses: liste(data?.promesses, 10), questions: liste(data?.questions, 10) };
  return Object.values(j).some((l) => l.length) ? j : null;
}

export const summarySystem = (langue) => (langue === "fr" ? SUMMARY_SYSTEM : summaryEn(langue));
export const aideSystem = (langue) => (langue === "fr" ? AIDE_SYSTEM : aideEn(langue));
export const journalSystem = (langue) => (langue === "fr" ? JOURNAL_SYSTEM : journalEn(langue));

/** Repère de la version du livret : change quand une page est ajoutée ou retirée. */
export const versionLivret = (livret = []) => livret.map((p) => p.id).sort().join(",");

/** Garde les sections utilisables ; rend null s'il n'y en a aucune. */
export function nettoyerAide(data) {
  const texte = (v) => (typeof v === "string" ? v.trim() : "");
  const sections = (Array.isArray(data?.sections) ? data.sections : [])
    .map((s) => ({ titre: texte(s?.titre), etapes: s?.etapes === true, points: (Array.isArray(s?.points) ? s.points : []).map(texte).filter(Boolean) }))
    .filter((s) => s.titre && s.points.length);
  return sections.length ? sections : null;
}

export const MAX_LIVRET_CHARS = 400_000;

/** Texte complet d'une question ; prefixe = longueur du début stable (le livret), réutilisable d'une question à l'autre. */
export function texteQuestion({ jeu, glossaire = jeu.glossaire || {}, carte = "", echanges = "", question, langue = "fr", actives = null, maison = [] }) {
  const L = LABELS[langue];
  const debut = `${L.jeu} : ${jeu.nom}\n\n${L.livret} :\n${livretPourQuestion(jeu.livret, langue, { actives, extensions: jeu.extensions })}`;
  const termes = Object.entries(glossaire).map(([en, fr]) => `- ${en} → ${fr}`).join("\n") || L.vide;
  return {
    prefixe: debut.length,
    texte: `${debut}\n\n${L.glossaire} :\n${termes}${texteMaison(maison, langue)}\n\n${L.carte} :\n${carte || L.aucune}\n\n${L.echanges} :\n${echanges || L.aucun}\n\n${L.question} :\n${question}`,
  };
}

/**
 * Texte du livret à joindre à une question, tronqué proprement s'il est trop long.
 * actives : extensions utilisées par le groupe (null : toutes). La FAQ et l'errata passent en premier.
 */
export function livretPourQuestion(livret = [], langue = "fr", { actives = null, extensions = [] } = {}) {
  const L = LABELS[langue];
  const pages = livret.filter((p) => !p.extension || actives === null || actives.includes(p.extension));
  if (!pages.length) return L.sansLivret;
  const codes = codesLivret(livret); // codes de tout le livret : les mêmes pour tous les groupes
  const noms = new Map((extensions || []).map((e) => [e.id, e.nom]));
  const rang = (p) => (p.genre === "faq" ? 0 : p.extension ? 2 : 1);
  const tete = (p) => (p.genre === "faq" ? `${L.faq} : ` : p.extension ? `${L.extension(noms.get(p.extension) || "?")} : ` : "");
  let out = "";
  for (const page of [...pages].sort((a, b) => rang(a) - rang(b))) {
    const bloc = `=== [${codes.get(page.source || page.id)}] ${tete(page)}${page.titre} ===\n${page.texte}\n\n`;
    if (out.length + bloc.length > MAX_LIVRET_CHARS) {
      out += LABELS[langue].tronque;
      break;
    }
    out += bloc;
  }
  return out.trim();
}
