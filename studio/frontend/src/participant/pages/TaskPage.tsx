import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { apiGet, apiPost, ApiError } from "../../lib/api";
import { useT } from "../../lib/i18n";
import type { TaskPageResponse, TaskStep } from "../../lib/types";
import { AudioIndicator } from "../components/AudioIndicator";
import { BiometricIndicator } from "../components/BiometricIndicator";
import { CohortWaitingBanner } from "../components/CohortWaitingBanner";
import { FullscreenGate } from "../components/FullscreenGate";
import { TaskAnswerForm, type AnswerValue } from "../components/TaskAnswerForm";
import { TaskStepsList } from "../components/TaskStepsList";
import { WizardPanel } from "../components/WizardPanel";
import { useAudioRecorder } from "../hooks/useAudioRecorder";
import { useHeartRateMonitor } from "../hooks/useHeartRateMonitor";
import { useMultiplayerTaskSync } from "../hooks/useMultiplayerTaskSync";
import { useTaskSteps } from "../hooks/useTaskSteps";
import { useVaEventBridge } from "../hooks/useVaEventBridge";
import { InterruptedView } from "./InterruptedPage";
import "../../styles/task.css";

/**
 * What the VA's frame may use. The local network names let an online VA read a sensor's live stream
 * on the participant's own computer (an eye tracker's adapter on 127.0.0.1): without them, Chrome
 * denies it at once and never asks. Both names, as Chrome versions differ in which one they read.
 */
const VA_FRAME_ALLOW = "fullscreen; camera; local-network-access; loopback-network";

/** The value at a dotted path of the event, as the server's auto-check reads it; undefined if missing. */
function pathValue(root: unknown, path: string): unknown {
  let current = root;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object" || !(part in current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * The answer of a task in the full layout: the newest VA event that matches the auto_check_on of a
 * required step, without its `type` and `t` (as the server keeps an event's meta), so that the
 * task's `next:` rules can branch on what the VA reported when it finished. Matching follows the
 * server's auto-check: same type, and every `meta` path equal (plain values only). "" without one.
 */
function completingEvent(steps: TaskStep[], events: Record<string, unknown>[]): Record<string, unknown> | "" {
  const triggers = steps.filter((s) => s.required && s.auto_check_on?.event_type).map((s) => s.auto_check_on!);
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const matches = triggers.some(
      (trigger) =>
        event.type === trigger.event_type &&
        Object.entries(trigger.meta ?? {}).every(([path, expected]) => pathValue(event, path) === expected),
    );
    if (!matches) continue;
    return Object.fromEntries(Object.entries(event).filter(([key]) => key !== "type" && key !== "t"));
  }
  return "";
}

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const r = seconds % 60;
  return m > 0 ? `${m}:${String(r).padStart(2, "0")}` : `${r}s`;
}

