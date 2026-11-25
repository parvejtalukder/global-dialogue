"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Captions, Check, Radio } from "lucide-react";

import { buildCaptionFeed, readingLanguageLabel } from "@/lib/client/meeting";

// Small avatar with the same fallback contract as the rest of the group UI (photo, else initial).
const PersonAvatar = ({ name, photoURL, size = 26 }) => {
  const [failed, setFailed] = useState(false);
  const showImage = Boolean(photoURL) && !failed;
  const initials = (name || "?").trim().charAt(0).toUpperCase() || "?";
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-amber-100 text-[10px] font-bold text-amber-700"
      style={{ width: size, height: size }}
    >
      {showImage ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={photoURL} alt="" className="h-full w-full object-cover" onError={() => setFailed(true)} />
      ) : (
        initials
      )}
    </span>
  );
};

// LIVE TRANSLATION CAPTION BOARD.
//
// The right rail on desktop and the section directly under the stage on mobile. It is a SMOOTH,
// auto-scrolling feed of speaker turns (live and final), already in the viewer's language, with
// the speaker's avatar, name and a live/final badge. It deliberately renders OUTSIDE the video
// stage: no caption is ever overlaid on a tile.
const CaptionBoard = ({
  turns = [],
  members = [],
  currentUserId = "",
  readerLanguage = "",
  officialMode = true,
  className = "",
}) => {
  const feed = useMemo(
    () => buildCaptionFeed({ turns, readerLanguage }),
    [turns, readerLanguage]
  );
  const memberById = useMemo(
    () => new Map((members || []).map((member) => [String(member.userId), member])),
    [members]
  );
  const scrollRef = useRef(null);
  const [atBottom, setAtBottom] = useState(true);

  // The animation/auto-scroll trigger: a new turn OR new words on the last one.
  const tailKey = feed.length
    ? `${feed[feed.length - 1].turnId}:${feed[feed.length - 1].text.length}`
    : "";

  useEffect(() => {
    if (!atBottom) return;
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }, [tailKey, atBottom]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    setAtBottom(element.scrollHeight - element.scrollTop - element.clientHeight < 80);
  };

  return (
    <section
      aria-label="Live translation captions"
      className={`flex min-h-0 flex-col bg-white ${className}`}
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-slate-200 px-3 py-2">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-50 text-amber-600">
          <Captions className="h-4 w-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1 text-xs font-bold text-slate-900">
            <Radio className="h-3 w-3 text-rose-500" aria-hidden="true" />
            Live translation
          </p>
          <p className="truncate text-[10px] text-slate-400">
            {officialMode
              ? "Automatically translated into your saved language"
              : "Off in the pre-show lobby"}
          </p>
        </div>
        {/* NO LANGUAGE CONTROL HERE. Every viewer's language already lives in the database
            (profile + the room preference the server records), so the board simply translates
            into it - there is no dropdown, menu or picker in the right sidebar. */}
      </header>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-2 py-2"
      >
        {feed.length === 0 ? (
          <p className="px-2 py-8 text-center text-xs leading-5 text-slate-400">
            {officialMode
              ? "Captions appear here the moment someone speaks."
              : "Switch Live Show on to translate the conversation."}
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {feed.map((item) => {
              const who = memberById.get(item.speakerId);
              const mine = item.speakerId === String(currentUserId ?? "");
              const name = mine ? "You" : who?.displayName || "Speaker";
              return (
                <li
                  key={item.turnId}
                  className="animate-in fade-in slide-in-from-bottom-2 flex gap-2 rounded-xl px-2 py-1.5 transition-colors duration-300 hover:bg-slate-50"
                >
                  <PersonAvatar name={who?.displayName || name} photoURL={who?.photoURL} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[11px] font-semibold text-slate-700">{name}</span>
                      <span
                        className={`flex shrink-0 items-center gap-0.5 rounded px-1 text-[9px] font-bold uppercase ${
                          item.live ? "bg-rose-50 text-rose-600" : "bg-emerald-50 text-emerald-700"
                        }`}
                      >
                        {item.live ? (
                          <Radio className="h-2.5 w-2.5" aria-hidden="true" />
                        ) : (
                          <Check className="h-2.5 w-2.5" aria-hidden="true" />
                        )}
                        {item.live ? "Live" : "Final"}
                      </span>
                      {item.translated && (
                        <span className="shrink-0 text-[9px] font-bold uppercase tracking-wide text-amber-600">
                          {readingLanguageLabel(item.language)}
                        </span>
                      )}
                    </div>
                    <p className="whitespace-pre-wrap break-words text-[13px] leading-5 text-slate-800">
                      {item.text}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {!atBottom && (
        <button
          type="button"
          onClick={() => {
            setAtBottom(true);
            const element = scrollRef.current;
            element?.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
          }}
          className="mx-auto mb-2 rounded-full bg-slate-900/85 px-3 py-1 text-[11px] font-semibold text-white shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        >
          Jump to live captions
        </button>
      )}
    </section>
  );
};

export default CaptionBoard;
