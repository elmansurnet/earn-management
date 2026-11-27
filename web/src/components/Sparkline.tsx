/** Inline-SVG line chart; no axes, just the shape (min/max shown as text by the caller). */
export function Sparkline({ points, width = 160, height = 32, label = 'data' }: { points: number[]; width?: number; height?: number; label?: string }) {
  const pad = 2;
  let poly = '';
  if (points.length >= 2) {
    const min = Math.min(...points);
    const span = Math.max(...points) - min;
    poly = points.map((v, i) => {
      const x = pad + (i / (points.length - 1)) * (width - 2 * pad);
      const y = span === 0 ? height / 2 : height - pad - ((v - min) / span) * (height - 2 * pad);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
  }
  return (
    <svg className="spark" role="img" aria-label={`Grafik ${label}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
      {poly && <polyline points={poly} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />}
    </svg>
  );
}
