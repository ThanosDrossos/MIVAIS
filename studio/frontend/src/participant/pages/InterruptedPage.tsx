import { Link } from "react-router-dom";
import { useT } from "../../lib/i18n";
import { ParticipantCard } from "../components/ParticipantCard";

export function InterruptedView() {
  const t = useT();
  return (
    <ParticipantCard centered>
      <div className="p-icon-circle warn">
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="10" />
          <path d="M12 8v5M12 16h.01" />
        </svg>
      </div>
      <h1 style={{ marginTop: 0 }}>{t("This session was interrupted")}</h1>
      <p>
        {t(
          "The study platform restarted while your session was active, and the visual analytics system did not survive. Your answers so far have been kept.",
        )}
      </p>
      <p className="muted small" style={{ marginTop: 12 }}>
        {t("Ask your researcher for a new access code to start a fresh session.")}
      </p>
      <Link to="/" className="btn primary" style={{ marginTop: 18 }}>
        {t("Back to start")}
      </Link>
    </ParticipantCard>
  );
}
