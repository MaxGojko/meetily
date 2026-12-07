import React from 'react';
import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { TranscriptSegmentData } from '../../src/types';

// Editor lifecycle in the transcript list: unmount-commit, remount with draft, frozen render
// mode, editable → false, IME. Same mocking conventions as transcript-live-notes.test.tsx,
// plus a controllable virtualizer (react-test-renderer has no layout to measure).

const mocked = [
  '../../src/components/ui/tooltip',
  '../../src/components/ui/dialog',
  '../../src/lib/noteImages',
  '../../src/components/RecordingStatusBar',
  'framer-motion',
  '@tanstack/react-virtual',
];
const originals = await Promise.all(mocked.map(async path => [path, { ...await import(path) }] as const));
afterAll(() => { for (const [path, exports] of originals) mock.module(path, () => exports); });

const Container = ({ children }: any) => <div>{children}</div>;
mock.module('../../src/components/ui/tooltip', () => ({
  Tooltip: Container, TooltipTrigger: Container, TooltipContent: Container, TooltipProvider: Container,
}));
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

// Virtual window controlled by the tests; `forceHidden` drops rows even if the range
// extractor keeps them (simulates any other remount of a virtual row)
const virtualWindow = { start: 0, end: 1000 };
const forceHidden = new Set<number>();
const defaultRangeExtractor = (range: { startIndex: number; endIndex: number; overscan: number; count: number }) => {
  const out: number[] = [];
  const end = Math.min(range.endIndex + range.overscan, range.count - 1);
  for (let i = Math.max(range.startIndex - range.overscan, 0); i <= end; i++) out.push(i);
  return out;
};
mock.module('@tanstack/react-virtual', () => ({
  defaultRangeExtractor,
  useVirtualizer: (options: any) => ({
    getVirtualItems: () => {
      if (options.count === 0) return [];
      const range = {
        startIndex: Math.min(virtualWindow.start, options.count - 1),
        endIndex: Math.min(virtualWindow.end, options.count - 1),
        overscan: 0,
        count: options.count,
      };
      return (options.rangeExtractor ?? defaultRangeExtractor)(range)
        .filter((index: number) => !forceHidden.has(index))
        .map((index: number) => ({ index, key: index, start: index * 60, size: 60, end: index * 60 + 60, lane: 0 }));
    },
    getTotalSize: () => options.count * 60,
    measureElement: () => {},
    scrollToIndex: () => {},
    scrollToOffset: () => {},
  }),
}));

const { VirtualizedTranscriptView } = await import('../../src/components/VirtualizedTranscriptView');
const { InlineTextEditor } = await import('../../src/components/notes/InlineTextEditor');
const { commitOpenInlineEditor } = await import('../../src/lib/liveNotes');

// Fake DOM nodes for textareas: focus / caret / activeElement
const fakeDocument: { activeElement: any } = { activeElement: null };
let textareaNodes: any[] = [];
function createNodeMock(element: any) {
  if (element.type !== 'textarea') return null;
  const node: any = {
    style: {},
    scrollHeight: 24,
    value: element.props.value ?? '',
    selectionStart: 0,
    selectionEnd: 0,
    tagName: 'TEXTAREA',
    ownerDocument: fakeDocument,
    focusCalls: 0,
    focus() { node.focusCalls++; fakeDocument.activeElement = node; },
    blur() { if (fakeDocument.activeElement === node) fakeDocument.activeElement = null; },
    setSelectionRange(start: number, end: number) { node.selectionStart = start; node.selectionEnd = end; },
  };
  textareaNodes.push(node);
  return node;
}

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  textareaNodes = [];
  fakeDocument.activeElement = null;
  virtualWindow.start = 0;
  virtualWindow.end = 1000;
  forceHidden.clear();
});

const makeSegments = (count: number): TranscriptSegmentData[] =>
  Array.from({ length: count }, (_, i) => ({ id: `s${i}`, timestamp: i, text: `row ${i}`, kind: 'transcript', sequenceId: i + 1 }));
const note: TranscriptSegmentData = { id: 'n', timestamp: 0.5, text: 'my note', kind: 'note', sequenceId: 1001 };

const key = (k: string, extra: Record<string, unknown> = {}) => ({ key: k, shiftKey: false, keyCode: 0, preventDefault() {}, stopPropagation() {}, nativeEvent: {}, ...extra });
const textareas = () => renderer!.root.findAllByType('textarea');
const textarea = () => renderer!.root.findByType('textarea');
const editTarget = (text: string) => renderer!.root.find(n => n.props['aria-label'] === 'Edit text' && n.type === 'p' && n.props.children === text);
const type = async (value: string) => { await act(async () => { textarea().props.onChange({ target: { value } }); }); };

