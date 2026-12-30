/* Holy Hostel PMS — shared code for the Work OS endpoints (api/workos/*).
 * Files starting with "_" are not exposed as routes by Vercel.
 *
 * Needs these Vercel environment variables (never in the repo, see README "Work OS link"):
 *   WORKOS_API_SECRET          shared secret; Work OS sends it as "Authorization: Bearer …"
 *   SUPABASE_URL               same Project URL as config.js
 *   SUPABASE_SERVICE_ROLE_KEY  Supabase → Project Settings → API → service_role / secret key
 */
"use strict";
const crypto = require("crypto");

/* ---------- auth ---------- */
const sha = s => crypto.createHash("sha256").update(String(s)).digest();
// true when the request carries the shared secret; answers 401/500 itself otherwise
function authorize(req, res) {
  const secret = process.env.WORKOS_API_SECRET;
  if (!secret || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    send(res, 500, { ok: false, code: "not_configured", message: "The PMS isn't set up for Work OS yet (README: Work OS link)." });
    return false;
  }
  const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (!m || !crypto.timingSafeEqual(sha(m[1].trim()), sha(secret))) {
    send(res, 401, { ok: false, code: "unauthorized" });
    return false;
  }
  return true;
}
function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

/* ---------- Supabase (REST, service role: bypasses row-level security, server only) ---------- */
async function sb(path, init = {}) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = Object.assign({ apikey: key, "Content-Type": "application/json" }, init.headers || {});
  if (/^eyJ/.test(key)) headers.Authorization = "Bearer " + key; // legacy JWT service_role key
  const r = await fetch(process.env.SUPABASE_URL.replace(/\/+$/, "") + "/rest/v1/" + path, Object.assign({}, init, { headers }));
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new Error((data && data.message) || "Supabase error " + r.status);
  return data;
}
// every doc in a collection matching PostgREST filters, e.g. ["data->>status=in.(confirmed,checked_in)"]
async function docs(collection, filters = []) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const q = ["select=id,data", "collection=eq." + encodeURIComponent(collection)].concat(filters, ["order=id", "limit=1000", "offset=" + from]);
    const rows = await sb("docs?" + q.join("&"));
    out.push(...rows.map(r => Object.assign({ id: r.id }, r.data)));
    if (rows.length < 1000) break;
  }
  return out;
}
async function doc(collection, id) {
  const rows = await sb("docs?select=id,data&collection=eq." + encodeURIComponent(collection) + "&id=eq." + encodeURIComponent(id));
  return rows.length ? Object.assign({ id: rows[0].id }, rows[0].data) : null;
}

/* ---------- same rules as index.html ---------- */
const DEF_CHANNELS = {
  walkin: "Walk-in", direct: "Direct (phone / LINE)", booking: "Booking.com", hostelworld: "Hostelworld",
  agoda: "Agoda", airbnb: "Airbnb", expedia: "Expedia", tripcom: "Trip.com",
};
function todayBkk() { return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
const pad = n => String(n).padStart(2, "0");
function d2n(s) { const [y, m, d] = s.split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / 864e5); }
function n2d(n) { const t = new Date(n * 864e5); return t.getUTCFullYear() + "-" + pad(t.getUTCMonth() + 1) + "-" + pad(t.getUTCDate()); }
const addDays = (s, k) => n2d(d2n(s) + k);
const nightsBetween = (a, b) => validDate(a) && validDate(b) ? d2n(b) - d2n(a) : 0;
const ymAdd = (ym, k) => { const [y, m] = ym.split("-").map(Number), t = y * 12 + (m - 1) + k; return Math.floor(t / 12) + "-" + pad(t % 12 + 1); };

const isCancel = s => s === "cancelled" || s === "void";
const LIVE = s => s !== "cancelled" && s !== "no_show" && s !== "void";
const isDisc = c => c && (c.kind === "discount" || (/^discount/i.test(c.desc || "") && +c.amount < 0));
const isIncome = p => p && p.status !== "pending" && !p.voided;

