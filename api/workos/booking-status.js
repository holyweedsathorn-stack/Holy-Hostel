/* POST /api/workos/booking-status
 * Body: { bookingId, action: "check_in" | "check_out" | "undo_check_in", staffName, allowBalance, allowEarly, guests, roomNumber, bedNumber }
 * Marks a booking checked in / out from Work OS, or undoes a check-in (back to confirmed). Needs "Authorization: Bearer <WORKOS_API_SECRET>".
 * Check-in: a dorm booking takes one bed per guest in one dorm (guests, and optionally the first bed staff picked);
 * refused if there aren't enough, or if someone is still checked in to the room.
 * Check-out before the booked date needs allowEarly: the price and dates stay, and the bed is free from that day (holdEnd).
 * Anything that changes dates or money (early arrival, closed month) is refused: staff do those in the PMS. */
"use strict";
const { authorize, send, sb, doc, docs, todayBkk, balanceOf, closedMonthsHit, shape, bookingsBetween, planCheckIn, guestCount } = require("./_shared");

const NEED = { check_in: "confirmed", check_out: "checked_in", undo_check_in: "checked_in" };

module.exports = async (req, res) => {
  if (req.method !== "POST") return send(res, 405, { ok: false, code: "method_not_allowed" });
  if (!authorize(req, res)) return;
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = null; } }
  const { bookingId, action, staffName, allowBalance, allowEarly } = body || {};
  if (typeof bookingId !== "string" || !bookingId || !(action in NEED)) {
    return send(res, 400, { ok: false, code: "bad_request", message: "Send bookingId and action (check_in, check_out or undo_check_in)." });
  }
  try {
    const [b, settings, units] = await Promise.all([doc("bookings", bookingId), doc("settings", "main"), docs("units")]);
    if (!b) return send(res, 404, { ok: false, code: "not_found", message: "That booking isn't in the PMS." });
    const unitsById = Object.fromEntries(units.map(u => [u.id, u]));
    const today = todayBkk();
    const out = x => shape(x, unitsById, settings, today);
    const refuse = (code, message, extra) => send(res, 409, Object.assign({ ok: false, code, message, booking: out(b) }, extra || {}));

    let beds = null; // the bed fields to save with a check-in
    // checks only apply when the change would actually happen; repeats fall through to "already"
    if (b.status === NEED[action]) {
      if (action === "check_in" && b.checkIn > today) return refuse("early_arrival", "This guest is booked from a later date. Check them in early in the PMS.");
      if (action === "check_out" && b.checkOut > today && allowEarly !== true) return refuse("early_departure", "This guest is booked until " + b.checkOut.split("-").reverse().join("/") + ", so they are leaving early.");
      const closed = closedMonthsHit(b, unitsById, settings);
      if (closed.length) return refuse("month_closed", "This stay is in a closed month (" + closed.join(", ") + "). The owner has to do this in the PMS.");
      const balance = balanceOf(b);
      if (action === "check_out" && balance > 0 && allowBalance !== true) return refuse("balance_due", "This guest still owes ฿" + balance.toFixed(2) + ".", { balance });
      if (action === "check_in") {
        const plan = planCheckIn(b, units, await bookingsBetween(b.checkIn, b.checkOut), { guests: guestCount(body.guests), roomNumber: body.roomNumber, bedNumber: body.bedNumber });
        if (plan.code) return refuse(plan.code, plan.message);
        if (Object.keys(plan.patch).length) beds = plan.patch;
      }
    }

    // Undo check-in: back to confirmed (not checked in), unlinked from the Work OS stay, so the guest
    // shows as an arrival again on both apps. Same history entry shape as the PMS.
    if (action === "undo_check_in") {
      if (b.status === "confirmed") return send(res, 200, { ok: true, already: true, booking: out(b) });
      if (b.status !== "checked_in") return send(res, 409, { ok: false, code: "wrong_status", message: "This booking is " + String(b.status || "").replace("_", " ") + " in the PMS.", booking: out(b) });
      const now = new Date().toISOString();
      const staff = typeof staffName === "string" && staffName.trim() ? " (" + staffName.trim().slice(0, 80) + ")" : "";
      const history = (Array.isArray(b.history) ? b.history : []).concat([{ at: now, by: null, action: "Check-in undone via Work OS" + staff }]).slice(-60);
      const patch = { status: "confirmed", checkedInAt: null, workosStayId: null, extraUnits: null, history, updatedAt: now, updatedBy: null };
      await sb("rpc/doc_merge", { method: "POST", body: JSON.stringify({ p_collection: "bookings", p_id: bookingId, p_patch: patch }) });
      return send(res, 200, { ok: true, booking: out(Object.assign({}, b, patch)) });
    }

    const r = await sb("rpc/workos_set_booking_status", {
      method: "POST",
      body: JSON.stringify({ p_id: bookingId, p_action: action, p_staff: typeof staffName === "string" ? staffName : "" }),
    });
    const after = r.booking ? Object.assign({ id: bookingId }, r.booking) : b;
    if (r.result === "ok" && beds) {
      await sb("rpc/doc_merge", { method: "POST", body: JSON.stringify({ p_collection: "bookings", p_id: bookingId, p_patch: beds }) });
      Object.assign(after, beds);
    }
    if (r.result === "ok") return send(res, 200, { ok: true, booking: out(after) });
    if (r.result === "already") return send(res, 200, { ok: true, already: true, booking: out(after) });
    if (r.result === "not_found") return send(res, 404, { ok: false, code: "not_found", message: "That booking isn't in the PMS." });
    return send(res, 409, { ok: false, code: "wrong_status", message: "This booking is " + String(after.status || "").replace("_", " ") + " in the PMS.", booking: out(after) });
  } catch (e) {
    console.error("[workos/booking-status]", e);
    send(res, 502, { ok: false, code: "pms_error", message: "Couldn't update the PMS right now." });
  }
};
