const sourceLabels: Record<string, string> = {
  text: "原文", ocr: "OCR 文字", transcript: "音频转写", vision: "视觉摘要", keyframe: "关键帧摘要",
};

function clock(seconds: number) {
  const wholeSeconds = Math.floor(seconds);
  const minutes = Math.floor(wholeSeconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(wholeSeconds % 60).padStart(2, "0")}`;
}

export function describeSourceLocation(location?: Record<string, unknown>) {
  if (!location) return "";
  const { page, start, end, start_seconds, end_seconds, source, section } = location;
  const label = typeof source === "string" ? sourceLabels[source] : undefined;
  let position = "";
  if (typeof start_seconds === "number") {
    position = clock(start_seconds);
    if (typeof end_seconds === "number" && end_seconds > start_seconds) position += `–${clock(end_seconds)}`;
  } else if (typeof page === "number") {
    position = `第 ${page} 页`;
  } else if (typeof start === "number" && typeof end === "number") {
    position = `字符 ${start + 1}–${end}`;
  }
  return [label, position, typeof section === "string" ? section : ""].filter(Boolean).join(" · ");
}
