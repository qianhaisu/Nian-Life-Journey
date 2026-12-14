"use client";

import { useCallback, useEffect, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { dayMediaKind } from "@/components/day-photos";
import { PhotoGallery } from "@/components/photo-viewer";
import type { PhotoDay } from "@/lib/memory-chapters";

export function DayAlbumSheet({
  album,
  dateLabel,
  ageLabel,
  onClose,
  returnFocusTo,
}: {
  album: PhotoDay;
  dateLabel: string;
  ageLabel?: string;
  onClose: () => void;
  returnFocusTo: RefObject<HTMLButtonElement | null>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closingRef = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    closingRef.current = false;
    if (dialog && !dialog.open) dialog.showModal();
    // The back button closes the album, the way it closes the photo viewer. The viewer opened from
    // inside the album pushes its own entry on top of this one, so a popstate that only takes the
    // viewer away lands back on this entry and must leave the album open.
    history.pushState({ nianDayAlbum: album.day }, "");
    const onPop = () => { if (history.state?.nianDayAlbum !== album.day) onClose(); };
    window.addEventListener("popstate", onPop);
    const focusBack = returnFocusTo.current;
    return () => {
      window.removeEventListener("popstate", onPop);
      if (dialog?.open) dialog.close();
      focusBack?.focus({ preventScroll: true });
    };
  }, [album.day, onClose, returnFocusTo]);

  const closeViaUI = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    history.back();
  }, []);

  const titleId = `day-album-${album.day}`;
  // Named for what is in it, the same way 「这一天的照片」 and the month album name themselves: once the
  // archive's videos are deliverable (data track A3, 2026-09-13), a day can hold clips too.
  const kind = dayMediaKind(album.photos);
  // Portalled to <body>: month moments animate with transforms, and a native modal <dialog>
  // renders in the top layer while keeping the page underneath inert automatically.
  return createPortal(
    <dialog
      className="day-album-sheet"
      aria-labelledby={titleId}
      ref={dialogRef}
      onCancel={(e) => { e.preventDefault(); closeViaUI(); }}
    >
      <header className="day-album-head">
        <div>
          <span className="section-mark">这个月的相册</span>
          <h2 id={titleId} className="serif">{dateLabel}</h2>
          {ageLabel ? <p>当时 {ageLabel} · 这一天拍下的{kind}</p> : <p>这一天拍下的{kind}</p>}
        </div>
        <button type="button" className="day-album-close" onClick={closeViaUI} aria-label="关闭相册，回到日记" autoFocus>✕</button>
      </header>
      <div className="day-album-body">
        <PhotoGallery photos={album.photos} dateLabel={dateLabel} ageLabel={ageLabel} stripSizes="(max-width: 700px) 32vw, 240px" />
      </div>
      <footer className="day-album-foot">
        <button type="button" className="day-album-back" onClick={closeViaUI}>← 回到日记</button>
      </footer>
    </dialog>,
    document.body,
  );
}