// balance owed, same maths as folio() in index.html
function balanceOf(b) {
  const n = Math.max(0, nightsBetween(b.checkIn, b.checkOut));
  const room = LIVE(b.status) ? n * (+b.rate || 0) : 0;
  const charges = isCancel(b.status) ? [] : (b.charges || []);
  const total = room + charges.reduce((s, c) => s + (+c.amount || 0), 0);
  const paid = (b.payments || []).filter(isIncome).reduce((s, p) => s + (+p.amount || 0), 0);
  return Math.round((total - paid) * 100) / 100;
}
// every bed a booking holds: unitId, plus extraUnits when a dorm booking has one bed per guest (bedsOf in index.html)
const bedsOf = b => [...new Set([b.unitId].concat(b.extraUnits || []).filter(Boolean))];
// the date a booking stops holding its room or bed: check-out, or the day staff pressed Check out if the guest left early (holdEnd in index.html)
function holdEnd(b) {
  if (b.status !== "checked_out" || !b.checkedOutAt) return b.checkOut;
  const t = Date.parse(b.checkedOutAt); if (!t) return b.checkOut;
  const left = new Date(t + 7 * 36e5).toISOString().slice(0, 10); // Bangkok date
  return left >= b.checkOut ? b.checkOut : left < b.checkIn ? b.checkIn : left;
}
// bookings holding this unit on any of these nights (conflictsFor in index.html)
function conflictsFor(bookings, unitId, checkIn, checkOut, exceptId) {
  if (checkOut <= checkIn) return [];
  return bookings.filter(b => {
    if (b.id === exceptId || !LIVE(b.status) || !bedsOf(b).includes(unitId)) return false;
    const till = holdEnd(b);
    return till > b.checkIn && b.checkIn < checkOut && checkIn < till;
  });
}
// every booking that could hold a bed in these nights
const bookingsBetween = (checkIn, checkOut) => docs("bookings", ["data->>checkOut=gt." + checkIn, "data->>checkIn=lt." + checkOut]);
// how many beds a dorm booking needs: one per guest; a group booked bed by bed shares its guests (dormCheckin in index.html)
function bedsNeeded(b, bookings) {
  const mates = b.groupId ? bookings.filter(x => x.groupId === b.groupId && LIVE(x.status)).length : 1;
  return Math.max(1, bedsOf(b).length, Math.ceil((+b.guests || 1) / Math.max(1, mates)));
}
// One free bed per guest, all in the same dorm as `first`: that bed, then beds the booking already holds, then the others (freeBedsInGroup in index.html).
function freeBedsInGroup(units, first, bookings, checkIn, checkOut, exceptId, held) {
  const has = u => ((held || []).includes(u.id) ? 0 : 1);
  const beds = units.filter(u => u.type === "dorm" && u.active !== false && unitProp(u) === unitProp(first) && (u.group || "") === (first.group || "") && u.id !== first.id)
    .sort((a, b) => has(a) - has(b) || (a.order || 0) - (b.order || 0) || unitLabel(a).localeCompare(unitLabel(b), undefined, { numeric: true }));
  return [first].concat(beds).filter(u => !conflictsFor(bookings, u.id, checkIn, checkOut, exceptId).length);
}
const dmyShort = s => new Date(s + "T00:00:00Z").toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });
/* The room or beds for checking in booking b from Work OS. A dorm booking gets one bed per guest in one dorm,
 * starting with the bed staff picked; a private room only has to be empty (nobody still in house in it).
 * Returns { patch } to save with the check-in, or { code, message } when it can't go ahead. */
function planCheckIn(b, units, bookings, opts) {
  const own = units.find(u => u.id === b.unitId), prop = own ? unitProp(own) : b.prop || "sathorn";
  if (own && own.type !== "dorm") {
    const still = conflictsFor(bookings, own.id, b.checkIn, b.checkOut, b.id).find(x => x.status === "checked_in");
    return still
      ? { code: "room_taken", message: `${still.guestName || "Another guest"} is still checked in to ${unitLabel(own)} until ${dmyShort(still.checkOut)}. If they have left, check them out first.` }
      : { patch: {} };
  }
  const m = opts.roomNumber ? matchUnit(units, prop, opts.roomNumber, opts.bedNumber) : {};
  const picked = m.unit && (m.unit.type === "dorm" || !own) ? m.unit : null, first = picked || own;
  // imported when every bed was taken, and nobody has given it one yet
  if (!first) return { code: "room_taken", message: `${b.guestName || "This guest"} has no room or bed yet. Open the booking in the PMS and choose one, then check in.` };
  if (picked && (!own || picked.id !== own.id)) {
    const c = conflictsFor(bookings, picked.id, b.checkIn, b.checkOut, b.id)[0];
    if (c) return { code: "room_taken", message: `${unitLabel(picked)} is taken by ${c.guestName || "another guest"} (${dmyShort(c.checkIn)} → ${dmyShort(holdEnd(c))}). Pick another bed, or check that guest out first if they have left.` };
  }
  const done = b.overbooked ? { overbooked: false } : {};
  if (first.type !== "dorm") return { patch: Object.assign({ unitId: first.id }, done) };
  const need = opts.guests || bedsNeeded(b, bookings);
  const free = freeBedsInGroup(units, first, bookings, b.checkIn, b.checkOut, b.id, b.extraUnits);
  if (free.length < need) return { code: "not_enough_beds", message: notEnough(need, free.length, first, b.checkOut) };
  const beds = free.slice(0, need), patch = Object.assign({ unitId: beds[0].id }, done);
  if (opts.guests) patch.guests = need;
  if (need > 1 || bedsOf(b).length > 1) patch.extraUnits = need > 1 ? beds.slice(1).map(u => u.id) : null;
  return { patch };
}
const notEnough = (need, free, u, checkOut) =>
  `Not enough beds: ${need} guest${need === 1 ? "" : "s"}, ${free} free bed${free === 1 ? "" : "s"} in ${u.group || "this dorm"} until ${dmyShort(checkOut)}. If someone has left early, check them out first.`;
