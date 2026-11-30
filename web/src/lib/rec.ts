// Recording mode, for filming the offline demo: open the app with ?rec=1 and
// the "Demo" pill, the DEMO watermark and small print on the demo screenshots,
// and the "want a ping?" tear-off stay out of the picture. It is remembered for
// the tab (sessionStorage), so it survives a reload; ?rec=0 turns it off again.
// Nothing else changes, and without ?rec=1 the app is exactly as before.

function readRec(): boolean {
  try {
    const q = new URLSearchParams(window.location.search).get("rec");
    if (q === "1") sessionStorage.setItem("saathi.rec", "1");
    else if (q === "0") sessionStorage.removeItem("saathi.rec");
    return sessionStorage.getItem("saathi.rec") === "1";
  } catch {
    return false;
  }
}

export const REC: boolean = readRec();
