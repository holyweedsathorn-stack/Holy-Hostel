/* GET /api/workos/revenue?from=YYYY-MM-DD&to=YYYY-MM-DD&prop=sathorn
 * Room revenue earned per night, by channel, with OTA commission taken off — the same
 * "nights stayed" maths as computeReport() in index.html, so Work OS shows what the PMS Reports tab shows:
 *   - room revenue = each live booking's nightly rate on the nights inside the range;
 *   - stay discounts and the OTA fee charge ("ota_fee") are spread evenly over the stay's nights;
 *   - extras count on the day they were posted;
 *   - commission = the real OTA fee where the booking has one, else the channel's commission %:
 *     the average of real fees once 3+ bookings have them, else the Setup commission %;
 *   - a full month with an OTA invoice entered (Reports → OTA invoice) uses the invoice's
 *     commission + fees + VAT for that channel, spread over that month's nights like the estimate.
 * Read only. Needs "Authorization: Bearer <WORKOS_API_SECRET>". */
"use strict";
const { authorize, send, docs, todayBkk, validDate, addDays, nightsBetween, LIVE, unitProp, bedsOf, holdEnd } = require("./_shared");

const DEF_COMM = { walkin: 0, direct: 0, booking: 15, hostelworld: 15, agoda: 15, airbnb: 3, expedia: 18, tripcom: 15 };
const DEF_LABEL = {
  walkin: "Walk-in", direct: "Direct (phone / LINE)", booking: "Booking.com", hostelworld: "Hostelworld",
  agoda: "Agoda", airbnb: "Airbnb", expedia: "Expedia", tripcom: "Trip.com",
};
const isCancel = s => s === "cancelled" || s === "void";
const isDisc = c => c && (c.kind === "discount" || (/^discount/i.test(c.desc || "") && +c.amount < 0));
const r2 = n => Math.round(n * 100) / 100;
const MAX_DAYS = 400;

function stayAdj(b) {
  let disc = 0, fee = 0;
  for (const c of b.charges || []) if (isDisc(c)) { const a = -(+c.amount || 0); if (c.id === "ota_fee") fee += a; else disc += a; }
  return { disc, fee };
}

