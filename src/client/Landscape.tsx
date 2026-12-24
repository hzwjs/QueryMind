import { useEffect, useRef } from "react";

// Echo the dot grid in the small mark above the composer.
const signal = [2, 3, 5, 4, 6, 8, 7, 5, 3, 5, 4, 2, 1];

export function Signal() {
  return <svg className="signal" viewBox="0 0 90 56" aria-hidden="true">
    <defs>
      <linearGradient id="signal-ink" gradientUnits="userSpaceOnUse" x2="90">
        <stop stopColor="var(--tide-left)" />
        <stop offset=".5" stopColor="var(--series-green)" />
        <stop offset="1" stopColor="var(--tide-mid)" />
      </linearGradient>
    </defs>
    <g fill="url(#signal-ink)">
      {signal.map((count, i) => <g key={i} style={{ animationDelay: i * 32 + "ms" }}>
        {Array.from({ length: count }, (_, j) =>
          <circle key={j} cx={3 + i * 7} cy={28 + (j - (count - 1) / 2) * 7} r="2.5" />)}
      </g>)}
    </g>
  </svg>;
}

// A projected grid of dots. The landscape is decorative, independent of query results.
export function Landscape({ dark }: { dark: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const observer = new ResizeObserver(() => {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      const dpr = Math.min(window.devicePixelRatio, 2);
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      ctx.scale(dpr, dpr);
      const style = getComputedStyle(canvas);
      const ink = ctx.createLinearGradient(0, 0, width, 0);
      ink.addColorStop(0, style.getPropertyValue("--tide-left"));
      ink.addColorStop(.55, style.getPropertyValue("--tide-mid"));
      ink.addColorStop(1, style.getPropertyValue("--tide-right"));
      ctx.fillStyle = ink;
      const columns = Math.min(420, Math.ceil(width / 5.4));
      const rows = Math.min(68, Math.ceil(height / 5.8));
      for (let row = 0; row < rows; row++) {
        const z = row / rows;
        const radius = .72 + .46 * z;
        ctx.globalAlpha = (dark ? .64 : .52) * Math.pow(Math.sin(Math.PI * z), .7);
        ctx.beginPath();
        for (let col = -Math.ceil(columns / 2); col <= columns / 2; col++) {
          const x = .5 + (col / columns) * (1 + z * .52);
          if (x < -.01 || x > 1.01) continue;
          const edge = Math.abs(x - .5) * 2;
          const ripple = Math.sin(12 * x + 6 * z) * .1;
          const wave = Math.cos(5.9 * x + 6.5 * z) * .17;
          const y = (.77 + z * .69 - edge * (.4 + wave) - ripple) * height;
          ctx.moveTo(x * width + radius, y);
          ctx.arc(x * width, y, radius, 0, 2 * Math.PI);
        }
        ctx.fill();
      }
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [dark]);
  return <canvas className="landscape" ref={ref} aria-hidden="true" />;
}