interface Spies {
  onEdit: ReturnType<typeof mock>;
  onDelete: ReturnType<typeof mock>;
  onEditingChange: ReturnType<typeof mock>;
}
function makeSpies(): Spies {
  return {
    onEdit: mock((_id: string, _text: string) => {}),
    onDelete: mock((_id: string) => {}),
    onEditingChange: mock((_id: string | null) => {}),
  };
}
const view = (segments: TranscriptSegmentData[], spies: Spies, editable = true) => (
  <VirtualizedTranscriptView segments={segments} editable={editable} onEditSegment={spies.onEdit}
    onDeleteSegment={spies.onDelete} onEditingChange={spies.onEditingChange} />
);
const lastEditing = (spies: Spies) => spies.onEditingChange.mock.calls.at(-1)?.[0];

test('editable → false with an open editor commits the typed text and reports "not editing"', async () => {
  const spies = makeSpies();
  const segments = [note, ...makeSegments(2)];
  await act(async () => { renderer = create(view(segments, spies), { createNodeMock }); });
  await act(async () => { editTarget('my note').props.onClick(); });
  expect(lastEditing(spies)).toBe('n');
  await type('my note, extended');

  await act(async () => { renderer!.update(view(segments, spies, false)); });
  expect(textareas()).toHaveLength(0);
  expect(spies.onEdit).toHaveBeenCalledTimes(1);
  expect(spies.onEdit).toHaveBeenCalledWith('n', 'my note, extended');
  expect(lastEditing(spies)).toBeNull(); // auto-scroll suppression released

  // editing again later starts from the committed row, not a stale draft
  await act(async () => { renderer!.update(view(segments, spies, true)); });
  expect(textareas()).toHaveLength(0);
});

test('Enter then unmount commits once; Esc then unmount does not commit', async () => {
  const spies = makeSpies();
  const segments = [note, ...makeSegments(2)];
  await act(async () => { renderer = create(view(segments, spies), { createNodeMock }); });

  await act(async () => { editTarget('row 0').props.onClick(); });
  await type('row zero');
  await act(async () => { textarea().props.onKeyDown(key('Enter')); });
  await act(async () => { renderer!.update(view(segments, spies, false)); });
  expect(spies.onEdit).toHaveBeenCalledTimes(1);
  expect(spies.onEdit).toHaveBeenCalledWith('s0', 'row zero');

  await act(async () => { renderer!.update(view(segments, spies, true)); });
  await act(async () => { editTarget('row 1').props.onClick(); });
  await type('discard me');
  await act(async () => { textarea().props.onKeyDown(key('Escape')); });
  await act(async () => { renderer!.update(view(segments, spies, false)); });
  expect(spies.onEdit).toHaveBeenCalledTimes(1);
});

test('row removed while editing (deleted elsewhere / list cleared) commits the draft', async () => {
  const spies = makeSpies();
  const segments = [note, ...makeSegments(2)];
  await act(async () => { renderer = create(view(segments, spies), { createNodeMock }); });
  await act(async () => { editTarget('row 1').props.onClick(); });
  await type('row one!');
  await act(async () => { renderer!.update(view(segments.filter(s => s.id !== 's1'), spies)); });
  expect(spies.onEdit).toHaveBeenCalledWith('s1', 'row one!');
  expect(lastEditing(spies)).toBeNull();

  // list cleared
  await act(async () => { editTarget('row 0').props.onClick(); });
  await type('row zero!');
  await act(async () => { renderer!.update(view([], spies)); });
  expect(spies.onEdit).toHaveBeenCalledWith('s0', 'row zero!');
});

test('unmounting the whole list commits the open editor', async () => {
  const spies = makeSpies();
  await act(async () => { renderer = create(view([note], spies), { createNodeMock }); });
  await act(async () => { editTarget('my note').props.onClick(); });
  await type('written before navigating away');
  await act(async () => { renderer!.unmount(); });
  renderer = undefined;
  expect(spies.onEdit).toHaveBeenCalledTimes(1);
  expect(spies.onEdit).toHaveBeenCalledWith('n', 'written before navigating away');
});

