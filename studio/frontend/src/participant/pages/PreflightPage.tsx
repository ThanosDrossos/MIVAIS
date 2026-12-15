import { useEffect, useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { apiGet } from "../../lib/api";
import { useT } from "../../lib/i18n";
import type { PreflightResponse } from "../../lib/types";
import { ParticipantCard } from "../components/ParticipantCard";

type CheckState = boolean | null; 

function CheckItem({
  ok,
  label,
  okLabel,
  failLabel,
}: {
  ok: CheckState;
  label: string;
  okLabel: string;
  failLabel: string;
}) {
  const t = useT();
  const cls = ok === null ? "" : ok ? "ok" : "fail";
  const status = ok === null ? t("checking…") : ok ? okLabel : failLabel;
  return (
    <li className={`check ${cls}`}>
      <span className="dot" />
      <span className="lbl">{label}</span>
      <span className="status">{status}</span>
    </li>
  );
}

export function PreflightPage() {
  const { code = "" } = useParams();
  const { search } = useLocation();
  const t = useT();
  const [data, setData] = useState<PreflightResponse | null>(null);
  const [browserOk, setBrowserOk] = useState<CheckState>(null);
  const [micState, setMicState] = useState<CheckState>(null);

  useEffect(() => {
    apiGet<PreflightResponse>(`/api/p/preflight/${encodeURIComponent(code)}`).then(setData);
  }, [code]);

  useEffect(() => {
    setBrowserOk(typeof window.fetch === "function" && typeof window.WebSocket === "function");
  }, []);

  useEffect(() => {
    if (!data?.audio_required) return;
    let cancelled = false;
    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
        if (!cancelled) setMicState(true);
      } catch {
        if (!cancelled) setMicState(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [data?.audio_required]);

  if (!data) {
    return (
      <ParticipantCard wide>
        <p className="muted">{t("Loading…")}</p>
      </ParticipantCard>
    );
  }

  return (
    <ParticipantCard wide>
      <p className="muted small p-eyebrow">{t("System check")}</p>
      <h1 style={{ marginTop: 4 }}>{data.study?.name ?? t("Join a study")}</h1>
      <p className="muted">{t("Before you join, we'll verify a few things your browser needs.")}</p>

      <ul className="check-list">
        <CheckItem
          ok={data.valid_code}
          label={t("Access code")}
          okLabel={t("valid")}
          failLabel={t("invalid or expired")}
        />
        <CheckItem
          ok={browserOk}
          label={t("Browser support")}
          okLabel={t("ok")}
          failLabel={t("fetch/WebSocket missing")}
        />
        {data.audio_required && (
          <CheckItem
            ok={micState}
            label={t("Microphone permission")}
            okLabel={t("granted")}
            failLabel={t("denied or unavailable")}
          />
        )}
      </ul>

      <div style={{ display: "flex", gap: 10 }}>
        <Link
          to={`/s/${code}${search}`}
          className="btn primary"
          aria-disabled={!data.valid_code}
          onClick={(e) => {
            if (!data.valid_code) e.preventDefault();
          }}
        >
          {t("Continue to study →")}
        </Link>
        <Link to="/" className="btn ghost">
          {t("Back")}
        </Link>
      </div>
    </ParticipantCard>
  );
}
