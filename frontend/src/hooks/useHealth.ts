import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { Health } from "../lib/types";

export type Connection = "connecting" | "online" | "degraded" | "offline";

/** Polls /health. Free hosting sleeps when idle, so the first few attempts may take a while ("waking up"). */
export function useHealth() {
  const [health, setHealth] = useState<Health | null>(null);
  const [connection, setConnection] = useState<Connection>("connecting");

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;

    const poll = async () => {
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 60_000);
      try {
        const h = await api.health(ctrl.signal);
        if (stopped) return;
        failures = 0;
        setHealth(h);
        const ready = h.llmConfigured && h.index?.state === "ready";
        setConnection(ready ? "online" : "degraded");
        timer = setTimeout(poll, ready ? 60_000 : 5_000);
      } catch {
        if (stopped) return;
        failures++;
        setConnection(failures < 4 ? "connecting" : "offline");
        timer = setTimeout(poll, Math.min(15_000, 2_000 * failures));
      } finally {
        clearTimeout(timeout);
      }
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  return { health, connection };
}
