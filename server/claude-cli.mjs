// Tâches Claude via `claude -p` (abonnement Claude, sans clé API) :
// analyser une carte, extraire une page du livret, répondre à une question, résumer une partie.
import { spawn } from "node:child_process";
import { writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANALYSIS_SCHEMA, SYSTEM_PROMPT, analysisSystem, validateAnalysis, consigneJson, extraireJson } from "../js/claude.js";
import { LABELS } from "./prompts-en.mjs";
import { coutResultat } from "./couts.mjs";

export const MODELE_PAR_DEFAUT = "claude-opus-5";
export const MODELS = new Set([MODELE_PAR_DEFAUT, "claude-sonnet-5"]);

/** CLAUDE_MODE : "cli" (Claude Code et ton abonnement, par défaut) ou "api" (clé facturée à l'usage). */
export function modeClaude(env = process.env) {
  const m = (env.CLAUDE_MODE || "cli").trim().toLowerCase();
  if (m !== "cli" && m !== "api") throw new Error(`CLAUDE_MODE doit valoir "cli" ou "api" (reçu : "${m}").`);
  return m;
}
/** Sans la clé API : sinon Claude Code la prendrait, et l'abonnement ne servirait pas. */
export function claudeEnv(env = process.env) {
  const { ANTHROPIC_API_KEY, ...reste } = env;
  return reste;
}
export const EFFORTS = new Set(["low", "medium", "high"]);
export const CLAUDE_LOGIN_ERROR =
  "Claude n'est pas connecté sur l'ordinateur. Lance « claude auth login » dans un terminal, puis réessaie.";

/** systemFile remplace system quand les consignes sont trop longues pour la ligne de commande Windows. */
export function buildClaudeArgs(model, { system = SYSTEM_PROMPT, systemFile = null, schema = ANALYSIS_SCHEMA, effort = "low", partial = false } = {}) {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--model", MODELS.has(model) ? model : MODELE_PAR_DEFAUT,
    "--effort", EFFORTS.has(effort) ? effort : "low",
    "--tools", "",
    "--strict-mcp-config",
    // Sans les compétences, extensions et crochets du profil : moins de contexte envoyé, une réponse plus rapide.
    "--disable-slash-commands",
    "--setting-sources", "project",
    "--no-session-persistence",
    ...(systemFile ? ["--system-prompt-file", systemFile] : ["--system-prompt", system]),
  ];
  if (schema) args.push("--json-schema", JSON.stringify(schema));
  if (partial) args.push("--include-partial-messages"); // réponse reçue au fil de l'écriture
  return args;
}

/** Morceau de texte d'une ligne stream-json (réponse en direct), ou null. */
export function textDeltaOf(raw) {
  try {
    const m = JSON.parse(raw);
    const d = m.type === "stream_event" && m.event?.type === "content_block_delta" ? m.event.delta : null;
    return d?.type === "text_delta" && typeof d.text === "string" ? d.text : null;
  } catch {
    return null;
  }
}

export function buildUserMessage(content) {
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

/** images : une photo JPEG en base64, ou plusieurs qui se suivent (un long passage, jusqu'à 4). */
export function buildStdinMessage(images, langue = "fr") {
  const liste = Array.isArray(images) ? images : [images];
  return buildUserMessage([
    ...liste.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } })),
    { type: "text", text: liste.length > 1 ? LABELS[langue].photos(liste.length) : LABELS[langue].photo },
  ]);
}

/**
 * Lit la sortie stream-json de `claude -p`.
 * expect = "analysis" (carte validée), "text" (réponse en texte libre).
 */
