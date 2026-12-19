// Prof. Ada's voice: reads rendered Markdown aloud with the browser's built-in
// speech synthesis (free, no API key), block by block, highlighting the block
// being read. It can follow text that is still streaming in ("live" mode).

const BLOCK_SEL = "h1,h2,h3,h4,h5,h6,p,li,tr";
const MAX_CHUNK = 220; // Chrome cuts off long utterances, so long blocks are split into sentences.

export const ttsSupported = typeof window !== "undefined" && "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;

/** Plain text of a block, without the text of nested blocks (they are read on their own). */
function blockText(el) {
  let text;
  if (el.tagName === "TR") {
    text = [...el.children].map((c) => c.textContent.trim()).filter(Boolean).join(", ");
  } else {
    const clone = el.cloneNode(true);
    clone.querySelectorAll(BLOCK_SEL + ",pre,ul,ol,table").forEach((n) => n.remove());
    text = clone.textContent;
  }
  return text
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}]/gu, " ")
    .replace(/[*_#`|>~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitChunks(text) {
  if (!text) return [];
  if (text.length <= MAX_CHUNK) return [text];
  const sentences = text.match(/[^.!?;:]+[.!?;:]*\s*/g) || [text];
  const chunks = [];
  let cur = "";
  for (const s of sentences) {
    if ((cur + s).length > MAX_CHUNK && cur) {
      chunks.push(cur.trim());
      cur = "";
    }
    if (s.length > MAX_CHUNK) {
      // A very long sentence: cut on commas / spaces.
      for (const part of s.match(new RegExp(`.{1,${MAX_CHUNK}}(\\s|$)`, "g")) || [s]) chunks.push(part.trim());
    } else cur += s;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks.filter(Boolean);
}

/** Voices for a language, best first (Edge "Natural"/"Online" and Google voices sound far better). */
export function voicesFor(lang) {
  if (!ttsSupported) return [];
  const score = (v) => (/natural|online|neural/i.test(v.name) ? 3 : /google/i.test(v.name) ? 2 : 0) + (v.localService ? 0 : 1);
  return speechSynthesis
    .getVoices()
    .filter((v) => v.lang.toLowerCase().startsWith(lang))
    .sort((a, b) => score(b) - score(a));
}

export class Narrator {
  /** onChange(state) is called with "idle" | "speaking" | "waiting" | "paused". */
  constructor({ onChange = () => {} } = {}) {
    this.onChange = onChange;
    this.state = "idle";
    this.token = 0;
    this.container = null;
    this.rate = Number(localStorage.getItem("ttsRate")) || 1;
    if (ttsSupported) speechSynthesis.addEventListener?.("voiceschanged", () => this.onChange(this.state));
  }

  /** Call inside a click handler: mobile browsers only allow speech that starts from a user gesture. */
  unlock() {
    if (!ttsSupported || this.unlocked) return;
    const u = new SpeechSynthesisUtterance(" ");
    u.volume = 0;
    speechSynthesis.speak(u);
    this.unlocked = true;
  }

  voiceName(lang) {
    return localStorage.getItem(`ttsVoice_${lang}`) || "";
  }
  setVoiceName(lang, name) {
    localStorage.setItem(`ttsVoice_${lang}`, name);
  }
  setRate(rate) {
    this.rate = rate;
    localStorage.setItem("ttsRate", String(rate));
  }

  /** Starts reading `container` from the top. With live: true, waits for blocks that are still streaming. */
  start(container, { lang = "fr", live = false, from = 0 } = {}) {
    if (!ttsSupported) return;
    this.blocked = false;
    this.#cancel();
    this.#clearPaint();
    this.container = container;
    this.lang = lang;
    this.live = live;
    this.block = from;
    this.chunk = 0;
    this.#set("speaking");
    this.#next();
  }

  /** Tell the narrator that the container was re-rendered (and whether streaming is finished). */
  sourceUpdated(container, done = false) {
    if (container !== this.container || this.state === "idle") return;
    if (done) this.live = false;
    this.#paint();
    if (this.state === "waiting") this.#next();
  }

  isReading(container) {
    return this.state !== "idle" && this.container === container;
  }

  /** Index of the block that contains `el`, or -1. */
  blockIndexOf(el) {
    const block = el.closest?.(BLOCK_SEL);
    return block ? this.#blocks().findIndex((b) => b.el === block || b.el.contains(block)) : -1;
  }

  jumpTo(index) {
    if (index < 0 || this.state === "idle") return;
    this.#cancel();
    this.block = index;
    this.chunk = 0;
    this.#set("speaking");
    this.#next();
  }

  pause() {
    if (this.state !== "speaking" && this.state !== "waiting") return;
    this.#cancel(); // Real pause() is unreliable (Android cancels anyway): restart the current sentence on resume.
    this.#set("paused");
  }

  resume() {
    if (this.state !== "paused") return;
    this.blocked = false;
    this.#set("speaking");
    this.#next();
  }

  stop() {
    this.#cancel();
    this.#clearPaint();
    this.container = null;
    this.#set("idle");
  }

  // ------------------------------------------------------------ internals
  #set(state) {
    this.state = state;
    this.onChange(state);
  }

  #cancel() {
    this.token++;
    if (ttsSupported) speechSynthesis.cancel();
  }

  #blocks() {
    if (!this.container) return [];
    return [...this.container.querySelectorAll(BLOCK_SEL)]
      .filter((el) => !el.closest("pre"))
      .map((el) => ({ el, text: blockText(el) }));
  }

  #clearPaint() {
    this.container?.querySelectorAll(".tts-current").forEach((el) => el.classList.remove("tts-current"));
  }

  #paint(blocks = this.#blocks(), scroll = false) {
    this.#clearPaint();
    const cur = blocks[this.block]?.el;
    if (!cur || this.state === "idle") return;
    cur.classList.add("tts-current");
    if (scroll) {
      const r = cur.getBoundingClientRect();
      if (r.top < 160 || r.bottom > window.innerHeight - 40) cur.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  #next() {
    if (this.state !== "speaking" && this.state !== "waiting") return;
    const blocks = this.#blocks();
    // While streaming, the last block may still be growing: don't read it yet.
    const ready = this.live ? blocks.length - 1 : blocks.length;
    if (this.block >= ready) {
      if (this.live) return this.#set("waiting");
      this.#clearPaint();
      this.container = null;
      return this.#set("idle");
    }
    const chunks = splitChunks(blocks[this.block].text);
    if (this.chunk >= chunks.length) {
      this.block++;
      this.chunk = 0;
      return this.#next();
    }
    if (this.state !== "speaking") this.#set("speaking");
    this.#paint(blocks, this.chunk === 0);

    const u = new SpeechSynthesisUtterance(chunks[this.chunk]);
    u.lang = this.lang === "en" ? "en-GB" : "fr-FR";
    const voices = voicesFor(this.lang);
    const voice = voices.find((v) => v.name === this.voiceName(this.lang)) || voices[0];
    if (voice) {
      u.voice = voice;
      u.lang = voice.lang;
    }
    u.rate = this.rate;
    const token = this.token;
    const t0 = performance.now();
    let started = false;
    u.onstart = () => {
      started = true;
      this.fails = 0;
    };
    const advance = () => {
      if (token !== this.token) return; // cancelled (pause / stop / jump)
      // Ended at once without starting: the browser blocked or has no voice.
      // Retry once, then pause instead of racing silently through the lesson.
      if (!started && performance.now() - t0 < 150) {
        this.fails = (this.fails || 0) + 1;
        if (this.fails >= 2) {
          this.fails = 0;
          this.blocked = true;
          return this.#set("paused");
        }
        return this.#next();
      }
      this.chunk++;
      this.#next();
    };
    u.onend = advance;
    u.onerror = (e) => {
      if (e.error === "interrupted" || e.error === "canceled") return;
      advance();
    };
    speechSynthesis.speak(u);
  }
}