module.exports = async (req, res) => {
  if (req.method !== "GET") return send(res, 405, { ok: false, code: "method_not_allowed" });
  if (!authorize(req, res)) return;
  const q = req.query || {};
  const to = validDate(q.to) ? q.to : addDays(todayBkk(), -1);
  const from = validDate(q.from) ? q.from : addDays(to, -29);
  const prop = q.prop || "sathorn";
  const days = nightsBetween(from, addDays(to, 1));
  if (days <= 0 || days > MAX_DAYS) return send(res, 400, { ok: false, code: "bad_range", message: `Pick 1 to ${MAX_DAYS} days.` });

  try {
    const [bookings, units, settingsRows, payouts] = await Promise.all([
      docs("bookings"),
      docs("units"),
      docs("settings"),
      docs("payouts"),
    ]);
    const settings = settingsRows.find(s => s.id === "main") || {};
    const unitsById = Object.fromEntries(units.map(u => [u.id, u]));
    const inProp = b => { const u = unitsById[b.unitId]; return (u ? unitProp(u) : b.prop || "sathorn") === prop; };
    const sellable = units.filter(u => unitProp(u) === prop && u.active !== false);

    // Commission % per channel: learned from real fees (3+ bookings), else Setup, else default.
    const agg = {};
    for (const b of bookings) {
      if (isCancel(b.status)) continue;
      const f = (b.charges || []).find(x => x.id === "ota_fee"); if (!f) continue;
      const room = nightsBetween(b.checkIn, b.checkOut) * (+b.rate || 0); if (room <= 0) continue;
      const a = agg[b.channel] || (agg[b.channel] = { fee: 0, room: 0, n: 0 }); a.fee += -(+f.amount || 0); a.room += room; a.n++;
    }
    const chanCfg = Object.assign({}, ...Object.keys(DEF_COMM).map(k => ({ [k]: { comm: DEF_COMM[k] } })), settings.channels || {});
    const rateOf = c => {
      const a = agg[c];
      if (a && a.n >= 3 && a.room > 0) return a.fee / a.room * 100;
      return +((chanCfg[c] || {}).comm || 0);
    };
    const labelOf = c => ((settings.channels || {})[c] || {}).label || DEF_LABEL[c] || c || "Other";

    const end = addDays(to, 1);
    const dates = [...Array(days)].map((_, i) => addDays(from, i));
    const day = dates.map(d => ({ date: d, sold: 0, soldDorm: 0, roomRev: 0, extras: 0, discounts: 0, comm: 0 }));
    const isDorm = b => (unitsById[b.unitId] || {}).type === "dorm";
    // Arrivals in the range and guests in house now, from the PMS's own check-ins.
    const arrivals = { stays: 0, nights: 0 }, inHouse = { private: 0, dorm: 0 };
    // commission per channel per day, so an invoice can replace a month's estimate
    const commBy = {};
    const chans = {};
    const idx = d => nightsBetween(from, d);

    for (const b of bookings) {
      if (!inProp(b)) continue;
      const N = nightsBetween(b.checkIn, b.checkOut), spread = LIVE(b.status) && N > 0, sp = spread ? stayAdj(b) : { disc: 0, fee: 0 };
      if (!isCancel(b.status)) for (const c of b.charges || []) {
        if (spread && isDisc(c)) continue;
        if (!(c.date >= from && c.date < end)) continue;
        const a = +c.amount || 0, i = idx(c.date);
        if (isDisc(c)) day[i].discounts += -a; else day[i].extras += a;
      }
      if (!LIVE(b.status)) continue;
      if (b.status === "checked_in") inHouse[isDorm(b) ? "dorm" : "private"]++;
      if (b.checkIn >= from && b.checkIn < end && N > 0) { arrivals.stays++; arrivals.nights += N; }
      const s = b.checkIn > from ? b.checkIn : from, e = b.checkOut < end ? b.checkOut : end, n = nightsBetween(s, e);
      if (n <= 0) continue;
      const beds = bedsOf(b).length || 1; // one booking can hold several dorm beds; its price stays the booking's
      const hE = holdEnd(b), held = Math.max(0, nightsBetween(s, hE < e ? hE : e)); // nights after an early check-out are free again, so not sold; the price still counts
      const hasFee = sp.fee > 0 || (b.charges || []).some(c => c.id === "ota_fee");
      const cp = hasFee ? 0 : rateOf(b.channel), rate = +b.rate || 0;
      const ch = chans[b.channel] || (chans[b.channel] = { label: labelOf(b.channel), stays: 0, nights: 0, rev: 0, comm: 0, actual: false });
      ch.stays++; ch.nights += held * beds;
      const cb = commBy[b.channel] || (commBy[b.channel] = dates.map(() => 0));
      for (let k = 0; k < n; k++) {
        const i = idx(s) + k;
        const nightComm = rate * cp / 100 + sp.fee / N;
        if (k < held) { day[i].sold += beds; if (isDorm(b)) day[i].soldDorm += beds; } day[i].roomRev += rate; day[i].discounts += sp.disc / N; day[i].comm += nightComm;
        cb[i] += nightComm; ch.rev += rate;
      }
    }

    // Full months inside the range with an OTA invoice: use the real cost for that channel.
    const payoutCost = p => (+p.commission || 0) + (+p.fees || 0) + (+p.vat || 0);
    for (let m = from.slice(0, 7) + "-01"; m <= to; m = addDays(m, 32).slice(0, 7) + "-01") {
      const mEnd = addDays(addDays(m, 32).slice(0, 7) + "-01", -1);
      if (m < from || mEnd > to) continue;
      const inv = payouts.find(p => p.id === prop + "__" + m.slice(0, 7));
      for (const [c, p] of Object.entries((inv && inv.channels) || {})) {
        const cost = payoutCost(p), cb = commBy[c] || (commBy[c] = dates.map(() => 0));
        const a = idx(m), z = idx(mEnd);
        const est = cb.slice(a, z + 1).reduce((t, v) => t + v, 0);
        const sold = day.slice(a, z + 1).reduce((t, d) => t + d.sold, 0);
        for (let i = a; i <= z; i++) {
          // Scale the estimate to the invoice; with no estimate, spread it by nights sold (or evenly).
          const next = est > 0 ? cb[i] / est * cost : sold > 0 ? cost * day[i].sold / sold : cost / (z - a + 1);
          day[i].comm += next - cb[i]; cb[i] = next;
        }
        if (chans[c]) chans[c].actual = true;
      }
    }
    for (const [c, cb] of Object.entries(commBy)) if (chans[c]) chans[c].comm = cb.reduce((t, v) => t + v, 0);

    const out = day.map(d => ({
      date: d.date, sold: d.sold, soldDorm: d.soldDorm, roomRev: r2(d.roomRev), extras: r2(d.extras), discounts: r2(d.discounts), comm: r2(d.comm),
      net: r2(d.roomRev + d.extras - d.discounts - d.comm),
    }));
    const sum = k => r2(out.reduce((t, d) => t + d[k], 0));
    send(res, 200, {
      ok: true, prop, from, to, units: sellable.length,
      units_by_type: sellable.reduce((t, u) => (t[u.type] = (t[u.type] || 0) + 1, t), {}),
      totals: { sold: sum("sold"), avail: sellable.length * days, roomRev: sum("roomRev"), extras: sum("extras"), discounts: sum("discounts"), comm: sum("comm"), net: sum("net") },
      channels: Object.fromEntries(Object.entries(chans).map(([k, x]) => [k, Object.assign({}, x, { rev: r2(x.rev), comm: r2(x.comm) })])),
      arrivals, in_house: inHouse,
      days: out,
    });
  } catch (e) {
    console.error("[workos/revenue]", e);
    send(res, 502, { ok: false, code: "pms_error", message: "Couldn't read the PMS right now." });
  }
};
