'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { QueueStore } = require('../lib/queueStore');
const {
  extractYouTubeVideoId,
  parseIsoDurationToSeconds,
  formatDuration,
  checkTrackEligibility,
} = require('../lib/validators');
const { scoreInterface } = require('../lib/network');

function makeVideo(overrides = {}) {
  return {
    videoId: 'Gs069dndIYk',
    title: 'September',
    author: 'Earth, Wind & Fire',
    durationSec: 216,
    thumbnail: 'https://i.ytimg.com/vi/Gs069dndIYk/hqdefault.jpg',
    isLive: false,
    embeddable: true,
    source: 'youtube-api',
    ...overrides,
  };
}

test('extractYouTubeVideoId parses common URL forms and rejects queries', () => {
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/watch?v=Gs069dndIYk'), 'Gs069dndIYk');
  assert.equal(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?t=42'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeVideoId('https://music.youtube.com/watch?v=fJ9rUzIMcZQ'), 'fJ9rUzIMcZQ');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/shorts/abcdefghijk'), 'abcdefghijk');
  assert.equal(extractYouTubeVideoId('earth wind fire september'), null);
});

test('parseIsoDurationToSeconds and formatDuration handle edge cases', () => {
  assert.equal(parseIsoDurationToSeconds('PT3M36S'), 216);
  assert.equal(parseIsoDurationToSeconds('PT1H2M5S'), 3725);
  assert.equal(parseIsoDurationToSeconds('INVALID'), 0);
  assert.equal(formatDuration(216), '03:36');
  assert.equal(formatDuration(3725), '1:02:05');
});

test('scoreInterface prefers Wi-Fi LAN over VirtualBox host-only', () => {
  const wifiScore = scoreInterface('Wi-Fi', '192.168.0.103');
  const vboxScore = scoreInterface('Ethernet', '192.168.56.1');
  const wslScore = scoreInterface('vEthernet (WSL)', '172.24.16.1');
  assert.ok(wifiScore > vboxScore);
  assert.ok(wifiScore > wslScore);
  assert.ok(vboxScore < 0);
});

test('checkTrackEligibility blocks live streams, long tracks, duplicates, and unembeddable clips', () => {
  const settings = { maxDurationSec: 480, blockRecentCount: 3 };
  const state = {
    nowPlaying: { videoId: 'NOWPLAYING1' },
    queue: [{ videoId: 'QUEUED12345' }],
    history: [{ videoId: 'RECENT12345', outcome: 'played' }],
    blockedVideoIds: ['BLOCKED1234'],
  };

  assert.equal(checkTrackEligibility(makeVideo({ isLive: true }), state, settings).status, 'live_stream');
  assert.equal(checkTrackEligibility(makeVideo({ durationSec: 600 }), state, settings).status, 'too_long');
  assert.equal(checkTrackEligibility(makeVideo({ durationSec: 10 }), state, settings).status, 'too_short');
  assert.equal(checkTrackEligibility(makeVideo({ embeddable: false }), state, settings).status, 'unplayable');
  assert.equal(checkTrackEligibility(makeVideo({ videoId: 'NOWPLAYING1' }), state, settings).status, 'now_playing');
  assert.equal(checkTrackEligibility(makeVideo({ videoId: 'QUEUED12345' }), state, settings).status, 'already_queued');
  assert.equal(checkTrackEligibility(makeVideo({ videoId: 'RECENT12345' }), state, settings).status, 'recently_played');
  assert.equal(checkTrackEligibility(makeVideo({ videoId: 'BLOCKED1234' }), state, settings).status, 'unplayable');
  assert.equal(checkTrackEligibility(makeVideo(), state, settings).allowed, true);
});

test('QueueStore plays strictly FIFO, never interrupts current song, and strips voting/nicknames', () => {
  const tmpFile = path.join(os.tmpdir(), `party-dj-fifo-${Date.now()}.json`);
  const store = new QueueStore({ persistPath: tmpFile });
  store.updateSettings({ requestCooldownMs: 0, maxQueuePerGuest: 5 });

  store.startParty();

  // First song starts immediately
  const a = store.addTrack(makeVideo({ videoId: 'TRACKAAAAAA', title: 'Track A' }), { guestId: 'phone_one_01' });
  assert.equal(a.ok, true);
  assert.equal(a.startedImmediately, true);
  assert.equal(store.state.nowPlaying.title, 'Track A');

  // Next 3 songs queue strictly in order without interrupting Track A
  const b = store.addTrack(makeVideo({ videoId: 'TRACKBBBBBB', title: 'Track B' }), { guestId: 'phone_two_02' });
  const c = store.addTrack(makeVideo({ videoId: 'TRACKCCCCCC', title: 'Track C' }), { guestId: 'phone_three3' });
  const d = store.addTrack(makeVideo({ videoId: 'TRACKDDDDDD', title: 'Track D' }), { guestId: 'phone_four_4' });

  assert.equal(b.position, 1);
  assert.equal(c.position, 2);
  assert.equal(d.position, 3);
  assert.equal(store.state.nowPlaying.title, 'Track A');
  assert.deepEqual(store.state.queue.map((t) => t.title), ['Track B', 'Track C', 'Track D']);

  // Duplicate rejected with clear message
  const dup = store.addTrack(makeVideo({ videoId: 'TRACKBBBBBB', title: 'Track B' }), { guestId: 'phone_five_5' });
  assert.equal(dup.ok, false);
  assert.equal(dup.error, 'Already in the queue');

  // Public snapshot contains no voting or nickname fields
  const snap = store.toPublicSnapshot({ guestId: 'phone_two_02' });
  assert.equal(snap.queue[0].isMine, true);
  assert.equal(snap.queue[1].isMine, false);
  assert.equal('votes' in snap.queue[0], false);
  assert.equal('score' in snap.queue[0], false);
  assert.equal('upCount' in snap.queue[0], false);
  assert.equal('myVote' in snap.queue[0], false);
  assert.equal('addedBy' in snap.queue[0], false);
  assert.equal('nickname' in snap.queue[0], false);

  // Stale callback ignored
  const ignored = store.advanceTrack({ outcome: 'played', expectedVideoId: 'WRONGID1234' });
  assert.equal(ignored.changed, false);

  store.saveNow();
  assert.equal(fs.existsSync(tmpFile), true);
  fs.unlinkSync(tmpFile);
});

test('QueueStore tries backup results from the same search before advancing to the next song', () => {
  const store = new QueueStore();
  store.updateSettings({ requestCooldownMs: 0 });
  store.startParty();

  store.addTrack(makeVideo({ videoId: 'PRIMARY1111', title: 'Song 1 Main' }), {
    guestId: 'phone_one_01',
    backups: [
      makeVideo({ videoId: 'BACKUP11111', title: 'Song 1 Backup A' }),
      makeVideo({ videoId: 'BACKUP22222', title: 'Song 1 Backup B' }),
    ],
  });
  store.addTrack(makeVideo({ videoId: 'NEXTSONG222', title: 'Song 2 Next' }), {
    guestId: 'phone_two_02',
  });

  // First video fails -> switches to Backup A without jumping to Song 2
  const fb1 = store.advanceTrack({
    outcome: 'unplayable',
    blockCurrent: true,
    expectedVideoId: 'PRIMARY1111',
  });
  assert.equal(fb1.changed, true);
  assert.equal(fb1.usedBackup, true);
  assert.equal(fb1.nowPlaying.videoId, 'BACKUP11111');
  assert.equal(store.state.queue[0].videoId, 'NEXTSONG222');

  // Backup A fails -> switches to Backup B
  const fb2 = store.advanceTrack({
    outcome: 'unplayable',
    blockCurrent: true,
    expectedVideoId: 'BACKUP11111',
  });
  assert.equal(fb2.usedBackup, true);
  assert.equal(fb2.nowPlaying.videoId, 'BACKUP22222');

  // Backup B fails -> backups exhausted, advances to Song 2
  const fb3 = store.advanceTrack({
    outcome: 'unplayable',
    blockCurrent: true,
    expectedVideoId: 'BACKUP22222',
  });
  assert.equal(fb3.usedBackup, false);
  assert.equal(fb3.nowPlaying.videoId, 'NEXTSONG222');

  // sanitizeBackupList rejects fake videoIds, overlong tracks, and replaces external thumbnails
  store.addTrack(makeVideo({ videoId: 'SAFEMAIN001', title: 'Safe Song' }), {
    guestId: 'phone_safe_1',
    backups: [
      { videoId: 'NOT-VALID!!', title: 'Attacker', durationSec: 120, thumbnail: 'https://evil.example/x.gif' },
      { videoId: 'TOOLONG0001', title: '3 Hour Mix', durationSec: 9999, thumbnail: 'https://evil.example/y.gif' },
      { videoId: 'GOODBKUP001', title: 'Valid Backup', durationSec: 180, thumbnail: 'https://evil.example/z.gif' },
    ],
  });
  const saved = store.state.queue.find((t) => t.videoId === 'SAFEMAIN001');
  assert.equal(saved.backups.length, 1);
  assert.equal(saved.backups[0].videoId, 'GOODBKUP001');
  assert.equal(saved.backups[0].thumbnail, 'https://i.ytimg.com/vi/GOODBKUP001/hqdefault.jpg');

  // newParty preserves queuePaused
  store.updateSettings({ queuePaused: true });
  store.newParty();
  assert.equal(store.state.settings.queuePaused, true);
});

test('QueueStore defaults to 30s cooldown and max 5 waiting per phone (frees slot after play/skip)', () => {
  const store = new QueueStore();
  assert.equal(store.state.settings.requestCooldownMs, 30_000);
  assert.equal(store.state.settings.maxQueuePerGuest, 5);

  assert.equal(store.addTrack(makeVideo({ videoId: 'SPAM1111111', title: 'One' }), { guestId: 'phone_spam_1' }).ok, true);

  // Second request within 30s is blocked with clear message
  const tooSoon = store.addTrack(makeVideo({ videoId: 'SPAM2222222', title: 'Two' }), { guestId: 'phone_spam_1' });
  assert.equal(tooSoon.ok, false);
  assert.equal(tooSoon.code, 'cooldown');
  assert.match(tooSoon.error, /wait \d+s/i);

  // After 30s elapses between each, Phone 1 can add up to 5 waiting songs; 6th is blocked
  for (let i = 2; i <= 5; i += 1) {
    store.guestLastRequestAt.set('phone_spam_1', Date.now() - 31_000);
    assert.equal(store.addTrack(makeVideo({ videoId: `SPAM${i}${i}${i}${i}${i}${i}${i}`, title: `Song ${i}` }), { guestId: 'phone_spam_1' }).ok, true);
  }

  store.guestLastRequestAt.set('phone_spam_1', Date.now() - 31_000);
  const sixth = store.addTrack(makeVideo({ videoId: 'SPAM6666666', title: 'Six' }), { guestId: 'phone_spam_1' });
  assert.equal(sixth.ok, false);
  assert.equal(sixth.code, 'guest_limit');
  assert.match(sixth.error, /5 songs waiting/i);
  assert.match(sixth.error, /plays or is skipped/i);

  // Once one song moves to nowPlaying (or is skipped/played), Phone 1 can add another
  store.advanceTrack({ outcome: 'played' });
  store.guestLastRequestAt.set('phone_spam_1', Date.now() - 31_000);
  const afterSkip = store.addTrack(makeVideo({ videoId: 'SPAM6666666', title: 'Six' }), { guestId: 'phone_spam_1' });
  assert.equal(afterSkip.ok, true);
});

test('QueueStore migrates v1 persisted defaults and drops unverified legacy duration-0 tracks', () => {
  const tmpFile = path.join(os.tmpdir(), `party-dj-mig-${Date.now()}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify({
      partyCode: 'OLD123',
      nowPlaying: makeVideo({ videoId: 'jfKfPfyJRdk', title: 'YouTube Track', durationSec: 0, verifiedSource: 'oembed' }),
      queue: [
        makeVideo({ videoId: 'LEGACY00001', title: 'Bad Legacy', durationSec: 0, verifiedSource: 'oembed' }),
        { videoId: 'MISSINGDUR1', title: 'No Duration Field', verifiedSource: 'youtube-api' },
        makeVideo({ videoId: 'VALID000001', title: 'Good Track', durationSec: 215, verifiedSource: 'youtube-api' }),
      ],
      settings: {
        partyName: 'My Party',
        maxDurationSec: 480,
        maxQueuePerGuest: 3,
        maxQueuePerIp: 12,
        requestCooldownMs: 0,
      },
    }), 'utf8');

    const migrated = new QueueStore({ persistPath: tmpFile });
    assert.equal(migrated.state.settings.settingsVersion, 2);
    assert.equal(migrated.state.settings.maxQueuePerGuest, 5);
    assert.equal(migrated.state.settings.maxQueuePerIp, 15);
    assert.equal(migrated.state.settings.requestCooldownMs, 30_000);
    assert.equal(migrated.state.settings.partyName, 'My Party');
    assert.equal(migrated.state.nowPlaying, null);
    assert.deepEqual(migrated.state.queue.map((t) => t.videoId), ['VALID000001']);

    // Custom v1 settings are preserved (e.g. maxQueuePerGuest: 8)
    fs.writeFileSync(tmpFile, JSON.stringify({
      partyCode: 'CUS123',
      queue: [],
      settings: { maxQueuePerGuest: 8, maxQueuePerIp: 20, requestCooldownMs: 15_000 },
    }), 'utf8');
    const custom = new QueueStore({ persistPath: tmpFile });
    assert.equal(custom.state.settings.settingsVersion, 2);
    assert.equal(custom.state.settings.maxQueuePerGuest, 8);
    assert.equal(custom.state.settings.maxQueuePerIp, 20);
    assert.equal(custom.state.settings.requestCooldownMs, 15_000);
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});
