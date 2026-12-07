import React from 'react';
import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
const originals = await Promise.all(['@tauri-apps/api/core', '@tauri-apps/api/path', '@tauri-apps/api/event', '../../src/contexts/RecordingStateContext', '../../src/lib/analytics', '../../src/components/ui/tooltip'].map(async path =>
  [path, { ...await import(path) }] as const));
afterAll(() => { for (const [path, exports] of originals) mock.module(path, () => exports); });

let micMuted = false;
let systemMuted = false;
let stopping = false;
const setMicrophoneMuted = mock(async (muted: boolean) => ({ microphone_muted: muted, system_muted: systemMuted }));
const setSystemAudioMuted = mock(async (muted: boolean) => ({ microphone_muted: micMuted, system_muted: muted }));
const clicks: string[] = [];

mock.module('@tauri-apps/api/core', () => ({ invoke: mock(async () => true) }));
mock.module('@tauri-apps/api/path', () => ({ appDataDir: async () => '/tmp' }));
mock.module('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
mock.module('../../src/contexts/RecordingStateContext', () => ({
  useRecordingState: () => ({
    isPaused: false, isStartingRecording: false, isStopping: stopping,
    isMicMuted: micMuted, isSystemMuted: systemMuted, setMicrophoneMuted, setSystemAudioMuted,
  }),
}));
mock.module('../../src/lib/analytics', () => ({ default: {
  trackButtonClick: (name: string) => { clicks.push(name); }, trackTranscriptionSuccess: () => {},
} }));
const Container = ({ children }: any) => <div>{children}</div>;
mock.module('../../src/components/ui/tooltip', () => ({
  Tooltip: Container, TooltipTrigger: Container, TooltipContent: Container, TooltipProvider: Container,
}));
const { RecordingControls } = await import('../../src/components/RecordingControls');

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  micMuted = false; systemMuted = false; stopping = false;
  setMicrophoneMuted.mockClear(); setSystemAudioMuted.mockClear(); clicks.length = 0;
});

const render = async (extra: Record<string, unknown> = {}) => {
  await act(async () => {
    renderer = create(<RecordingControls isRecording barHeights={[]} onRecordingStop={() => {}}
      onRecordingStart={() => {}} onTranscriptReceived={() => {}}
      isRecordingDisabled={false} isParentProcessing={false} {...extra} />);
  });
};
const button = (label: string) => renderer!.root.find(n => n.type === 'button' && n.props['aria-label'] === label);

test('pause and stop keep their positions before the new controls', async () => {
  await render();
  const labels = renderer!.root.findAllByType('button').map(b => b.props['aria-label']);
  expect(labels.slice(2)).toEqual(['Mute microphone', 'Mute system audio', 'Add note', 'Add picture from clipboard']);
});

test('mute toggles call the context with the inverted state', async () => {
  await render();
  expect(button('Mute microphone').props['aria-pressed']).toBe(false);
  await act(async () => { button('Mute microphone').props.onClick(); });
  expect(setMicrophoneMuted).toHaveBeenCalledWith(true);
  await act(async () => { button('Mute system audio').props.onClick(); });
  expect(setSystemAudioMuted).toHaveBeenCalledWith(true);
  expect(clicks).toEqual(['mute_microphone', 'mute_system_audio']);
});

test('muted state is shown and toggling unmutes', async () => {
  micMuted = true; systemMuted = true;
  await render();
  const mic = button('Unmute microphone');
  expect(mic.props['aria-pressed']).toBe(true);
  expect(mic.props.className).toContain('red');
  await act(async () => { mic.props.onClick(); });
  expect(setMicrophoneMuted).toHaveBeenCalledWith(false);
  await act(async () => { button('Unmute system audio').props.onClick(); });
  expect(setSystemAudioMuted).toHaveBeenCalledWith(false);
});

test('add note / add picture call their callbacks; disabled while stopping', async () => {
  const onAddNote = mock(async () => 'note-1');
  const onAddPicture = mock(async () => null);
  await render({ onAddNote, onAddPicture });
  await act(async () => { button('Add note').props.onClick(); });
  await act(async () => { button('Add picture from clipboard').props.onClick(); });
  expect(onAddNote).toHaveBeenCalledTimes(1);
  expect(onAddPicture).toHaveBeenCalledTimes(1);
  await act(async () => renderer!.unmount());
  renderer = undefined;

  stopping = true;
  await render({ onAddNote, onAddPicture });
  // global stopping shows the processing indicator instead of the controls
  expect(renderer!.root.findAll(n => n.type === 'button' && n.props['aria-label'] === 'Add note')).toHaveLength(0);
});
