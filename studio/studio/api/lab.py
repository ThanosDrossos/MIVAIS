"""Sensor tokens for a lab computer that signed in to Cloudflare Access instead of Studio.

A gaze adapter on a shared lab computer needs two things per session: the session's participant
and start time, and sensor tokens to upload with. Through the admin API both take Studio's admin
login, which opens all of Studio. This router gives only those two things, to whoever passed the
Cloudflare Access application in front of ``/api/lab``. Cloudflare forwards its signed assertion
of that sign-in in ``Cf-Access-Jwt-Assertion``. The route checks the assertion's signature
against the team's public keys, its audience (the application's AUD tag), its issuer and, when a
list is set, the e-mail address. The tokens are the admin API's own: one session and
participant, upload only, revocable on the session page, and logged in the audit log under
``access:<e-mail>``.

Off (404) unless STUDIO_LAB_ACCESS_TEAM_DOMAIN and STUDIO_LAB_ACCESS_AUD are set.
"""

from __future__ import annotations

import asyncio
from datetime import timezone

import jwt
from beanie import PydanticObjectId
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from studio.models import Participant, Session, Study
from studio.settings import get_settings

router = APIRouter(prefix="/api/lab", tags=["lab"])

ASSERTION_HEADER = "Cf-Access-Jwt-Assertion"
MAX_LABELS = 32
LABEL_MAX_CHARS = 80

_jwk_clients: dict[str, jwt.PyJWKClient] = {}


def _signing_key(token: str, team_domain: str):
    """The team's public key that signed this assertion. PyJWT keeps the key set for five
    minutes and fetches it again for a key id it does not know (Cloudflare rotates its keys)."""
    client = _jwk_clients.get(team_domain)
    if client is None:
        client = jwt.PyJWKClient(f"{team_domain}/cdn-cgi/access/certs", lifespan=300)
        _jwk_clients[team_domain] = client
    return client.get_signing_key_from_jwt(token).key


async def access_identity(request: Request) -> str:
    """The e-mail address of the Cloudflare Access sign-in behind this request, or an error."""
    settings = get_settings()
    team = settings.lab_access_team_domain.strip().rstrip("/")
    audience = settings.lab_access_aud.strip()
    if not team or not audience:
        raise HTTPException(404, "Not Found")
    token = request.headers.get(ASSERTION_HEADER, "")
    if not token:
        raise HTTPException(401, "A Cloudflare Access login is required")
    try:
        key = await asyncio.to_thread(_signing_key, token, team)
    except jwt.PyJWKClientConnectionError:
        raise HTTPException(503, "Cloudflare's keys could not be fetched; try again")
    except jwt.PyJWTError:
        raise HTTPException(401, "The Cloudflare Access login is not valid")
    try:
        claims = jwt.decode(
            token,
            key,
            algorithms=["RS256"],
            audience=audience,
            issuer=team,
            options={"require": ["exp", "iat", "aud", "iss"]},
        )
    except jwt.PyJWTError:
        raise HTTPException(401, "The Cloudflare Access login is not valid")
    email = str(claims.get("email") or "").strip().lower()
    allowed = {
        e.strip().lower() for e in settings.lab_access_emails.split(",") if e.strip()
    }
    if not email or (allowed and email not in allowed):
        raise HTTPException(403, "This login may not mint sensor tokens")
    return email


class LabIdentity(BaseModel):
    email: str


class LabTokensRequest(BaseModel):
    labels: list[str] = []


class LabTokensResponse(BaseModel):
    participant_id: str
    # The moment the session's first embedded task opened, in UTC, or None before that.
    va_started_at: str | None
    # The raw tokens by label, returned once, as by the admin API.
    tokens: dict[str, str]


@router.get("/me", response_model=LabIdentity)
async def lab_me(request: Request) -> LabIdentity:
    """Who the Cloudflare Access login belongs to: a check for the lab computer's start script."""
    return LabIdentity(email=await access_identity(request))


@router.post("/sessions/{session_id}/sensor-tokens", response_model=LabTokensResponse)
async def lab_sensor_tokens(
    request: Request, session_id: str, body: LabTokensRequest
) -> LabTokensResponse:
    email = await access_identity(request)
    labels = [label.strip()[:LABEL_MAX_CHARS] for label in body.labels if label.strip()]
    if len(labels) > MAX_LABELS:
        raise HTTPException(400, f"At most {MAX_LABELS} labels")
    if len(set(labels)) != len(labels):
        raise HTTPException(400, "Labels must differ")
    try:
        sid = PydanticObjectId(session_id)
    except Exception:
        raise HTTPException(400, "Invalid session id")
    session = await Session.get(sid)
    if session is None:
        raise HTTPException(404, "Session not found")
    study = await Study.get(session.study_id)
    if study is None:
        raise HTTPException(404, "Study not found")
    if not (study.recording or {}).get("external_sensor", False):
        raise HTTPException(400, "External sensor streaming is disabled for this study")
    participants = (
        await Participant.find(Participant.session_id == sid)
        .sort("+joined_at")
        .to_list()
    )
    if not participants:
        raise HTTPException(404, "The session has no participant")
    participant = participants[0]

    from studio.api.admin import _audit
    from studio.models import SensorIngestToken
    from studio.models.api_key import hash_token, mint_token

    actor = f"access:{email}"
    tokens: dict[str, str] = {}
    for label in labels:
        token = mint_token(prefix="mvss_")
        row = SensorIngestToken(
            session_id=sid,
            participant_id=participant.id,
            label=label,
            token_hash=hash_token(token),
            prefix=token[:12],
            created_by=actor,
        )
        await row.insert()
        await _audit(
            actor,
            "sensortoken.mint",
            "sensor_ingest_token",
            str(row.id),
            {
                "label": label,
                "session_id": session_id,
                "participant_id": str(participant.id),
                "via": "cloudflare-access",
            },
        )
        tokens[label] = token

    started = session.va_started_at
    if started is not None and started.tzinfo is None:
        started = started.replace(tzinfo=timezone.utc)
    return LabTokensResponse(
        participant_id=str(participant.id),
        va_started_at=started.isoformat() if started is not None else None,
        tokens=tokens,
    )
