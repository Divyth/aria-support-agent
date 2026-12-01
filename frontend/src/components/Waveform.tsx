import { useEffect, useRef } from "react";

export type WavePhase = "listening" | "thinking" | "speaking";

const BARS = 40;
const COLORS: Record<WavePhase, string> = {
  listening: "#4f46e5",
  thinking: "#94a3b8",
  speaking: "#8b5cf6",
};

/**
 * Live audio waveform. While listening it visualises the real microphone signal (Web Audio AnalyserNode);
 * the browser's speech synthesis output cannot be tapped, so the agent's "speaking" wave is synthesised.
 */
export function Waveform({ analyser, phase }: { analyser: AnalyserNode | null; phase: WavePhase }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const data = new Uint8Array(analyser?.frequencyBinCount ?? 512);
    const levels = new Array<number>(BARS).fill(0);
    let raf = 0;

    const draw = (t: number) => {
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const p = phaseRef.current;
      if (p === "listening" && analyser) analyser.getByteFrequencyData(data);

      const gap = 3;
      const barW = Math.max(2, (w - gap * (BARS - 1)) / BARS);
      ctx.fillStyle = COLORS[p];
      for (let i = 0; i < BARS; i++) {
        // Mirror around the centre so the wave looks symmetric.
        const d = Math.abs(i - (BARS - 1) / 2) / (BARS / 2);
        let target: number;
        if (p === "listening") {
          const bin = Math.floor((1 - d) * data.length * 0.35);
          target = (data[bin] ?? 0) / 255;
        } else if (p === "speaking") {
          target = (0.35 + 0.35 * Math.sin(t / 110 + i * 0.6) * Math.sin(t / 370 + i * 0.25)) * (1 - d * 0.6);
          target = Math.abs(target);
        } else {
          target = 0.08 + 0.06 * Math.sin(t / 300 - i * 0.3);
        }
        levels[i] += (target - levels[i]) * 0.25;
        const bh = Math.max(3, levels[i] * h);
        const x = i * (barW + gap);
        const y = (h - bh) / 2;
        ctx.beginPath();
        ctx.roundRect(x, y, barW, bh, barW / 2);
        ctx.fill();
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [analyser]);

  return <canvas ref={canvasRef} className="h-14 w-full" aria-hidden />;
}
