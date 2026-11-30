// Saving and sharing a receipt: draws it onto a canvas as a PNG the person
// can keep, and downloads the screenshots that came with it.

export interface ReceiptData {
  heading: string;
  goal: string;
  authority: string;
  refLabel: string;
  ref: string | null;
  text: string;
  date: string;
  jobId: string;
  brand: string;
  tone: "done" | "failed" | "stopped" | "pay";
}

const TONE = { done: "#1f8a5b", failed: "#c63f2a", stopped: "#6b6880", pay: "#ee8a1b" };

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (ctx.measureText(next).width > width && line) {
        lines.push(line);
        line = word;
      } else line = next;
    }
    lines.push(line);
  }
  return lines;
}

export function receiptPng(d: ReceiptData): Promise<Blob | null> {
  const W = 900;
  const pad = 64;
  const inner = W - pad * 2;
  const ui = `"Plus Jakarta Sans Variable", "Noto Sans Devanagari Variable", system-ui, sans-serif`;
  const display = `"Fraunces Variable", "Noto Serif Devanagari Variable", Georgia, serif`;
  const mono = `"JetBrains Mono Variable", ui-monospace, monospace`;

  const measure = document.createElement("canvas").getContext("2d")!;
  measure.font = `600 40px ${display}`;
  const goalLines = wrap(measure, d.goal, inner);
  measure.font = `400 26px ${ui}`;
  const bodyLines = wrap(measure, d.text, inner);

  const H = 150 + goalLines.length * 50 + 46 + (d.ref ? 150 : 0) + 50 + bodyLines.length * 38 + 130;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = "#fffdf9";
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = TONE[d.tone];
  ctx.fillRect(0, 0, W, 14);

  let y = 86;
  ctx.fillStyle = TONE[d.tone];
  ctx.font = `800 22px ${ui}`;
  ctx.fillText(d.heading.toUpperCase(), pad, y);
  ctx.textAlign = "right";
  ctx.fillStyle = "#2a2766";
  ctx.font = `650 30px ${display}`;
  ctx.fillText(d.brand, W - pad, y);
  ctx.textAlign = "left";

  y += 64;
  ctx.fillStyle = "#1c1936";
  ctx.font = `600 40px ${display}`;
  for (const line of goalLines) {
    ctx.fillText(line, pad, y);
    y += 50;
  }
  ctx.fillStyle = "#8a849c";
  ctx.font = `400 24px ${ui}`;
  ctx.fillText(d.authority, pad, y);
  y += 46;

  if (d.ref) {
    ctx.fillStyle = "#8a849c";
    ctx.font = `700 19px ${ui}`;
    ctx.fillText(d.refLabel.toUpperCase(), pad, y + 20);
    ctx.font = `700 40px ${mono}`;
    const w = ctx.measureText(d.ref).width + 56;
    ctx.fillStyle = "#fbf6ec";
    ctx.strokeStyle = "#dacbb2";
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.roundRect(pad, y + 36, w, 76, 16);
    ctx.fill();
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "#1c1936";
    ctx.fillText(d.ref, pad + 28, y + 88);
    y += 150;
  }

  ctx.strokeStyle = "#e8dcc8";
  ctx.lineWidth = 3;
  ctx.setLineDash([10, 8]);
  ctx.beginPath();
  ctx.moveTo(0, y);
  ctx.lineTo(W, y);
  ctx.stroke();
  ctx.setLineDash([]);
  y += 50;

  ctx.fillStyle = "#1c1936";
  ctx.font = `400 26px ${ui}`;
  for (const line of bodyLines) {
    ctx.fillText(line, pad, y);
    y += 38;
  }

  y += 40;
  ctx.fillStyle = "#8a849c";
  ctx.font = `400 21px ${ui}`;
  ctx.fillText(d.date, pad, y);
  ctx.textAlign = "right";
  ctx.font = `400 21px ${mono}`;
  ctx.fillText(`#${d.jobId}`, W - pad, y);

  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Downloads each screenshot; one the browser won't let us fetch opens in a new tab instead. */
export async function saveScreenshots(images: { key: string; url: string }[], jobId: string): Promise<void> {
  for (const [i, img] of images.entries()) {
    try {
      const res = await fetch(img.url);
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      const ext = blob.type.includes("svg") ? "svg" : blob.type.includes("jpeg") ? "jpg" : "png";
      downloadBlob(blob, `saathi-${jobId}-${i + 1}.${ext}`);
    } catch {
      if (!img.url.startsWith("data:")) window.open(img.url, "_blank", "noopener");
    }
  }
}

/** The device's share sheet when there is one; otherwise copies the text. */
export async function shareText(title: string, text: string): Promise<"shared" | "copied" | "failed"> {
  try {
    if (navigator.share) {
      await navigator.share({ title, text });
      return "shared";
    }
    await navigator.clipboard.writeText(text);
    return "copied";
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return "shared";
    try {
      await navigator.clipboard.writeText(text);
      return "copied";
    } catch {
      return "failed";
    }
  }
}
