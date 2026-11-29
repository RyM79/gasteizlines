import { lines } from "./catalog.mjs";
import { arrivalUrl, normalizeArrivals } from "./arrivals.mjs";

/* ========= State ========= */
let currentStopsForInstance = null;
let addFilter = "all";
const panels = {};
let autoRefreshTimer = null;
let globalLastRefresh = 0;
let globalTickTimer = null;

const colorCache = loadJSON("line_colors", {});
const inflightColor = new Set();
const pendingRequests = new Map();

/* ==== Cloudflare Pages Functions proxy: /api/* ==== */
const API_BASE = "/api";
const API_TARGET_ORIGIN = "https://www.vitoria-gasteiz.org";

function toProxiedUrl(input){
  const u = new URL(input, window.location.origin);
  if (u.origin === window.location.origin && u.pathname.startsWith(API_BASE + "/")){
    return u.pathname + u.search;
  }
  if (u.origin !== API_TARGET_ORIGIN){
    throw new Error("URL no permitida para proxy: " + u.origin);
  }
  return API_BASE + u.pathname + u.search;
}

async function getText(url){
  const toFetch = toProxiedUrl(url);
  const res = await fetch(toFetch, { cache: "no-store", signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error("HTTP " + res.status + " en " + toFetch);
  return await res.text();
}

function tryParseJSON(text){
  try{ return JSON.parse(text); }catch(_){}
  const m = text.match(/\{[\s\S]*"(recorrido|llegadas|posiciones|color|alertas)"[\s\S]*\}/);
  if (m){ try{ return JSON.parse(m[0]); }catch(_){ } }
  const stripped = text.replace(/<[^>]*>/g,'').trim();
  try{ return JSON.parse(stripped); }catch(_){}
  throw new Error("Respuesta no es JSON");
}

async function getJSON(url){
  if (!pendingRequests.has(url)){
    const pending = getText(url).then(tryParseJSON).finally(()=> pendingRequests.delete(url));
    pendingRequests.set(url, pending);
  }
  return pendingRequests.get(url);
}

/* ========= Storage ========= */
function loadJSON(key, fallback){
  try{
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  }catch{ return fallback; }
}
function saveJSON(key, value){
  localStorage.setItem(key, JSON.stringify(value));
}

function uid(){
  return (crypto?.randomUUID ? crypto.randomUUID() : ("id-"+Date.now()+"-"+Math.random().toString(16).slice(2))).slice(0,18);
}

const getPinned = () => loadJSON("pinned_instances", []);
const setPinned = (arr) => saveJSON("pinned_instances", arr);
const isPinned = (instanceId) => getPinned().includes(instanceId);

function setPinnedInstance(instanceId, pinned){
  let p = getPinned();
  const has = p.includes(instanceId);
  if (pinned && !has) p = [...p, instanceId];
  if (!pinned && has) p = p.filter(x=>x!==instanceId);
  setPinned(p);
  updatePinUI(instanceId);
  renderPanelsOrder();
  persistAllPanels();
}
function togglePin(instanceId){ setPinnedInstance(instanceId, !isPinned(instanceId)); }

const favKey = (instanceId)=>"favorite_"+instanceId;
const setFavorite = (instanceId, stop) => saveJSON(favKey(instanceId), stop);
const getFavorite = (instanceId) => loadJSON(favKey(instanceId), null);
const removeFavorite = (instanceId) => localStorage.removeItem(favKey(instanceId));

const recKey = (lineCode) => "recent_" + lineCode;
function getRecents(lineCode){ return loadJSON(recKey(lineCode), []); }
function pushRecent(lineCode, stop){
  if (!stop?.id || !stop?.name) return;
  let r = getRecents(lineCode).filter(x => x.id !== stop.id);
  r.unshift(stop);
  r = r.slice(0, 6);
  saveJSON(recKey(lineCode), r);
}

/* ========= UI ========= */
const $ = (s, r=document)=>r.querySelector(s);
const $$ = (s, r=document)=>Array.from(r.querySelectorAll(s));

function updateEmpty(){
  $("#empty-message").style.display = Object.keys(panels).length ? "none" : "block";
}

function parseHexColor(v){
  if(!v) return null;
  let s=String(v).trim().replace(/^#/,'');
  if(/^[0-9a-fA-F]{3}$/.test(s)) return '#'+s;
  if(/^[0-9a-fA-F]{6}$/.test(s)) return '#'+s;
  return null;
}

function fmtHHMM(secondsFromMidnight) {
  if (typeof secondsFromMidnight !== 'number') return '—';
  const h = Math.floor(secondsFromMidnight / 3600);
  const m = Math.floor((secondsFromMidnight % 3600) / 60);
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;
}

function fmtETA(seconds, status) {
  if (status === 'STOPPED_AT' || (Number.isFinite(seconds) && seconds <= 0)) return 'En la parada';
  if (!Number.isFinite(seconds)) return '—';
  if (seconds < 60) return `${seconds} s`;
  return `${Math.ceil(seconds / 60)} min`;
}

function fmtEtaOrClock(seconds, status, hourText){
  if (status === "STOPPED_AT") return "En la parada";
  if ((!Number.isFinite(seconds) || seconds >= 60*60) && hourText && hourText !== '—'){
    return hourText;
  }
  return fmtETA(seconds, status);
}

function delayInfo(item) {
  const rt = item?.realtimeArrival;
  const sch = item?.scheduledArrival;
  if (typeof rt !== 'number' || typeof sch !== 'number') return { label: null, cls: 'delay-neutral' };
  const diff = rt - sch;
  const abs = Math.abs(diff);
  if (abs <= 60) return { label: null, cls: 'delay-neutral' };
  const mins = Math.round(abs / 60);
  return diff > 60 ? { label: `+${mins}m`, cls: 'delay-late' } : { label: `–${mins}m`, cls: 'delay-early' };
}

function relTime(ts){
  if (!ts) return "—";
  const s = Math.max(0, Math.floor((Date.now() - ts)/1000));
  if (s < 5) return "ahora";
  if (s < 60) return `hace ${s}s`;
  const m = Math.floor(s/60);
  if (m < 60) return `hace ${m}m`;
  const h = Math.floor(m/60);
  return `hace ${h}h`;
}

function updateGlobalUpdated(){
  $("#globalUpdated").textContent = `Actualizado: ${relTime(globalLastRefresh)}`;
}

function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

/* ========= Modal helpers ========= */
function lockBodyScroll(){ document.body.classList.add('modal-open'); }
function unlockBodyScroll(){ document.body.classList.remove('modal-open'); }

function attachViewportShim(modal){
  const vv = window.visualViewport; if(!vv) return;
  const sheet = modal.querySelector('.sheet');
  const onResize = ()=>{
    const overlap = Math.max(0, (window.innerHeight - vv.height - vv.offsetTop));
    sheet.style.paddingBottom = (14 + overlap) + 'px';
  };
  vv.addEventListener('resize', onResize);
  vv.addEventListener('scroll', onResize);
  onResize();
  modal._vvDetach = ()=>{ vv.removeEventListener('resize', onResize); vv.removeEventListener('scroll', onResize); sheet.style.paddingBottom=''; };
}
function detachViewportShim(modal){ if(modal && modal._vvDetach){ modal._vvDetach(); modal._vvDetach=null; } }

/* ========= Colors ========= */
async function ensureLineColor(line){
  if (line.type !== "bus") return;
  if (colorCache[line.code]) return;
  if (inflightColor.has(line.code)) return;
  inflightColor.add(line.code);
  try{
    const data = await getJSON(line.stopsUrl);
    const col = parseHexColor(data?.color);
    if (col){
      colorCache[line.code] = col;
      saveJSON("line_colors", colorCache);
      $$(".add-item").forEach(it=>{
        if (it.dataset.code === line.code){
          it.style.setProperty("--chip-accent", col);
        }
      });
      Object.keys(panels).forEach(id=>{
        const p = panels[id];
        if (p?.line?.code === line.code){
          $("#panel-"+id)?.style.setProperty("--line-accent", col);
        }
      });
    }
  }catch(_){} finally{ inflightColor.delete(line.code); }
}

/* ========= Order ========= */
function renderPanelsOrder(){
  const container = $("#panels-container");
  const allIds = Object.keys(panels);
  const pinned = getPinned();

  const ordered = [
    ...pinned.filter(id => allIds.includes(id)),
    ...allIds.filter(id => !pinned.includes(id)).sort((a,b)=>{
      const la = panels[a]?.line?.code || a;
      const lb = panels[b]?.line?.code || b;
      return la.localeCompare(lb);
    })
  ];

  ordered.forEach(id=>{
    const el = $("#panel-"+id);
    if (el) container.appendChild(el);
  });
}

/* ========= Favorites ========= */
function toggleFavorite(instanceId){
  const p = panels[instanceId]; if(!p?.currentStopId) return;
  const fav = getFavorite(instanceId);
  if (fav && String(fav.id)===p.currentStopId) removeFavorite(instanceId);
  else setFavorite(instanceId, {id:p.currentStopId, name:p.currentStopName});
  updateFavIcon(instanceId);
  persistAllPanels();
}
function updateFavIcon(instanceId){
  const p = panels[instanceId]; if(!p) return;
  const fav = getFavorite(instanceId);
  const selected = fav && String(fav.id) === p.currentStopId;
  $("#fav-btn-"+instanceId)?.classList.toggle('selected', selected);
  const ic = $("#fav-icon-"+instanceId);
  if (ic) ic.textContent = selected ? "★" : "☆";
}

/* ========= Delete ========= */
function deletePanel(instanceId){
  const p = panels[instanceId];
  p?.tramCountdownIntervals?.forEach(id=>clearInterval(id));
  removeFavorite(instanceId);
  if (p?.countdownInterval) clearInterval(p.countdownInterval);
  delete panels[instanceId];
  $("#panel-"+instanceId)?.remove();

  const pins = getPinned();
  if (pins.includes(instanceId)) setPinned(pins.filter(x=>x!==instanceId));

  renderPanelsOrder();
  updateEmpty();
  persistAllPanels();
}

/* ========= Create panel ========= */
function updatePinUI(instanceId){
  const pinned = isPinned(instanceId);
  const btn = $("#pin-btn-"+instanceId);
  if (btn){
    btn.classList.toggle("pinned", pinned);
    btn.setAttribute("aria-pressed", String(pinned));
    btn.title = pinned ? "Desfijar" : "Fijar";
  }
}

function setStatus(instanceId, text){
  const el = $("#status-"+instanceId);
  if (el) el.textContent = "Estado: " + text;
}
function setUpdated(instanceId, ts){
  const el = $("#updated-"+instanceId);
  if (el) el.textContent = "Actualizado: " + relTime(ts);
}

function renderStoppedText(instanceId, targetEl){
  const p = panels[instanceId];
  const icon = p?.line?.type === "tram" ? "tram" : "directions_bus";
  const el = targetEl || $("#count-"+instanceId);
  if (!el) return;
  el.innerHTML = `<span style="display:inline-flex;align-items:center;gap:10px">
    <i class="material-icons" aria-hidden="true" style="font-size:.85em;opacity:.9">${icon}</i>
    <span>En la parada</span>
  </span>`;
}

function tramAlertLineNumber(code){
  if (code === "TG1") return "1";
  if (code === "TG2") return "2";
  return code.replace(/\D+/g,'') || code;
}

function filterAlertsForPanel(panel, alerts){
  const arr = Array.isArray(alerts) ? alerts : [];
  if (!arr.length) return [];

  const stopId = String(panel.currentStopId || "");
  const isTram = panel.line.type === "tram";
  const lineMatch = isTram ? tramAlertLineNumber(panel.line.code) : panel.line.code;
  const lineType = isTram ? "3" : null;

  return arr.filter(a=>{
    const aStop = String(a.stopId ?? "*");
    if (!(aStop === "*" || aStop === stopId)) return false;

    const aLine = String(a.line ?? "*");
    if (!(aLine === "*" || aLine === lineMatch)) return false;

    if (lineType && a.lineType != null && String(a.lineType) !== String(lineType)) return false;

    return true;
  });
}

function fmtAlertWindow(a){
  const start = Number(a?.alertPeriodStart);
  const end = Number(a?.alertPeriodEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "";

  const s = new Date(start * 1000);
  const e = new Date(end * 1000);

  const hhmm = d => `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;

  const today = new Date();
  const day0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const dayS = new Date(s.getFullYear(), s.getMonth(), s.getDate());
  const dayE = new Date(e.getFullYear(), e.getMonth(), e.getDate());

  const dayLabel = (d)=>{
    const diffDays = Math.round((d - day0) / (24*3600*1000));
    if (diffDays === 0) return "Hoy";
    if (diffDays === 1) return "Mañana";
    return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}`;
  };

  if (dayS.getTime() !== dayE.getTime()){
    return `${dayLabel(dayS)} ${hhmm(s)} → ${dayLabel(dayE)} ${hhmm(e)}`;
  }
  return `${dayLabel(dayS)} ${hhmm(s)}–${hhmm(e)}`;
}

function setAlerts(instanceId, alertsRaw){
  const box = $("#alerts-"+instanceId);
  if (!box) return;

  const panel = panels[instanceId];
  const stopId = String(panel?.currentStopId || "");

  const dismissKey = `alerts_dismiss_${instanceId}_${stopId}`;
  if (sessionStorage.getItem(dismissKey) === "1") {
    box.classList.remove("show");
    box.innerHTML = `<i class="material-icons" aria-hidden="true">warning_amber</i>`;
    return;
  }

  const relevant = filterAlertsForPanel(panel, alertsRaw);

  if (!relevant.length){
    box.classList.remove("show");
    box.innerHTML = `<i class="material-icons" aria-hidden="true">warning_amber</i>`;
    return;
  }

  relevant.sort((a,b)=>{
    const as = String(a.stopId) !== "*" ? 0 : 1;
    const bs = String(b.stopId) !== "*" ? 0 : 1;
    if (as !== bs) return as - bs;

    const sa = Number(a.alertPeriodStart);
    const sb = Number(b.alertPeriodStart);
    if (Number.isFinite(sa) && Number.isFinite(sb)) return sa - sb;

    return (Number(b.realtime) - Number(a.realtime));
  });

  const top = relevant.slice(0, 2);

  const items = top.map(a=>{
    const head = a.alertHeader || "Aviso";
    const desc = a.alertDescription || "";
    const win = fmtAlertWindow(a);

    return `
      <div style="margin-top:8px">
        ${win ? `
          <div class="alert-meta">
            <i class="material-icons" aria-hidden="true">schedule</i>
            <span>${escapeHtml(win)}</span>
          </div>
          <br>
        ` : ``}

        <strong>${escapeHtml(head)}</strong><br>
        ${desc ? `<span>${escapeHtml(desc)}</span><br>` : ``}
      </div>
    `;
  }).join("");

  box.innerHTML = `
    <button class="alerts-close" type="button" title="Ocultar avisos" aria-label="Ocultar avisos">
      <i class="material-icons" aria-hidden="true">close</i>
    </button>

    <i class="material-icons" aria-hidden="true">warning_amber</i>
    <div class="alert-text">
      <strong>Avisos</strong>
      ${items}
    </div>
  `;
  box.classList.add("show");

  const btn = box.querySelector(".alerts-close");
  btn?.addEventListener("click", (e)=>{
    e.preventDefault();
    sessionStorage.setItem(dismissKey, "1");
    box.classList.remove("show");
    box.innerHTML = `<i class="material-icons" aria-hidden="true">warning_amber</i>`;
  }, { once:true });
}

function renderNextChipsHtml(items){
  return items.map(it=>{
    return `
      <div class="next-chip">
        <span class="big">${escapeHtml(it.bigText)}</span>
        <span class="sub">Hora: ${escapeHtml(it.hourText)}</span>
        ${it.delayLabel ? `<span class="delay ${it.delayCls}">${escapeHtml(it.delayLabel)}</span>` : ``}
      </div>
    `;
  }).join("");
}

function renderDestinationBlock(instanceId, destName, nx, restArr){
  const isTram = panels[instanceId].line.type === "tram";

  const hour = typeof nx.realtimeArrival === 'number' ? fmtHHMM(nx.realtimeArrival)
              : (typeof nx.scheduledArrival === 'number' ? `≈${fmtHHMM(nx.scheduledArrival)}` : '—');

  const secVal = (nx && nx.seconds != null) ? Number(nx.seconds) : NaN;

  const etaBig = fmtEtaOrClock(Number.isFinite(secVal) ? secVal : nx.seconds, nx.status, hour);
  const dly = delayInfo(nx);
  const etaSmall = Number.isFinite(secVal)
    ? (secVal < 60 ? `en ${secVal}s` : `en ${Math.ceil(secVal/60)} min`)
    : '';

  const chips = restArr.slice(0,2).map(a=>{
    const h = typeof a.realtimeArrival === 'number' ? fmtHHMM(a.realtimeArrival)
            : (typeof a.scheduledArrival === 'number' ? `≈${fmtHHMM(a.scheduledArrival)}` : '—');
    const aSec = (a && a.seconds != null) ? Number(a.seconds) : NaN;
    const eta = Number.isFinite(aSec) ? (aSec < 60 ? `en ${aSec} s` : `en ${Math.ceil(aSec/60)} min`) : '';
    const dl = delayInfo(a);
    return { hourText: h, bigText: eta || "—", delayLabel: dl.label, delayCls: dl.cls };
  });

  return `
    <div class="dest-block">
      <div class="dest-head">
        <span class="dest-pill ${isTram ? 'dir-pill' : ''}">
          <i class="material-icons" aria-hidden="true">${isTram?'tram':'directions_bus'}</i>
          <span class="dest-label">${isTram ? 'Dirección' : 'Destino'}</span>
          <span class="dest-value">${escapeHtml(destName)}</span>
        </span>
      </div>

      <div>
        <button class="count-btn" type="button" data-action="timeline" data-dest="${escapeHtml(destName)}" aria-label="Ver llegada en siguientes paradas">
          <div class="next-time">${
          (Number.isFinite(secVal) && secVal > 0 && secVal < 60 && nx.status !== "STOPPED_AT")
            ? `<span class="tram-sec" data-seconds="${secVal}">${secVal}</span> s`
            : `${escapeHtml(etaBig)}`
        }</div>
        </button>
<div class="hint">
          <span>Hora: <strong>${escapeHtml(hour)}</strong></span>
          ${etaBig === hour && etaSmall ? `<span class="pill" style="padding:3px 10px">${escapeHtml(etaSmall)}</span>` : ''}
          ${dly.label ? `<span class="delay ${dly.cls}">${escapeHtml(dly.label)}</span>` : ''}
        </div>
      </div>

      <div class="next-compact ${chips.length?'show':''}" style="max-width:520px;margin:0 auto;justify-content:center">
        ${chips.length ? renderNextChipsHtml(chips) : ``}
      </div>
    </div>
  `;
}

function createPanel(line, {focus=false, pinOnAdd=false, saved=null} = {}){
  const instanceId = saved?.id || uid();
  if (saved?.favorite?.id) setFavorite(instanceId, saved.favorite);

  const card = document.createElement('section');
  card.className='card';
  card.id='panel-'+instanceId;
  card.dataset.instanceId = instanceId;
  card.dataset.lineCode = line.code;

  const initialAccent =
    line.type==="tram"
      ? "var(--accent-tram)"
      : (colorCache[line.code] ? colorCache[line.code] : "var(--accent-bus)");

  card.style.setProperty('--line-accent', initialAccent);

  const ico = line.type==='bus'?'directions_bus':'tram';

  card.innerHTML = `
    <div class="card-top">
      <div>
        <div class="line-row">
          <span class="line-pill">
            <i class="material-icons" aria-hidden="true">${ico}</i>${escapeHtml(line.code)}
          </span>
          <span class="line-name" title="${escapeHtml(line.name)}">${escapeHtml(line.name)}</span>
        </div>
        <div class="meta-small">
          <span id="updated-${instanceId}">Actualizado: —</span>
          <span class="dot"></span>
          <span id="status-${instanceId}">Estado: —</span>
        </div>
      </div>

      <div class="card-actions">
        <button class="pin-btn" id="pin-btn-${instanceId}" type="button" aria-pressed="false" title="Fijar">
          <i class="material-icons">push_pin</i>
        </button>
        <button class="del-btn" id="del-btn-${instanceId}" type="button" title="Eliminar">
          <i class="material-icons">close</i>
        </button>
      </div>
    </div>

    <div class="stop-row">
      <button class="stop-picker" id="stop-picker-${instanceId}" type="button"
              aria-haspopup="dialog" aria-controls="stopsModal" aria-expanded="false" title="Cambiar parada">
        <i class="material-icons" aria-hidden="true">place</i>
        <span class="stop-name" id="stop-name-${instanceId}">Cargando paradas…</span>
        <i class="material-icons caret" aria-hidden="true">expand_more</i>
      </button>
      <button class="fav" id="fav-btn-${instanceId}" type="button" title="Favorita">
        <span id="fav-icon-${instanceId}">☆</span>
      </button>
    </div><div class="stack">
      <div id="info-${instanceId}">
        <button class="count-btn" type="button" data-action="timeline" aria-label="Ver llegada en siguientes paradas">
          <div class="next-time" id="count-${instanceId}">—</div>
        </button>
<div class="hint">Cargando…</div>
      </div>

      <div class="next-compact" id="next-${instanceId}"></div>
    </div>

    <div class="alerts" id="alerts-${instanceId}">
      <i class="material-icons" aria-hidden="true">warning_amber</i>
    </div>

  `;

  $("#panels-container").appendChild(card);

  panels[instanceId] = {
    id: instanceId,
    line,
    currentStopId: saved?.stop?.id ?? null,
    currentStopName: saved?.stop?.name ?? null,
    countdownInterval:null,
    lastUpdated: 0,
    stops: null,
    lastArrivals: null,
    lastArrivalsAtStop: null
  };

  $("#stop-picker-"+instanceId).addEventListener('click', ()=> showStopsList(instanceId));
  $("#fav-btn-"+instanceId).addEventListener('click', ()=> toggleFavorite(instanceId));
  $("#pin-btn-"+instanceId).addEventListener('click', ()=> togglePin(instanceId));
  $("#del-btn-"+instanceId).addEventListener('click', ()=> deletePanel(instanceId));

  // Click en contador -> abrir timeline
  card.addEventListener('click', (e)=>{
    const btn = e.target.closest('.count-btn');
    if (!btn) return;
    const dest = btn.dataset.dest || null;
    openTimeline(instanceId, { destination: dest });
  });

  updateFavIcon(instanceId);
  ensureLineColor(line);

  if (pinOnAdd && !isPinned(instanceId)) setPinned([...getPinned(), instanceId]);
  updatePinUI(instanceId);
  if (saved?.stop?.name) $("#stop-name-"+instanceId).textContent = saved.stop.name;

  loadStopsForPanel(instanceId).then(()=>{
    renderPanelsOrder();
    updateEmpty();
    persistAllPanels();
    if (focus) $("#panel-"+instanceId)?.scrollIntoView({behavior:"smooth", block:"start"});
  });

  renderPanelsOrder();
  updateEmpty();
  if (!saved) persistAllPanels();
  return instanceId;
}

async function loadStopsForPanel(instanceId){
  const panel = panels[instanceId]; if(!panel || panel.loadingStops) return;
  const line = panel.line;
  panel.loadingStops = true;

  try{
    setStatus(instanceId, "Cargando paradas…");
    const data = await getJSON(line.stopsUrl);
    if (panels[instanceId] !== panel) return;
    if (!Array.isArray(data?.recorrido) || !data.recorrido.length) throw new Error('Respuesta sin recorrido');

    // Cache de paradas para timeline
    panel.stops = data.recorrido;

    if (line.type==='bus' && data.color){
      const col = parseHexColor(data.color);
      if (col){
        $("#panel-"+instanceId).style.setProperty('--line-accent', col);
        if (!colorCache[line.code]){
          colorCache[line.code] = col;
          saveJSON("line_colors", colorCache);
        }
        updatePinUI(instanceId);
      }
    }

    const favorite = getFavorite(instanceId);
    const findStop = id => panel.stops.find(stop => String(stop.idParada) === String(id));
    const selected = findStop(panel.currentStopId) || findStop(favorite?.id) || panel.stops[0];
    panel.currentStopId = String(selected.idParada);
    panel.currentStopName = selected.nombre;
    persistAllPanels();

    $("#stop-name-"+instanceId).textContent = panel.currentStopName || "Parada no disponible";
    updateFavIcon(instanceId);

    await refreshPanel(instanceId);
  }catch(err){
    if (panels[instanceId] !== panel) return;
    if (!panel.currentStopId) $("#stop-name-"+instanceId).textContent = "Error al cargar paradas";
    $("#info-"+instanceId).innerHTML = `<div class="next-time">—</div><div class="hint">⚠️ No se pudieron cargar las paradas.</div>`;
    $("#next-"+instanceId).classList.remove("show");
    $("#next-"+instanceId).innerHTML = "";
    setAlerts(instanceId, []);
    setStatus(instanceId, "Error");
    console.warn('Paradas -', line.code, err);
  }finally{
    panel.loadingStops = false;
  }
}


function getRouteCode(line){
  const isTram = line.type === "tram";
  return isTram
    ? line.code
    : ((line.code.startsWith('L') && !['L2A','L2B'].includes(line.code)) ? line.code.substring(1) : line.code);
}

async function refreshPanel(instanceId){
  const p = panels[instanceId]; if(!p || !p.currentStopId) return;
  const { line, currentStopId: stopId } = p;
  const request = Symbol();
  p.arrivalsRequest = request;
  const isCurrent = ()=> panels[instanceId] === p && p.arrivalsRequest === request && p.currentStopId === stopId;

  if (p.countdownInterval){ clearInterval(p.countdownInterval); p.countdownInterval=null; }

  if (p.tramCountdownIntervals && p.tramCountdownIntervals.length){
    p.tramCountdownIntervals.forEach(id=>clearInterval(id));
    p.tramCountdownIntervals = [];
  }

  setStatus(instanceId, "Actualizando…");
  try{
    const isTram = line.type === "tram";
    const routeCode = getRouteCode(line);

    const url = arrivalUrl(stopId, routeCode);
    const data = await getJSON(url);
    if (!isCurrent()) return;
    const arr = normalizeArrivals(data, routeCode, line.code);
    setAlerts(instanceId, Array.isArray(data.alertas) ? data.alertas.filter(Boolean) : []);

    // Cache para timeline
    p.lastArrivals = arr;
    const receivedAt = Date.now();
    p.lastArrivalsAtStop = { stopId, at: receivedAt };

    if (!arr.length){
      $("#info-"+instanceId).innerHTML = `<div class="next-time">—</div><div class="hint">${isTram ? "🚊" : "🚍"} No hay más llegadas hoy.</div>`;
      $("#next-"+instanceId).classList.remove("show");
      $("#next-"+instanceId).innerHTML = "";
      setStatus(instanceId, "Sin llegadas");
      recordSuccess(p, receivedAt);
      return;
    }

    if (isTram){
      const groups = Object.create(null);
      arr.forEach(a=>{
        const k = (a.destination || "Destino").toString();
        (groups[k] ??= []).push(a);
      });


      const dests = Object.keys(groups).sort((a,b)=>(groups[a][0].seconds ?? Infinity) - (groups[b][0].seconds ?? Infinity));
      const firstTwo = dests.slice(0,2);

      const blocksHtml = firstTwo.map(dest=>{
        const g = groups[dest];
        const nx = g[0];
        const rest = g.slice(1);
        return renderDestinationBlock(instanceId, dest, nx, rest);
      }).join("");

      $("#info-"+instanceId).innerHTML = blocksHtml;
      $("#next-"+instanceId).classList.remove("show");
      $("#next-"+instanceId).innerHTML = "";

      // Countdown por bloque (tranvía): puede haber dos destinos en la misma parada
      p.tramCountdownIntervals = [];
      const panelEl = $("#panel-"+instanceId);
      const spans = panelEl ? panelEl.querySelectorAll(".tram-sec[data-seconds]") : [];
      spans.forEach(span=>{
        const intervalId = setInterval(()=>{
          // Si el panel se ha eliminado o se ha vuelto a renderizar, paramos
          if (!document.body.contains(span)){
            clearInterval(intervalId);
            return;
          }

          let n = parseInt(span.dataset.seconds, 10);
          if (!Number.isFinite(n)){
            clearInterval(intervalId);
            return;
          }

          n = n - 1;
          if (n <= 0){
            clearInterval(intervalId);
            const nextTimeEl = span.closest(".next-time");
            if (nextTimeEl) renderStoppedText(instanceId, nextTimeEl);
            return;
          }

          span.dataset.seconds = String(n);
          span.textContent = String(n);
        }, 1000);

        p.tramCountdownIntervals.push(intervalId);
      });

      setStatus(instanceId, "OK");
      recordSuccess(p, receivedAt);
      return;
    }

    const nx = arr[0];
    const hour = typeof nx.realtimeArrival === 'number' ? fmtHHMM(nx.realtimeArrival)
                : (typeof nx.scheduledArrival === 'number' ? `≈${fmtHHMM(nx.scheduledArrival)}` : '—');

    const etaBig = fmtEtaOrClock(nx.seconds, nx.status, hour);
    const dly = delayInfo(nx);
    const etaSmall = (typeof nx.seconds === 'number')
      ? (nx.seconds < 60 ? `en ${nx.seconds}s` : `en ${Math.ceil(nx.seconds/60)} min`)
      : '';

    $("#info-"+instanceId).innerHTML = `
      <button class="count-btn" type="button" data-action="timeline" aria-label="Ver llegada en siguientes paradas">
        <div class="next-time" id="count-${instanceId}">${escapeHtml(etaBig)}</div>
      </button>
<div class="hint">
        <span>Hora: <strong>${escapeHtml(hour)}</strong></span>
        ${etaBig === hour && etaSmall ? `<span class="pill" style="padding:3px 10px">${escapeHtml(etaSmall)}</span>` : ''}
        ${dly.label ? `<span class="delay ${dly.cls}">${escapeHtml(dly.label)}</span>` : ''}
      </div>
    `;

    const cdEl = $("#count-"+instanceId);
    if (Number.isFinite(nx.seconds) && nx.seconds > 0 && nx.seconds < 60 && nx.status !== "STOPPED_AT"){
      cdEl.innerHTML = `<span id="sec-${instanceId}">${nx.seconds}</span> s`;
      p.countdownInterval = setInterval(()=>{
        const el = $("#sec-"+instanceId);
        if(!el){ clearInterval(p.countdownInterval); p.countdownInterval=null; return; }
        let n = parseInt(el.textContent,10);
        if(!Number.isFinite(n)){ clearInterval(p.countdownInterval); p.countdownInterval=null; return; }
        if (n <= 1){
          clearInterval(p.countdownInterval); p.countdownInterval=null;
          renderStoppedText(instanceId);
          return;
        }
        el.textContent = String(n-1);
      }, 1000);
    } else if (fmtETA(nx.seconds, nx.status) === 'En la parada'){
      renderStoppedText(instanceId);
    }

    const rest = arr.slice(1,3);
    const chips = rest.map(a=>{
      const h = typeof a.realtimeArrival === 'number' ? fmtHHMM(a.realtimeArrival)
              : (typeof a.scheduledArrival === 'number' ? `≈${fmtHHMM(a.scheduledArrival)}` : '—');
      const eta = fmtETA(a.seconds, a.status);
      const dl = delayInfo(a);
      return { hourText: h, bigText: eta || "—", delayLabel: dl.label, delayCls: dl.cls };
    });

    const nextBox = $("#next-"+instanceId);
    if (chips.length){
      nextBox.classList.add("show");
      nextBox.innerHTML = renderNextChipsHtml(chips);
    } else {
      nextBox.classList.remove("show");
      nextBox.innerHTML = "";
    }

    setStatus(instanceId, "OK");
    recordSuccess(p, receivedAt);
  }catch(e){
    if (!isCurrent()) return;
    if (p.lastArrivalsAtStop?.stopId === stopId){
      setStatus(instanceId, "Datos desactualizados · error al actualizar");
      return;
    }
    $("#info-"+instanceId).innerHTML = `<div class="next-time">—</div><div class="hint">⚠️ Error al actualizar</div>`;
    $("#next-"+instanceId).classList.remove("show");
    $("#next-"+instanceId).innerHTML = "";
    setAlerts(instanceId, []);
    setStatus(instanceId, "Error");
    console.warn('Arrivals error', e);
  }
}

/* ========= Stops modal ========= */
function renderStopItem({id, nombre, selected, latitud, longitud, isFav, isRecent}){
  const div = document.createElement("button");
  div.type = "button";
  div.className = "stop-item" + (selected ? " selected" : "");
  div.dataset.id = id;
  div.dataset.name = nombre;
  div.setAttribute("aria-pressed", String(Boolean(selected)));
  if (latitud) div.dataset.lat = latitud;
  if (longitud) div.dataset.lng = longitud;

  const tags = [];
  if (isFav) tags.push("★ favorita");
  if (isRecent) tags.push("reciente");

  div.innerHTML = `
    <div class="row-main">
      <div class="row-title">${escapeHtml(nombre)}</div>
      <div class="row-sub">${tags.length ? escapeHtml(tags.join(" · ")) : ""}</div>
    </div>
    <div class="row-right"><i class="material-icons" style="font-size:18px;color:var(--muted)">chevron_right</i></div>
  `;
  return div;
}

function closeStops(){
  const modal = $("#stopsModal");
  modal.classList.remove('open');
  detachViewportShim(modal);
  unlockBodyScroll();
  const instanceId = currentStopsForInstance;
  currentStopsForInstance = null;
  if (instanceId){
    const trigger = $("#stop-picker-"+instanceId);
    trigger?.setAttribute('aria-expanded','false');
    trigger?.focus({preventScroll:true});
  }
}

function selectStop(stopId, name){
  const instanceId = currentStopsForInstance; if(!instanceId || !panels[instanceId]) return;
  const p = panels[instanceId];

  if (String(p.currentStopId) !== String(stopId)){
    p.lastArrivals = null;
    p.lastArrivalsAtStop = null;
    p.lastUpdated = 0;
    setUpdated(instanceId, 0);
    setAlerts(instanceId, []);
    $("#info-"+instanceId).textContent = "Cargando llegadas…";
    $("#next-"+instanceId).classList.remove("show");
    $("#next-"+instanceId).innerHTML = "";
  }
  p.currentStopId = String(stopId);
  p.currentStopName = name;

  $("#stop-name-"+instanceId).textContent = name;

  pushRecent(p.line.code, {id: stopId, name});
  closeStops();
  refreshPanel(instanceId);
  updateFavIcon(instanceId);
  persistAllPanels();
}

async function showStopsList(instanceId){
  currentStopsForInstance = instanceId;
  const panel = panels[instanceId]; if(!panel) return;

  $("#stop-picker-"+instanceId)?.setAttribute('aria-expanded','true');

  $("#stopsModalTitle").textContent = `Paradas • ${panel.line.code} — ${panel.line.name}`;
  $("#stopsListContainer").innerHTML = `<div style="padding:12px;color:var(--muted)">Cargando…</div>`;
  $("#stopSearchInput").value = "";
  $("#stopsModal").classList.add('open');
  lockBodyScroll();
  attachViewportShim($("#stopsModal"));
  setTimeout(()=>{ $("#stopSearchInput")?.focus({preventScroll:true}); }, 50);

  try{
    const data = panel.stops ? { recorrido: panel.stops } : await getJSON(panel.line.stopsUrl);
    if (currentStopsForInstance !== instanceId || panels[instanceId] !== panel) return;
    if (!Array.isArray(data?.recorrido) || !data.recorrido.length) throw new Error('Respuesta sin recorrido');

    const fav = getFavorite(instanceId);
    const recents = getRecents(panel.line.code);

    const cont = $("#stopsListContainer");
    cont.innerHTML = "";

    if (fav && fav.id) {
      cont.insertAdjacentHTML("beforeend", `<div class="section-title">⭐ Favorita</div>`);
      cont.appendChild(renderStopItem({ id: fav.id, nombre: fav.name, selected: String(fav.id) === panel.currentStopId, isFav: true }));
      cont.insertAdjacentHTML("beforeend", `<div class="divider"></div>`);
    }

    if (recents.length) {
      cont.insertAdjacentHTML("beforeend", `<div class="section-title">🕘 Recientes</div>`);
      recents.forEach(r=>{
        cont.appendChild(renderStopItem({ id: r.id, nombre: r.name, selected: String(r.id) === panel.currentStopId, isRecent: true }));
      });
      cont.insertAdjacentHTML("beforeend", `<div class="divider"></div>`);
    }

    cont.insertAdjacentHTML("beforeend", `<div class="section-title">Todas las paradas</div>`);

    data.recorrido.forEach(st=>{
      cont.appendChild(renderStopItem({
        id: st.idParada,
        nombre: st.nombre,
        selected: String(st.idParada) === panel.currentStopId,
        latitud: st.latitud,
        longitud: st.longitud,
        isFav: fav && String(fav.id) === String(st.idParada)
      }));
    });

    cont.onclick = (e)=>{
      const it = e.target.closest('.stop-item');
      if(!it) return;
      selectStop(it.dataset.id, it.dataset.name);
    };
  }catch(err){
    if (currentStopsForInstance !== instanceId) return;
    $("#stopsListContainer").innerHTML = `<div style="padding:12px;color:var(--muted)">⚠️ No se pudieron cargar las paradas.</div>`;
    console.warn('Stops modal error', err);
  }
}


/* ========= Timeline modal (siguientes paradas) ========= */
let timelineForInstance = null;

function closeTimeline(){
  const modal = $("#timelineModal");
  modal.classList.remove("open");
  detachViewportShim(modal);
  unlockBodyScroll();
  timelineForInstance = null;
}

function renderTimelineItems({instanceId, items, destination}){
  const accent = getComputedStyle($("#panel-"+instanceId)).getPropertyValue("--line-accent").trim() || "var(--primary)";
  $("#timelineModal").style.setProperty("--line-accent", accent);

  const host = $("#timelineBody");
  if (!items.length){
    host.innerHTML = `<div class="tl-empty">No hay datos de llegada para las siguientes paradas.</div>`;
    return;
  }

  host.innerHTML = items.map(it=>{
    const cls = it.isCurrent ? "tl-item current" : "tl-item";
    const timeCls = it.timeText === "—" ? "tl-time muted" : (it.isCurrent ? "tl-time soon" : "tl-time");
    const rel = it.minutes != null ? (it.minutes === 0 ? "ahora" : `en ${it.minutes} min`) : "";
    return `
      <div class="${cls}">
        <div class="tl-rail"><div class="tl-dot"></div></div>
        <div class="tl-main">
          <div class="tl-stop" title="${escapeHtml(it.stopName)}">${escapeHtml(it.stopName)}</div>
          <div class="tl-meta">
            ${it.isCurrent ? `<span class="pill" style="padding:3px 10px">Parada actual</span>` : ``}
            ${rel ? `<span>${escapeHtml(rel)}</span>` : ``}
          </div>
        </div>
        <div class="${timeCls}">${escapeHtml(it.timeText)}</div>
      </div>
    `;
  }).join("");
}

async function fetchArrivalForStop({ stopId, line, routeCode, tripId, destination }){
  const data = await getJSON(arrivalUrl(stopId, routeCode));
  let arr = normalizeArrivals(data, routeCode, line.code, tripId);

  if (tripId){
    arr = arr.filter(item=>String(item.trip ?? "") === tripId);
  } else if (line.type === "tram" && destination){
    arr = arr.filter(item=>String(item.destination ?? "") === destination);
  } else {
    return null;
  }

  return arr[0] || null;
}

async function openTimeline(instanceId, {destination=null} = {}){
  const panel = panels[instanceId];
  if (!panel?.currentStopId) return;

  const request = Symbol();
  const stopId = panel.currentStopId;
  timelineForInstance = request;
  const isCurrent = ()=> timelineForInstance === request && panels[instanceId] === panel && panel.currentStopId === stopId;

  // Asegura tener el recorrido cacheado
  if (!Array.isArray(panel.stops) || !panel.stops.length){
    try{
      const data = await getJSON(panel.line.stopsUrl);
      if (data?.recorrido) panel.stops = data.recorrido;
    }catch(_){}
  }

  if (!isCurrent()) return;
  const stops = Array.isArray(panel.stops) ? panel.stops : [];
  const idx = stops.findIndex(s => String(s.idParada) === String(panel.currentStopId));
  const current = idx >= 0 ? stops[idx] : { idParada: panel.currentStopId, nombre: panel.currentStopName || "Parada actual" };

  const routeCode = getRouteCode(panel.line);

  // UI modal (abrimos ya, con loading)
  $("#timelineModalTitle").textContent = `Siguientes paradas • ${panel.line.code}`;
  const sub = [];
  sub.push(`<span class="pill">Parada: <strong>${escapeHtml(panel.currentStopName || "—")}</strong></span>`);
  if (destination) sub.push(`<span class="pill">Destino: <strong>${escapeHtml(destination)}</strong></span>`);
  $("#timelineModalSub").innerHTML = sub.join("");

  $("#timelineBody").innerHTML = `<div class="tl-empty">Cargando…</div>`;
  $("#timelineModal").classList.add("open");
  lockBodyScroll();
  attachViewportShim($("#timelineModal"));

  // Selecciona el "vehículo objetivo" en la parada actual (el más próximo),
  // y si se especifica destination (tranvía), lo respetamos.
  let anchorArrival = null;

  const pickAnchorFromArr = (arr)=>{
    if (!Array.isArray(arr) || !arr.length) return null;
    let a = arr;
    if (destination) a = a.filter(x => String(x.destination ?? "") === String(destination));
    a = a.slice().sort((x,y)=>(x.seconds ?? 1e12)-(y.seconds ?? 1e12));
    return a[0] || null;
  };

  const cached = panel.lastArrivalsAtStop;
  if (cached?.stopId === stopId && Date.now() - cached.at <= 30000){
    anchorArrival = pickAnchorFromArr(panel.lastArrivals);
  }

  if (!anchorArrival){
    try{
      const data = await getJSON(arrivalUrl(stopId, routeCode));
      anchorArrival = pickAnchorFromArr(normalizeArrivals(data, routeCode, panel.line.code));
    }catch(_){ anchorArrival = null; }
  }
  if (!isCurrent()) return;

  const tripId = anchorArrival?.trip != null ? String(anchorArrival.trip) : null;
  if (panel.line.type === "tram"){
    const label = tripId ? "Mismo viaje" : "Próximo tranvía por parada";
    $("#timelineModalSub").insertAdjacentHTML("beforeend", `<span class="pill">${label}</span>`);
  }

  if (panel.line.type !== "tram" && !tripId){
    $("#timelineBody").innerHTML = `<div class="tl-empty">No hay información de viaje para seguir <strong>este mismo vehículo</strong> en las siguientes paradas.</div>`;
    return;
  }

  // Paradas a mostrar: desde la actual hacia adelante, hasta volver a la misma parada (si el recorrido es circular).
  // Si no aparece de nuevo, se muestran todas hasta el final.
  const buildStops = ()=>{
    if (!Array.isArray(stops) || !stops.length) return [{ id: current.idParada, name: current.nombre || panel.currentStopName || "Parada actual" }];
    if (idx < 0) return [{ id: current.idParada, name: current.nombre }];
    const out = [];
    const curId = String(panel.currentStopId);
    for (let j = idx; j < stops.length; j++){
      const s = stops[j];
      const sid = String(s.idParada);
      if (j > idx && sid === curId) break;
      out.push({ id: s.idParada, name: s.nombre });
    }
    return out.length ? out : [{ id: current.idParada, name: current.nombre || panel.currentStopName || "Parada actual" }];
  };

  const nextStops = buildStops();

  const direction = destination || anchorArrival?.destination || null;
  const items = [];
  const makeItem = async (st, i)=>{
    let top = anchorArrival;
    if (i > 0){
      try{
        top = await fetchArrivalForStop({ stopId: st.id, line: panel.line, routeCode, tripId, destination: direction });
      }catch(_){ top = null; }
    }
    return {
      stopId: st.id,
      stopName: st.name || "—",
      timeText: Number.isFinite(top?.realtimeArrival) ? fmtHHMM(top.realtimeArrival) :
        Number.isFinite(top?.scheduledArrival) ? `≈${fmtHHMM(top.scheduledArrival)}` : "—",
      minutes: Number.isFinite(top?.seconds) ? Math.max(0, Math.ceil(top.seconds / 60)) : null,
      isCurrent: i === 0
    };
  };

  for (let offset = 0; offset < nextStops.length; offset += 4){
    if (!isCurrent()) return;
    const batch = nextStops.slice(offset, offset + 4);
    items.push(...await Promise.all(batch.map((stop, i)=>makeItem(stop, offset + i))));
  }
  if (!isCurrent()) return;

  renderTimelineItems({ instanceId, items, destination: destination || (anchorArrival?.destination || null) });
}

/* ========= Add modal ========= */
function openAddModal(){
  $("#addModal").classList.add("open");
  lockBodyScroll();
  attachViewportShim($("#addModal"));
  $("#addSearchInput").value = "";
  renderAddList();
  setTimeout(()=>$("#addSearchInput")?.focus({preventScroll:true}), 50);
}
function closeAddModal(){
  $("#addModal").classList.remove("open");
  detachViewportShim($("#addModal"));
  unlockBodyScroll();
}
function setAddFilter(type){
  addFilter = type;
  $("#chipAll").classList.toggle("active", type==="all");
  $("#chipBus").classList.toggle("active", type==="bus");
  $("#chipTram").classList.toggle("active", type==="tram");
  renderAddList();
}

function renderAddList(){
  const q = ($("#addSearchInput").value || "").trim().toLowerCase();

  const filtered = lines
    .filter(l => addFilter==="all" ? true : l.type===addFilter)
    .filter(l => !q || l.code.toLowerCase().includes(q) || l.name.toLowerCase().includes(q))
    .sort((a,b)=>{
      if (a.type !== b.type) return a.type.localeCompare(b.type);
      return a.code.localeCompare(b.code);
    });

  const host = $("#addList");
  if (!filtered.length){
    host.innerHTML = `<div style="padding:12px;color:var(--muted)">No hay resultados.</div>`;
    return;
  }

  host.innerHTML = filtered.map(l=>{
    const ico = l.type==="bus" ? "directions_bus" : "tram";
    const accent =
      l.type==="tram" ? "var(--accent-tram)" :
      (colorCache[l.code] ? colorCache[l.code] : "var(--accent-bus)");

    return `
      <div class="add-item" role="option" tabindex="0" data-code="${escapeHtml(l.code)}" style="--chip-accent:${accent}">
        <span class="line-pill" style="--line-accent:var(--chip-accent)">
          <i class="material-icons" aria-hidden="true">${ico}</i>${escapeHtml(l.code)}
        </span>
        <div class="row-main">
          <div class="row-title">${escapeHtml(l.name)}</div>
          <div class="row-sub">${l.type==="bus" ? "Autobús" : "Tranvía"}</div>
        </div>
        <div class="row-right">Añadir</div>
      </div>
    `;
  }).join("");

  host.onclick = (e)=>{
    const it = e.target.closest(".add-item");
    if (!it) return;
    const code = it.dataset.code;
    const line = lines.find(x=>x.code===code);
    if (line){
      createPanel(line, {focus:true, pinOnAdd:true});
      closeAddModal();
    }
  };
  host.onkeydown = (e)=>{
    if (e.key==="Enter"){
      const it = e.target.closest(".add-item");
      if (!it) return;
      const code = it.dataset.code;
      const line = lines.find(x=>x.code===code);
      if (line){
        createPanel(line, {focus:true, pinOnAdd:true});
        closeAddModal();
      }
    }
  };
}

/* ========= Persist ========= */
function persistAllPanels(){
  const ids = Object.keys(panels);
  const snapshot = ids.map(id=>{
    const p = panels[id];
    return {
      id,
      lineCode: p.line.code,
      pinned: isPinned(id),
      stop: p.currentStopId ? { id: p.currentStopId, name: p.currentStopName } : null,
      favorite: getFavorite(id)
    };
  });
  saveJSON("panel_instances", snapshot);
}

function loadInitialPanels(){
  const snapshot = loadJSON("panel_instances", []);
  if (!Array.isArray(snapshot) || !snapshot.length){
    updateEmpty();
    return;
  }
  const valid = snapshot.filter(item=> item && lines.some(line=>line.code === item.lineCode));
  setPinned(valid.filter(item=>item.pinned && item.id).map(item=>item.id));
  valid.forEach(item=>{
    const line = lines.find(l=>l.code===item.lineCode);
    createPanel(line, {pinOnAdd:item.pinned, saved:item});
  });
  renderPanelsOrder();
  updateEmpty();
}

/* ========= Theme ========= */
function pref(){ return localStorage.getItem('theme_pref')||'auto'; }
function sysDark(){ return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches; }
function applyTheme(p){
  document.documentElement.classList.add('theme-switching');
  const t=p==='auto'?(sysDark()?'dark':'light'):p;
  document.documentElement.setAttribute('data-theme',t);
  $("#themeIcon").textContent=t==='dark'?'light_mode':'dark_mode';
  const c=t==='dark'?'#0b1220':'#f6f8fc';
  $("#metaThemeLight").setAttribute('content',c);
  $("#metaThemeDark").setAttribute('content',c);
  setTimeout(()=>document.documentElement.classList.remove('theme-switching'),250);
}
function cycleTheme(){
  const c=pref();
  const n=c==='auto'?'light':c==='light'?'dark':'auto';
  localStorage.setItem('theme_pref',n);
  applyTheme(n);
}

function recordSuccess(panel, timestamp){
  panel.lastUpdated = timestamp;
  globalLastRefresh = timestamp;
  setUpdated(panel.id, timestamp);
  updateGlobalUpdated();
}

function refreshAll(){
  Object.values(panels).forEach(panel=>{
    if (panel.stops?.length) refreshPanel(panel.id);
    else loadStopsForPanel(panel.id);
  });
}

/* ========= Init ========= */
document.addEventListener('DOMContentLoaded', ()=>{
  $("#navAdd").addEventListener("click", openAddModal);
  $("#navRefresh").addEventListener('click', ()=>{
    const ic=$("#navRefresh i");
    ic.classList.add('spin');
    refreshAll();
    setTimeout(()=>ic.classList.remove('spin'), 900);
  });

  $("#themeToggle").addEventListener('click', cycleTheme);

  $("#closeAdd").addEventListener("click", closeAddModal);
  $("#addModal").addEventListener("click", (e)=>{ if (e.target===e.currentTarget) closeAddModal(); });
  $("#addSearchInput").addEventListener("input", renderAddList);
  $("#chipAll").addEventListener("click", ()=> setAddFilter("all"));
  $("#chipBus").addEventListener("click", ()=> setAddFilter("bus"));
  $("#chipTram").addEventListener("click", ()=> setAddFilter("tram"));

  $("#closeStops").addEventListener('click', closeStops);

  $("#closeTimeline").addEventListener('click', closeTimeline);
  $("#timelineModal").addEventListener('click', e=>{ if(e.target===e.currentTarget) closeTimeline(); });
  $("#stopsModal").addEventListener('click', e=>{ if(e.target===e.currentTarget) closeStops(); });

  document.addEventListener('keydown', e=>{
    if(e.key==='Escape'){
      closeAddModal();
      closeStops();
      closeTimeline();
    }
  });

  $("#stopSearchInput").addEventListener('input', function(){
    const q=this.value.toLowerCase();
    $$("#stopsListContainer .stop-item").forEach(it=>{
      const name = (it.dataset.name || it.textContent || "").toLowerCase();
      it.style.display = name.includes(q) ? "" : "none";
    });
  });

  $("#nearbyStopsBtn").addEventListener('click', ()=>{
    if (!navigator.geolocation) return alert("La geolocalización no está disponible.");
    const instanceId = currentStopsForInstance;
    navigator.geolocation.getCurrentPosition(pos=>{
      if (currentStopsForInstance !== instanceId || !instanceId) return;
      const {latitude,longitude}=pos.coords;
      const unique = new Map();
      $$("#stopsListContainer .stop-item").forEach(item=>unique.set(item.dataset.id, item));
      const items = [...unique.values()];
      const hav=(lat1,lon1,lat2,lon2)=>{
        const R=6371000, toRad=d=>d*Math.PI/180;
        const dLat=toRad(lat2-lat1), dLon=toRad(lon2-lon1);
        const a=Math.sin(dLat/2)**2 + Math.cos(toRad(lat1))*Math.cos(toRad(lat2))*Math.sin(dLon/2)**2;
        return 2*R*Math.asin(Math.sqrt(a));
      };
      const arr=items.map(el=>{
        const lat=parseFloat(el.dataset.lat), lng=parseFloat(el.dataset.lng);
        const d=(Number.isFinite(lat)&&Number.isFinite(lng))?hav(latitude,longitude,lat,lng):Number.POSITIVE_INFINITY;
        return {el,d};
      }).sort((a,b)=>a.d-b.d);

      const cont=$("#stopsListContainer");
      if (!arr.length) return;
      cont.innerHTML = '<div class="section-title">Paradas por cercanía</div>';
      arr.forEach(({el})=>cont.appendChild(el));
    }, _=>alert("No se pudo obtener tu ubicación."));
  });

  window.addEventListener('online', ()=> $("#offlineBanner").style.display = 'none');
  window.addEventListener('offline', ()=> $("#offlineBanner").style.display = 'block');
  $("#offlineBanner").style.display = navigator.onLine ? 'none' : 'block';

  applyTheme(pref());
  if (window.matchMedia){
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', ()=>{
      if(pref()==='auto') applyTheme('auto');
    });
  }

  updateGlobalUpdated();
  if (globalTickTimer) clearInterval(globalTickTimer);
  globalTickTimer = setInterval(()=>{
    updateGlobalUpdated();
    Object.values(panels).forEach(panel=>setUpdated(panel.id, panel.lastUpdated));
  }, 1000);

  loadInitialPanels();

  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  autoRefreshTimer = setInterval(()=> refreshAll(), 30000);
});
