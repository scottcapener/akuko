"use client";

import { useEffect, useRef } from "react";
import { analyticsId, track } from "./analytics";
import { chapterWordCount, wordCountAll } from "./words";
import type { Section } from "./types";

// Writing-session analytics. A "session" is a run of edits inside an editor pane
// with no gap longer than SESSION_IDLE_MS. Emits (counts only — never text):
//   writing_session_started  — first edit of a session
//   chapter_edited           — first edit to each chapter within a session
//   writing_session          — when the session ends (idle, or the tab closing)
//
// words_delta is measured per chapter: each touched chapter's count at its first
// edit vs. at session end. NOT the whole book's count — chapters load lazily (and
// prefetch in the background), so the book total climbs as chapters arrive and a
// book-level diff counted every late-loading chapter as "written".
//
// Sits beside the active-time tracker in app/write/page.tsx and uses the same
// definition of "writing" (an input inside a [data-paste-scope="center"] pane) and
// the same ≤60s gap rule for active time, so the two agree.
//
// Lost sessions: a session is only reported when it ends, and mobile browsers
// often kill a backgrounded tab without firing pagehide — about a quarter of
// mobile sessions used to start and never report. So the open session is also
// saved to localStorage (counts and chapter ids only), refreshed as the writer
// types and whenever the tab is hidden. Any open Hot Cocoa tab that finds a saved
// session idle past SESSION_IDLE_MS (with slack, so a live tab gets to end its own
// first) reports it, back-dated to its last edit, with `recovered: true`. A tab
// only reports its own session if the save is still there, so the two never both
// send it.

const SESSION_IDLE_MS = 5 * 60_000; // a longer pause ends the session
const ACTIVE_GAP_MS = 60_000; // gaps under this count as active writing time
const CHECK_INTERVAL_MS = 30_000;
const SAVE_THROTTLE_MS = 15_000;
// Older than this and a saved session is someone else's tab's to end, not ours to
// recover: a live tab ends its own within one (possibly throttled) check after
// SESSION_IDLE_MS.
const RECOVER_AFTER_MS = SESSION_IDLE_MS + 2 * CHECK_INTERVAL_MS;
// A save this old that we still can't attribute (another account's) is dropped.
const DISCARD_AFTER_MS = 30 * 24 * 60 * 60_000;
const SAVE_PREFIX = "hc.writingSession.";

type Session = {
  startedAt: number;
  lastInput: number;
  activeMs: number;
  startHour: number;
  // chapter id → its word count just before the session's first edit to it.
  chapters: Map<string, number>;
  // True once a save has landed in localStorage (false in storage-less browsers).
  saved: boolean;
  lastSaveAt: number;
};

type Saved = {
  v: 1;
  owner: string | null; // analytics id the session belongs to
  startedAt: number;
  lastInput: number;
  activeMs: number;
  startHour: number;
  // [chapter id, words at first edit, words at last save]
  chapters: [string, number, number][];
  bookWords: number;
};

function sessionProps(p: {
  activeMs: number;
  startedAt: number;
  lastInput: number;
  wordsDelta: number;
  chaptersTouched: number;
  bookWords: number;
  startHour: number;
}) {
  return {
    active_seconds: Math.round(p.activeMs / 1000),
    duration_seconds: Math.round((p.lastInput - p.startedAt) / 1000),
    // Net change across the session's chapters — negative when the author cut
    // more than they wrote.
    words_delta: p.wordsDelta,
    chapters_touched: p.chaptersTouched,
    book_words: p.bookWords,
    start_hour: p.startHour,
  };
}

/** Report sessions other (closed or killed) tabs saved and never ended. */
function recoverAbandoned(ownKey: string) {
  let keys: string[];
  try {
    keys = Object.keys(localStorage).filter((k) => k.startsWith(SAVE_PREFIX) && k !== ownKey);
  } catch {
    return;
  }
  const me = analyticsId();
  if (!me) return; // PostHog not ready: try again next check
  const now = Date.now();
  for (const key of keys) {
    let saved: Saved | null = null;
    try {
      saved = JSON.parse(localStorage.getItem(key) ?? "null");
    } catch {}
    if (!saved || saved.v !== 1) {
      try { localStorage.removeItem(key); } catch {}
      continue;
    }
    if (now - saved.lastInput < RECOVER_AFTER_MS) continue; // may still be live
    // (A null owner was saved before PostHog loaded; it's almost surely this writer.)
    if (saved.owner !== null && saved.owner !== me) {
      // Another account's session on this device: leave it for them to log back
      // in and recover, unless it's too old to matter.
      if (now - saved.lastInput > DISCARD_AFTER_MS) {
        try { localStorage.removeItem(key); } catch {}
      }
      continue;
    }
    // Claim it before sending, so the tab that owns it (if it wakes) won't.
    try { localStorage.removeItem(key); } catch { continue; }
    track(
      "writing_session",
      {
        ...sessionProps({
          activeMs: saved.activeMs,
          startedAt: saved.startedAt,
          lastInput: saved.lastInput,
          wordsDelta: saved.chapters.reduce((t, [, start, last]) => t + last - start, 0),
          chaptersTouched: saved.chapters.length,
          bookWords: saved.bookWords,
          startHour: saved.startHour,
        }),
        recovered: true,
      },
      { timestamp: new Date(saved.lastInput) }
    );
  }
}

