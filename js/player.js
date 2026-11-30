// File de lecture : joue les segments à la suite sur un seul <audio> (exigence iOS),
// prépare tous les passages dès le départ (quelques requêtes à la fois) pour enchaîner sans trou,
// garde l'audio en cache pour rejouer sans repayer ElevenLabs.
// Coupée par un appel ou une autre app, la lecture attend en pause, puis repart un peu avant l'endroit coupé.

const RECUL_S = 2; // après une coupure, on réentend la fin de la phrase
const COUPURE_MS = 1500; // pause plus courte : rien à réentendre

export function createPlayer(audioEl, { fetchAudio, onState = () => {}, onEtat = () => {}, gapBefore = () => 0, concurrency = 3, now = () => Date.now() }) {
  const cache = new Map(); // index → Promise<Blob>
  let run = 0; // incrémenté à chaque nouvelle lecture pour annuler la précédente
  let finishCurrent = null;
  let actif = false, enPause = false;
  let coupee = 0; // moment de la coupure venue d'ailleurs (appel, écouteurs, autre app), 0 sinon
  let position = -1; // passage en cours
  const etat = (a, p) => { actif = a; enPause = p; if (!p) coupee = 0; onEtat(a ? (p ? "pause" : "lecture") : "fini"); };
  // Pause venue d'ailleurs pendant un passage.
  audioEl.addEventListener("pause", () => {
    if (finishCurrent && actif && !enPause && audioEl.paused && !audioEl.ended) { etat(true, true); coupee = now(); }
  });

  // Limite le nombre de requêtes ElevenLabs simultanées (3 sur le forfait Starter).
  let active = 0;
  const waiting = [];
  function limited(task) {
    return new Promise((resolve, reject) => {
      const start = () => {
        active++;
        task().then(resolve, reject).finally(() => {
          active--;
          waiting.shift()?.();
        });
      };
      if (active < concurrency) start();
      else waiting.push(start);
    });
  }

  function get(i) {
    if (!cache.has(i)) {
      const p = limited(() => fetchAudio(i));
      p.catch(() => cache.delete(i)); // un échec pourra être retenté plus tard
      cache.set(i, p);
    }
    return cache.get(i);
  }

  function playBlob(blob) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const done = () => {
        audioEl.removeEventListener("ended", done);
        audioEl.removeEventListener("error", done);
        finishCurrent = null;
        URL.revokeObjectURL(url);
        resolve();
      };
      finishCurrent = done;
      audioEl.addEventListener("ended", done);
      audioEl.addEventListener("error", done);
      audioEl.src = url;
      if (!enPause) Promise.resolve(audioEl.play()).catch((err) => {
        if (enPause || finishCurrent !== done) return;
        // Lecture refusée (app revenue sans geste) : on attend « Reprendre » au lieu de sauter le passage.
        if (err?.name === "NotAllowedError") { etat(true, true); coupee = coupee || now(); } else done();
      });
    });
  }

  async function playFrom(start, count) {
    const myRun = ++run;
    etat(true, false);
    audioEl.pause();
    finishCurrent?.();
    const end = start + count;
    // Tout part dans l'ordre de lecture (au plus 40 d'avance : une carte lue au fil de l'écriture n'a pas encore de fin).
    for (let i = start; i < Math.min(end, start + 40); i++) get(i).catch(() => {});
    for (let i = start; i < end; i++) {
      if (myRun !== run) return;
      position = i;
      onState(i, "chargement");
      const next = get(i);
      const gap = i > start ? gapBefore(i) : 0;
      if (gap > 0) await new Promise((r) => setTimeout(r, gap));
      if (myRun !== run) return;
      let blob;
      try {
        blob = await next;
      } catch (err) {
        if (myRun !== run) return;
        if (err?.fin) break; // carte reçue au fil de l'eau : plus de passage
        onState(i, "erreur", err);
        continue;
      }
      if (myRun !== run) return;
      onState(i, "lecture");
      await playBlob(blob);
      if (myRun !== run) return;
      onState(i, "fini");
    }
    position = -1;
    etat(false, false);
  }

  return {
    playFrom,
    // En pause entre deux passages : le suivant attend.
    pause() { if (actif) etat(true, true); audioEl.pause(); },
    /** Rend true si le son repart (ou repartira au passage suivant), false si le téléphone le refuse. */
    async resume() {
      if (!actif) return true;
      const apresCoupure = coupee && now() - coupee > COUPURE_MS;
      if (finishCurrent && apresCoupure) {
        try { audioEl.currentTime = Math.max(0, (audioEl.currentTime || 0) - RECUL_S); } catch { /* pas encore chargé */ }
      }
      const avant = coupee;
      etat(true, false);
      if (!finishCurrent) return true;
      try {
        await audioEl.play();
        return true;
      } catch {
        if (actif && !enPause) { etat(true, true); coupee = avant || now(); }
        return false;
      }
    },
    get enPause() { return enPause; },
    /** Coupée par autre chose que le bouton Pause (appel, autre app, lecture refusée). */
    get coupee() { return actif && enPause && coupee > 0; },
    get position() { return position; },
    stop() {
      run++;
      position = -1;
      etat(false, false);
      audioEl.pause();
      finishCurrent?.();
    },
    clear() {
      this.stop();
      cache.clear();
    },
  };
}
