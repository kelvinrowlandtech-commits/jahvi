"""
main.py
The one Jahvi server. It does NOT render, store or receive videos. It handles:
  accounts and credits, payments, the "brain" (beat choice, detection rules, edit plans), and it hands
  the browser engine modules to logged-in users on demand.
Run:  uvicorn main:app --port 8001
"""
import logging
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware

import beat_features
import config
from credit_packs import packs_router
from database import init_db
from devices import router as device_router
from engine_routes import router as engine_router
from login import router as login_router
from me import router as account_router
from paystack_routes import payments_router
from plan_routes import router as plan_router
from signup import router as signup_router

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()                                                    # creates tables, adds any new columns
    threading.Thread(target=beat_features.warm_up, daemon=True).start()   # so the first beat request is fast
    yield


app = FastAPI(title="Jahvi", lifespan=lifespan)

# Explicit origins are required because the login cookies use credentials.
app.add_middleware(
    CORSMiddleware,
    allow_origins=config.FRONTEND_ORIGINS,
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["*"],
)
app.add_middleware(GZipMiddleware, minimum_size=1024)           # the engine modules are large; send them compressed

for router in (plan_router, engine_router, packs_router, payments_router,
               login_router, device_router, account_router, signup_router):
    app.include_router(router)


@app.get("/health")
def health():
    return {"status": "ok"}
