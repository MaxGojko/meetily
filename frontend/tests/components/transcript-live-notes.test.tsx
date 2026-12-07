import React from 'react';
import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { TranscriptSegmentData } from '../../src/types';

const mocked = [
  '../../src/components/ui/tooltip',
  '../../src/components/ui/dialog',
  '../../src/lib/noteImages',
  '../../src/components/RecordingStatusBar',
  'framer-motion',
];
const originals = await Promise.all(mocked.map(async path => [path, { ...await import(path) }] as const));
afterAll(() => { for (const [path, exports] of originals) mock.module(path, () => exports); });

const Container = ({ children }: any) => <div>{children}</div>;
mock.module('../../src/components/ui/tooltip', () => ({
  Tooltip: Container, TooltipTrigger: Container, TooltipContent: Container, TooltipProvider: Container,
}));
// Radix portals don't work in react-test-renderer: render dialog content inline when open
mock.module('../../src/components/ui/dialog', () => ({
  Dialog: ({ open, children }: any) => (open ? <div data-dialog="open">{children}</div> : null),
  DialogContent: Container, DialogHeader: Container, DialogFooter: Container,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
  DialogDescription: ({ children }: any) => <p>{children}</p>,
  DialogPortal: Container, DialogOverlay: Container, DialogTrigger: Container, DialogClose: Container,
}));
mock.module('../../src/lib/noteImages', () => ({
  getNoteImageSrc: async (file: string) => `asset://note_images/${file}`,
  isValidNoteImageFile: () => true,
  resetNoteImageDirCache: () => {},
}));
mock.module('../../src/components/RecordingStatusBar', () => ({ RecordingStatusBar: () => null }));
const passthrough = ({ children, initial: _i, animate: _a, exit: _e, transition: _t, ...rest }: any) => <div {...rest}>{children}</div>;
mock.module('framer-motion', () => ({
  motion: new Proxy({}, { get: () => passthrough }),
  AnimatePresence: ({ children }: any) => <>{children}</>,
}));

const { VirtualizedTranscriptView } = await import('../../src/components/VirtualizedTranscriptView');

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
});

const segments: TranscriptSegmentData[] = [
  { id: 'a', timestamp: 1, text: 'um hello world', kind: 'transcript', sequenceId: 1 },
  { id: 'n', timestamp: 3, text: 'my note', kind: 'note', sequenceId: 1001 },
  { id: 'i', timestamp: 5, text: '', kind: 'image', imageFile: 'pic.png', sequenceId: 1002 },
];

const key = (k: string, shiftKey = false) => ({ key: k, shiftKey, preventDefault() {}, stopPropagation() {}, nativeEvent: {} });
const byLabel = (label: string) => renderer!.root.findAll(n => n.props['aria-label'] === label && typeof n.type === 'string');

test('click → edit → Enter saves the changed text', async () => {
  const onEdit = mock((_id: string, _text: string) => {});
  await act(async () => {
    renderer = create(<VirtualizedTranscriptView segments={segments} editable onEditSegment={onEdit} onDeleteSegment={() => {}} />);
  });
  // engine text shows filler-word cleanup; editor is prefilled with exactly that
  const editTargets = byLabel('Edit text');
  expect(editTargets[0].props.children).toBe('hello world');
  await act(async () => { editTargets[0].props.onClick(); });
  const textarea = renderer!.root.findByType('textarea');
  expect(textarea.props.value).toBe('hello world');
  await act(async () => { textarea.props.onChange({ target: { value: 'hello brave world' } }); });
  await act(async () => { renderer!.root.findByType('textarea').props.onKeyDown(key('Enter')); });
  expect(onEdit).toHaveBeenCalledWith('a', 'hello brave world');
  expect(renderer!.root.findAllByType('textarea')).toHaveLength(0);
});

