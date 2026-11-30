/* Saathi showcase site.
   - scroll reveal (a scene's parts rise in once, when it comes into view)
   - the demo player (falls back to a poster when the video file is missing)
   - the wall clock and calendar in the hero window
   - recording mode (?rec=1): window.showScene(id), window.playScene(id), window.armScene(id)
*/
(function () {
  "use strict";

  var root = document.documentElement;
  var rec = new URLSearchParams(location.search).get("rec") === "1";
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Set before first paint (this file is loaded in <head>).
  root.classList.add("js");
  if (rec) root.classList.add("rec");

  /** How long each scene's playScene() animation runs, in milliseconds. */
  var DURATIONS = { hero: 2400, how: 2600, demo: 1200, architecture: 10000, safety: 1800, close: 1800 };

  /** The architecture build: 12 steps, one every STEP_MS, then a short settle. */
  var ARCH_STEPS = 12;
  var ARCH_STEP_MS = 780;
  var archTimers = [];

  function sceneEl(id) {
    var el = document.getElementById(String(id).replace(/^#/, ""));
    return el && el.classList.contains("scene") ? el : null;
  }

  function clearArch() {
    archTimers.forEach(clearTimeout);
    archTimers = [];
  }

  /** Put the diagram in its finished state (everything lit). */
  function archFinish() {
    clearArch();
    var svg = document.getElementById("arch");
    if (!svg) return;
    svg.classList.remove("building");
    svg.querySelectorAll("[data-step]").forEach(function (n) {
      n.classList.remove("on", "now");
    });
  }

  /** Put the diagram in its starting state (everything dim). */
  function archArm() {
    clearArch();
    var svg = document.getElementById("arch");
    if (!svg) return;
    svg.querySelectorAll("[data-step]").forEach(function (n) {
      n.classList.remove("on", "now");
    });
    svg.classList.add("building");
  }

  /** Light the flow up step by step. `total` is the whole run in milliseconds. */
  function archBuild(total) {
    var svg = document.getElementById("arch");
    if (!svg) return;
    if (reduce) return archFinish();
    archArm();
    var stepMs = (ARCH_STEP_MS * total) / DURATIONS.architecture;
    for (var s = 1; s <= ARCH_STEPS; s++) {
      (function (step) {
        archTimers.push(
          setTimeout(function () {
            svg.querySelectorAll(".now").forEach(function (n) {
              n.classList.remove("now");
            });
            svg.querySelectorAll('[data-step="' + step + '"]').forEach(function (n) {
              n.classList.add("on", "now");
            });
          }, 150 + (step - 1) * stepMs)
        );
      })(s);
    }
    // Leave the finished diagram exactly as the static one.
    archTimers.push(setTimeout(archFinish, total - 50));
  }

  /** Jump instantly to a scene, in its finished state. Returns true if the scene exists. */
  function showScene(id) {
    var el = sceneEl(id);
    if (!el) return false;
    el.classList.remove("armed", "play");
    el.classList.add("seen");
    if (el.id === "architecture") archFinish();
    window.scrollTo({ top: el.offsetTop, left: 0, behavior: "instant" });
    return true;
  }

  /** Jump to a scene and hold it in its starting state (before the entrance). */
  function armScene(id) {
    var el = sceneEl(id);
    if (!el) return false;
    showScene(id);
    el.classList.add("armed");
    if (el.id === "architecture" && !reduce) archArm();
    return true;
  }

  /**
   * Jump to a scene and run its entrance or build animation once.
   * Returns a promise that resolves with the duration (ms) when it has finished.
   */
  function playScene(id) {
    var el = sceneEl(id);
    if (!el) return Promise.resolve(0);
    var ms = DURATIONS[el.id] || 1500;
    showScene(id);
    void el.offsetWidth; // restart the CSS animations
    el.classList.add("play");
    if (el.id === "architecture") archBuild(ms);
    return new Promise(function (resolve) {
      setTimeout(function () {
        resolve(ms);
      }, ms);
    });
  }

  window.showScene = showScene;
  window.armScene = armScene;
  window.playScene = playScene;
  window.sceneDurations = DURATIONS;
  window.sceneIds = ["hero", "how", "demo", "architecture", "safety", "close"];

  function initReveal() {
    var scenes = document.querySelectorAll(".scene");
    if (rec || !("IntersectionObserver" in window)) {
      scenes.forEach(function (s) {
        s.classList.add("seen");
      });
      return;
    }
    var io = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (e) {
          if (!e.isIntersecting) return;
          e.target.classList.add("seen");
          io.unobserve(e.target);
          // The flow lights up once, a little faster than in the recording.
          if (e.target.id === "architecture" && !reduce && window.innerWidth > 860) archBuild(6000);
        });
      },
      { threshold: 0.18 }
    );
    scenes.forEach(function (s) {
      io.observe(s);
    });
  }

  /** The demo video: show the player only if the file really loads. */
  function initPlayer() {
    var box = document.getElementById("player");
    var poster = document.getElementById("poster");
    var sub = document.getElementById("poster-sub");
    if (!box || !poster) return;
    var video = document.createElement("video");
    video.controls = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.setAttribute("aria-label", "Saathi demo video with voice-over");
    // The poster frame and the captions sit beside the film; both are optional.
    var posterSrc = box.getAttribute("data-poster");
    if (posterSrc) video.poster = posterSrc;
    var captions = box.getAttribute("data-captions");
    if (captions) {
      var track = document.createElement("track");
      track.kind = "captions";
      track.srclang = "en";
      track.label = "English";
      track.src = captions;
      video.appendChild(track);
    }
    video.hidden = true;
    video.addEventListener("loadedmetadata", function () {
      video.hidden = false;
      poster.hidden = true;
      poster.style.display = "none";
    });
    video.addEventListener("error", function () {
      video.remove();
      if (sub) sub.textContent = "The film is on its way to this screen.";
    });
    video.src = box.getAttribute("data-src");
    box.appendChild(video);
  }

  /** The wall clock shows the real time; the desk calendar shows today. */
  function initClock() {
    var h = document.getElementById("clock-h");
    var m = document.getElementById("clock-m");
    var s = document.getElementById("clock-s");
    var day = document.getElementById("cal-day");
    var mon = document.getElementById("cal-mon");
    function tick() {
      var now = new Date();
      var sec = now.getSeconds();
      var min = now.getMinutes() + sec / 60;
      var hr = (now.getHours() % 12) + min / 60;
      if (h) h.setAttribute("transform", "rotate(" + hr * 30 + " 50 50)");
      if (m) m.setAttribute("transform", "rotate(" + min * 6 + " 50 50)");
      if (s) s.setAttribute("transform", "rotate(" + sec * 6 + " 50 50)");
      if (day) day.textContent = String(now.getDate());
      if (mon) mon.textContent = now.toLocaleDateString("en-IN", { month: "short" });
    }
    tick();
    if (!reduce) setInterval(tick, 1000);
  }

  function init() {
    initReveal();
    initPlayer();
    initClock();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
