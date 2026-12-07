'use client';

import { memo, useEffect, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { getNoteImageSrc } from '@/lib/noteImages';

export interface NoteImageProps {
  imageFile: string | null | undefined;
  /** Open a larger preview; omit to render a non-interactive image */
  onOpen?: (imageFile: string) => void;
  className?: string;
}

/**
 * Thumbnail of a picture note (max ~220px high), loaded through the asset protocol.
 * Shows a small placeholder while resolving and a fallback when the file is missing.
 */
export const NoteImage = memo(function NoteImage({ imageFile, onOpen, className }: NoteImageProps) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setSrc(null);
    setFailed(false);
    if (!imageFile) {
      setFailed(true);
      return;
    }
    getNoteImageSrc(imageFile)
      .then(url => { if (!cancelled) setSrc(url); })
      .catch(error => {
        console.warn('[Live notes] Could not resolve note image:', error);
        if (!cancelled) setFailed(true);
      });
    return () => { cancelled = true; };
  }, [imageFile]);

  if (failed) {
    return (
      <div className={`flex items-center gap-2 rounded-lg border border-dashed border-gray-300 bg-gray-50 px-3 py-4 text-sm text-gray-500 ${className ?? ''}`}>
        <ImageOff className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
        <span>Image unavailable</span>
      </div>
    );
  }

  if (!src) {
    // Reserve some height while resolving to limit layout jumps
    return <div className={`h-24 w-40 animate-pulse rounded-lg border border-gray-200 bg-gray-100 ${className ?? ''}`} aria-hidden="true" />;
  }

  const img = (
    <img
      src={src}
      alt="Picture note"
      loading="lazy"
      onError={() => setFailed(true)}
      className="block max-h-[220px] max-w-full rounded-lg border border-gray-200 object-contain"
    />
  );

  if (!onOpen || !imageFile) {
    return <div className={className}>{img}</div>;
  }

  return (
    <button
      type="button"
      onClick={() => onOpen(imageFile)}
      aria-label="Open picture"
      title="Open picture"
      className={`block rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-300 ${className ?? ''}`}
    >
      {img}
    </button>
  );
});
