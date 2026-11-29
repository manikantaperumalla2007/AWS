// The reply language comes from the user's own words: light models label plain English as Hinglish.

import { describe, expect, it } from "vitest";
import { detectLanguage } from "../src/language.js";

describe("detectLanguage", () => {
  it.each([
    [["my electricity bill is wrong"], "en"],
    [["My electricity bill this month is much higher than usual, please help me file a complaint"], "en"],
    [["the bill is wrong", "the meter is fine"], "en"],
    [["mera bijli ka bill galat aaya hai"], "hinglish"],
    [["bill galat hai"], "hinglish"],
    [["haan"], "hinglish"],
    [["ek pizza order kar do"], "hinglish"],
    [["please send me the form", "ok"], "en"],
    [["मेरा बिजली का बिल गलत है"], "hi"],
    [[""], "en"],
  ] as const)("%j -> %s", (texts, lang) => {
    expect(detectLanguage([...texts])).toBe(lang);
  });

  // Each of these has two words that are Hindi in Latin script and also ordinary English.
  it.each([
    [["ya that is correct, it is a mere 200 rupees more than last month"]],
    [["the meter makes a loud hum and my bill is not on par with my usage"]],
    [["the tariff went up by 50 paise per unit", "I live in Gaya district"]],
    [["ya, 75 paisa extra per unit is what they charged me"]],
    [["ya thanks"]],
  ])("English with words that are also Hindi stays English: %j", (texts) => {
    expect(detectLanguage(texts)).toBe("en");
  });

  it.each([
    [["mere ghar ka bill zyada aaya hai"]],
    [["hum log pareshan hain"]],
    [["paise wapas chahiye"]],
    [["ya phir kal aana"]],
    [["ok", "Pune", "complaint karni hai"]],
    [["hamare area ka transformer kharab hai"]],
  ])("Hinglish that uses those words, or other forms of the listed ones, is Hinglish: %j", (texts) => {
    expect(detectLanguage(texts)).toBe("hinglish");
  });

  it("counts every given line the same, so the caller passes only recent user lines", () => {
    const earlier = "mera bill galat hai";
    const latest = "please check the meter reading for last month and tell me what you find";
    expect(detectLanguage([earlier, latest])).toBe("hinglish");
    expect(detectLanguage([latest])).toBe("en");
  });
});
