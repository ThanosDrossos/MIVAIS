"""/api/lab: sensor tokens on a Cloudflare Access login (studio/api/lab.py).

The assertion check runs without Mongo against a key set served in place of Cloudflare's.
The minting tests need Mongo.
"""
from __future__ import annotations

import contextlib
import time
import uuid

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

TEAM = "https://lab-team.cloudflareaccess.com"
AUD = "aud-tag-of-the-lab-application"
KID = "key-1"

_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
_OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def _jwks() -> dict:
    jwk = jwt.algorithms.RSAAlgorithm.to_jwk(_KEY.public_key(), as_dict=True)
    return {"keys": [{**jwk, "kid": KID, "alg": "RS256", "use": "sig"}]}


def _assertion(key=_KEY, kid: str = KID, **overrides) -> str:
    now = int(time.time())
    claims = {
        "aud": [AUD],
        "iss": TEAM,
        "email": "Coordinator@Example.org",
        "iat": now,
        "exp": now + 3600,
        "sub": "user-id",
        **overrides,
    }
    claims = {name: value for name, value in claims.items() if value is not None}
    return jwt.encode(claims, key, algorithm="RS256", headers={"kid": kid})


def _header(token: str) -> dict:
    return {"Cf-Access-Jwt-Assertion": token}


@pytest.fixture
async def client():
    from httpx import ASGITransport, AsyncClient
    from studio.main import app
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as c:
        yield c


@pytest.fixture(autouse=True)
def lab_access(monkeypatch):
    """Lab access switched on, and Cloudflare's key set served from here."""
    from studio.api import lab
    from studio.settings import get_settings
    settings = get_settings()
    monkeypatch.setattr(settings, "lab_access_team_domain", TEAM + "/")
    monkeypatch.setattr(settings, "lab_access_aud", AUD)
    monkeypatch.setattr(settings, "lab_access_emails", "")
    fetched = []

    def fetch_data(self):
        fetched.append(self.uri)
        return _jwks()

    monkeypatch.setattr(jwt.PyJWKClient, "fetch_data", fetch_data)
    lab._jwk_clients.clear()
    yield fetched
    lab._jwk_clients.clear()


class TestAssertion:
    async def test_valid_login_names_the_email(self, client, lab_access):
        r = await client.get("/api/lab/me", headers=_header(_assertion()))
        assert r.status_code == 200, r.text
        assert r.json() == {"email": "coordinator@example.org"}
        assert lab_access == [TEAM + "/cdn-cgi/access/certs"]

    async def test_off_without_settings(self, client, monkeypatch):
        from studio.settings import get_settings
        monkeypatch.setattr(get_settings(), "lab_access_aud", "")
        r = await client.get("/api/lab/me", headers=_header(_assertion()))
        assert r.status_code == 404

    async def test_missing_header(self, client):
        r = await client.get("/api/lab/me")
        assert r.status_code == 401

    @pytest.mark.parametrize(
        "token",
        [
            pytest.param(lambda: _assertion(key=_OTHER_KEY), id="other-key"),
            pytest.param(lambda: _assertion(aud=["another-app"]), id="other-audience"),
            pytest.param(lambda: _assertion(iss="https://evil.cloudflareaccess.com"), id="other-issuer"),
            pytest.param(lambda: _assertion(exp=int(time.time()) - 60), id="expired"),
            pytest.param(lambda: _assertion(exp=None), id="no-expiry"),
            pytest.param(lambda: _assertion(kid="unknown"), id="unknown-key-id"),
            pytest.param(lambda: "not-a-jwt", id="garbage"),
            pytest.param(
                lambda: jwt.encode(
                    {"aud": [AUD], "iss": TEAM, "email": "a@b.c", "exp": int(time.time()) + 60,
                     "iat": int(time.time())},
                    "shared-secret", algorithm="HS256", headers={"kid": KID},
                ),
                id="hs256",
            ),
        ],
    )
    async def test_invalid_login_is_refused(self, client, token):
        r = await client.get("/api/lab/me", headers=_header(token()))
        assert r.status_code == 401, r.text

    async def test_email_outside_the_list_is_refused(self, client, monkeypatch):
        from studio.settings import get_settings
        monkeypatch.setattr(get_settings(), "lab_access_emails", "someone@else.org, other@else.org")
        r = await client.get("/api/lab/me", headers=_header(_assertion()))
        assert r.status_code == 403
        monkeypatch.setattr(get_settings(), "lab_access_emails", "other@else.org,COORDINATOR@example.org")
        r = await client.get("/api/lab/me", headers=_header(_assertion()))
        assert r.status_code == 200

    async def test_login_without_email_is_refused(self, client):
        r = await client.get("/api/lab/me", headers=_header(_assertion(email=None)))
        assert r.status_code == 403

    async def test_admin_cookie_alone_is_not_enough(self, client):
        client.cookies.set("studio_admin", "anything")
        r = await client.post("/api/lab/sessions/0123456789abcdef01234567/sensor-tokens", json={})
        assert r.status_code == 401


@contextlib.asynccontextmanager
async def studio_db():
    from studio import db
    await db.connect()
    try:
        yield
    finally:
        await db.disconnect()


