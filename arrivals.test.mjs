import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { arrivalUrl, normalizeArrivals } from './arrivals.mjs';
import { lines } from './catalog.mjs';

const script = (await readFile(new URL('./app.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;$/gm, '');

function simulate(snapshot){
  const elements = new Map();
  const storage = new Map(Object.entries({panel_instances: JSON.stringify(snapshot)}));
  const createElement = ()=>({
    style: {setProperty(){}}, dataset: {}, textContent: '', innerHTML: '',
    classList: {add(){}, remove(){}, toggle(){}},
    appendChild(){}, addEventListener(){}, setAttribute(){}, remove(){}
  });
  const document = {
    createElement, addEventListener(){}, querySelectorAll(){return [];},
    querySelector(selector){
      if (!elements.has(selector)) elements.set(selector, createElement());
      return elements.get(selector);
    }
  };
  const localStorage = {
    getItem: key=>storage.get(key), setItem: (key, value)=>storage.set(key, value),
    removeItem: key=>storage.delete(key)
  };
  const pending = [];
  const app = runInNewContext(script + `
    getJSON = url => new Promise((resolve,reject)=>pending.push({url,resolve,reject}));
    ({ panels, loadInitialPanels, refreshPanel, deletePanel, refreshAll, fetchArrivalForStop })
  `, {document, localStorage, pending, arrivalUrl, normalizeArrivals, lines,
    crypto: globalThis.crypto, sessionStorage: localStorage, console: {warn(){}}});
  return {app, pending, elements, storage};
}

const tick = ()=>new Promise(resolve=>setImmediate(resolve));
const stopData = {recorrido: [{idParada: 'A', nombre:'A'}, {idParada: 'B', nombre:'B'}]};
const arrivals = seconds=>({llegadas: [{line:'E1', seconds}]});

test('restaura ID y parada elegida aunque haya una favorita distinta', async ()=>{
  const {app, pending, storage} = simulate([{id:'saved', lineCode:'E1', pinned:true,
    stop:{id:'B',name:'B'}, favorite:{id:'A',name:'A'}}]);
  app.loadInitialPanels();
  // Los colores y el recorrido son dos consumidores de la misma URL.
  pending.splice(0).forEach(request=>request.resolve(stopData));
  await tick();
  assert.match(pending[0].url, /idParada=B/);
  pending.shift().resolve(arrivals(180));
  await tick();
  assert.equal(app.panels.saved.currentStopId, 'B');
  assert.equal(JSON.parse(storage.get('panel_instances'))[0].id, 'saved');
});

test('descarta respuestas antiguas y las recibidas tras borrar la tarjeta', async ()=>{
  const {app, pending, elements} = simulate([]);
  const panel = {id:'saved', line:lines[0], currentStopId:'A'};
  app.panels.saved = panel;
  const old = app.refreshPanel('saved');
  panel.currentStopId = 'B';
  const current = app.refreshPanel('saved');
  pending[1].resolve(arrivals(120));
  await current;
  pending[0].resolve(arrivals(300));
  await old;
  assert.equal(panel.lastArrivals[0].seconds, 120);
  assert.equal(panel.lastArrivalsAtStop.stopId, 'B');
  const late = app.refreshPanel('saved');
  app.deletePanel('saved');
  pending[2].resolve(arrivals(360));
  await late;
  assert.match(elements.get('#info-saved').innerHTML, /2 min/);
});

test('un error conserva la última respuesta para la misma parada y su fecha', async ()=>{
  const {app, pending, elements} = simulate([]);
  const panel = {id:'saved', line:lines[0], currentStopId:'B'};
  app.panels.saved = panel;
  const success = app.refreshPanel('saved');
  pending[0].resolve(arrivals(120));
  await success;
  const before = panel.lastUpdated;
  const failure = app.refreshPanel('saved');
  pending[1].reject(new Error('offline'));
  await failure;
  assert.equal(panel.lastUpdated, before);
  assert.match(elements.get('#info-saved').innerHTML, /2 min/);
  assert.match(elements.get('#status-saved').textContent, /Datos desactualizados/);
});

test('normaliza tipos, ordena tiempos y distingue una lista vacía de un error', ()=>{
  const entries = normalizeArrivals({llegadas:[{line:5,seconds:'120'}, {line:'5',seconds:'20'},
    {line:'5',seconds:null}, {line:'6',seconds:10}]}, '5');
  assert.deepEqual(entries.map(entry=>entry.seconds), [20,120,null]);
  assert.deepEqual(normalizeArrivals({llegadas:[]}, '5'), []);
  assert.throws(()=>normalizeArrivals({}, '5'), /sin llegadas/);
});

test('distingue las variantes que el proveedor devuelve como línea 5', ()=>{
  const response = {llegadas: [
    {line:'5', trip:'L5S3_035-DOM', destination:'ARKAIATE / ASTEGIETA', seconds:1190},
    {line:'5', trip:'L5S1_001-LAB', destination:'ARKAIATE / ARIÑEZ ITV', seconds:60590},
    {line:'5', trip:'L5S3_001-LAB', destination:'ARKAIATE / ARIÑEZ', seconds:63590}
  ]};
  assert.deepEqual(normalizeArrivals(response, '5A', 'L5A').map(item=>item.trip), ['L5S3_035-DOM']);
  assert.deepEqual(normalizeArrivals(response, '5B', 'L5B').map(item=>item.trip), ['L5S3_001-LAB']);
  assert.deepEqual(normalizeArrivals(response, '5D', 'L5D').map(item=>item.trip), ['L5S1_001-LAB']);
});

test('el detalle del tranvía conserva el viaje al cambiar de parada', async ()=>{
  const {app, pending} = simulate([]);
  const line = lines.find(item=>item.code === 'TG1');
  const arrival = app.fetchArrivalForStop({stopId:'1568', line, routeCode:'TG1',
    tripId:'12888320', destination:'Unibertsitatea'});
  pending[0].resolve({llegadas:[
    {line:'TG1', trip:'12888300', destination:'Unibertsitatea', seconds:110},
    {line:'TG1', trip:'12888320', destination:'Unibertsitatea', seconds:1010}
  ]});
  assert.equal((await arrival).trip, '12888320');
});
