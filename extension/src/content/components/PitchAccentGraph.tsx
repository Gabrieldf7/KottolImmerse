import { getPitchPattern, splitIntoMorae } from "../../core/pitchAccent";

interface PitchAccentGraphProps {
  reading: string;
  pitch: number[];
}

export function PitchAccentGraph({ reading, pitch }: PitchAccentGraphProps) {
  if (!reading || pitch.length === 0) {
    return null;
  }

  const morae = splitIntoMorae(reading);
  if (morae.length === 0) {
    return null;
  }

  const downstep = pitch[0];
  const pattern = getPitchPattern(morae.length, downstep);
  const stepWidth = 24;
  const padX = 14;
  const highY = 10;
  const lowY = 26;
  const totalNodes = morae.length + 1;
  const svgWidth = padX * 2 + (totalNodes - 1) * stepWidth;

  const allLevels = [...pattern.levels, pattern.particleLevel];
  const coords = allLevels.map((lvl, idx) => ({
    x: padX + idx * stepWidth,
    y: lvl === "H" ? highY : lowY,
    isParticle: idx === morae.length,
    label: idx < morae.length ? morae[idx] : "",
  }));

  const polylinePoints = coords.map((c) => `${c.x},${c.y}`).join(" ");

  return (
    <div class="koto-pitch-wrap">
      <svg
        width={svgWidth}
        height={46}
        viewBox={`0 0 ${svgWidth} 46`}
        class="koto-pitch-svg"
      >
        <polyline
          fill="none"
          stroke="#5f5f66"
          stroke-width="1.5"
          points={polylinePoints}
        />
        {coords.map((pt, idx) => (
          <g key={idx}>
            {pt.isParticle ? (
              <circle
                cx={pt.x}
                cy={pt.y}
                r={3.5}
                fill="#141416"
                stroke="#8d8d94"
                stroke-width="1.5"
              />
            ) : (
              <circle
                cx={pt.x}
                cy={pt.y}
                r={3.5}
                fill={
                  downstep > 0 && idx + 1 === downstep ? "#e0b15a" : "#ececee"
                }
              />
            )}
            {pt.label && (
              <text
                x={pt.x}
                y={42}
                text-anchor="middle"
                fill="#8d8d94"
                font-size="10"
                font-family="inherit"
              >
                {pt.label}
              </text>
            )}
          </g>
        ))}
      </svg>

      <div class="koto-pitch-badges">
        {pitch.map((num, idx) => (
          <span key={idx} class="koto-pitch-badge">
            [{num}] {idx === 0 ? pattern.label : ""}
          </span>
        ))}
      </div>
    </div>
  );
}
