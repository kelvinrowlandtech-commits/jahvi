"""
credit_packs.py
The credit packs you sell. Prices and credits live in the database (table credit_packs), never in code.
Run  python seed_packs.py  once to add the packs (it can be run again: it updates rows by name).

  price_minor        what Paystack CHARGES, always in NGN kobo  (₦500 = 50000)
  display_usd_minor  the dollar price SHOWN when the user picks USD  ($5 = 500). Display only.
  audience           'local' packs show in NGN mode, 'intl' packs show in USD mode
  credits            added to the balance; every export costs config.EXPORT_COST credits
"""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends
from sqlalchemy import Boolean, Column, DateTime, Integer, String
from sqlalchemy.orm import Session

import config
from database import Base, User, get_db
from me import get_current_user

packs_router = APIRouter(tags=["payments"])


class CreditPack(Base):
    __tablename__ = "credit_packs"

    id = Column(Integer, primary_key=True, autoincrement=True)
    currency = Column(String(3), nullable=False, default="NGN")      # what Paystack charges (NGN)
    price_minor = Column(Integer, nullable=False)
    credits = Column(Integer, nullable=False)
    name = Column(String(40), nullable=False)
    badge = Column(String(30), nullable=True)
    sort_order = Column(Integer, nullable=False, default=0)
    active = Column(Boolean, nullable=False, default=True)
    display_usd_minor = Column(Integer, nullable=True)
    audience = Column(String(8), nullable=False, default="local")    # local | intl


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


def _pack_json(pack):
    return {
        "id": pack.id,
        "name": pack.name,
        "badge": pack.badge,
        "credits": pack.credits,
        "exports": pack.credits // config.EXPORT_COST,
        "price_ngn_minor": pack.price_minor,
        "price_usd_minor": pack.display_usd_minor,
        "audience": pack.audience,
    }


@packs_router.get("/api/credit-packs")
def list_packs(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Active packs. The page shows 'local' packs in NGN mode and 'intl' packs in USD mode.
    Whatever the display currency, checkout only sends the pack id and the server charges NGN."""
    rows = (db.query(CreditPack).filter(CreditPack.active.is_(True))
            .order_by(CreditPack.sort_order, CreditPack.id).all())
    return {"credits_per_export": config.EXPORT_COST, "packs": [_pack_json(p) for p in rows]}
