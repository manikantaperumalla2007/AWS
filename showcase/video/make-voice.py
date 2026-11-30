"""Make the voice-over for the Saathi showcase video.

Reads narration.json (a list of {id, scene, text, say}), sends each "say" line
to the Edge neural voice with edge-tts, and writes for every line:

    voice/<id>.mp3         the audio exactly as the voice service returns it (24 kHz mono)
    voice/<id>.wav         48 kHz 16-bit mono WAV for the edit, with the silence tidied:
                           the dead air before the first word and after the last word
                           is cut down to a short pad, and the voice's one-second
                           pauses between sentences are shortened (see --max-pause)
    voice/<id>.words.json  word timings in seconds, matching the WAV (not the mp3)

It then writes "file", "wav", "seconds" (length of the WAV), "raw_seconds"
(length of the mp3), "voice", "rate", "mean_db" and "max_db" back into
narration.json, and prints a table with the total.

It also renders line s2 with a second voice into voice/alt-s2.mp3 so the two
voices can be compared by ear.

Run from anywhere (Windows):

    showcase\\video\\.venv\\Scripts\\python.exe showcase\\video\\make-voice.py
    showcase\\video\\.venv\\Scripts\\python.exe showcase\\video\\make-voice.py --rate=+4%

Only the "say" text goes to the voice service. The script refuses to send a
line that looks like it holds a vehicle number, an e-mail address, a web
address or a long run of digits.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import subprocess
import sys
import wave
from array import array
from pathlib import Path

import edge_tts

HERE = Path(__file__).resolve().parent
NARRATION = HERE / "narration.json"
VOICE_DIR = HERE / "voice"
FFMPEG_PATH_FILE = HERE / "ffmpeg-path.txt"

VOICE = "en-IN-NeerjaNeural"
ALT_VOICE = "en-IN-PrabhatNeural"
ALT_LINE_ID = "s2"
DEFAULT_RATE = "+4%"  # lands the seven lines at about 60 s
MIN_RATE, MAX_RATE = -4, 6  # per cent: the "natural pace" window
TARGET_SECONDS = (52.0, 62.0)

# Silence tidy-up for the WAVs (seconds). The voice service adds about 0.25 s
# before the first word, about 0.9 s after the last one, and a fixed pause of
# about 1.0 s between sentences.
LEAD_PAD = 0.05
TAIL_PAD = 0.20
DEFAULT_MAX_PAUSE = 0.60
SILENCE_DB = -45.0
WINDOW = 0.01

# Things that must never be sent to an outside service.
PRIVATE_PATTERNS = {
    "vehicle number": re.compile(r"\b[A-Z]{2}[ -]?\d{1,2}[ -]?[A-Z]{1,3}[ -]?\d{3,4}\b"),
    "e-mail address": re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+"),
    "web address": re.compile(r"https?://|www\.", re.IGNORECASE),
    "long number": re.compile(r"\d{4,}"),
}


def ffmpeg_exe() -> str:
    """The ffmpeg binary bundled with imageio-ffmpeg (path cached in ffmpeg-path.txt)."""
    if FFMPEG_PATH_FILE.exists():
        path = FFMPEG_PATH_FILE.read_text(encoding="utf-8").strip()
        if path and Path(path).exists():
            return path
    import imageio_ffmpeg

    path = imageio_ffmpeg.get_ffmpeg_exe()
    FFMPEG_PATH_FILE.write_text(path, encoding="utf-8")
    return path


def run_ffmpeg(args: list[str], check: bool = True) -> str:
    """Run ffmpeg and return what it wrote to stderr (where it logs)."""
    done = subprocess.run(
        [ffmpeg_exe(), "-hide_banner", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if check and done.returncode != 0:
        raise RuntimeError(f"ffmpeg failed ({done.returncode}):\n{done.stderr[-2000:]}")
    return done.stderr


def media_seconds(path: Path) -> float:
    """Duration from `ffmpeg -i file` (there is no ffprobe on this machine)."""
    # With no output file ffmpeg exits with an error after printing the info.
    log = run_ffmpeg(["-i", str(path)], check=False)
    found = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", log)
    if not found:
        raise RuntimeError(f"No duration found for {path}:\n{log[-1000:]}")
    hours, minutes, seconds = found.groups()
    return int(hours) * 3600 + int(minutes) * 60 + float(seconds)


def to_wav(mp3: Path, wav: Path) -> None:
    run_ffmpeg(["-y", "-i", str(mp3), "-vn", "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", str(wav)])


def tidy_silence(wav: Path, max_pause: float) -> list[tuple[float, float]]:
    """Cut dead air out of a mono 16-bit WAV in place.

    Returns the cuts as (start, end) in seconds of the original audio. Every cut
    starts and ends inside silence (below SILENCE_DB), so nothing audible is
    touched. max_pause <= 0 keeps the pauses between sentences as they are.
    """
    with wave.open(str(wav), "rb") as src:
        params = src.getparams()
        if params.nchannels != 1 or params.sampwidth != 2:
            raise RuntimeError(f"{wav.name}: expected mono 16-bit audio")
        samples = array("h")
        samples.frombytes(src.readframes(params.nframes))
    rate = params.framerate
    step = int(rate * WINDOW)
    floor = 32768 * 10 ** (SILENCE_DB / 20)
    quiet = []
    for start in range(0, len(samples), step):
        block = samples[start : start + step]
        quiet.append(max(max(block), -min(block)) < floor)

    # Runs of quiet windows as [first_window, end_window).
    runs: list[tuple[int, int]] = []
    index = 0
    while index < len(quiet):
        if quiet[index]:
            end = index
            while end < len(quiet) and quiet[end]:
                end += 1
            runs.append((index, end))
            index = end
        else:
            index += 1

    total = len(samples)
    cuts: list[tuple[int, int]] = []  # in samples
    for first, end in runs:
        a, b = first * step, min(end * step, total)
        if first == 0:  # before the first word
            keep = int(LEAD_PAD * rate)
            if b - a > keep:
                cuts.append((a, b - keep))
        elif end == len(quiet):  # after the last word
            keep = int(TAIL_PAD * rate)
            if b - a > keep:
                cuts.append((a + keep, b))
        elif max_pause > 0 and (b - a) > int(max_pause * rate):  # between sentences
            half = int(max_pause * rate) // 2
            cuts.append((a + half, b - half))

    kept = array("h")
    position = 0
    for a, b in cuts:
        kept.extend(samples[position:a])
        position = b
    kept.extend(samples[position:])
    with wave.open(str(wav), "wb") as dst:
        dst.setnchannels(1)
        dst.setsampwidth(2)
        dst.setframerate(rate)
        dst.writeframes(kept.tobytes())
    return [(a / rate, b / rate) for a, b in cuts]


def shift_time(seconds: float, cuts: list[tuple[float, float]]) -> float:
    """Move a time on the original audio to where it lands after the cuts."""
    removed = sum(min(seconds, end) - start for start, end in cuts if seconds > start)
    return round(seconds - removed, 3)


def loudness(path: Path) -> tuple[float, float]:
    """(mean_volume, max_volume) in dB from ffmpeg's volumedetect filter."""
    log = run_ffmpeg(["-i", str(path), "-af", "volumedetect", "-vn", "-f", "null", "-"])
    mean = re.search(r"mean_volume:\s*(-?\d+(?:\.\d+)?) dB", log)
    peak = re.search(r"max_volume:\s*(-?\d+(?:\.\d+)?) dB", log)
    if not mean or not peak:
        raise RuntimeError(f"volumedetect gave no result for {path}:\n{log[-1000:]}")
    return float(mean.group(1)), float(peak.group(1))