export function parseClaudeOutput(stdout, expect = "analysis") {
  let result = null;
  for (const raw of String(stdout).split("\n")) {
    if (!raw.trim()) continue;
    try {
      const msg = JSON.parse(raw);
      if (msg.type === "result") result = msg;
    } catch {
      // ligne non JSON : ignorée
    }
  }
  if (!result) return { ok: false, erreur: "Claude n'a rien répondu. Réessaie." };

  if (result.is_error) {
    const text = String(result.result || "");
    if (/authenticat|oauth|log ?in|not logged/i.test(text)) return { ok: false, erreur: CLAUDE_LOGIN_ERROR };
    if (/limit/i.test(text)) return { ok: false, erreur: "Limite d'usage Claude atteinte. Réessaie plus tard." };
    return { ok: false, erreur: "Claude a rencontré une erreur. Réessaie." };
  }

  if (expect === "text") {
    const text = String(result.result || "").trim();
    return text ? { ok: true, text } : { ok: false, erreur: "Claude n'a rien répondu. Réessaie." };
  }

  const data = result.structured_output ?? extraireJson(result.result);
  if (expect === "json") {
    return data && typeof data === "object" ? { ok: true, data } : { ok: false, erreur: "La réponse de Claude est illisible. Réessaie." };
  }
  if (!data || typeof data !== "object") return { ok: false, erreur: "Réponse inattendue de Claude. Réessaie.", illisible: true };
  const checked = validateAnalysis(data);
  return checked.ok ? { ok: true, data: checked.data } : { ok: false, erreur: checked.erreur };
}

/** Lance une tâche `claude -p`. Ne lève jamais : rend { ok, data | text } ou { ok:false, erreur }. */
export function runClaudeTask({ content, system, schema = null, model, effort = "low", expect = "text", command = "claude", timeoutMs = 180_000, onText = null, onCout = () => {} }) {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    let tmp = null;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (tmp) rmSync(tmp, { recursive: true, force: true });
      resolve(r);
    };
    let systemFile = null;
    if (system && system.length > 8000) {
      tmp = mkdtempSync(join(tmpdir(), "narrateur-"));
      systemFile = join(tmp, "consignes.txt");
      writeFileSync(systemFile, system, "utf8");
    }
    let child;
    try {
      child = spawn(command, buildClaudeArgs(model, { system, systemFile, schema, effort, partial: Boolean(onText) }), { shell: false, windowsHide: true, env: claudeEnv() });
    } catch {
      finish({ ok: false, erreur: "Claude Code est introuvable sur l'ordinateur." });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, erreur: "Claude a mis trop de temps à répondre. Réessaie." });
    }, timeoutMs);
    let pending = "", rendu = false;
    // Le résultat est rendu dès sa ligne reçue : Claude Code met encore un moment à se fermer ensuite.
    const rendre = () => {
      if (rendu) return;
      rendu = true;
      clearTimeout(timer);
      const cout = out.split("\n").map(coutResultat).findLast((c) => c !== null);
      if (cout !== undefined) onCout(cout);
      finish(parseClaudeOutput(out, expect));
    };
    child.stdout.on("data", (d) => {
      out += d;
      pending += d;
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const l of lines) {
        const t = onText ? textDeltaOf(l) : null;
        if (t) onText(t);
        if (l.startsWith('{"type":"result"')) rendre();
      }
    });
    child.stderr.on("data", () => {});
    child.on("error", () => {
      clearTimeout(timer);
      finish({ ok: false, erreur: "Claude Code est introuvable sur l'ordinateur." });
    });
    child.on("close", () => {
      if (pending.trim()) out += "\n";
      rendre();
    });
    child.stdin.on("error", () => {});
    child.stdin.end(buildUserMessage(content));
  });
}

/**
 * Analyse d'une carte (photo JPEG en base64), avec le glossaire du jeu.
 * Claude écrit le JSON directement (une passe, lisible pendant l'écriture). Réponse illisible : on refait
 * la demande avec le schéma imposé, plus lent mais sûr.
 */
export async function runClaude(base64, model, glossaire = {}, { langue = "fr", runTask = runClaudeTask, ...opts } = {}) {
  const demande = {
    content: JSON.parse(buildStdinMessage(base64, langue)).message.content,
    model, effort: "low", expect: "analysis", timeoutMs: 120_000, ...opts,
  };
  const r = await runTask({ ...demande, system: analysisSystem(glossaire, langue) + consigneJson(langue), schema: null });
  if (r.ok || !r.illisible) return r;
  return runTask({ ...demande, system: analysisSystem(glossaire, langue), schema: ANALYSIS_SCHEMA, onText: null });
}