test('crossing the virtualization threshold while editing does not remount the editor', async () => {
  const spies = makeSpies();
  const nine = makeSegments(9);
  await act(async () => { renderer = create(view(nine, spies), { createNodeMock }); });
  await act(async () => { editTarget('row 2').props.onClick(); });
  await type('row two, typing…');
  const ten = makeSegments(10);

  await act(async () => { renderer!.update(view(ten, spies)); });
  expect(textareaNodes).toHaveLength(1); // same editor instance
  expect(textarea().props.value).toBe('row two, typing…');
  expect(spies.onEdit).not.toHaveBeenCalled();
  expect(renderer!.root.findAll(n => n.props['data-index'] !== undefined)).toHaveLength(0); // still simple mode

  await act(async () => { textarea().props.onKeyDown(key('Enter')); });
  expect(spies.onEdit).toHaveBeenCalledWith('s2', 'row two, typing…');
  // editor closed: the list switches to the virtualized mode now
  expect(renderer!.root.findAll(n => n.props['data-index'] !== undefined).length).toBeGreaterThan(0);
});

test('the row being edited stays rendered when scrolled out of the virtual window', async () => {
  const spies = makeSpies();
  const rows = makeSegments(12);
  await act(async () => { renderer = create(view(rows, spies), { createNodeMock }); });
  await act(async () => { editTarget('row 11').props.onClick(); });
  await type('row eleven…');
  virtualWindow.start = 0;
  virtualWindow.end = 3;
  await act(async () => { renderer!.update(view([...rows], spies)); });
  expect(textareaNodes).toHaveLength(1);
  expect(textarea().props.value).toBe('row eleven…');
  expect(renderer!.root.findAll(n => n.props['data-index'] !== undefined).map(n => n.props['data-index']))
    .toEqual([0, 1, 2, 3, 11]);
});

test('a remount mid-edit keeps editing with the draft, focus and caret; it does not commit', async () => {
  const spies = makeSpies();
  const rows = makeSegments(12);
  await act(async () => { renderer = create(view(rows, spies), { createNodeMock }); });
  await act(async () => { editTarget('row 5').props.onClick(); });
  expect(textareaNodes[0].focusCalls).toBe(1);
  expect(textareaNodes[0].selectionStart).toBe('row 5'.length); // caret at the end on first open
  await type('row five, half-typed');
  textareaNodes[0].setSelectionRange(3, 3); // user moved the caret

  forceHidden.add(5);
  await act(async () => { renderer!.update(view([...rows], spies)); });
  expect(textareas()).toHaveLength(0);
  expect(spies.onEdit).not.toHaveBeenCalled(); // remount ≠ end of editing
  expect(lastEditing(spies)).toBe('s5');

  forceHidden.clear();
  await act(async () => { renderer!.update(view([...rows], spies)); });
  expect(textareaNodes).toHaveLength(2);
  expect(textarea().props.value).toBe('row five, half-typed');
  expect(textareaNodes[1].focusCalls).toBe(1);
  expect([textareaNodes[1].selectionStart, textareaNodes[1].selectionEnd]).toEqual([3, 3]);
  expect(spies.onEdit).not.toHaveBeenCalled();

  // keeps working normally afterwards
  await type('row five, done');
  await act(async () => { textarea().props.onKeyDown(key('Enter')); });
  expect(spies.onEdit).toHaveBeenCalledTimes(1);
  expect(spies.onEdit).toHaveBeenCalledWith('s5', 'row five, done');
});

test('a remounted editor does not steal focus if the old one was not focused', async () => {
  const spies = makeSpies();
  const rows = makeSegments(12);
  await act(async () => { renderer = create(view(rows, spies), { createNodeMock }); });
  await act(async () => { editTarget('row 4').props.onClick(); });
  await type('row four');
  fakeDocument.activeElement = null; // e.g. focus moved elsewhere without a blur reaching React
  forceHidden.add(4);
  await act(async () => { renderer!.update(view([...rows], spies)); });
  forceHidden.clear();
  await act(async () => { renderer!.update(view([...rows], spies)); });
  expect(textarea().props.value).toBe('row four');
  expect(textareaNodes[1].focusCalls).toBe(0);
});

test('a remount followed by the end of editing commits the draft (scrolled out, then editable=false)', async () => {
  const spies = makeSpies();
  const rows = makeSegments(12);
  await act(async () => { renderer = create(view(rows, spies), { createNodeMock }); });
  await act(async () => { editTarget('row 7').props.onClick(); });
  await type('row seven draft');
  forceHidden.add(7);
  await act(async () => { renderer!.update(view([...rows], spies)); });
  expect(spies.onEdit).not.toHaveBeenCalled();
  await act(async () => { renderer!.update(view([...rows], spies, false)); });
  expect(spies.onEdit).toHaveBeenCalledTimes(1);
  expect(spies.onEdit).toHaveBeenCalledWith('s7', 'row seven draft');
});