def check_private(line_id: str, say: str) -> None:
    for label, pattern in PRIVATE_PATTERNS.items():
        if pattern.search(say):
            raise SystemExit(
                f"Refusing to send line {line_id}: it looks like it contains a {label}. "
                "Nothing personal may go to the voice service."
            )


def parse_rate(rate: str) -> str:
    found = re.fullmatch(r"([+-]?)(\d+)%?", rate.strip())
    if not found:
        raise SystemExit(f"Bad --rate {rate!r}. Use something like +3% or -2%.")
    value = int(found.group(2)) * (-1 if found.group(1) == "-" else 1)
    if not MIN_RATE <= value <= MAX_RATE:
        raise SystemExit(f"--rate must be between {MIN_RATE}% and +{MAX_RATE}% to keep a natural pace.")
    return f"{value:+d}%"


async def speak(say: str, voice: str, rate: str, mp3: Path) -> list[dict]:
    """Write the mp3 and return word timings [{word, start, end}] in seconds."""
    last_error: Exception | None = None
    for attempt in range(1, 4):
        try:
            words: list[dict] = []
            talk = edge_tts.Communicate(say, voice, rate=rate, boundary="WordBoundary")
            with mp3.open("wb") as out:
                async for chunk in talk.stream():
                    if chunk["type"] == "audio":
                        out.write(chunk["data"])
                    elif chunk["type"] == "WordBoundary":
                        start = chunk["offset"] / 10_000_000  # 100 ns ticks
                        words.append(
                            {
                                "word": chunk["text"],
                                "start": round(start, 3),
                                "end": round(start + chunk["duration"] / 10_000_000, 3),
                            }
                        )
            if mp3.stat().st_size == 0:
                raise RuntimeError("the voice service returned no audio")
            return words
        except Exception as error:  # network hiccups: try again a couple of times
            last_error = error
            print(f"  attempt {attempt} for {mp3.name} failed: {error}", file=sys.stderr)
            await asyncio.sleep(2 * attempt)
    raise RuntimeError(f"Could not make {mp3.name}: {last_error}")


