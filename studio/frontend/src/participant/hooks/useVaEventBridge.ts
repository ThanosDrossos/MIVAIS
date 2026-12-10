import { useEffect, useRef } from "react";
import { apiPost } from "../../lib/api";
import { inOrder } from "../../lib/inOrder";

// The server drops an event that arrives after its task ended, and the event that ends a task is
// the VA's last one. So events are relayed in the order the VA sent them, one after the other.
export function useVaEventBridge(iframeUrl: string | null | undefined, onRelayed?: () => void) {
  // Kept over a change of task, so that the last events of one task go out before the next one's.
  const relay = useRef(inOrder());
  useEffect(() => {
    if (!iframeUrl) return;
    let vaOrigin: string | null = null;
    try {
      vaOrigin = new URL(iframeUrl).origin;
    } catch {
      vaOrigin = null;
    }

    const handler = (ev: MessageEvent) => {
      if (vaOrigin && ev.origin !== vaOrigin) return;
      const d = ev.data as
        | { source?: string; kind?: string; event?: { type?: string }; action?: unknown }
        | undefined;
      if (!d || (d.source !== "mivais-va" && d.source !== "podium" && d.source !== "voyager")) return;
      let event: Record<string, unknown> | null = null;
      if (d.kind === "va_event" && d.event && d.event.type) event = d.event;
      else if (d.kind === "user_action" && d.action) event = { type: "user_action", action: d.action };
      if (!event) return;
      relay.current(async () => {
        try {
          await apiPost("/api/p/va/event", event);
          onRelayed?.();
        } catch {
          // network hiccup — the periodic step poll will catch up
        }
      });
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [iframeUrl, onRelayed]);
}
