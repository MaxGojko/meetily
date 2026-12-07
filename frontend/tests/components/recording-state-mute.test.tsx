import { afterAll, expect, mock, test } from 'bun:test';
import { act, create } from 'react-test-renderer';
const originalCore = { ...await import('@tauri-apps/api/core') };
const originalEvents = { ...await import('@tauri-apps/api/event') };
afterAll(() => {
  mock.module('@tauri-apps/api/core', () => originalCore);
  mock.module('@tauri-apps/api/event', () => originalEvents);
});

const handlers = new Map<string, (event: { payload: any }) => void>();
const calls: Array<[string, any]> = [];
let backendMute = { microphone_muted: false, system_muted: false };
// When set, get_audio_mute_state answers only when the test releases it (with the state at call time)
let deferredGets: Array<() => void> | null = null;
mock.module('@tauri-apps/api/core', () => ({ invoke: async (cmd: string, args?: any) => {
  calls.push([cmd, args]);
  if (cmd === 'get_audio_mute_state') {
    const snapshot = backendMute;
    if (deferredGets) return new Promise(resolve => deferredGets!.push(() => resolve(snapshot)));
    return snapshot;
  }
  if (cmd === 'set_microphone_muted') { backendMute = { ...backendMute, microphone_muted: args.muted }; return backendMute; }
  if (cmd === 'set_system_audio_muted') { backendMute = { ...backendMute, system_muted: args.muted }; return backendMute; }
  return { is_recording: false, is_paused: false, is_active: false, recording_duration: null, active_duration: null };
} }));
mock.module('@tauri-apps/api/event', () => ({ listen: async (name: string, handler: any) => {
  handlers.set(name, handler);
  return () => { handlers.delete(name); };
} }));
const { RecordingStateProvider, useRecordingState } = await import('../../src/contexts/RecordingStateContext');

test('mute state syncs from command results and audio-mute-changed events', async () => {
  backendMute = { microphone_muted: false, system_muted: true };
  let state: ReturnType<typeof useRecordingState>;
  function Probe() { state = useRecordingState(); return null; }
  let view: ReturnType<typeof create>;
  await act(async () => { view = create(<RecordingStateProvider><Probe /></RecordingStateProvider>); });
  try {
    // initial sync via get_audio_mute_state
    expect(calls.some(([cmd]) => cmd === 'get_audio_mute_state')).toBe(true);
    expect(state!.isSystemMuted).toBe(true);
    expect(state!.isMicMuted).toBe(false);

    await act(async () => { await state!.setMicrophoneMuted(true); });
    expect(calls).toContainEqual(['set_microphone_muted', { muted: true }]);
    expect(state!.isMicMuted).toBe(true);

    await act(async () => { await state!.setSystemAudioMuted(false); });
    expect(calls).toContainEqual(['set_system_audio_muted', { muted: false }]);
    expect(state!.isSystemMuted).toBe(false);

    // backend reset event (e.g. new recording)
    await act(async () => { handlers.get('audio-mute-changed')!({ payload: { microphone_muted: false, system_muted: false } }); });
    expect(state!.isMicMuted).toBe(false);

    // malformed payloads are ignored
    await act(async () => { handlers.get('audio-mute-changed')!({ payload: { nope: 1 } }); });
    expect(state!.isMicMuted).toBe(false);
  } finally {
    await act(async () => { view!.unmount(); });
  }
});

test('a stale get_audio_mute_state response never overwrites a newer change', async () => {
  backendMute = { microphone_muted: false, system_muted: false };
  deferredGets = [];
  let state: ReturnType<typeof useRecordingState>;
  function Probe() { state = useRecordingState(); return null; }
  let view: ReturnType<typeof create>;
  await act(async () => { view = create(<RecordingStateProvider><Probe /></RecordingStateProvider>); });
  try {
    expect(deferredGets.length).toBe(1); // initial get still in flight (answers "unmuted")

    // user toggles while the get is in flight → toggle result wins over the late get
    await act(async () => { await state!.setMicrophoneMuted(true); });
    expect(state!.isMicMuted).toBe(true);
    await act(async () => { deferredGets!.shift()!(); });
    expect(state!.isMicMuted).toBe(true);

    // same for an audio-mute-changed event that lands while a get is in flight
    await act(async () => { handlers.get('recording-started')?.({ payload: {} }); });
    const pending = deferredGets.length;
    await act(async () => { handlers.get('audio-mute-changed')!({ payload: { microphone_muted: true, system_muted: true } }); });
    for (const release of deferredGets.splice(0)) await act(async () => { release(); });
    expect(state!.isSystemMuted).toBe(true);
    expect(state!.isMicMuted).toBe(true);
    expect(pending).toBeGreaterThan(0); // recording-started triggered a refresh

    // with no change in between, a get response is applied
    deferredGets = null;
    backendMute = { microphone_muted: false, system_muted: false };
    await act(async () => { handlers.get('recording-started')!({ payload: {} }); });
    expect(state!.isMicMuted).toBe(false);
    expect(state!.isSystemMuted).toBe(false);
  } finally {
    deferredGets = null;
    await act(async () => { view!.unmount(); });
  }
});
