"""
devices.py
A "device" is nothing more than two random UUIDs the server hands out and the browser keeps:
  * an HttpOnly cookie  (name: config.DEVICE_COOKIE)  -> Device.id
  * a localStorage copy                               -> Device.local_id
No screen size, hardware or browser details are ever read. Only ids the server itself issued count; an
id the browser makes up is ignored (treated as a new device).
"""
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session

import config
from database import Device, get_db

router = APIRouter(prefix="/auth", tags=["auth"])


def _now():
    return datetime.now(timezone.utc)


def _clean(value):
    value = (value or "").strip()
    return value if 8 <= len(value) <= 64 else ""


def resolve_device(db: Session, cookie_id: str, local_id: str, create: bool = True):
    """
    Finds the device record from the cookie id and/or the localStorage id.
      both valid and the same record -> that record
      both valid, different records  -> merged into the cookie's record (the higher signup count wins)
      only one valid                 -> that record (the missing id is handed back to the browser)
      none valid                     -> a new record (if create)
    The caller commits.
    """
    cookie_id, local_id = _clean(cookie_id), _clean(local_id)
    by_cookie = db.get(Device, cookie_id) if cookie_id else None
    by_local = db.query(Device).filter(Device.local_id == local_id).first() if local_id else None

    if by_cookie and by_local and by_cookie.id != by_local.id:
        by_cookie.signups = max(by_cookie.signups, by_local.signups)
        db.delete(by_local)
        db.flush()
        device = by_cookie
    else:
        device = by_cookie or by_local
    if device is None:
        if not create:
            return None
        device = Device(id=str(uuid.uuid4()), local_id=str(uuid.uuid4()), signups=0)
        db.add(device)
        db.flush()
    device.last_seen = _now()
    return device


def lock_device(db: Session, device: Device):
    """Serialises signups for one device so two requests can't both slip under the limit."""
    if db.bind.dialect.name == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(hashtext(:k))"), {"k": f"device:{device.id}"})
        db.refresh(device)


def set_device_cookie(request: Request, response: Response, device: Device):
    is_https = request.headers.get("origin", "").startswith("https://") or request.url.scheme == "https"
    response.set_cookie(
        key=config.DEVICE_COOKIE, value=device.id, httponly=True, secure=is_https,
        samesite="none" if is_https else "lax", max_age=60 * 60 * 24 * config.DEVICE_COOKIE_DAYS, path="/")


class DeviceIdResponse(BaseModel):
    device_id: str          # the localStorage copy; the page stores it and sends it back at signup


@router.get("/device-id", response_model=DeviceIdResponse)
def issue_device_id(request: Request, response: Response, local: str = "", db: Session = Depends(get_db)):
    """Called by the signup page once. Sets the cookie and returns the id to keep in localStorage."""
    device = resolve_device(db, request.cookies.get(config.DEVICE_COOKIE), local)
    db.commit()
    set_device_cookie(request, response, device)
    return DeviceIdResponse(device_id=device.local_id)
