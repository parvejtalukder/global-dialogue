"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Captions, Check, Copy, Languages, Radio, Search, X } from "lucide-react";

import {
  buildCaptionFeed,
  formatCaptionTranscript,
  readingLanguageLabel,
} from "@/lib/client/meeting";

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
// optional bilingual original text, live search, and one-click transcript copy.
const CaptionBoard = ({
  turns = [],
  members = [],
  currentUserId = "",
  readerLanguage = "",
  officialMode = true,
  groupName = "Virtual Show",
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

  const [showOriginal, setShowOriginal] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedTurnId, setCopiedTurnId] = useState(null);

  const scrollRef = useRef(null);
  const [atBottom, setAtBottom] = useState(true);

  const visibleFeed = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return feed;
    return feed.filter((item) => {
      const who = memberById.get(item.speakerId);
      const speakerName =
        item.speakerId === String(currentUserId ?? "") ? "you" : (who?.displayName || "").toLowerCase();
      return (
        item.text.toLowerCase().includes(q) ||
        (item.originalText && item.originalText.toLowerCase().includes(q)) ||
        speakerName.includes(q)
      );
    });
  }, [feed, query, memberById, currentUserId]);

  // The animation/auto-scroll trigger: a new turn OR new words on the last one.
  const tailKey = visibleFeed.length
    ? `${visibleFeed[visibleFeed.length - 1].turnId}:${visibleFeed[visibleFeed.length - 1].text.length}`
    : "";

  useEffect(() => {
    if (!atBottom || query.trim()) return;
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }, [tailKey, atBottom, query]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    setAtBottom(element.scrollHeight - element.scrollTop - element.clientHeight < 80);
  };

  const copyText = async (text, turnId = null) => {
    if (!text || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(text);
      if (turnId != null) {
        setCopiedTurnId(turnId);
        setTimeout(() => setCopiedTurnId((curr) => (curr === turnId ? null : curr)), 1600);
      } else {
        setCopiedAll(true);
        setTimeout(() => setCopiedAll(false), 1800);
      }
    } catch {
      // clipboard unavailable
    }
  };

  const handleCopyAll = () => {
    const formatted = formatCaptionTranscript({
      feed,
      memberById,
      currentUserId,
      groupName,
    });
    void copyText(formatted);
  };

  return (
    <section
      aria-label="Live translation captions"
      className={`flex min-h-0 flex-col bg-white ${className}`}
    >
      <header className="flex shrink-0 items-center gap-1.5 border-b border-slate-200 px-3 py-2">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-50 text-amber-600">
          <Captions className="h-4 w-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1 text-xs font-bold text-slate-900">
            <Radio className="h-3 w-3 text-rose-500" aria-hidden="true" />
            Live translation
            <span className="ml-1 rounded bg-slate-100 px-1 py-0.5 text-[9px] font-bold uppercase text-slate-600">
              {readingLanguageLabel(readerLanguage)}
            </span>
          </p>
          <p className="truncate text-[10px] text-slate-400">
            {officialMode
              ? "Automatically translated into your saved language"
              : "Off in the pre-show lobby"}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowOriginal((v) => !v)}
          aria-pressed={showOriginal}
          title={showOriginal ? "Hide original text" : "Show original text alongside translation"}
          aria-label={showOriginal ? "Hide original text" : "Show original text"}
          className={`flex h-8 items-center gap-1 rounded-lg px-2 text-[11px] font-semibold transition-colors ${
            showOriginal
              ? "bg-amber-100 text-amber-800"
              : "text-slate-500 hover:bg-slate-100 hover:text-slate-700"
          }`}
        >
          <Languages className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="hidden xl:inline">Original</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setSearchOpen((v) => !v);
            if (searchOpen) setQuery("");
          }}
          aria-pressed={searchOpen}
          title="Search captions"
          aria-label="Search captions"
          className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
            searchOpen
              ? "bg-amber-100 text-amber-800"
              : "text-slate-500 hover:bg-slate-100 hover:text-slate-700"
          }`}
        >
          <Search className="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        {feed.length > 0 && (
          <button
            type="button"
            onClick={handleCopyAll}
            title="Copy live transcript"
            aria-label="Copy live transcript"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
          >
            {copiedAll ? (
              <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        )}
      </header>

      {searchOpen && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-100 bg-slate-50 px-3 py-1.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter captions or speaker…"
            aria-label="Filter captions"
            autoFocus
            className="min-w-0 flex-1 bg-transparent text-xs text-slate-800 outline-none placeholder:text-slate-400"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear filter"
              className="rounded p-0.5 text-slate-400 hover:text-slate-600"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-2 py-2"
      >
        {visibleFeed.length === 0 ? (
          <p className="px-2 py-8 text-center text-xs leading-5 text-slate-400">
            {query.trim()
              ? "No matching captions."
              : officialMode
              ? "Captions appear here the moment someone speaks."
              : "Switch Live Show on to translate the conversation."}
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {visibleFeed.map((item) => {
              const who = memberById.get(item.speakerId);
              const mine = item.speakerId === String(currentUserId ?? "");
              const name = mine ? "You" : who?.displayName || "Speaker";
              const showDual =
                showOriginal && item.translated && item.originalText && item.originalText !== item.text;
              const isCopied = copiedTurnId === item.turnId;
              return (
                <li
                  key={item.turnId}
                  className={`group animate-in fade-in slide-in-from-bottom-2 flex gap-2 rounded-xl px-2 py-1.5 transition-colors duration-300 ${
                    item.live
                      ? "bg-amber-50/60 ring-1 ring-amber-200/70"
                      : "hover:bg-slate-50"
                  }`}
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
                          <Radio className="h-2.5 w-2.5 animate-pulse" aria-hidden="true" />
                        ) : (
                          <Check className="h-2.5 w-2.5" aria-hidden="true" />
                        )}
                        {item.live ? "Live" : "Final"}
                      </span>
                      {item.translated && (
                        <span className="shrink-0 text-[9px] font-bold uppercase tracking-wide text-amber-600">
                          {item.speakerLanguage
                            ? `${readingLanguageLabel(item.speakerLanguage)} → ${readingLanguageLabel(item.language)}`
                            : readingLanguageLabel(item.language)}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => void copyText(item.text, item.turnId)}
                        aria-label="Copy caption"
                        title="Copy caption"
                        className="ml-auto shrink-0 rounded p-1 text-slate-400 opacity-100 transition-opacity hover:text-slate-700 focus:opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus:opacity-100"
                      >
                        {isCopied ? (
                          <Check className="h-3 w-3 text-emerald-600" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    </div>
                    <p className="whitespace-pre-wrap break-words text-[13px] leading-5 text-slate-800">
                      {item.text}
                    </p>
                    {showDual && (
                      <p className="mt-0.5 whitespace-pre-wrap break-words border-l-2 border-slate-200 pl-2 text-[11px] leading-4 text-slate-500">
                        {item.originalText}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {!atBottom && !query.trim() && (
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