test('Shift+Enter does not commit; Esc cancels; unchanged blur is a no-op', async () => {
  const onEdit = mock(() => {});
  await act(async () => {
    renderer = create(<VirtualizedTranscriptView segments={segments} editable onEditSegment={onEdit} onDeleteSegment={() => {}} />);
  });
  await act(async () => { byLabel('Edit text')[1].props.onClick(); });
  await act(async () => { renderer!.root.findByType('textarea').props.onKeyDown(key('Enter', true)); });
  expect(renderer!.root.findAllByType('textarea')).toHaveLength(1);
  await act(async () => { renderer!.root.findByType('textarea').props.onKeyDown(key('Escape')); });
  expect(renderer!.root.findAllByType('textarea')).toHaveLength(0);
  await act(async () => { byLabel('Edit text')[1].props.onClick(); });
  await act(async () => { renderer!.root.findByType('textarea').props.onBlur(); });
  expect(onEdit).not.toHaveBeenCalled();
});

test('committing an empty note deletes it without confirmation', async () => {
  const onDelete = mock((_id: string) => {});
  await act(async () => {
    renderer = create(<VirtualizedTranscriptView segments={segments} editable onEditSegment={() => {}} onDeleteSegment={onDelete} />);
  });
  await act(async () => { byLabel('Edit text')[1].props.onClick(); });
  await act(async () => { renderer!.root.findByType('textarea').props.onChange({ target: { value: '   ' } }); });
  await act(async () => { renderer!.root.findByType('textarea').props.onKeyDown(key('Enter')); });
  expect(onDelete).toHaveBeenCalledWith('n');
  expect(renderer!.root.findAll(n => n.props['data-dialog'] === 'open')).toHaveLength(0);
});

test('trash → confirm calls onDeleteSegment; cancel does not', async () => {
  const onDelete = mock((_id: string) => {});
  await act(async () => {
    renderer = create(<VirtualizedTranscriptView segments={segments} editable onEditSegment={() => {}} onDeleteSegment={onDelete} />);
  });
  await act(async () => { byLabel('Delete note')[1].props.onClick(); });
  let dialog = renderer!.root.findAll(n => n.props['data-dialog'] === 'open');
  expect(dialog).toHaveLength(1);
  expect(JSON.stringify(renderer!.toJSON())).toContain('Delete this note?');
  expect(JSON.stringify(renderer!.toJSON())).toContain('my note');
  const cancel = renderer!.root.findAll(n => n.type === 'button' && n.props.children === 'Cancel')[0];
  await act(async () => { cancel.props.onClick(); });
  expect(onDelete).not.toHaveBeenCalled();

  await act(async () => { byLabel('Delete picture note')[0].props.onClick(); });
  expect(JSON.stringify(renderer!.toJSON())).toContain('Picture note');
  const confirm = renderer!.root.findAll(n => n.type === 'button' && n.props.children === 'Delete')[0];
  await act(async () => { confirm.props.onClick(); });
  expect(onDelete).toHaveBeenCalledWith('i');
});

test('read-only view renders note and image kinds without edit/delete affordances', async () => {
  await act(async () => {
    renderer = create(<VirtualizedTranscriptView segments={segments} />);
  });
  const json = JSON.stringify(renderer!.toJSON());
  expect(json).toContain('my note');
  expect(json).toContain('Note');
  expect(json).toContain('asset://note_images/pic.png');
  expect(json).not.toContain('Add a caption');
  expect(byLabel('Delete note')).toHaveLength(0);
  expect(byLabel('Edit text')).toHaveLength(0);
});

test('editRequestId opens the editor and is acknowledged', async () => {
  const handled = mock(() => {});
  const g = globalThis as any;
  const hadRaf = 'requestAnimationFrame' in g;
  const hadDocument = 'document' in g;
  if (!hadRaf) g.requestAnimationFrame = (cb: () => void) => { cb(); return 0; };
  if (!hadDocument) g.document = { getElementById: () => null };
  try {
    await act(async () => {
      renderer = create(<VirtualizedTranscriptView segments={segments} editable onEditSegment={() => {}}
        onDeleteSegment={() => {}} editRequestId="n" onEditRequestHandled={handled} />);
    });
    expect(handled).toHaveBeenCalled();
    expect(renderer!.root.findByType('textarea').props.value).toBe('my note');
  } finally {
    if (!hadRaf) delete g.requestAnimationFrame;
    if (!hadDocument) delete g.document;
  }
});
