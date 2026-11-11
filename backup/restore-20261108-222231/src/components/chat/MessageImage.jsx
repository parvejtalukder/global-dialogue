"use client";
/* eslint-disable @next/next/no-img-element */

import { useEffect, useState } from "react";
import { ImageOff, LoaderCircle, X } from "lucide-react";
import { resolveImageSources } from "@/lib/client/messages";

// Responsive thumbnail with loading/error states and click/tap-to-enlarge.
// Cloudinary already delivers an optimized thumbnail; we intentionally render a
// plain <img> to avoid double-processing user images.
const MessageImage = ({ message }) => {
  const sources = resolveImageSources(message);
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!sources) return null;

  if (errored) {
    return (
      <div className="mb-2 flex h-40 w-52 items-center justify-center gap-2 rounded-lg bg-slate-100 text-slate-400">
        <ImageOff className="h-5 w-5" />
        <span className="text-xs">Image unavailable</span>
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="View larger image"
        className="relative mb-2 block max-w-full overflow-hidden rounded-lg"
      >
        {!loaded && (
          <span className="absolute inset-0 flex h-40 w-52 items-center justify-center bg-slate-100">
            <LoaderCircle className="h-5 w-5 animate-spin text-slate-400" />
          </span>
        )}
        <img
          src={sources.thumbnailUrl}
          alt="Shared image"
          onLoad={() => setLoaded(true)}
          onError={() => setErrored(true)}
          className="max-h-72 w-auto max-w-full rounded-lg object-contain"
        />
      </button>

      {open && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
        >
          <button
            type="button"
            aria-label="Close image"
            onClick={() => setOpen(false)}
            className="absolute right-4 top-4 rounded-full bg-white/10 p-2 text-white hover:bg-white/20"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={sources.url}
            alt="Shared image enlarged"
            onClick={(event) => event.stopPropagation()}
            className="max-h-full max-w-full rounded-lg object-contain"
          />
        </div>
      )}
    </>
  );
};

export default MessageImage;
