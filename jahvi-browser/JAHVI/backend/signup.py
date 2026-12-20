"""
signup.py
Signup endpoint.

Security notes:
- No IP address is read or stored (many mobile users share one IP).
- A device is two random server-issued UUIDs (cookie + localStorage). Up to MAX_SIGNUPS_PER_DEVICE accounts
  may be created per device; the count and the insert happen in one transaction under a per-device lock.
- Passwords are hashed with Argon2; the plaintext never touches the database.
"""

import re
import uuid

from argon2 import PasswordHasher
from argon2.exceptions import HashingError
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, field_validator
from sqlalchemy.orm import Session

import config
from database import DEFAULT_CREDITS, User, get_db
from devices import lock_device, resolve_device, set_device_cookie
from jwt_handler import create_access_token, create_refresh_token

router = APIRouter(prefix="/auth", tags=["auth"])

ph = PasswordHasher()


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------

class SignupRequest(BaseModel):
    full_name: str
    email: str
    password: str
    device_id: str = ""      # the localStorage copy of the device UUID (may be empty)

    @field_validator("full_name")
    @classmethod
    def validate_full_name(cls, v: str) -> str:
        v = v.strip()
        if len(v) < 2 or len(v) > 120:
            raise ValueError("Full name must be between 2 and 120 characters")
        return v

    @field_validator("email")
    @classmethod
    def validate_email(cls, v: str) -> str:
        v = v.strip().lower()
        # Deliberately simple, strict-enough format check — no disposable-
        # domain blocklist for MVP; the per-device limit is the spam
        # defense for now.
        email_pattern = r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$"
        if len(v) > 255 or not re.match(email_pattern, v):
            raise ValueError("Enter a valid email address")
        return v

    @field_validator("password")
    @classmethod
    def validate_password(cls, v: str) -> str:
        if len(v) < 8:
            raise ValueError("Password must be at least 8 characters")
        if not re.search(r"[A-Za-z]", v) or not re.search(r"[0-9]", v):
            raise ValueError("Password must contain at least one letter and one number")
        return v

    @field_validator("device_id")
    @classmethod
    def validate_device_id(cls, v: str) -> str:
        return (v or "").strip()[:128]


class UserOut(BaseModel):
    id: str
    full_name: str
    email: str
    credits: int


class SignupResponse(BaseModel):
    user: UserOut
    access_token: str | None = None
    token_type: str = "bearer"
    device_id: str | None = None      # the page re-saves this in localStorage


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

LIMIT_MESSAGE = ("Too many accounts have been created on this device. "
                 "Contact support if this is a mistake.")


@router.post("/signup", response_model=SignupResponse, status_code=status.HTTP_201_CREATED)
def signup(payload: SignupRequest, request: Request, response: Response, db: Session = Depends(get_db)):
    existing = db.query(User).filter(User.email == payload.email).first()
    if existing:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Email already registered")

    try:
        password_hash = ph.hash(payload.password)
    except HashingError:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Could not process password")

    device = resolve_device(db, request.cookies.get(config.DEVICE_COOKIE), payload.device_id)
    lock_device(db, device)                       # serialise signups for this device
    if device.signups >= config.MAX_SIGNUPS_PER_DEVICE:
        db.commit()                               # keep the (possibly new) device record
        set_device_cookie(request, response, device)
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=LIMIT_MESSAGE)

    userid = uuid.uuid4()
    user = User(user_id=userid, full_name=payload.full_name, email=payload.email,
                password_hash=password_hash, credits=config.FREE_SIGNUP_CREDITS)
    db.add(user)
    device.signups += 1
    db.commit()
    db.refresh(user)
    db.refresh(device)

    access_token = create_access_token(str(user.id))
    refresh_token = create_refresh_token(str(user.id))
    is_https = request.headers.get("origin", "").startswith("https://") or request.url.scheme == "https"
    samesite = "none" if is_https else "lax"
    response.set_cookie(key="refresh_token", value=refresh_token, httponly=True, secure=is_https,
                        samesite=samesite, max_age=60 * 60 * 24 * 7, path="/auth")
    response.set_cookie(key="access_token", value=access_token, httponly=True, secure=is_https,
                        samesite=samesite, max_age=60 * 60, path="/")
    set_device_cookie(request, response, device)

    return SignupResponse(
        user=UserOut(id=str(user.id), full_name=user.full_name, email=user.email, credits=user.credits),
        device_id=device.local_id,
    )