test('IME: Enter confirming a candidate never commits', async () => {
  const spies = makeSpies();
  await act(async () => { renderer = create(view([note], spies), { createNodeMock }); });
  await act(async () => { editTarget('my note').props.onClick(); });
  await type('にほんご');
  await act(async () => { textarea().props.onKeyDown(key('Enter', { nativeEvent: { isComposing: true } })); });
  await act(async () => { textarea().props.onKeyDown(key('Enter', { keyCode: 229 })); }); // WebKit
  await act(async () => { textarea().props.onCompositionStart(); });
  await act(async () => { textarea().props.onKeyDown(key('Enter')); });
  // compositionend and the confirming Enter in the same tick
  await act(async () => {
    textarea().props.onCompositionEnd();
    textarea().props.onKeyDown(key('Enter'));
  });
  expect(spies.onEdit).not.toHaveBeenCalled();
  expect(textareas()).toHaveLength(1);

  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  await act(async () => { textarea().props.onKeyDown(key('Enter')); });
  expect(spies.onEdit).toHaveBeenCalledWith('n', 'にほんご');
});

test('edited engine rows render verbatim with line breaks; unedited rows get filler cleanup', async () => {
  const rows: TranscriptSegmentData[] = [
    { id: 'e', timestamp: 1, text: 'Oh no, ship it\nFriday', kind: 'transcript', sequenceId: 1, edited: true },
    { id: 'u', timestamp: 2, text: 'Oh no, ship it\nFriday', kind: 'transcript', sequenceId: 2 },
  ];
  await act(async () => { renderer = create(<VirtualizedTranscriptView segments={rows} />); });
  const paragraphs = renderer!.root.findAll(n => n.type === 'p' && typeof n.props.children === 'string');
  expect(paragraphs[0].props.children).toBe('Oh no, ship it\nFriday');
  expect(paragraphs[0].props.className).toContain('whitespace-pre-wrap');
  expect(paragraphs[1].props.children).toBe('no, ship it Friday');
});

test('standalone InlineTextEditor commits on unmount unless it already committed or cancelled', async () => {
  const onCommit = mock((_v: string) => {});
  const onCancel = mock(() => {});
  const editor = <InlineTextEditor initialValue="a" onCommit={onCommit} onCancel={onCancel} />;

  await act(async () => { renderer = create(editor, { createNodeMock }); });
  await act(async () => { textarea().props.onChange({ target: { value: 'abc' } }); });
  await act(async () => { renderer!.unmount(); });
  renderer = undefined;
  expect(onCommit.mock.calls).toEqual([['abc']]);

  await act(async () => { renderer = create(editor, { createNodeMock }); });
  await act(async () => { textarea().props.onKeyDown(key('Enter')); });
  await act(async () => { renderer!.unmount(); });
  renderer = undefined;
  expect(onCommit.mock.calls).toEqual([['abc'], ['a']]);

  await act(async () => { renderer = create(editor, { createNodeMock }); });
  await act(async () => { textarea().props.onKeyDown(key('Escape')); });
  await act(async () => { renderer!.unmount(); });
  renderer = undefined;
  expect(onCommit).toHaveBeenCalledTimes(2);
  expect(onCancel).toHaveBeenCalledTimes(1);
});

test('stop flow: commitOpenInlineEditor commits a still-open editor before the snapshot', async () => {
  const spies = makeSpies();
  await act(async () => { renderer = create(view([note], spies), { createNodeMock }); });
  await act(async () => { editTarget('my note').props.onClick(); });
  await type('typed while stopping');
  // a real browser dispatches blur → React onBlur; wire the fake node the same way
  const node = textareaNodes[0];
  expect(fakeDocument.activeElement).toBe(node);
  node.blur = () => { fakeDocument.activeElement = null; textarea().props.onBlur(); };
  const g = globalThis as any;
  const hadDocument = 'document' in g;
  const previous = g.document;
  g.document = fakeDocument;
  try {
    await act(async () => { await commitOpenInlineEditor(); });
  } finally {
    if (hadDocument) g.document = previous; else delete g.document;
  }
  expect(spies.onEdit).toHaveBeenCalledWith('n', 'typed while stopping');
  expect(textareas()).toHaveLength(0);
});
