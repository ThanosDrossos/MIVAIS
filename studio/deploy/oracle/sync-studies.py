"""Takes the studies of the deployed app into this Studio. Run by deploy.sh every two minutes,
inside the Studio container (python - < sync-studies.py), standard library and Studio only.

The app serves the study files of its live deployment at /api/studies, to the study key that
Studio holds as GV_STUDY_KEY. A study that Studio does not know is registered, which gives it a
join code; a changed one is checked with Studio's loader, copied into the library and over the
copy that sessions run, and reloaded, which keeps its join code and its sessions. The marker file
holds the app's answer that was taken in last, and is written only after every study went in, so
a failure is tried again on the next run. A study that the app no longer has stays in Studio.
"""

import json
import os
import shutil
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

import yaml

from studio.config.loader import StudyLoadError, load_study_dir
from studio.settings import get_settings

STUDIO = "http://127.0.0.1:8000"
ROOT = get_settings().studies_dir
MARKER = ROOT / ".app-studies"


def fetch_studies() -> tuple[dict[str, dict[str, str]], str] | None:
    """The app's studies and their tag, or None when they are the ones taken in last."""
    request = urllib.request.Request(os.environ["STUDIO_EXTERNAL_VA_BASE_URL"].rstrip("/") + "/api/studies")
    request.add_header("Cookie", f"gv_study={os.environ['GV_STUDY_KEY']}")
    if MARKER.is_file():
        request.add_header("If-None-Match", MARKER.read_text())
    try:
        with urllib.request.urlopen(request, timeout=20) as answer:
            return json.load(answer)["studies"], answer.headers["ETag"]
    except urllib.error.HTTPError as error:
        if error.code == 304:
            return None
        raise


class Admin:
    """Studio's admin API with the login of the container's environment. The cookie goes by hand:
    in production it is marked Secure, and this is http inside the container."""

    def __init__(self) -> None:
        settings = get_settings()
        self.cookie = ""
        login = {"username": settings.admin_username, "password": settings.admin_password}
        _, _, headers = self.call("POST", "/login", login)
        self.cookie = headers["Set-Cookie"].split(";", 1)[0]

    def call(self, method: str, path: str, body: dict | None = None, missing_ok: bool = False):
        request = urllib.request.Request(f"{STUDIO}/api/admin{path}", method=method)
        request.add_header("Content-Type", "application/json")
        request.add_header("Cookie", self.cookie)
        data = None if body is None else json.dumps(body).encode()
        try:
            with urllib.request.urlopen(request, data, timeout=30) as answer:
                return answer.status, json.load(answer), answer.headers
        except urllib.error.HTTPError as error:
            if missing_ok and error.code == 404:
                return 404, None, error.headers
            raise RuntimeError(f"{method} {path}: HTTP {error.code} {error.read()[:200]!r}") from error


def write_files(target: Path, files: dict[str, str]) -> None:
    for name, text in files.items():
        path = (target / name).resolve()
        if not path.is_relative_to(target.resolve()):
            raise ValueError(f"{name} leaves the study's folder")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")


def replace_dir(source: Path, target: Path) -> None:
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(source, target)


def take_in(admin: Admin, name: str, files: dict[str, str]) -> str:
    with tempfile.TemporaryDirectory() as scratch:
        checked = Path(scratch) / name
        write_files(checked, files)
        config, _, digest = load_study_dir(checked)
        if config.id != name:
            raise ValueError(f"its id is {config.id}")
        status, known, _ = admin.call("GET", f"/studies/{name}", missing_ok=True)
        if status == 200 and known["study"]["yaml_hash"] == digest:
            return f"version {config.version} already live"
        replace_dir(checked, ROOT / name)
        note = ""
        if status == 404:
            _, registered, _ = admin.call("POST", "/studies/register", {"dir_name": name})
            if registered["slug"] != name:
                raise RuntimeError(f"registered as {registered['slug']}: an old copy is in the way")
            note = f", registered with join code {registered['code']}"
        # The registered copy as the app has it, so that its digest can be compared next time.
        replace_dir(checked, ROOT / "_inuse" / name)
        admin.call("POST", f"/studies/{name}/reload")
        return f"version {config.version} live{note}"


def main() -> int:
    fetched = fetch_studies()
    if fetched is None:
        return 0
    studies, tag = fetched
    admin = Admin()
    failed = False
    for name, files in studies.items():
        try:
            print(f"{name}: {take_in(admin, name, files)}", flush=True)
        except (OSError, RuntimeError, StudyLoadError, ValueError, yaml.YAMLError) as error:
            failed = True
            print(f"{name}: not taken in: {error}", file=sys.stderr, flush=True)
    if failed:
        return 1
    MARKER.write_text(tag)
    return 0


if __name__ == "__main__":
    sys.exit(main())