export function useWritingSessions(sections: Section[]) {
  // Read at event time (not effect time) so the effect never re-subscribes on
  // every keystroke as the content changes.
  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;

  useEffect(() => {
    let s: Session | null = null;
    const saveKey = SAVE_PREFIX + Math.random().toString(36).slice(2, 10);

    const chapterWords = (id: string) => {
      for (const sec of sectionsRef.current) {
        const ch = sec.chapters.find((c) => c.id === id);
        if (ch) return chapterWordCount(ch.scenes);
      }
      return 0;
    };

    function save() {
      if (!s) return;
      const data: Saved = {
        v: 1,
        owner: analyticsId(),
        startedAt: s.startedAt,
        lastInput: s.lastInput,
        activeMs: s.activeMs,
        startHour: s.startHour,
        chapters: [...s.chapters].map(([id, start]) => [id, start, chapterWords(id)]),
        bookWords: wordCountAll(sectionsRef.current),
      };
      try {
        localStorage.setItem(saveKey, JSON.stringify(data));
        s.saved = true;
      } catch {}
      s.lastSaveAt = Date.now();
    }

    function end(unloading = false) {
      if (!s) return;
      const session = s;
      s = null;
      if (session.saved) {
        try {
          // Gone means another tab already recovered and reported this session.
          if (localStorage.getItem(saveKey) === null) return;
          localStorage.removeItem(saveKey);
        } catch {}
      }
      track(
        "writing_session",
        sessionProps({
          activeMs: session.activeMs,
          startedAt: session.startedAt,
          lastInput: session.lastInput,
          wordsDelta: [...session.chapters].reduce((t, [id, start]) => t + chapterWords(id) - start, 0),
          chaptersTouched: session.chapters.size,
          bookWords: wordCountAll(sectionsRef.current),
          startHour: session.startHour,
        }),
        { unloading }
      );
    }

    function onInput(e: Event) {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (!(t.isContentEditable || t.tagName === "TEXTAREA" || t.tagName === "INPUT")) return;
      const pane = t.closest?.('[data-paste-scope="center"]');
      if (!pane) return;
      const now = Date.now();

      // A long pause (or a suspended/backgrounded tab) since the last edit means
      // the previous session already ended — close it out at its last edit.
      if (s && now - s.lastInput > SESSION_IDLE_MS) end();

      let isNew = false;
      if (!s) {
        s = {
          startedAt: now,
          lastInput: now,
          activeMs: 0,
          startHour: new Date(now).getHours(),
          chapters: new Map(),
          saved: false,
          lastSaveAt: 0,
        };
        isNew = true;
        track("writing_session_started", { start_hour: s.startHour });
      } else {
        const gap = now - s.lastInput;
        if (gap <= ACTIVE_GAP_MS) s.activeMs += gap;
        s.lastInput = now;
      }

      // Book Info (synopsis) panes have no chapter id — they count as writing but
      // not as a chapter touched.
      const chapterId = pane.getAttribute("data-chapter-id");
      let newChapter = false;
      if (chapterId && !s.chapters.has(chapterId)) {
        // Captured before this edit lands: this listener is in the capture phase,
        // ahead of React's onInput that updates the store.
        s.chapters.set(chapterId, chapterWords(chapterId));
        track("chapter_edited", { chapter_id: chapterId });
        newChapter = true;
      }

      // Word counts here are one keystroke behind (the store hasn't updated yet);
      // the save on hide catches the final state.
      if (isNew || newChapter || now - s.lastSaveAt > SAVE_THROTTLE_MS) save();
    }

    function check() {
      if (s && Date.now() - s.lastInput > SESSION_IDLE_MS) end();
      recoverAbandoned(saveKey);
    }
    const onPageHide = () => end(true);
    // The last moment a mobile browser reliably gives us before it may kill the
    // tab — keep the session open (the writer may come straight back) but make
    // sure what's saved is current.
    const onVisibility = () => {
      if (document.visibilityState === "hidden") save();
    };

    document.addEventListener("input", onInput, true);
    document.addEventListener("visibilitychange", onVisibility);
    const interval = setInterval(check, CHECK_INTERVAL_MS);
    // Pick up a killed tab's session soon after load (PostHog needs a moment to
    // load and identify the writer first).
    const firstCheck = setTimeout(() => recoverAbandoned(saveKey), 5_000);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("input", onInput, true);
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(interval);
      clearTimeout(firstCheck);
      window.removeEventListener("pagehide", onPageHide);
      end(true);
    };
  }, []);
}