async def _session(studies_root, suffix: str, external_sensor: bool = True, participants: int = 1):
    from studio.config.loader import load_study_dir
    from studio.models import Participant, Session, Study
    cfg, _manifest, digest = load_study_dir(studies_root / "podium-smoke")
    slug = cfg.id + suffix
    study = await Study.find_one(Study.slug == slug)
    if study is None:
        study = Study(slug=slug, name=cfg.name, study_dir="podium-smoke")
    study.mode = cfg.mode
    study.va_systems = {k: v.model_dump() for k, v in cfg.va_systems.items()}
    study.primary_va_system = cfg.primary_va_system
    study.roles = [r.model_dump() for r in cfg.roles]
    study.blocks = [block.model_dump() for block in cfg.blocks]
    study.yaml_hash = digest
    study.recording = {**(study.recording or {}), "external_sensor": external_sensor}
    await study.save()
    from datetime import datetime
    session = await Session(
        study_id=study.id, status="running", va_started_at=datetime(2026, 12, 15, 14, 3, 4, 500000)
    ).insert()
    people = []
    for n in range(participants):
        people.append(
            await Participant(session_id=session.id, study_id=study.id, anon_id=f"p_lab{suffix}{n}_{uuid.uuid4().hex[:8]}").insert()
        )
    return session, people


@pytest.mark.mongo
class TestMint:
    async def test_mints_tokens_that_upload(self, client, studies_root):
        async with studio_db():
            from studio.models import AuditEntry, SensorIngestToken
            session, (participant,) = await _session(studies_root, "-labmint")
            r = await client.post(
                f"/api/lab/sessions/{session.id}/sensor-tokens",
                headers=_header(_assertion()),
                json={"labels": ["gaze-adapter", "gaze-adapter fixations"]},
            )
            assert r.status_code == 200, r.text
            body = r.json()
            assert body["participant_id"] == str(participant.id)
            assert body["va_started_at"] == "2026-12-15T14:03:04.500000+00:00"
            assert sorted(body["tokens"]) == ["gaze-adapter", "gaze-adapter fixations"]
            assert all(t.startswith("mvss_") for t in body["tokens"].values())

            rows = await SensorIngestToken.find(SensorIngestToken.session_id == session.id).to_list()
            assert {row.created_by for row in rows} == {"access:coordinator@example.org"}
            assert {row.participant_id for row in rows} == {participant.id}
            audit = await AuditEntry.find(
                AuditEntry.actor_username == "access:coordinator@example.org",
                AuditEntry.action == "sensortoken.mint",
            ).to_list()
            assert len([a for a in audit if a.meta.get("session_id") == str(session.id)]) == 2

            push = await client.post(
                "/ingest/sensor-chunk",
                headers={"Authorization": f"Bearer {body['tokens']['gaze-adapter']}"},
                json={
                    "channel": "gaze_x",
                    "unit": "screen fraction",
                    "seq": 0,
                    "batch_started_wall": "2026-12-15T14:03:05Z",
                    "samples": [{"t_wall": "2026-12-15T14:03:05.000Z", "value": 0.5}],
                },
            )
            assert push.status_code == 200, push.text

    async def test_no_labels_returns_the_binding_only(self, client, studies_root):
        async with studio_db():
            session, (participant,) = await _session(studies_root, "-labbind")
            r = await client.post(
                f"/api/lab/sessions/{session.id}/sensor-tokens",
                headers=_header(_assertion()),
                json={},
            )
            assert r.status_code == 200, r.text
            assert r.json()["participant_id"] == str(participant.id)
            assert r.json()["tokens"] == {}

    async def test_first_participant_is_chosen(self, client, studies_root):
        async with studio_db():
            session, people = await _session(studies_root, "-labtwo", participants=2)
            r = await client.post(
                f"/api/lab/sessions/{session.id}/sensor-tokens",
                headers=_header(_assertion()),
                json={"labels": ["x"]},
            )
            assert r.json()["participant_id"] == str(people[0].id)

    async def test_study_without_external_sensor_is_refused(self, client, studies_root):
        async with studio_db():
            session, _ = await _session(studies_root, "-labnosensor", external_sensor=False)
            r = await client.post(
                f"/api/lab/sessions/{session.id}/sensor-tokens",
                headers=_header(_assertion()),
                json={"labels": ["x"]},
            )
            assert r.status_code == 400

    async def test_session_without_participant(self, client, studies_root):
        async with studio_db():
            session, _ = await _session(studies_root, "-labempty", participants=0)
            r = await client.post(
                f"/api/lab/sessions/{session.id}/sensor-tokens",
                headers=_header(_assertion()),
                json={"labels": ["x"]},
            )
            assert r.status_code == 404

    async def test_bad_requests(self, client, studies_root):
        async with studio_db():
            session, _ = await _session(studies_root, "-labbad")
            url = f"/api/lab/sessions/{session.id}/sensor-tokens"
            r = await client.post(url, headers=_header(_assertion()), json={"labels": ["a", "a "]})
            assert r.status_code == 400
            r = await client.post(url, headers=_header(_assertion()), json={"labels": [str(n) for n in range(33)]})
            assert r.status_code == 400
            r = await client.post(
                "/api/lab/sessions/not-an-id/sensor-tokens", headers=_header(_assertion()), json={}
            )
            assert r.status_code == 400
            r = await client.post(
                "/api/lab/sessions/0123456789abcdef01234567/sensor-tokens",
                headers=_header(_assertion()),
                json={},
            )
            assert r.status_code == 404
