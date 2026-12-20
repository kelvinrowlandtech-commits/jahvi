"""
paystack_client.py
A thin wrapper around Paystack's API. Nothing here touches your database.
The secret key is read from the PAYSTACK_SECRET_KEY environment variable (never put it in code).
"""
import hashlib
import hmac
import os

import requests

BASE_URL = "https://api.paystack.co"
TIMEOUT = 20


class PaystackError(Exception):
    pass


def secret_key():
    return os.getenv("PAYSTACK_SECRET_KEY", "").strip()


def is_configured():
    return bool(secret_key())


def _headers():
    return {"Authorization": f"Bearer {secret_key()}", "Content-Type": "application/json"}


def _answer(response):
    try:
        body = response.json()
    except ValueError:
        raise PaystackError("Paystack sent an answer we couldn't read.")
    if not body.get("status"):
        raise PaystackError(body.get("message") or "Paystack refused the request.")
    return body.get("data") or {}


def initialize(email, amount_minor, currency, reference, callback_url, metadata=None):
    """Starts a payment. Returns Paystack's data: authorization_url, access_code, reference."""
    try:
        response = requests.post(
            f"{BASE_URL}/transaction/initialize",
            json={"email": email, "amount": int(amount_minor), "currency": currency,
                  "reference": reference, "callback_url": callback_url, "metadata": metadata or {}},
            headers=_headers(), timeout=TIMEOUT)
    except requests.RequestException:
        raise PaystackError("Could not reach Paystack.")
    return _answer(response)


def verify(reference):
    """Asks Paystack what really happened to a payment. Returns its data (status, amount, currency...)."""
    try:
        response = requests.get(f"{BASE_URL}/transaction/verify/{reference}", headers=_headers(), timeout=TIMEOUT)
    except requests.RequestException:
        raise PaystackError("Could not reach Paystack.")
    return _answer(response)


def valid_signature(raw_body: bytes, signature: str) -> bool:
    """Webhook check: Paystack signs the raw body with your secret key (HMAC-SHA512)."""
    if not is_configured():
        return False
    expected = hmac.new(secret_key().encode(), raw_body, hashlib.sha512).hexdigest()
    return hmac.compare_digest(expected, (signature or "").strip())
