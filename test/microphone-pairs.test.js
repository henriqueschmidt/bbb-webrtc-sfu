'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createManager, dispose, MEETING_ID, recorderStopped, settle, trackEvent, waitFor } = require('./helpers.js');

const setup = async (t) => {
  const ctx = await createManager();
  t.after(() => dispose(ctx.manager));
  ctx.gateway.recordingStatus.recordOriginalAudio = true;
  const main = trackEvent('microphone', 'TR_normal');
  const original = trackEvent('microphone', 'TR_original');
  original.track.name = 'audio-original';
  original.room.name = 'audio-original:' + MEETING_ID;
  return { ...ctx, main, original };
};

for (const first of ['normal', 'original']) {
  test('cold start records both microphones with ' + first + ' published first', async (t) => {
    const { manager, main, original, fake, roomRecordingStatusMap } = await setup(t);
    roomRecordingStatusMap.clear();
    const ordered = first === 'normal' ? [main, original] : [original, main];
    manager._handleTrackPublished(ordered[0]);
    await settle();
    manager._handleTrackPublished(ordered[1]);
    await waitFor(() => fake.sessions.size === 2);
    assert.deepEqual([...manager._activeRecordings.keys()], ordered.map(e => e.track.sid));
  });
}

test('a late probe response cannot overwrite a newer recording status', async (t) => {
  const { manager, main, fake, roomRecordingStatusMap } = await setup(t);
  roomRecordingStatusMap.clear();
  manager._handleTrackPublished(main);
  manager.handleRecordingStatusChanged(MEETING_ID, false);
  await settle();
  assert.equal(roomRecordingStatusMap.get(MEETING_ID), false);
  assert.equal(fake.sessions.size, 0);
});

test('both microphones resume independently as their old files close', async (t) => {
  const { manager, main, original, fake } = await setup(t);
  for (const event of [main, original]) manager._handleTrackPublished(event);
  await waitFor(() => fake.sessions.size === 2);
  const previous = [...fake.sessions];
  fake.silentStop = true;
  manager.handleRecordingStatusChanged(MEETING_ID, false);
  manager.handleRecordingStatusChanged(MEETING_ID, true);
  await settle();
  for (const id of previous.reverse()) {
    fake.client.deliver(recorderStopped(id));
    await settle();
    assert.equal(fake.sessions.size, 2);
    assert.ok(!fake.sessions.has(id));
  }
  assert.equal(fake.client.published.filter(m => m.id === 'startRecording').length, 4);
  assert.deepEqual([...manager._activeRecordings.keys()].sort(), [main.track.sid, original.track.sid]);
});

test('a second pause cancels a pending resume of both microphones', async (t) => {
  const { manager, main, original, fake } = await setup(t);
  for (const event of [main, original]) manager._handleTrackPublished(event);
  await waitFor(() => fake.sessions.size === 2);
  for (const state of [false, true, false]) manager.handleRecordingStatusChanged(MEETING_ID, state);
  await settle();
  assert.equal(fake.sessions.size, 0);
  assert.equal(fake.client.published.filter(m => m.id === 'startRecording').length, 2);
});

test('status recovery needs no new meeting event and skips unpublished tracks', async (t) => {
  const { manager, gateway, main, original, fake } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const publish = gateway.publish;
  gateway.publish = () => {};
  let deadlines = [];
  t.mock.method(AbortSignal, 'timeout', () => {
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  for (const event of [main, original]) manager._handleTrackPublished(event);
  for (let i = 0; i < 3; i++) {
    assert.equal(deadlines.length, 2);
    for (const d of deadlines) d.abort(new DOMException('timeout', 'TimeoutError'));
    deadlines = [];
    await settle();
  }
  assert.equal(manager._recordingRetryTimeouts.size, 2);
  await manager._handleTrackUnpublished(main);
  gateway.publish = publish;
  t.mock.timers.tick(30000);
  await settle(10);
  assert.equal(manager._recordingRetryTimeouts.size, 0);
  assert.equal(fake.sessions.size, 1);
  assert.ok(manager._activeRecordings.has(original.track.sid));
});

test('both microphone files use single-PC on start and resume, without changing camera recording', async (t) => {
  const { manager, fake, main, original } = await setup(t);
  const camera = trackEvent('camera');
  const starts = () => fake.client.published.filter(m => m.id === 'startRecording');
  for (const event of [main, original, camera]) manager._handleTrackPublished(event);
  await waitFor(() => fake.sessions.size === 3);
  manager.handleRecordingStatusChanged(MEETING_ID, false);
  await waitFor(() => fake.sessions.size === 0);
  manager.handleRecordingStatusChanged(MEETING_ID, true);
  await waitFor(() => fake.sessions.size === 3);
  assert.equal(starts().length, 6);
  for (const cmd of starts()) {
    const opts = cmd.adapterOptions.livekit;
    if (opts.trackIds[0] === camera.track.sid) assert.ok(!Object.hasOwn(opts, 'singlePeerConnection'));
    else assert.equal(opts.singlePeerConnection, true);
  }
});

test('a regular meeting keeps its existing recorder options', async (t) => {
  const { manager, gateway, main, fake } = await setup(t);
  gateway.recordingStatus.recordOriginalAudio = false;
  manager._handleTrackPublished(main);
  await waitFor(() => fake.sessions.size === 1);
  const cmd = fake.client.published.find(m => m.id === 'startRecording');
  assert.deepEqual(cmd.adapterOptions.livekit, { room: MEETING_ID, trackIds: [main.track.sid] });
});
