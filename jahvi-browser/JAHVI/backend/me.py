from fastapi import APIRouter, Cookie, Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from datetime import datetime, timezone

from database import DetectionHold, User, get_db
from jwt_handler import decode_token

router = APIRouter(prefix="/api", tags=["account"])
bearer_scheme = HTTPBearer(auto_error=False)


def get_current_user(
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    access_token: str | None = Cookie(default=None),
    db: Session = Depends(get_db),
) -> User:
    token = credentials.credentials if credentials else access_token
    if token is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required")

    payload = decode_token(token, expected_type="access")
    subject = payload.get("sub")
    if not subject or not str(subject).isdigit():
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid user identity")

    user = db.get(User, int(subject))
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found")
    return user


def active_hold(db: Session, user_id: int):
    """The user's newest un-expired detection hold, if any."""
    now = datetime.now(timezone.utc)
    return (db.query(DetectionHold)
            .filter(DetectionHold.user_id == user_id, DetectionHold.status == "held",
                    DetectionHold.expires_at > now)
            .order_by(DetectionHold.expires_at.desc()).first())


@router.get("/me")
def me(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    hold = active_hold(db, user.id)
    return {
        "id": str(user.id),
        "full_name": user.full_name,
        "email": user.email,
        "credits": user.credits,
        "has_purchased": bool(user.has_purchased),
        "hold": None if hold is None else {
            "project_id": hold.project_id,
            "credits": hold.cost,
            # the page counts down to THIS moment, so changing the phone's clock changes nothing
            "expires_at": hold.expires_at.isoformat(),
            "server_now": datetime.now(timezone.utc).isoformat(),
        },
    }