/** Prof. Ada's face. CSS animates the mouth (class "speaking" on .avatar) and the blinking. */
export const AVATAR_SVG = `
<svg viewBox="0 0 120 120" aria-hidden="true">
  <circle cx="60" cy="60" r="58" fill="#e3f0e8"/>
  <path d="M22 118c4-24 20-34 38-34s34 10 38 34z" fill="#2f6f4f"/>
  <path d="M50 84l10 12 10-12" fill="#fff"/>
  <rect x="53" y="70" width="14" height="16" rx="6" fill="#c98e6b"/>
  <circle cx="60" cy="22" r="11" fill="#3b2a20"/>
  <ellipse cx="60" cy="52" rx="27" ry="30" fill="#e0a882"/>
  <path d="M33 50c0-20 12-30 27-30s27 10 27 30c-6-10-16-15-27-15s-21 5-27 15z" fill="#3b2a20"/>
  <circle cx="31" cy="55" r="5" fill="#d49a74"/>
  <circle cx="89" cy="55" r="5" fill="#d49a74"/>
  <g class="eyes">
    <ellipse cx="49" cy="53" rx="3.2" ry="3.6" fill="#1f2430"/>
    <ellipse cx="71" cy="53" rx="3.2" ry="3.6" fill="#1f2430"/>
  </g>
  <g fill="none" stroke="#1f2430" stroke-width="2">
    <circle cx="49" cy="53" r="8.5"/>
    <circle cx="71" cy="53" r="8.5"/>
    <path d="M57.5 53h5"/>
  </g>
  <path d="M42 41q7-4 13 0M65 41q6-4 13 0" stroke="#3b2a20" stroke-width="2.2" fill="none" stroke-linecap="round"/>
  <circle cx="42" cy="66" r="4" fill="#ef8f7a" opacity=".35"/>
  <circle cx="78" cy="66" r="4" fill="#ef8f7a" opacity=".35"/>
  <g class="mouth">
    <path class="mouth-smile" d="M51 68q9 7 18 0" stroke="#8a3b2f" stroke-width="2.6" fill="none" stroke-linecap="round"/>
    <ellipse class="mouth-open" cx="60" cy="69.5" rx="6.5" ry="4.5" fill="#8a3b2f"/>
  </g>
</svg>`;