async def main() -> None:
    parser = argparse.ArgumentParser(description="Make the Saathi voice-over files.")
    parser.add_argument("--rate", default=DEFAULT_RATE, help="speaking rate, e.g. +3%% (allowed: -4%% to +6%%)")
    parser.add_argument("--voice", default=VOICE)
    parser.add_argument("--no-alt", action="store_true", help="skip the comparison take of line s2")
    parser.add_argument(
        "--max-pause",
        type=float,
        default=DEFAULT_MAX_PAUSE,
        help="longest pause kept between sentences in the WAV, in seconds (0 keeps the voice's own pauses)",
    )
    args = parser.parse_args()
    rate = parse_rate(args.rate)

    lines = json.loads(NARRATION.read_text(encoding="utf-8"))
    for line in lines:
        check_private(line["id"], line["say"])
    VOICE_DIR.mkdir(exist_ok=True)

    print(f"voice {args.voice}, rate {rate}, max pause {args.max_pause} s, ffmpeg {ffmpeg_exe()}")
    total = 0.0
    for line in lines:
        mp3 = VOICE_DIR / f"{line['id']}.mp3"
        wav = VOICE_DIR / f"{line['id']}.wav"
        words = await speak(line["say"], args.voice, rate, mp3)
        to_wav(mp3, wav)
        cuts = tidy_silence(wav, args.max_pause)
        for word in words:
            word["start"] = shift_time(word["start"], cuts)
            word["end"] = shift_time(word["end"], cuts)
        seconds = round(media_seconds(wav), 2)
        raw_seconds = round(media_seconds(mp3), 2)
        mean_db, max_db = loudness(wav)
        (VOICE_DIR / f"{line['id']}.words.json").write_text(
            json.dumps(words, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
        line.update(
            {
                "file": f"voice/{mp3.name}",
                "wav": f"voice/{wav.name}",
                "seconds": seconds,
                "raw_seconds": raw_seconds,
                "voice": args.voice,
                "rate": rate,
                "mean_db": mean_db,
                "max_db": max_db,
            }
        )
        total += seconds
        print(
            f"  {line['id']:<3} {line['scene']:<18} {seconds:6.2f} s (mp3 {raw_seconds:5.2f} s)"
            f"   mean {mean_db:6.1f} dB   max {max_db:5.1f} dB"
        )

    NARRATION.write_text(json.dumps(lines, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    low, high = TARGET_SECONDS
    verdict = "inside" if low <= total <= high else "OUTSIDE"
    print(f"  total speech {total:.2f} s ({verdict} the {low:.0f} to {high:.0f} s target)")

    if not args.no_alt:
        alt_line = next((line for line in lines if line["id"] == ALT_LINE_ID), None)
        if alt_line:
            alt_mp3 = VOICE_DIR / f"alt-{ALT_LINE_ID}.mp3"
            await speak(alt_line["say"], ALT_VOICE, rate, alt_mp3)
            print(f"  comparison take: {alt_mp3.name} with {ALT_VOICE}, {media_seconds(alt_mp3):.2f} s")


if __name__ == "__main__":
    asyncio.run(main())
