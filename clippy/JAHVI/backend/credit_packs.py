"""
credit_packs.py
The credit packs you sell. Prices and credits live in the database (table credit_packs),
never in code, so you can change them any time without a redeploy.

  price_minor = the price in the smallest unit:  ₦500 = 50000 (kobo),  $1.99 = 199 (cents)
  active      = false hides a pack (USD packs start hidden until Paystack USD is switched on)

Also defines the `payments` table (one row per purchase attempt) used by paystack_routes.py.
Run  python credit_packs.py  once to add the starter packs.
"""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends
from sqlalchemy import Boolean, Column, DateTime, Integer, String
from sqlalchemy.orm import Session

import config
from database import Base, SessionLocal, User, get_db, init_db
from me import get_current_user

packs_router = APIRouter(tags=["payments"])


class CreditPack(Base):
    __tablename__ = "credit_packs"

    id = Column(Integer, primary_key=True, autoincrement=True)
    currency = Column(String(3), nullable=False, default="NGN")      # NGN or USD
    price_minor = Column(Integer, nullable=False)
    credits = Column(Integer, nullable=False)
    name = Column(String(40), nullable=False)
    badge = Column(String(30), nullable=True)                        # e.g. "Most popular", "Best value"
    sort_order = Column(Integer, nullable=False, default=0)
    active = Column(Boolean, nullable=False, default=True)


class Payment(Base):
    __tablename__ = "payments"

    id = Column(Integer, primary_key=True, autoincrement=True)
    reference = Column(String(64), unique=True, nullable=False, index=True)
    user_id = Column(Integer, nullable=False, index=True)
    pack_id = Column(Integer, nullable=True)
    credits = Column(Integer, nullable=False)            # copied from the pack at checkout time
    amount_minor = Column(Integer, nullable=False)       # copied from the pack at checkout time
    currency = Column(String(3), nullable=False)
    status = Column(String(12), nullable=False, default="pending")   # pending | success | failed | mismatch
    channel = Column(String(30), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=lambda: datetime.now(timezone.utc))
    paid_at = Column(DateTime(timezone=True), nullable=True)


@packs_router.get("/api/credit-packs")
def list_packs(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Active packs grouped by currency; the page shows a ₦/$ switch only if there is more than one."""
    rows = (db.query(CreditPack).filter(CreditPack.active.is_(True))
            .order_by(CreditPack.sort_order, CreditPack.id).all())
    grouped = {}
    for pack in rows:
        grouped.setdefault(pack.currency, []).append({
            "id": pack.id,
            "name": pack.name,
            "badge": pack.badge,
            "credits": pack.credits,
            "exports": pack.credits // config.JOB_COST,
            "price_minor": pack.price_minor,
            "currency": pack.currency,
        })
    return {
        "credits_per_export": config.JOB_COST,
        "default_currency": "NGN" if "NGN" in grouped else next(iter(grouped), "NGN"),
        "currencies": grouped,
    }


# ---- starter packs (from your notes). USD rows start hidden: turn them on once Paystack USD is enabled ----
STARTERS = [
    # currency, price_minor, credits, name, badge, sort, active
    ("NGN", 50000, 22, "Starter", None, 1, True),
    ("NGN", 100000, 50, "Creator", None, 2, True),
    ("NGN", 150000, 82, "Pro", "Most popular", 3, True),
    ("NGN", 200000, 116, "Studio", "Best value", 4, True),
    ("USD", 199, 22, "Starter", None, 1, False),
    ("USD", 399, 50, "Creator", None, 2, False),
    ("USD", 599, 82, "Pro", "Most popular", 3, False),
    ("USD", 799, 116, "Studio", "Best value", 4, False),
]


def seed_packs():
    init_db()
    with SessionLocal() as db:
        have = {(p.currency, p.credits) for p in db.query(CreditPack).all()}
        added = 0
        for currency, price, credits, name, badge, sort, active in STARTERS:
            if (currency, credits) in have:
                continue
            db.add(CreditPack(currency=currency, price_minor=price, credits=credits, name=name,
                              badge=badge, sort_order=sort, active=active))
            added += 1
        db.commit()
    print(f"added {added} pack(s)")


if __name__ == "__main__":
    seed_packs()
