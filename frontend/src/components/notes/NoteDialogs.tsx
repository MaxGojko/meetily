'use client';

import { useEffect, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { TranscriptKind } from '@/types';
import { getNoteImageSrc } from '@/lib/noteImages';
import { ImageOff } from 'lucide-react';

export interface DeleteNoteTarget {
  id: string;
  kind: TranscriptKind;
  preview: string;
}

export interface DeleteNoteDialogProps {
  target: DeleteNoteTarget | null;
  onConfirm: (id: string) => void;
  onCancel: () => void;
}

/** Single confirmation dialog shared by all rows of the list */
export function DeleteNoteDialog({ target, onConfirm, onCancel }: DeleteNoteDialogProps) {
  const preview = target
    ? target.kind === 'image'
      ? target.preview.trim() ? `Picture note: ${target.preview.trim()}` : 'Picture note'
      : target.preview.trim() || 'Empty note'
    : '';

  return (
    <Dialog open={target !== null} onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Delete this note?</DialogTitle>
          <DialogDescription className="truncate" title={preview}>
            {preview}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => { if (target) onConfirm(target.id); }}
            autoFocus
          >
            Delete
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface ImagePreviewDialogProps {
  imageFile: string | null;
  onClose: () => void;
}

/** Larger preview of a picture note */
export function ImagePreviewDialog({ imageFile, onClose }: ImagePreviewDialogProps) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setSrc(null);
    setFailed(false);
    if (!imageFile) return;
    getNoteImageSrc(imageFile)
      .then(url => { if (!cancelled) setSrc(url); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [imageFile]);

  return (
    <Dialog open={imageFile !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>Picture note</DialogTitle>
          <DialogDescription className="sr-only">Full-size preview of the picture note</DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[75vh] items-center justify-center overflow-auto">
          {failed ? (
            <div className="flex items-center gap-2 py-8 text-sm text-gray-500">
              <ImageOff className="h-4 w-4" aria-hidden="true" />
              <span>Image unavailable</span>
            </div>
          ) : src ? (
            <img
              src={src}
              alt="Picture note"
              onError={() => setFailed(true)}
              className="max-h-[75vh] max-w-full rounded-md object-contain"
            />
          ) : (
            <div className="h-40 w-full animate-pulse rounded-md bg-gray-100" aria-hidden="true" />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
