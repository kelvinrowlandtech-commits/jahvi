"""
paystack_routes.py
Buying credits:   checkout  ->  Paystack page  ->  verify / webhook  ->  credits added (exactly once)

Rules that keep it safe:
  * the price and the credits ALWAYS come from the credit_packs table, never from the browser
  * credits are added only after Paystack itself confirms the payment, and only if the amount and
    currency match what we saved at checkout
  * adding the credits is one atomic database step, so a repeated webhook or a refreshed page
    can never give the credits twice
"""
import json
import logging
import os
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy import func, text
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

import config
import paystack_client as ps
from credit_packs import CreditPack, Payment
from database import SessionLocal, User, get_db
from me import get_current_user

log = logging.getLogger("jahvi.payments")
payments_router = APIRouter(tags=["payments"])


class CheckoutIn(BaseModel):
    pack_id: int


def _callback_url():
    """Where Paystack sends the buyer back. Set PAYSTACK_CALLBACK_URL on your host (your site's topup.html).
    If it is missing on a live server, use your https website from config.py instead of localhost."""
    explicit = (os.getenv("PAYSTACK_CALLBACK_URL") or "").strip()
    if explicit:
        return explicit
    if os.getenv("STAGE", "development").strip().lower() == "production":
        for origin in config.FRONTEND_ORIGINS:
            if origin.startswith("https://"):
                return f"{origin.rstrip('/')}/topup.html"
    return f"{config.FRONTEND_URL.rstrip('/')}/topup.html"


def settle(reference: str, data: dict) -> str:
    """
    Compares what Paystack says with OUR saved record and, if it all matches, adds the credits once.
    Returns: success | pending | failed | mismatch | unknown
    """
    with SessionLocal() as db:
        payment = db.query(Payment).filter(Payment.reference == reference).first()
        if payment is None:
            return "unknown"
        if payment.status == "success":
            return "success"
        if payment.status == "mismatch":
            return "mismatch"

        paystack_status = data.get("status")
        if paystack_status != "success":
            if paystack_status in ("failed", "abandoned", "reversed"):
                db.execute(text("UPDATE payments SET status='failed' WHERE reference=:r AND status='pending'"),
                           {"r": reference})
                db.commit()
                return "failed"
            return "pending"

        same_amount = data.get("amount") == payment.amount_minor
        same_currency = str(data.get("currency", "")).upper() == payment.currency
        if not (same_amount and same_currency):
            db.execute(text("UPDATE payments SET status='mismatch' WHERE reference=:r"), {"r": reference})
            db.commit()
            log.error("payment %s does not match what we saved (paid %s %s, expected %s %s)", reference,
                      data.get("amount"), data.get("currency"), payment.amount_minor, payment.currency)
            return "mismatch"

        # atomic: only the first caller flips the row, so only the first caller adds the credits
        row = db.execute(text(
            "UPDATE payments SET status='success', paid_at=now(), channel=:c "
            "WHERE reference=:r AND status IN ('pending','failed') RETURNING user_id, credits"),
            {"c": (data.get("channel") or "")[:30], "r": reference}).first()
        if row:
            db.execute(text("UPDATE users SET credits = credits + :c, has_purchased = true WHERE id = :u"),
                       {"c": row[1], "u": row[0]})
            log.info("payment %s settled: +%s credits for user %s", reference, row[1], row[0])
        db.commit()
        return "success"


@payments_router.post("/api/payments/checkout")
def checkout(body: CheckoutIn, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if not ps.is_configured():
        raise HTTPException(503, "Payments are being set up. Please try again soon.")
    pack = db.get(CreditPack, body.pack_id)
    if pack is None or not pack.active:
        raise HTTPException(404, "That pack isn't available any more. Please refresh the page.")

    recent = (db.query(func.count(Payment.id))
              .filter(Payment.user_id == user.id, Payment.status == "pending",
                      Payment.created_at > datetime.now(timezone.utc) - timedelta(minutes=10)).scalar() or 0)
    if recent >= 5:
        raise HTTPException(429, "You have a few unfinished payments. Please finish one or wait a few minutes.")

    reference = "jh_" + uuid.uuid4().hex
    payment = Payment(reference=reference, user_id=user.id, pack_id=pack.id, credits=pack.credits,
                      amount_minor=pack.price_minor, currency=pack.currency, status="pending")
    db.add(payment)
    db.commit()
    try:
        data = ps.initialize(user.email, pack.price_minor, pack.currency, reference, _callback_url(),
                             {"user_id": user.id, "pack_id": pack.id, "credits": pack.credits})
    except ps.PaystackError as exc:
        log.warning("paystack initialize failed for %s: %s", reference, exc)
        payment.status = "failed"
        db.commit()
        raise HTTPException(502, "We couldn't start the payment. Please try again in a moment.")
    return {"authorization_url": data["authorization_url"], "reference": reference}


@payments_router.get("/api/payments/verify")
def verify_payment(reference: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """The topup page calls this after Paystack sends the user back. Safe to call as often as you like."""
    payment = db.query(Payment).filter(Payment.reference == reference, Payment.user_id == user.id).first()
    if payment is None:
        raise HTTPException(404, "Payment not found.")
    status = payment.status
    credits_added = payment.credits
    if status != "success":
        try:
            status = settle(reference, ps.verify(reference))
        except ps.PaystackError:
            status = "pending"                      # Paystack unreachable: the page just asks again
    balance = db.execute(text("SELECT credits FROM users WHERE id = :u"), {"u": user.id}).scalar()
    return {"status": status, "credits_added": credits_added if status == "success" else 0, "balance": balance,
            "reference": reference}


@payments_router.post("/api/payments/webhook")
async def webhook(request: Request):
    """Paystack calls this itself when a payment succeeds, even if the user closed the page."""
    raw = await request.body()
    if not ps.valid_signature(raw, request.headers.get("x-paystack-signature", "")):
        raise HTTPException(401, "Bad signature.")
    try:
        event = json.loads(raw)
    except ValueError:
        raise HTTPException(400, "Bad body.")
    if event.get("event") == "charge.success":
        data = event.get("data") or {}
        if data.get("reference"):
            await run_in_threadpool(settle, data["reference"], data)
    return {"ok": True}


@payments_router.get("/api/payments/history")
def history(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (db.query(Payment).filter(Payment.user_id == user.id, Payment.status == "success")
            .order_by(Payment.paid_at.desc()).limit(8).all())
    return {"payments": [{"reference": p.reference, "credits": p.credits, "amount_minor": p.amount_minor,
                          "currency": p.currency, "paid_at": p.paid_at.isoformat() if p.paid_at else None}
                         for p in rows]}
