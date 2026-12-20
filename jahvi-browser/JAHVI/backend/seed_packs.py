"""
seed_packs.py  -  run by hand:   python seed_packs.py
Adds / updates the credit packs by name. Safe to run again. Edit the numbers here, or straight in the
credit_packs table later. Changing a price only affects NEW checkouts (a payment copies its price when
checkout starts).

Money rules this file follows
  * Jahvi absorbs Paystack's fees, so the buyer sees one clean price.
  * Local packs are priced under ₦2,500, where Paystack waives its ₦100 flat fee (1.5% only).
  * The international pack is shown as $5 but charged in NGN. The NGN price covers Paystack's 3.9% + ₦100
    international card fee and the exchange rate. Re-check it now and then: if the naira weakens, raise it.
"""
from credit_packs import CreditPack
from database import SessionLocal, init_db

# name, price in kobo (what is CHARGED), credits, usd display (cents) or None, audience, badge, sort
PACKS = [
    ("Starter", 50_000, 20, 37, "local", None, 1),             # ₦500   -> 10 exports
    ("Creator", 150_000, 80, 110, "local", "Best value", 2),   # ₦1,500 -> 40 exports
    ("Global", 740_000, 300, 500, "intl", "International", 3), # shown $5, charged ₦7,400 -> 150 exports
]
RETIRE = ("Pro", "Studio")        # packs from the first version: hidden, never deleted


def seed():
    init_db()
    with SessionLocal() as db:
        by_name = {}
        for pack in db.query(CreditPack).order_by(CreditPack.id).all():
            by_name.setdefault(pack.name, []).append(pack)
        added = updated = 0
        for name, price, credits, usd, audience, badge, sort in PACKS:
            rows = [p for p in by_name.get(name, []) if p.currency == "NGN"]
            if rows:
                pack, extra = rows[0], rows[1:]
                for old in extra:
                    old.active = False
                updated += 1
            else:
                pack = CreditPack(name=name)
                db.add(pack)
                added += 1
            pack.currency, pack.price_minor, pack.credits = "NGN", price, credits
            pack.display_usd_minor, pack.audience, pack.badge = usd, audience, badge
            pack.sort_order, pack.active = sort, True
        for name, rows in by_name.items():                     # first-version USD rows and old names
            for pack in rows:
                if name in RETIRE or pack.currency != "NGN":
                    pack.active = False
        db.commit()
    print(f"packs: {added} added, {updated} updated")


if __name__ == "__main__":
    seed()