export function TaskPage() {
  const navigate = useNavigate();
  const t = useT();
  const [data, setData] = useState<TaskPageResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const currentAnswerRef = useRef<AnswerValue>(null);

  const load = useCallback(async () => {
    const res = await apiGet<TaskPageResponse>("/api/p/task");
    if (res.next) {
      navigate(res.next, { replace: true });
      return;
    }
    setData(res);
  }, [navigate]);

  useEffect(() => {
    load();
  }, [load]);

  const task = data?.task;
  const study = data?.study;
  const ui = data?.ui ?? {};
  const audioMode = (study?.recording?.audio as string | undefined) ?? "none";
  const audioRecorder = useAudioRecorder(data && !data.interrupted ? audioMode : undefined);
  const biometricEnabled = !!study?.recording?.biometric;
  const heartRate = useHeartRateMonitor();

  const { checked: checkedSteps, checkedTask, toggle: toggleStep, refresh: refreshSteps } = useTaskSteps(task?.id);
  // The VA's events of the task on screen, oldest first (see completingEvent).
  const vaEvents = useRef<{ task: string | undefined; events: Record<string, unknown>[] }>({ task: undefined, events: [] });
  const taskId = task?.id;
  const keepVaEvent = useCallback(
    (event: Record<string, unknown>) => {
      if (vaEvents.current.task !== taskId) vaEvents.current = { task: taskId, events: [] };
      vaEvents.current.events.push(event);
    },
    [taskId],
  );
  useVaEventBridge(data?.iframe_url, refreshSteps, keepVaEvent);

  // ui.va_layout "full": the VA's frame alone fills the window (see UIConfig.va_layout).
  const requiredSteps = (task?.task_steps || []).filter((s) => s.required).map((s) => s.id);
  const fullVa =
    ui.va_layout === "full" &&
    !!data?.iframe_url &&
    task?.type === "va_interaction" &&
    task.answer?.type !== "text" &&
    requiredSteps.length > 0;
  const cohortEtaSeconds = useMultiplayerTaskSync(study?.mode === "multiplayer", data?.task_index, load);

  const handleSubmit = useCallback(
    // A va_interaction task's answer may be any JSON (the server's TaskSubmitRequest), so the
    // value is wider than the answer form's.
    async (action: "submit" | "skip" | "timeout", value: AnswerValue | Record<string, unknown>) => {
      setBusy(true);
      setSubmitError(null);
      try {
        const body: Record<string, unknown> = { action };
        if (action !== "skip") body.value = value;
        await apiPost("/api/p/task", body);
        await load();
      } catch (err) {
        setSubmitError(err instanceof ApiError ? err.message : "Something went wrong.");
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  // In the full layout there is no button: the task is submitted once, as soon as the server says
  // that every required step of this task is ticked, with the VA event that ticked it as the
  // answer. A failed submit is offered again by hand, with the same answer.
  const autoSubmitted = useRef<string | null>(null);
  const autoAnswer = useRef<Record<string, unknown> | "">("");
  const allRequiredChecked = requiredSteps.every((id) => checkedSteps.has(id));
  useEffect(() => {
    if (!fullVa || !task || busy || autoSubmitted.current === task.id) return;
    if (checkedTask !== task.id || !allRequiredChecked) return;
    autoSubmitted.current = task.id;
    autoAnswer.current = completingEvent(task.task_steps || [], vaEvents.current.task === task.id ? vaEvents.current.events : []);
    void handleSubmit("submit", autoAnswer.current);
  }, [fullVa, task, busy, checkedTask, allRequiredChecked, handleSubmit]);

  useEffect(() => {
    const secs = task?.timer_seconds;
    if (!ui.show_timer || !secs) {
      setRemaining(null);
      return;
    }
    setRemaining(secs);
    const tick = window.setInterval(() => {
      setRemaining((r) => {
        if (r === null) return null;
        const next = r - 1;
        if (next <= 0) {
          window.clearInterval(tick);
          handleSubmit("timeout", currentAnswerRef.current);
          return 0;
        }
        return next;
      });
    }, 1000);
    return () => window.clearInterval(tick);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id]);

  useEffect(() => {
    const handler = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", handler);
    return () => document.removeEventListener("fullscreenchange", handler);
  }, []);

  function toggleFullscreen() {
    if (!stageRef.current) return;
    if (!document.fullscreenElement) stageRef.current.requestFullscreen?.();
    else document.exitFullscreen?.();
  }

  if (!data) return null;
  if (data.interrupted) return <InterruptedView />;
  if (!task || !study) return null;

  if (fullVa) {
    return (
      <div className="va-full">
        <AudioIndicator state={audioRecorder.state} queuedCount={audioRecorder.queuedCount} />
        {biometricEnabled && <BiometricIndicator status={heartRate.status} bpm={heartRate.bpm} />}
        {data.waiting_for_cohort && <CohortWaitingBanner secondsRemaining={cohortEtaSeconds} />}
        <iframe className="va-full-frame" id="va-iframe" src={data.iframe_url ?? undefined} title={t("Visual Analytics System")} allow={VA_FRAME_ALLOW} />
        {submitError && (
          <div className="va-full-error" role="alert">
            <span>{t(submitError)}</span>
            <button type="button" className="btn primary" disabled={busy} onClick={() => handleSubmit("submit", autoAnswer.current)}>
              {t("Try again")}
            </button>
          </div>
        )}
        {data.is_wizard && <WizardPanel />}
        <FullscreenGate required={!!ui.require_fullscreen} />
      </div>
    );
  }

  const isVa = !!(data.iframe_url && (task.type === "va_interaction" || task.with_va));
  const totalTasks = data.total_tasks ?? 1;
  const taskIndex = data.task_index ?? 0;
  const stepsVisible = !!ui.task_steps_visible && !!task.task_steps?.length;

  const stepsList = task.task_steps ? (
    <TaskStepsList steps={task.task_steps} checked={checkedSteps} onToggle={toggleStep} />
  ) : null;

  const promptBody = (
    <div className="prose small" dangerouslySetInnerHTML={{ __html: (task.type === "info_screen" ? task.body_html : task.prompt_html) || "" }} />
  );

  const taskVideo = task.type === "info_screen" && task.video_url ? (
    <video className="task-video" src={task.video_url} controls preload="metadata" style={{ width: "100%", borderRadius: 8, marginBottom: 14 }} />
  ) : null;

  const answerForm = (
    <TaskAnswerForm
      key={task.id}
      task={task}
      checkedSteps={checkedSteps}
      busy={busy}
      onSubmit={handleSubmit}
      onAnswerChange={(v) => {
        currentAnswerRef.current = v;
      }}
    />
  );

  return (
    <div>
      <AudioIndicator state={audioRecorder.state} queuedCount={audioRecorder.queuedCount} />
      {biometricEnabled && <BiometricIndicator status={heartRate.status} bpm={heartRate.bpm} />}
      <div className={`task-shell ${isVa ? "is-va" : ""}`}>
        {data.waiting_for_cohort && <CohortWaitingBanner secondsRemaining={cohortEtaSeconds} />}

        <header className="task-bar">
          {!!ui.show_progress_bar && (
            <div className="progress">
              <span className="progress-label muted small">
                {t("Task {n} of {total}", { n: taskIndex + 1, total: totalTasks })}
              </span>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${Math.floor(((taskIndex + 1) / totalTasks) * 100)}%` }} />
              </div>
            </div>
          )}
          <div className="task-bar-actions">
            {remaining !== null && (
              <div className={`timer ${remaining <= 10 ? "warning" : ""}`}>
                <span className="timer-value">{formatTimer(Math.max(remaining, 0))}</span>
              </div>
            )}
            {isVa && (
              <button type="button" className="btn ghost" title={t("Fullscreen the VA system")} onClick={toggleFullscreen}>
                <span className="icon">⤢</span> {t("Fullscreen")}
              </button>
            )}
          </div>
        </header>

        {submitError && (
          <div className="alert error" style={{ margin: "12px 22px" }}>
            {t(submitError)}
          </div>
        )}

        {isVa ? (
          <div className="va-body">
            <div className={`va-stage ${isFullscreen ? "is-fullscreen" : ""}`} id="va-stage" ref={stageRef}>
              <iframe className="va-iframe" id="va-iframe" src={data.iframe_url ?? undefined} title={t("Visual Analytics System")} allow={VA_FRAME_ALLOW} />
            </div>
            <aside className="va-side">
              <div className="va-side-scroll">
                <p className="task-eyebrow">{task.id}</p>
                {taskVideo}
                {promptBody}
                {answerForm}
                {stepsVisible && (
                  <section className="va-side-steps">
                    <h4>{t("Steps")}</h4>
                    {stepsList}
                  </section>
                )}
              </div>
            </aside>
          </div>
        ) : (
          <div className="task-body classic">
            <section className="task-prompt">
              <p className="task-eyebrow">{task.id}</p>
              {taskVideo}
              {promptBody}
            </section>
            <section className="task-main">{answerForm}</section>
            {stepsVisible && (
              <aside className="task-steps">
                <h3>{t("Steps")}</h3>
                {stepsList}
              </aside>
            )}
          </div>
        )}
      </div>

      {data.is_wizard && <WizardPanel />}
      <FullscreenGate required={!!ui.require_fullscreen} />
    </div>
  );
}
