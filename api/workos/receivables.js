/* GET /api/workos/receivables?prop=sathorn
 * Money the hostel has earned or been promised but not received yet, for the Work OS Finance tab.
 * Reads the payments the PMS shows as "awaiting collection" (status "pending", not voided) on live
 * bookings that have already started (check-in on or before today):
 *   ota:  "OTA Collected" payments: the booking site holds the money until its payout,
 *         grouped by channel, with how much has waited more than 30 days (`old`): payouts
 *         normally arrive within a month, so that money needs chasing or a payout import;
 *   desk: cash / PromptPay still to be taken from guests at the desk.
 * Read only. Needs "Authorization: Bearer <WORKOS_API_SECRET>". */
"use strict";
const { authorize, send, docs, todayBkk, addDays, LIVE, bookingProp, propOf } = require("./_shared");

const LABEL = {
  walkin: "Walk-in", direct: "Direct (phone / LINE)", booking: "Booking.com", hostelworld: "Hostelworld",
  agoda: "Agoda", airbnb: "Airbnb", expedia: "Expedia", tripcom: "Trip.com",
};
const isPending = p => p && p.status === "pending" && !p.voided;
const isOta = p => p && (p.mk === "ota" || (!p.mk && /ota/i.test(String(p.method || ""))));
const r2 = n => Math.round(n * 100) / 100;

module.exports = async (req, res) => {
  if (req.method !== "GET") return send(res, 405, { ok: false, code: "method_not_allowed" });
  if (!authorize(req, res)) return;
  const prop = propOf(req.query && req.query.prop);
  const today = todayBkk(), monthAgo = addDays(today, -30);
  try {
    const [bookings, units] = await Promise.all([docs("bookings", ["data->>checkIn=lte." + today]), docs("units")]);
    const unitsById = Object.fromEntries(units.map(u => [u.id, u]));
    const ota = {};
    const desk = { total: 0, stays: 0 };
    for (const b of bookings) {
      if (!LIVE(b.status) || bookingProp(b, unitsById) !== prop) continue;
      let deskHere = 0;
      for (const p of b.payments || []) {
        if (!isPending(p)) continue;
        const amt = +p.amount || 0;
        if (amt <= 0) continue;
        if (isOta(p)) {
          const ch = b.channel || "other";
          const o = ota[ch] || (ota[ch] = { label: LABEL[ch] || ch, total: 0, old: 0, stays: 0, oldest: null });
          o.total += amt;
          o.stays += 1;
          const due = p.expDate || p.date || b.checkIn;
          if (due && due < monthAgo) o.old += amt;
          if (due && (!o.oldest || due < o.oldest)) o.oldest = due;
        } else deskHere += amt;
      }
      if (deskHere > 0) { desk.total += deskHere; desk.stays += 1; }
    }
    for (const o of Object.values(ota)) { o.total = r2(o.total); o.old = r2(o.old); }
    desk.total = r2(desk.total);
    send(res, 200, { ok: true, prop, date: today, ota, desk });
  } catch (e) {
    console.error("[workos/receivables]", e);
    send(res, 502, { ok: false, code: "pms_error", message: "Couldn't read the PMS right now." });
  }
};
