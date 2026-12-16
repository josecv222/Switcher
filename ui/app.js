"use strict";

/* ===================== Puente con Rust (Tauri) ===================== */
const T = window.__TAURI__;
const invoke = (cmd, args) => (T ? T.core.invoke(cmd, args) : Promise.reject("Abre la app con Tauri"));
const imgUrl = (path) => (T ? T.core.convertFileSrc(path, "img") : path);
const appWin = T && T.window ? T.window.getCurrentWindow() : null;

/* ===================== Estado ===================== */
const S = {
  root: "",
  items: [],
  i: 0,
  history: [], // { idx, action: 'keep'|'del'|'move', size, newPath? }
  kept: 0,
  deleted: 0,
  moved: 0,
  dest: "", // carpeta destino de ↑ para la carpeta actual (solo en memoria)
  freed: 0,
  busy: false,
};

const $ = (id) => document.getElementById(id);
const stack = $("stack");
const keepBtn = $("keepBtn"), delBtn = $("delBtn"), moveBtn = $("moveBtn"), destBtn = $("destBtn");
const ambA = $("ambA"), ambB = $("ambB");
let ambFlip = false;
let ambUrl = "";

/* ===================== Utilidades ===================== */
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const fmtBytes = (n) => {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n >= 100 ? 0 : 1)} ${u[i]}`;
};
const dateFmt = new Intl.DateTimeFormat("es", { day: "numeric", month: "short", year: "numeric" });
const fmtDate = (ms) => (ms ? dateFmt.format(new Date(ms)) : "");
const baseName = (p) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function showScreen(id) {
  document.body.dataset.screen = id;
  document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("is-active", s.id === id));
}
const onScreen = (id) => document.body.dataset.screen === id;

function toast(msg, kind = "") {
  const box = $("toasts");
  while (box.children.length > 2) box.firstChild.remove();
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 300);
  }, kind === "err" ? 5200 : 2200);
}

function setAmbient(url) {
  if (url === ambUrl) return;
  ambUrl = url;
  const [on, off] = ambFlip ? [ambA, ambB] : [ambB, ambA];
  ambFlip = !ambFlip;
  on.style.backgroundImage = url ? `url("${url}")` : "none";
  on.classList.add("on");
  off.classList.remove("on");
}

/* ===================== Ventana (barra integrada) ===================== */
if (appWin) {
  $("wMin").onclick = () => appWin.minimize();
  $("wMax").onclick = () => appWin.toggleMaximize();
  $("wClose").onclick = () => appWin.close();
  const syncMax = async () => document.body.classList.toggle("maximized", await appWin.isMaximized());
  appWin.onResized(syncMax);
  syncMax();
}

/* ===================== Recientes ===================== */
const RKEY = "switcher.recents";
const getRecents = () => {
  try { return JSON.parse(localStorage.getItem(RKEY)) || []; } catch { return []; }
};
function pushRecent(path, count) {
  const list = getRecents().filter((r) => r.path !== path);
  list.unshift({ path, count, at: Date.now() });
  localStorage.setItem(RKEY, JSON.stringify(list.slice(0, 4)));
}
function renderRecents() {
  const list = getRecents();
  const box = $("recents");
  if (!list.length) { box.innerHTML = ""; return; }
  box.innerHTML =
    "<h4>Recientes</h4>" +
    list
      .map(
        (r) => `<button class="recent" data-path="${esc(r.path)}">
          <svg viewBox="0 0 24 24"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2h7.4A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z"/></svg>
          <div><b>${esc(baseName(r.path))}</b><small>${esc(r.path)}</small></div>
        </button>`
      )
      .join("");
  box.querySelectorAll(".recent").forEach((b) => (b.onclick = () => openFolder(b.dataset.path)));
}

/* ===================== Abrir carpeta ===================== */
async function pickFolder() {
  try {
    const path = await invoke("pick_folder");
    if (path) openFolder(path);
  } catch (e) {
    toast(String(e), "err");
  }
}

async function openFolder(path) {
  showScreen("loading");
  const started = performance.now();
  try {
    const res = await invoke("scan_folder", { path, recursive: $("recursive").checked });
    await new Promise((r) => setTimeout(r, Math.max(0, 350 - (performance.now() - started))));
    if (!res.items.length) {
      showScreen("home");
      toast("No encontré imágenes en esa carpeta", "err");
      return;
    }
    // nueva carpeta = nueva sesión: el destino de ↑ se vuelve a preguntar
    Object.assign(S, { root: res.root, items: res.items, i: 0, history: [], kept: 0, deleted: 0, moved: 0, freed: 0, busy: false, dest: "" });
    renderDest();
    pushRecent(res.root, res.items.length);
    renderRecents();
    $("folderName").textContent = baseName(res.root);
    $("backBtn").title = res.root;
    stack.innerHTML = "";
    prefetched.clear();
    showScreen("review");
    syncStack();
    updateStats();
  } catch (e) {
    showScreen("home");
    toast(String(e), "err");
  }
}

/* ===================== Cartas ===================== */
const ICON_BROKEN =
  '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 15l5-5 5 5M14 13l2-2 5 5"/><path d="M4 4l16 16"/></svg>';
const HEAVY = new Set(["heic", "heif", "hif", "tif", "tiff"]);
const HEIC = new Set(["heic", "heif", "hif"]);

// Precarga: guardamos las Image para que el navegador no cancele la descarga
const prefetched = new Map();
function prefetch(k) {
  if (k >= S.items.length || prefetched.has(k)) return;
  const im = new Image();
  im.decoding = "async";
  im.src = imgUrl(S.items[k].path);
  prefetched.set(k, im);
}

function makeCard(idx) {
  const it = S.items[idx];
  const url = imgUrl(it.path);
  const c = document.createElement("div");
  c.className = "card";
  c.dataset.idx = idx;
  c.innerHTML = `
    <div class="card-blur"></div>
    <div class="card-skeleton"><span>${HEAVY.has(it.ext) ? "Decodificando " + it.ext.toUpperCase() + "…" : ""}</span></div>
    <img class="card-img" alt="" draggable="false" decoding="async" />
    <div class="card-error">${ICON_BROKEN}<div>No se pudo mostrar esta imagen.<br>Igual puedes decidir qué hacer con ella.</div><pre></pre></div>
    <div class="card-info">
      <div class="card-name">${esc(it.name)}</div>
      <div class="card-meta">
        <span class="pill pill-fmt${HEIC.has(it.ext) ? " pill-heic" : ""}">${it.ext.toUpperCase()}</span>
        <span class="pill">${fmtBytes(it.size)}</span>
        <span class="pill dims" hidden></span>
        ${it.modified ? `<span class="pill">${fmtDate(it.modified)}</span>` : ""}
        ${it.folder ? `<span class="pill">📁 ${esc(it.folder)}</span>` : ""}
      </div>
    </div>
    <div class="card-tint tint-del"></div>
    <div class="card-tint tint-keep"></div>
    <div class="card-tint tint-move"></div>
    <div class="stamp stamp-keep">CONSERVAR</div>
    <div class="stamp stamp-del">ELIMINAR</div>
    <div class="stamp stamp-move">MOVER</div>
    <div class="card-dim"></div>`;

  c._tk = c.querySelector(".tint-keep");
  c._td = c.querySelector(".tint-del");
  c._sk = c.querySelector(".stamp-keep");
  c._sd = c.querySelector(".stamp-del");
  c._tm = c.querySelector(".tint-move");
  c._sm = c.querySelector(".stamp-move");

  const img = c.querySelector(".card-img");
  img.onload = () => {
    // decode() termina fuera del hilo principal: al mostrarla no hay tirón
    img.decode().catch(() => {}).finally(() => {
      requestAnimationFrame(() => {
        c.querySelector(".card-blur").style.backgroundImage = `url("${url}")`;
        c.classList.add("loaded");
        const d = c.querySelector(".dims");
        d.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
        d.hidden = false;
        if (c.dataset.depth === "0") setAmbient(url);
      });
    });
  };
  img.onerror = async () => {
    c.classList.add("failed");
    try {
      const r = await fetch(url);
      c.querySelector(".card-error pre").textContent = (await r.text()).slice(0, 400);
    } catch {}
  };
  img.src = url;
  return c;
}

/** Deja en el mazo las cartas [i, i+1, i+2] con su profundidad correcta. */
function syncStack(instantIdx = -1) {
  const want = [S.i, S.i + 1, S.i + 2].filter((k) => k < S.items.length);

  stack.querySelectorAll(".card:not(.flying):not(.leaving)").forEach((c) => {
    if (!want.includes(+c.dataset.idx)) {
      c.removeAttribute("data-depth");
      c.classList.add("leaving");
      setTimeout(() => c.remove(), 420);
    }
  });

  want.forEach((k, depth) => {
    let c = stack.querySelector(`.card[data-idx="${k}"]:not(.flying):not(.leaving)`);
    if (!c) {
      c = makeCard(k);
      const animate = k !== instantIdx;
      if (animate) c.classList.add("entering");
      c.dataset.depth = String(depth);
      stack.appendChild(c);
      if (animate) {
        c.getBoundingClientRect(); // fija el estado inicial antes de animar
        c.classList.remove("entering");
      }
    } else {
      c.dataset.depth = String(depth);
    }
    c.style.transform = "";
    if (depth === 0) {
      bindDrag(c);
      if (c.classList.contains("loaded")) setAmbient(imgUrl(S.items[k].path));
    }
  });

  for (let k = S.i + 3; k <= S.i + 5; k++) prefetch(k);
  for (const k of prefetched.keys()) if (k < S.i - 1) prefetched.delete(k);

  stack.style.setProperty("--p", 0);
  $("posNow").textContent = Math.min(S.i + 1, S.items.length);
  $("posTotal").textContent = S.items.length;
  $("progressFill").style.transform = `scaleX(${S.i / S.items.length})`;
}

const topCard = () => stack.querySelector('.card[data-depth="0"]');

/* ===================== Indicadores de arrastre ===================== */
let lastHot = ""; // "del" | "keep" | "move" | ""
function paintIndicators(card, dx, dy) {
  const lim = stack.offsetWidth * 0.3;
  const limUp = stack.offsetHeight * 0.22;
  // hacia arriba manda cuando el gesto es más vertical que horizontal
  const upward = -dy > Math.abs(dx) ? clamp(-dy / limUp) : 0;
  const side = 1 - upward;
  const keep = clamp(dx / lim) * side;
  const del = clamp(-dx / lim) * side;
  card._tk.style.opacity = keep * 0.9;
  card._td.style.opacity = del * 0.9;
  card._tm.style.opacity = upward * 0.9;
  card._sk.style.opacity = keep;
  card._sk.style.setProperty("--s", keep);
  card._sd.style.opacity = del;
  card._sd.style.setProperty("--s", del);
  card._sm.style.opacity = upward;
  card._sm.style.setProperty("--s", upward);
  stack.style.setProperty("--p", Math.max(keep, del, upward).toFixed(3));
  keepBtn.style.setProperty("--kp", keep.toFixed(3));
  delBtn.style.setProperty("--dl", del.toFixed(3));
  moveBtn.style.setProperty("--mv", upward.toFixed(3));
  const hot = upward >= 1 ? "move" : keep >= 1 ? "keep" : del >= 1 ? "del" : "";
  if (hot !== lastHot) {
    lastHot = hot;
    keepBtn.classList.toggle("hot", hot === "keep");
    delBtn.classList.toggle("hot", hot === "del");
    moveBtn.classList.toggle("hot", hot === "move");
  }
}

function resetIndicators(card) {
  if (card) {
    for (const el of [card._tk, card._td, card._tm, card._sk, card._sd, card._sm]) {
      el.style.opacity = 0;
      el.style.setProperty("--s", 0);
    }
  }
  stack.style.setProperty("--p", 0);
  keepBtn.style.setProperty("--kp", 0);
  delBtn.style.setProperty("--dl", 0);
  moveBtn.style.setProperty("--mv", 0);
  for (const b of [keepBtn, delBtn, moveBtn]) b.classList.remove("hot");
  lastHot = "";
}

/* ===================== Gestos ===================== */
function bindDrag(card) {
  if (card._bound) return;
  card._bound = true;

  card.addEventListener("pointerdown", (e) => {
    if (S.busy || e.button !== 0 || card.dataset.depth !== "0") return;
    card.setPointerCapture(e.pointerId);
    const sx = e.clientX, sy = e.clientY;
    const rect = card.getBoundingClientRect();
    const grabBottom = e.clientY - rect.top > rect.height / 2;
    const w = stack.offsetWidth, h = stack.offsetHeight;
    let dx = 0, dy = 0, rot = 0, raf = 0;
    const samples = [{ x: sx, y: sy, t: e.timeStamp }];

    card.classList.add("dragging");
    stack.classList.add("dragging");
    document.body.classList.add("body-dragging");

    // un solo repintado por frame aunque el ratón envíe 1000 eventos/s
    const frame = () => {
      raf = 0;
      // al subir, la carta gira menos: se siente como "levantarla"
      const upness = -dy > Math.abs(dx) ? clamp(-dy / (h * 0.22)) : 0;
      rot = (dx / w) * 18 * (grabBottom ? -0.55 : 1) * (1 - upness * 0.6);
      const sc = 1 - upness * 0.04;
      card.style.transform = `translate3d(${dx}px, ${dy}px, 0) rotate(${rot}deg) scale(${sc})`;
      paintIndicators(card, dx, dy);
    };

    const move = (ev) => {
      dx = ev.clientX - sx;
      const rawY = ev.clientY - sy;
      dy = rawY < 0 ? rawY * 0.9 : rawY * 0.45; // hacia arriba responde casi 1:1
      samples.push({ x: ev.clientX, y: ev.clientY, t: ev.timeStamp });
      if (samples.length > 6) samples.shift();
      if (!raf) raf = requestAnimationFrame(frame);
    };

    const up = () => {
      card.removeEventListener("pointermove", move);
      card.removeEventListener("pointerup", up);
      card.removeEventListener("pointercancel", up);
      if (raf) { cancelAnimationFrame(raf); frame(); }
      card.classList.remove("dragging");
      stack.classList.remove("dragging");
      document.body.classList.remove("body-dragging");

      const a = samples[0], b = samples[samples.length - 1];
      const dt = b.t - a.t;
      const vx = dt > 0 ? (b.x - a.x) / dt : 0; // px/ms
      const vy = dt > 0 ? (b.y - a.y) / dt : 0;
      const from = { dx, dy, rot, vx, vy };
      const vertical = -dy > Math.abs(dx);

      if (vertical && (-dy > h * 0.22 || (vy < -0.5 && -dy > 30))) decide("move", from);
      else if (!vertical && (dx > w * 0.3 || (vx > 0.5 && dx > 30))) decide("keep", from);
      else if (!vertical && (dx < -w * 0.3 || (vx < -0.5 && dx < -30))) decide("del", from);
      else {
        card.style.transform = ""; // vuelve con resorte (transición CSS)
        resetIndicators(card);
      }
    };

    card.addEventListener("pointermove", move, { passive: true });
    card.addEventListener("pointerup", up);
    card.addEventListener("pointercancel", up);
  });
}

/* ===================== Decidir ===================== */
function flyOut(card, action, from) {
  card.classList.add("flying");
  card.removeAttribute("data-depth");

  // sello y tinte al máximo mientras sale
  const tint = { keep: card._tk, del: card._td, move: card._tm }[action];
  const st = { keep: card._sk, del: card._sd, move: card._sm }[action];
  tint.style.opacity = 0.95;
  st.style.opacity = 1;
  st.style.setProperty("--s", 1);

  const fromBtn = from.dx === 0 && from.dy === 0;
  const startT = `translate3d(${from.dx}px, ${from.dy}px, 0) rotate(${from.rot}deg)${action === "move" && !fromBtn ? " scale(0.96)" : ""}`;

  if (action === "move") return flyUp(card, from, fromBtn, startT);

  const dir = action === "keep" ? 1 : -1;
  const endX = dir * (window.innerWidth * 0.5 + card.offsetWidth * 1.1);
  const endY = from.dy * 1.5 + (action === "del" ? 70 : -40);
  const endRot = dir * 30 + from.rot * 0.25;
  const endT = `translate3d(${endX}px, ${endY}px, 0) rotate(${endRot}deg) scale(${action === "del" ? 0.86 : 0.97})`;
  // cuanto más rápido lo lanzas, más rápido se va (como Tinder)
  const speed = Math.min(Math.abs(from.vx || 0), 3);
  const duration = fromBtn ? 560 : 460 - speed * 70;

  const frames = fromBtn
    ? [
        { transform: startT, offset: 0, easing: "cubic-bezier(.3,0,.3,1)" },
        { transform: `translate3d(${-dir * 16}px, 4px, 0) rotate(${-dir * 2.5}deg) scale(1.015)`, offset: 0.17, easing: "cubic-bezier(.45,0,.6,1)" },
        { transform: endT, offset: 1 },
      ]
    : [
        { transform: startT, easing: "cubic-bezier(.25,.75,.35,1)" },
        { transform: endT },
      ];

  const anim = card.animate(frames, { duration, fill: "forwards" });
  // la opacidad baja solo al final del vuelo
  card.animate([{ opacity: 1 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }], { duration, fill: "forwards" });
  anim.onfinish = () => card.remove();

  if (action === "del") {
    const r = card.getBoundingClientRect();
    setTimeout(() => burst(r.left + r.width * 0.3, r.top + r.height * 0.45), fromBtn ? 140 : 30);
  }
}

/** Mover: la carta se "agacha", sube disparada encogiéndose hacia la etiqueta de destino y la etiqueta la recibe. */
function flyUp(card, from, fromBtn, startT) {
  const cr = card.getBoundingClientRect();
  const dr = destBtn.getBoundingClientRect();
  // arco: primero sube recto y al final se curva hasta entrar en la etiqueta de destino
  const home = stack.getBoundingClientRect(); // posición de la carta sin transformar
  const tx = dr.left + dr.width / 2 - (home.left + home.width / 2);
  const ty = dr.top + dr.height / 2 - (home.top + home.height / 2);
  const speed = Math.min(Math.abs(from.vy || 0), 3);
  const duration = fromBtn ? 640 : 520 - speed * 70;
  const spin = (from.rot || 0) * 0.4 + (tx < 0 ? -6 : 6);

  const frames = fromBtn
    ? [
        { transform: startT, offset: 0, easing: "cubic-bezier(.3,0,.3,1)" },
        { transform: "translate3d(0, 18px, 0) scale(0.97)", offset: 0.18, easing: "cubic-bezier(.5,0,.2,1)" },
        { transform: `translate3d(${tx * 0.18}px, ${ty * 0.55}px, 0) rotate(${spin * 0.4}deg) scale(0.55)`, offset: 0.62, easing: "cubic-bezier(.3,0,.5,1)" },
        { transform: `translate3d(${tx}px, ${ty}px, 0) rotate(${spin}deg) scale(0.08)`, offset: 1 },
      ]
    : [
        { transform: startT, easing: "cubic-bezier(.25,.6,.4,1)" },
        { transform: `translate3d(${from.dx + (tx - from.dx) * 0.18}px, ${from.dy + (ty - from.dy) * 0.55}px, 0) rotate(${spin * 0.5}deg) scale(0.55)`, offset: 0.55, easing: "cubic-bezier(.3,0,.5,1)" },
        { transform: `translate3d(${tx}px, ${ty}px, 0) rotate(${spin}deg) scale(0.08)` },
      ];

  const anim = card.animate(frames, { duration, fill: "forwards" });
  card.animate([{ opacity: 1 }, { opacity: 1, offset: 0.7 }, { opacity: 0 }], { duration, fill: "forwards" });
  anim.onfinish = () => card.remove();

  // estela de chispas azules que sube con la carta
  setTimeout(() => sparkUp(cr.left + cr.width / 2, cr.top + cr.height * 0.35), fromBtn ? 150 : 20);
  // la etiqueta "recibe" la foto justo cuando llega
  setTimeout(() => {
    destBtn.classList.remove("bump");
    void destBtn.offsetWidth;
    destBtn.classList.add("bump");
  }, duration - 90);
}

function sparkUp(x, y) {
  const colors = ["#4da3ff", "#8b7bff", "#7fd0ff", "#b3a8ff"];
  for (let k = 0; k < 14; k++) {
    const p = document.createElement("div");
    p.className = "burst";
    const size = 3 + Math.random() * 6;
    p.style.width = p.style.height = `${size}px`;
    p.style.background = colors[k % colors.length];
    document.body.appendChild(p);
    const sx = x + (Math.random() - 0.5) * 220;
    const tx = sx + (Math.random() - 0.5) * 60;
    const ty = y - 140 - Math.random() * 220;
    p.animate(
      [
        { transform: `translate3d(${sx}px, ${y}px, 0) scale(1)`, opacity: 0.95 },
        { transform: `translate3d(${tx}px, ${ty}px, 0) scale(0)`, opacity: 0 },
      ],
      { duration: 550 + Math.random() * 350, easing: "cubic-bezier(.2,.7,.3,1)" }
    ).onfinish = () => p.remove();
  }
}

function burst(x, y) {
  const colors = ["#ff4d6d", "#ff8a4c", "#ffc65c", "#ff6fa5"];
  for (let k = 0; k < 16; k++) {
    const p = document.createElement("div");
    p.className = "burst";
    const size = 4 + Math.random() * 7;
    p.style.width = p.style.height = `${size}px`;
    p.style.background = colors[k % colors.length];
    document.body.appendChild(p);
    const ang = Math.PI + (Math.random() - 0.5) * Math.PI * 1.2;
    const dist = 70 + Math.random() * 160;
    const tx = x + Math.cos(ang) * dist, ty = y + Math.sin(ang) * dist + 40;
    p.animate(
      [
        { transform: `translate3d(${x}px, ${y}px, 0) scale(1)`, opacity: 1 },
        { transform: `translate3d(${tx}px, ${ty}px, 0) scale(0)`, opacity: 0 },
      ],
      { duration: 600 + Math.random() * 350, easing: "cubic-bezier(.2,.7,.3,1)" }
    ).onfinish = () => p.remove();
  }
}

function pulseButton(btn) {
  btn.classList.add("pressed");
  setTimeout(() => btn.classList.remove("pressed"), 120);
  const r = document.createElement("span");
  r.className = "ripple";
  btn.appendChild(r);
  setTimeout(() => r.remove(), 580);
}

function bumpStat(id) {
  const el = $(id);
  el.classList.remove("bump");
  void el.offsetWidth;
  el.classList.add("bump");
}

/* ===================== Destino de ↑ (vale para esta carpeta mientras la app siga abierta) ===================== */
function renderDest() {
  destBtn.classList.toggle("set", !!S.dest);
  $("destName").textContent = S.dest ? baseName(S.dest) : "Destino ↑";
  destBtn.title = S.dest ? `↑ mueve las fotos a: ${S.dest}\n(clic para cambiar)` : "Elegir carpeta de destino para ↑";
}

async function chooseDest() {
  if (S.busy) return false;
  S.busy = true;
  try {
    const p = await invoke("pick_destination");
    if (!p) return false;
    if (p.replace(/[\\/]+$/, "").toLowerCase() === S.root.replace(/[\\/]+$/, "").toLowerCase()) {
      toast("Elige una carpeta distinta a la que estás revisando", "err");
      return false;
    }
    S.dest = p;
    renderDest();
    toast(`↑ moverá las fotos a ${baseName(p)}`);
    return true;
  } catch (e) {
    toast(String(e), "err");
    return false;
  } finally {
    S.busy = false;
  }
}

async function moveUp(from) {
  if (S.busy || S.i >= S.items.length) return;
  if (!S.dest) {
    const card = topCard();
    if (card && from) { card.style.transform = ""; resetIndicators(card); }
    if (!(await chooseDest())) return;
    from = undefined; // tras el diálogo, la carta sale con la animación completa
  }
  decide("move", from);
}

function decide(action, from = { dx: 0, dy: 0, rot: 0, vx: 0, vy: 0 }) {
  if (action === "move" && !S.dest) return moveUp(from.dx === 0 && from.dy === 0 ? undefined : from);
  if (S.busy || S.i >= S.items.length) return;
  const card = topCard();
  if (!card) return;

  const idx = S.i;
  const item = S.items[idx];
  const entry = { idx, action, size: item.size };
  S.history.push(entry);
  S.i++;

  if (from.dx === 0 && from.dy === 0) pulseButton({ keep: keepBtn, del: delBtn, move: moveBtn }[action]);
  flyOut(card, action, from);
  resetIndicators();

  // si la operación falla, cuenta como conservada para no mentir en los números
  const asKept = (msg) => {
    S.kept++;
    entry.action = "keep";
    updateStats();
    toast(msg, "err");
  };

  if (action === "del") {
    S.deleted++;
    S.freed += item.size;
    bumpStat("delCount");
    invoke("trash_file", { path: item.path }).catch((err) => {
      S.deleted--;
      S.freed -= item.size;
      asKept(`No se pudo eliminar ${item.name}: ${err}`);
    });
  } else if (action === "move") {
    S.moved++;
    bumpStat("moveCount");
    entry.dest = S.dest;
    invoke("move_file", { path: item.path, destDir: S.dest })
      .then((newPath) => (entry.newPath = newPath))
      .catch((err) => {
        S.moved--;
        asKept(`No se pudo mover ${item.name}: ${err}`);
      });
  } else {
    S.kept++;
    bumpStat("keptCount");
  }

  syncStack();
  updateStats();
  if (S.i >= S.items.length) setTimeout(showDone, action === "move" ? 600 : 480);
}

/* ===================== Deshacer ===================== */
async function undo() {
  if (S.busy || !S.history.length) return;
  const h = S.history[S.history.length - 1];
  if (h.action === "move" && !h.newPath) return; // el movimiento aún no termina
  S.history.pop();
  const item = S.items[h.idx];
  S.busy = true;

  try {
    if (h.action === "del") {
      await invoke("restore_file", { path: item.path });
      S.deleted--;
      S.freed -= h.size;
    } else if (h.action === "move") {
      await invoke("unmove_file", { from: h.newPath, to: item.path });
      S.moved--;
    } else {
      S.kept--;
    }
  } catch (e) {
    S.history.push(h);
    S.busy = false;
    toast(`No se pudo deshacer: ${e}`, "err");
    return;
  }

  if (onScreen("done")) showScreen("review");

  S.i = h.idx;
  syncStack(h.idx);
  updateStats();

  const card = topCard();
  card.classList.add("dragging");
  let startT;
  if (h.action === "move") {
    // vuelve bajando desde la etiqueta de destino
    const cr = stack.getBoundingClientRect(), dr = destBtn.getBoundingClientRect();
    const tx = dr.left + dr.width / 2 - (cr.left + cr.width / 2);
    const ty = dr.top + dr.height / 2 - (cr.top + cr.height / 2);
    startT = `translate3d(${tx}px, ${ty}px, 0) scale(0.1)`;
  } else {
    const dir = h.action === "keep" ? 1 : -1;
    startT = `translate3d(${dir * (window.innerWidth * 0.5 + card.offsetWidth)}px, -50px, 0) rotate(${dir * 26}deg)`;
  }
  const anim = card.animate(
    [
      { transform: startT, opacity: 0 },
      { opacity: 1, offset: 0.3 },
      { transform: "translate3d(0,0,0) rotate(0deg) scale(1)", opacity: 1 },
    ],
    { duration: 620, easing: "cubic-bezier(.3,1.25,.5,1)" }
  );
  anim.onfinish = () => {
    card.classList.remove("dragging");
    S.busy = false;
  };
  pulseButton($("undoBtn"));
  const msg = {
    del: `↺ ${item.name} restaurada desde la Papelera`,
    move: `↺ ${item.name} devuelta a su carpeta`,
    keep: `↺ Volviste a ${item.name}`,
  }[h.action];
  toast(msg);
}

/* ===================== Estadísticas y fin ===================== */
function updateStats() {
  $("keptCount").textContent = S.kept;
  $("moveCount").textContent = S.moved;
  $("delCount").textContent = S.deleted;
  $("freed").textContent = fmtBytes(S.freed);
  $("undoBtn").disabled = !S.history.length;
  $("revealBtn").disabled = S.i >= S.items.length;
}

function showDone() {
  if (S.i < S.items.length) return;
  $("doneKept").textContent = S.kept;
  $("doneMoved").textContent = S.moved;
  $("doneDel").textContent = S.deleted;
  $("doneFreed").textContent = fmtBytes(S.freed);
  $("doneSub").textContent = `Revisaste ${S.items.length} ${S.items.length === 1 ? "imagen" : "imágenes"} en ${baseName(S.root)}.`;
  setAmbient("");
  showScreen("done");
}

function goHome() {
  setAmbient("");
  renderRecents();
  showScreen("home");
}

/* ===================== Eventos ===================== */
$("pickBtn").onclick = pickFolder;
$("backBtn").onclick = goHome;
$("doneAgain").onclick = goHome;
$("doneUndo").onclick = undo;
$("undoBtn").onclick = undo;
delBtn.onclick = () => decide("del");
keepBtn.onclick = () => decide("keep");
moveBtn.onclick = () => moveUp();
destBtn.onclick = () => chooseDest();
$("revealBtn").onclick = () => {
  const it = S.items[S.i];
  if (it) invoke("reveal_file", { path: it.path });
};

document.addEventListener("keydown", (e) => {
  if (!onScreen("review") && !onScreen("done")) return;
  // mantener la tecla apretada NO borra en ráfaga
  if (e.repeat) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); return; }
  if (!onScreen("review")) return;
  if (e.key === "ArrowLeft") { e.preventDefault(); decide("del"); }
  else if (e.key === "ArrowRight") { e.preventDefault(); decide("keep"); }
  else if (e.key === "ArrowUp") { e.preventDefault(); moveUp(); }
  else if (e.key === "Backspace") { e.preventDefault(); undo(); }
});

// Arrastrar una carpeta a la ventana
if (T && T.event) {
  const dz = $("dropzone");
  T.event.listen("tauri://drag-enter", () => dz.classList.add("over"));
  T.event.listen("tauri://drag-leave", () => dz.classList.remove("over"));
  T.event.listen("tauri://drag-drop", (e) => {
    dz.classList.remove("over");
    const p = e.payload && e.payload.paths && e.payload.paths[0];
    if (p && onScreen("home")) openFolder(p);
  });
}

// Bloquea el menú contextual y el zoom del WebView para que se sienta app nativa
document.addEventListener("contextmenu", (e) => e.preventDefault());
document.addEventListener("wheel", (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });

showScreen("home");
renderRecents();
invoke("initial_folder").then((p) => p && openFolder(p)).catch(() => {});
