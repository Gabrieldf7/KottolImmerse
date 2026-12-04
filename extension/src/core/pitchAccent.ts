const COMBINING_MORA_RE = /^[ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ]$/;

export type PitchLevel = "H" | "L";
export type PitchCategory = "heiban" | "atamadaka" | "nakadaka" | "odaka";

export interface PitchPattern {
  levels: PitchLevel[];
  particleLevel: PitchLevel;
  category: PitchCategory;
  label: string;
}

export function splitIntoMorae(reading: string): string[] {
  const morae: string[] = [];
  for (const ch of reading.trim()) {
    if (COMBINING_MORA_RE.test(ch) && morae.length > 0) {
      morae[morae.length - 1] += ch;
    } else {
      morae.push(ch);
    }
  }
  return morae;
}

export function getPitchPattern(
  moraCount: number,
  downstep: number
): PitchPattern {
  const count = Math.max(1, moraCount);

  if (downstep <= 0) {
    const levels: PitchLevel[] = Array.from({ length: count }, (_, idx) =>
      idx === 0 ? "L" : "H"
    );
    return {
      levels,
      particleLevel: "H",
      category: "heiban",
      label: "平板",
    };
  }

  if (downstep === 1) {
    const levels: PitchLevel[] = Array.from({ length: count }, (_, idx) =>
      idx === 0 ? "H" : "L"
    );
    return {
      levels,
      particleLevel: "L",
      category: "atamadaka",
      label: "頭高",
    };
  }

  if (downstep >= count) {
    const levels: PitchLevel[] = Array.from({ length: count }, (_, idx) =>
      idx === 0 ? "L" : "H"
    );
    return {
      levels,
      particleLevel: "L",
      category: "odaka",
      label: "尾高",
    };
  }

  const levels: PitchLevel[] = Array.from({ length: count }, (_, idx) => {
    if (idx === 0) return "L";
    return idx < downstep ? "H" : "L";
  });
  return {
    levels,
    particleLevel: "L",
    category: "nakadaka",
    label: "中高",
  };
}
