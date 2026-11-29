import { ARRIVALS_TPL } from "./catalog.mjs";

export function arrivalUrl(stopId, routeCode){
  return ARRIVALS_TPL.replace("{stopId}", encodeURIComponent(stopId))
    .replace("{lineCode}", encodeURIComponent(routeCode));
}

const branchDestinations = {
  L5A: "ASTEGIETA", L5B: "ARINEZ", L5C: "JUNDIZ ITV", L5D: "ARINEZ ITV"
};

export function normalizeArrivals(data, routeCode, lineCode, tripId){
  if (!Array.isArray(data?.llegadas)) throw new Error("Respuesta sin llegadas");
  const numberOrNull = value => value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
  const branch = branchDestinations[lineCode];
  return data.llegadas.filter(item=>{
    const line = String(item?.line);
    if (line === routeCode) return true;
    if (!branch || line !== "5") return false;
    if (tripId && String(item.trip ?? "") === tripId) return true;
    const destination = String(item.destination ?? "").normalize("NFD")
      .replace(/\p{Diacritic}/gu, "").toUpperCase();
    return destination.split("/").some(part=>part.trim().replace(/[^A-Z0-9]+/g, " ") === branch);
  }).map(item=>({
    ...item,
    seconds: numberOrNull(item.seconds),
    realtimeArrival: numberOrNull(item.realtimeArrival),
    scheduledArrival: numberOrNull(item.scheduledArrival)
  })).sort((a,b)=>(a.seconds ?? Infinity) - (b.seconds ?? Infinity));
}

