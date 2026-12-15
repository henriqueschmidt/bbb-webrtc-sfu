'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createManager, dispose, MEETING_ID, recorderStopped, settle, trackEvent, waitFor,
} = require('./helpers.js');
const { hrTime } = require('../lib/common/utils.js');
const C = require('../lib/bbb/messages/Constants.js');

const room = 'audio-original:' + MEETING_ID;
const setup = async (t) => {
  const ctx = await createManager({ capabilities: ['mediaTimestamps'] });
  t.after(() => dispose(ctx.manager));
  Object.assign(ctx.gateway.recordingStatus, { recordOriginalAudio: true, recordUserAudio: true });
  const event = trackEvent('microphone', 'TR_original');
  event.room.name = room;
  event.track.name = 'audio-original';
  const commands = (id) => ctx.fake.client.published.filter((msg) => msg.id === id);
  return { ...ctx, event, commands };
};

test('one auxiliary file per publication even if recording starts during the probe', async (t) => {
  const { manager, event, gateway, commands, fake } = await setup(t);
  manager._handleTrackPublished(event);
  manager._handleTrackPublished(event);
  manager.handleRecordingStatusChanged(MEETING_ID, true);
  assert.equal(gateway.listenerCount(C.RECORDING_STATUS_REPLY_MESSAGE_2x + MEETING_ID), 1);
  await waitFor(() => fake.sessions.size === 1);
  await settle();
  assert.equal(commands('startRecording').length, 1);
  const [start] = commands('startRecording');
  assert.equal(start.adapterOptions.livekit.room, room);
  assert.ok(start.fileName.startsWith('audio-original/' + MEETING_ID + '/'));
  const mediaStartHR = hrTime();
  fake.client.deliver({
    id: 'recordingMediaStarted', recordingSessionId: start.recordingSessionId, mediaStartHR, mediaStartUTC: Date.now(),
  });
  await manager._handleTrackUnpublished(event);
  await waitFor(() => fake.sessions.size === 0);
  assert.deepEqual(gateway.writes.map((msg) => msg.eventName),
    ['OriginalAudioTrackPublishedEvent', 'OriginalAudioTrackUnpublishedEvent']);
  assert.equal(gateway.writes[0].timestamp, mediaStartHR);
  assert.equal(commands('stopRecording').length, 1);
});

test('a quick resume waits for the previous file to close and ignores its late stop', async (t) => {
  const { manager, event, commands, fake } = await setup(t);
  manager._handleTrackPublished(event);
  await waitFor(() => fake.sessions.size === 1);
  fake.silentStop = true;
  const [first] = fake.sessions;
  manager.handleRecordingStatusChanged(MEETING_ID, false);
  manager.handleRecordingStatusChanged(MEETING_ID, true);
  await settle();
  assert.equal(commands('startRecording').length, 1);
  fake.client.deliver(recorderStopped(first));
  await waitFor(() => commands('startRecording').length === 2 && fake.sessions.size === 1);
  const [second] = fake.sessions;
  assert.notEqual(first, second);
  fake.client.deliver(recorderStopped(first));
  assert.equal(manager._activeRecordings.get(event.track.sid).recordingSessionId, second);
  fake.silentStop = false;
  await manager._handleTrackUnpublished(event);
  await waitFor(() => fake.sessions.size === 0);
});

test('unpublishing during a pending resume prevents any new file', async (t) => {
  const { manager, event, commands, fake } = await setup(t);
  manager._handleTrackPublished(event);
  await waitFor(() => fake.sessions.size === 1);
  manager.handleRecordingStatusChanged(MEETING_ID, false);
  manager.handleRecordingStatusChanged(MEETING_ID, true);
  await manager._handleTrackUnpublished(event);
  await settle();
  assert.equal(fake.sessions.size, 0);
  assert.equal(commands('startRecording').length, 1);
  assert.equal(commands('stopRecording').length, 1);
});

for (const flag of ['recordOriginalAudio', 'recordUserAudio']) {
  test('skips auxiliary audio when ' + flag + ' is false', async (t) => {
    const { manager, gateway, commands, event } = await setup(t);
    gateway.recordingStatus[flag] = false;
    manager._handleTrackPublished(event);
    await settle();
    assert.equal(commands('startRecording').length, 0);
  });
}

test('unpublish and meeting end cancel unanswered recording status requests', async (t) => {
  const { manager, gateway, event, commands } = await setup(t);
  gateway.publish = () => {};
  const key = C.RECORDING_STATUS_REPLY_MESSAGE_2x + MEETING_ID;
  manager._handleTrackPublished(event);
  assert.equal(gateway.listenerCount(key), 1);
  await manager._handleTrackUnpublished(event);
  assert.equal(gateway.listenerCount(key), 0);
  await settle();
  manager._handleTrackPublished(event);
  assert.equal(gateway.listenerCount(key), 1);
  await manager.stopAllFromMeeting(MEETING_ID);
  await settle();
  assert.equal(gateway.listenerCount(key), 0);
  assert.equal(manager._originalAudioProbes.size, 0);
  assert.equal(commands('startRecording').length, 0);
});

test('bounded status retries release the last listener and allow a later start', async (t) => {
  const { manager, gateway, event, fake } = await setup(t);
  const publish = gateway.publish;
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', () => {
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  gateway.publish = () => {};
  manager._handleTrackPublished(event);
  for (let i = 0; i < 3; i++) {
    assert.equal(gateway.listenerCount(C.RECORDING_STATUS_REPLY_MESSAGE_2x + MEETING_ID), 1);
    deadlines[i].abort(new DOMException('timeout', 'TimeoutError'));
    await settle();
  }
  assert.equal(gateway.listenerCount(C.RECORDING_STATUS_REPLY_MESSAGE_2x + MEETING_ID), 0);
  assert.equal(deadlines.length, 3);
  gateway.publish = publish;
  manager.handleRecordingStatusChanged(MEETING_ID, true);
  await waitFor(() => fake.sessions.size === 1);
  await manager._handleTrackUnpublished(event);
  await waitFor(() => fake.sessions.size === 0);
});

test('resync maps the recorder room to the owning meeting and preserves its file', async (t) => {
  const { manager, event, fake, commands } = await setup(t);
  manager._handleTrackPublished(event);
  await waitFor(() => fake.sessions.size === 1);
  const [start] = commands('startRecording');
  fake.recordings.push(start);
  await manager.synchronizeRecordings();
  await settle();
  const current = manager._activeRecordings.get(event.track.sid);
  assert.equal(current.roomName, MEETING_ID);
  assert.equal(current.filename, start.fileName);
  assert.equal(current.recordingSessionId, start.recordingSessionId);
  assert.equal(commands('startRecording').length, 1);
  await manager._handleTrackUnpublished(event);
  await waitFor(() => fake.sessions.size === 0);
});