const guestCount = v => (Number.isInteger(+v) && +v >= 1 && +v <= 50 ? +v : 0); // 0: not sent
const unitProp = u => (u && u.prop) || "sathorn";
const bookingProp = (b, unitsById) => b.prop || unitProp(unitsById[b.unitId]);
function monthsOf(ci, co) { const out = []; if (!validDate(ci) || !validDate(co)) return out; for (let ym = ci.slice(0, 7); ym <= addDays(co, -1).slice(0, 7); ym = ymAdd(ym, 1)) out.push(ym); return out; }
// closed months a status change on this booking would touch (lockHits in index.html)
function closedMonthsHit(b, unitsById, settings) {
  const c = ((settings && settings.closedMonths) || {})[bookingProp(b, unitsById)] || {};
  return monthsOf(b.checkIn, b.checkOut).filter(ym => c[ym]);
}

// what Work OS gets for each booking: only what the desk needs, no contact or ID details
function shape(b, unitsById, settings, date) {
  const u = unitsById[b.unitId];
  const labels = Object.assign({}, DEF_CHANNELS);
  for (const [k, v] of Object.entries((settings && settings.channels) || {})) if (v && v.label) labels[k] = v.label;
  return {
    id: b.id, ref: b.ref || String(b.id).slice(-6).toUpperCase(),
    guestName: b.guestName || "", guests: +b.guests || 1,
    checkIn: b.checkIn, checkOut: b.checkOut, nights: Math.max(0, nightsBetween(b.checkIn, b.checkOut)),
    status: b.status,
    late: b.status === "confirmed" && b.checkIn < date,
    dueOut: b.status === "checked_in" && b.checkOut <= date,
    channel: b.channel || "", channelLabel: labels[b.channel] || b.channel || "", otaRef: b.otaRef || "",
    unit: u ? { id: u.id, label: u.group ? u.group + " · " + u.name : u.name, type: u.type || "", group: u.group || "", name: u.name || "" }
            : { id: b.unitId || "", label: "Unassigned", type: "", group: "", name: "" },
    // every bed the booking holds (a dorm booking has one per guest), `unit` first
    beds: bedsOf(b).map(id => unitsById[id]).filter(Boolean).map(x => ({ id: x.id, group: x.group || "", name: x.name || "" })),
    balance: balanceOf(b),
    notes: b.notes || "",
    checkedInAt: b.checkedInAt || null, checkedOutAt: b.checkedOutAt || null,
    prop: bookingProp(b, unitsById),
  };
}

// The hostels Work OS can name ("sathorn", "s22"). Anything else, or nothing (an older Work OS), is Sathorn.
const PROPS = ["sathorn", "s22"];
const propOf = v => (PROPS.includes(v) ? v : "sathorn");

// a unit's price for this many guests (unitRate in index.html)
function unitRate(u, guests) {
  if (!u) return 0;
  const base = +u.rate || 0, inc = Math.max(1, +u.baseOcc || (u.type === "dorm" ? 1 : 2));
  return base + Math.max(0, (guests || 1) - inc) * (+u.extraPerson || 0);
}
const unitLabel = u => (u ? (u.group ? u.group + " · " + u.name : u.name) : "Unassigned");
// Work OS names rooms by number ("202") and dorm beds by number ("201", bed "3").
// Find the one active PMS unit whose name has that room number (and bed number for a dorm bed).
function matchUnit(units, prop, roomNumber, bedNumber) {
  const room = String(roomNumber || "").trim(), bed = String(bedNumber || "").trim();
  if (!/^\d+$/.test(room)) return { error: "no_unit" };
  const hasNum = (text, n) => new RegExp("(^|\\D)" + n + "(\\D|$)").test(text || "");
  let hits = units.filter(u => u.active !== false && unitProp(u) === prop && hasNum((u.group || "") + " " + (u.name || ""), room));
  if (bed) {
    // the bed number is in the unit's own name ("Bed 3", "B3", "3"), not in its room/dorm name
    const beds = hits.filter(u => new RegExp("(^|\\D)" + bed + "(\\D|$)").test(String(u.name || "").replace(new RegExp(room, "g"), "")));
    if (beds.length) hits = beds;
    else if (hits.length > 1) return { error: "no_unit" };
  }
  if (hits.length === 1) return { unit: hits[0] };
  return { error: hits.length ? "ambiguous_unit" : "no_unit" };
}

module.exports = {
  authorize, send, sb, docs, doc, todayBkk, validDate, addDays, nightsBetween, LIVE, balanceOf, bookingProp, bedsOf,
  holdEnd, conflictsFor, bookingsBetween, bedsNeeded, freeBedsInGroup, planCheckIn, notEnough, guestCount,
  closedMonthsHit, monthsOf, shape, unitRate, unitLabel, unitProp, matchUnit, PROPS, propOf,
};
