// Mouvement de l'interface : transitions d'écran, fermeture des fenêtres, texte qui s'écrit régulièrement.
// Seuls transform et opacity sont animés, pour rester fluide sur l'iPhone.

const calme = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** Fait entrer un écran. sens : 1 = depuis la droite, -1 = depuis la gauche, 0 = fondu sur place. */
export function entrer(el, sens = 0) {
  if (calme() || !el.animate) return;
  el.getAnimations().forEach((a) => a.cancel());
  el.animate(
    [{ opacity: 0, transform: sens ? `translateX(${sens * 18}px)` : "translateY(6px)" }, { opacity: 1, transform: "none" }],
    { duration: 240, easing: "cubic-bezier(.2, .8, .2, 1)" },
  );
}

// Dernière commande touchée : sur iPhone, un toucher ne donne pas le focus au bouton.
let derniereCommande = null, toucheA = 0;
globalThis.document?.addEventListener("click", (e) => {
  const c = e.target.closest?.("button, a, label, summary, [role=button]");
  if (c) { derniereCommande = c; toucheA = performance.now(); }
}, true);
const retours = new WeakMap(); // fenêtre → commande qui l'a ouverte

/** Ouvre une fenêtre, même si elle était en train de se fermer. À sa fermeture, le focus revient à la commande qui l'a ouverte. */
export function ouvrir(dialog) {
  dialog.classList.remove("sort");
  if (dialog.open) return;
  const actif = document.activeElement;
  // La commande touchée juste avant (toucher, clic) ; sinon celle qui a le focus (clavier).
  const touchee = performance.now() - toucheA < 1500 && derniereCommande && !dialog.contains(derniereCommande) ? derniereCommande : null;
  retours.set(dialog, touchee || (actif && actif !== document.body && !dialog.contains(actif) ? actif : null));
  if (!dialog.dataset.retour) {
    dialog.dataset.retour = "1";
    dialog.addEventListener("close", () => {
      const el = retours.get(dialog);
      retours.delete(dialog);
      // Pas si une autre fenêtre s'est ouverte, ou si la commande a disparu de l'écran.
      // Après le retour de focus du navigateur (qui vise l'élément focalisé avant, pas forcément la commande touchée).
      setTimeout(() => {
        if (el?.isConnected && !el.closest("[hidden]") && !document.querySelector("dialog[open]")) el.focus({ preventScroll: true });
      }, 0);
    });
  }
  dialog.showModal();
}

/** Ferme une fenêtre après son animation de sortie (jouée par la classe « sort »). */
export function fermer(dialog) {
  if (!dialog.open || dialog.classList.contains("sort")) return;
  if (calme()) return dialog.close();
  dialog.classList.add("sort");
  setTimeout(() => {
    if (!dialog.classList.contains("sort")) return; // rouverte entre-temps
    dialog.classList.remove("sort");
    if (dialog.open) dialog.close();
  }, 170);
}

/**
 * Un libellé qui ouvre l'appareil photo ou le choix de fichier (champ caché dedans) : annoncé comme un bouton
 * par VoiceOver et utilisable au clavier (Entrée, Espace).
 */
export function boutonFichier(label) {
  if (label.dataset.bouton) return label;
  label.dataset.bouton = "1";
  label.setAttribute("role", "button");
  label.tabIndex = 0;
  label.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    label.querySelector("input[type=file]")?.click();
  });
  return label;
}

/** Fermeture douce par Échap ou en touchant à côté de la fenêtre. */
export function fenetreDouce(dialog) {
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); fermer(dialog); });
  dialog.addEventListener("click", (e) => {
    if (e.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) fermer(dialog);
  });
}

/**
 * Étale un texte reçu par paquets : afficher(texte) est appelé à chaque image avec un peu plus de texte.
 * finir() rend une promesse tenue quand tout est affiché.
 */
export function createFlot(afficher, { image = (f) => requestAnimationFrame(f), cache = () => document.hidden || calme() } = {}) {
  let total = "", montre = 0, actif = false, fin = null, avant = 0;
  function pas() {
    const maintenant = performance.now();
    const dt = maintenant - avant;
    avant = maintenant;
    const reste = total.length - montre;
    if (reste > 0) {
      montre += cache() ? reste : Math.max(1, Math.ceil(reste * (1 - Math.exp(-dt / 230)))); // selon le temps écoulé, pas le nombre d'images
      afficher(total.slice(0, montre));
    }
    if (montre < total.length) return image(pas);
    actif = false;
    fin?.();
  }
  function lancer() {
    if (actif) return;
    actif = true;
    avant = performance.now();
    if (cache()) pas(); // page cachée : aucune image n'est dessinée
    else image(pas);
  }
  return {
    ajouter(morceau) { total += morceau; lancer(); },
    finir() { return new Promise((r) => { fin = r; lancer(); }); },
  };
}

/** Regroupe les appels : fn s'exécute au plus une fois par image. */
export function parImage(fn) {
  let prevu = false;
  return () => {
    if (prevu) return;
    prevu = true;
    requestAnimationFrame(() => { prevu = false; fn(); });
  };
}
