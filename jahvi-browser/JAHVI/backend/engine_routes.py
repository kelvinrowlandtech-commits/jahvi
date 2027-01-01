"""
engine_routes.py - the browser engine is NOT part of the public site. Each module (song analysis, headshot
detection, export) is a built JavaScript file kept in engine_dist/ and handed only to a logged-in user, only
when they tap the matching button. It is never cached on disk by the browser.
"""
from fastapi import APIRouter, Depends, HTTPException, Response

import config
from database import User
from me import get_current_user

router = APIRouter(prefix="/api/engine", tags=["engine"])
MODULES = ("analyze", "detect", "export")


@router.get("/{name}")
def get_module(name: str, user: User = Depends(get_current_user)):
    if name not in MODULES:
        raise HTTPException(404, "Not found.")
    path = config.ENGINE_DIR / f"{name}.js"
    if not path.is_file():
        raise HTTPException(503, "This tool isn't available right now. Please try again later.")
    return Response(content=path.read_bytes(), media_type="text/javascript",
                    headers={"Cache-Control": "no-store, max-age=0", "X-Content-Type-Options": "nosniff"})
