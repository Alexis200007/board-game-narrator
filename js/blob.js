// Bulle de verre de l'assistant vocal : une goutte qui ondule, gonfle quand on parle (micro)
// ou quand il répond (voix), et respire pendant qu'il cherche. Dessinée sur un <canvas>.

const POINTS = 72;
const TAU = Math.PI * 2;

/** "#rrggbb" ou "rgb(a)(…)" → [r, g, b]. */
export function versRgb(couleur, ctx) {
  ctx.fillStyle = "#000";
  ctx.fillStyle = couleur; // le navigateur normalise la couleur
  const c = String(ctx.fillStyle);
  if (c.startsWith("#")) return [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const m = c.match(/[\d.]+/g);
  return m ? m.slice(0, 3).map(Number) : [240, 235, 226];
}
const melange = (a, b, p) => a.map((v, i) => Math.round(v + (b[i] - v) * p));
const rgba = (c, a = 1) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;

/**
 * Rayon relatif de la goutte à l'angle θ et au temps t (s), pour une ampleur donnée.
 * Trois ondes de fréquences premières entre elles : la forme ne se répète jamais tout à fait.
 */
export function rayon(theta, t, ampleur) {
  return 1 + ampleur * (0.5 * Math.sin(3 * theta + t * 1.3) + 0.3 * Math.sin(5 * theta - t * 1.9 + 1) + 0.2 * Math.sin(7 * theta + t * 2.7 + 2));
}

export function createBlob(canvas, { couleurs = () => ({}), reduit = () => false } = {}) {
  const ctx = canvas.getContext("2d");
  let etat = "repos", cible = 0, niveau = 0, t = 0, avant = 0, image = 0;
  let teinte = null, teinteCible = null;

  function lireCouleurs() {
    const c = couleurs();
    const corps = { ecoute: c.marker, parole: c.soft }[etat] || c.paper;
    teinteCible = { corps: versRgb(corps || "#efebe2", ctx), fond: versRgb(c.fond || "#142a24", ctx) };
    teinte ??= teinteCible;
  }

  function chemin(cx, cy, R, temps, ampleur) {
    const pts = [];
    for (let i = 0; i < POINTS; i++) {
      const th = (i / POINTS) * TAU;
      const r = R * rayon(th, temps, ampleur);
      pts.push([cx + Math.cos(th) * r, cy + Math.sin(th) * r]);
    }
    ctx.beginPath();
    const mil = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const m0 = mil(pts[POINTS - 1], pts[0]);
    ctx.moveTo(m0[0], m0[1]);
    for (let i = 0; i < POINTS; i++) {
      const p = pts[i], m = mil(p, pts[(i + 1) % POINTS]);
      ctx.quadraticCurveTo(p[0], p[1], m[0], m[1]);
    }
    ctx.closePath();
  }

  function dessiner() {
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    ctx.clearRect(0, 0, w, h);

    // La teinte glisse d'un état à l'autre au lieu de sauter.
    teinte = {
      corps: melange(teinte.corps, teinteCible.corps, 0.12),
      fond: melange(teinte.fond, teinteCible.fond, 0.12),
    };
    const { corps, fond } = teinte;
    const calme = reduit();
    const cx = w / 2, cy = h / 2;
    const R0 = Math.min(w, h) / 2 / 2.6; // taille du bouton au repos (le canvas fait 2,6 fois le bouton)
    const respire = etat === "reflexion" || etat === "ouverture" ? 0.5 + 0.5 * Math.sin(t * 2.4) : 0;
    const gonfle = calme ? niveau * 0.12 : niveau * 0.2 + respire * 0.05;
    const R = R0 * (1 + gonfle);
    const ampleur = calme ? 0 : 0.025 + niveau * 0.11 + respire * 0.03;

    // 1. Halo : une goutte plus large, très transparente, qui ondule à contretemps.
    chemin(cx, cy, R * (1.16 + niveau * 0.22), -t * 0.8 + 3, calme ? 0 : ampleur * 1.4 + 0.02);
    ctx.fillStyle = rgba(corps, 0.14 + niveau * 0.14);
    ctx.fill();

    // 2. Lueur et corps de verre : clair en haut à gauche, plus profond sur le bord.
    chemin(cx, cy, R, t, ampleur);
    ctx.save();
    ctx.shadowColor = rgba(corps, 0.35 + niveau * 0.3);
    ctx.shadowBlur = R * (0.25 + niveau * 0.35);
    const g = ctx.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.1, cx, cy, R * 1.15);
    g.addColorStop(0, rgba(melange(corps, [255, 255, 255], 0.55), 0.97));
    g.addColorStop(0.55, rgba(corps, 0.93));
    g.addColorStop(1, rgba(melange(corps, fond, 0.45), 0.9));
    ctx.fillStyle = g;
    ctx.fill();
    ctx.restore();

    // 3. Dans le verre : une goutte plus petite qui tourne, comme un liquide.
    ctx.save();
    ctx.clip();
    const ix = cx + Math.cos(t * 0.7) * R * 0.18, iy = cy + Math.sin(t * 0.9) * R * 0.14;
    chemin(ix, iy + R * 0.22, R * 0.62, t * 1.4 + 5, calme ? 0 : ampleur * 2 + 0.04);
    const gi = ctx.createLinearGradient(0, iy - R * 0.4, 0, iy + R * 0.9);
    gi.addColorStop(0, rgba(melange(corps, fond, 0.2), 0));
    gi.addColorStop(1, rgba(melange(corps, fond, 0.3), 0.45));
    ctx.fillStyle = gi;
    ctx.fill();

    // 4. Reflet : une tache de lumière en haut à gauche, et un rebond en bas.
    const rx = cx - R * 0.32, ry = cy - R * 0.42;
    const gr = ctx.createRadialGradient(rx, ry, 0, rx, ry, R * 0.55);
    gr.addColorStop(0, "rgba(255, 255, 255, .75)");
    gr.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = gr;
    ctx.beginPath();
    ctx.ellipse(rx, ry, R * 0.55, R * 0.36, -0.6, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, .45)";
    ctx.lineWidth = Math.max(1.5, R * 0.035);
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.82, Math.PI * 0.18, Math.PI * 0.55);
    ctx.stroke();
    ctx.restore();

    // 5. Liseré de verre.
    chemin(cx, cy, R, t, ampleur);
    ctx.strokeStyle = "rgba(255, 255, 255, .5)";
    ctx.lineWidth = Math.max(1, R * 0.02);
    ctx.stroke();
  }

  function boucle(maintenant) {
    const dt = Math.min(0.05, (maintenant - (avant || maintenant)) / 1000);
    avant = maintenant;
    // Monte vite (on voit la voix tout de suite), retombe doucement (pas de clignotement entre les mots).
    niveau += (cible - niveau) * (cible > niveau ? 0.45 : 0.08);
    t += dt * (1 + niveau * 2.5);
    dessiner();
    image = requestAnimationFrame(boucle);
  }

  return {
    demarrer() {
      if (image) return;
      lireCouleurs();
      avant = 0;
      image = requestAnimationFrame(boucle);
    },
    arreter() { cancelAnimationFrame(image); image = 0; niveau = cible = 0; },
    etat(e) { etat = e; cible = 0; lireCouleurs(); },
    niveau(n) { cible = Math.max(0, Math.min(1, n)); },
    get anime() { return image !== 0; },
  };
}
