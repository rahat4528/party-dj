'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { createPartyDjServer } = require('../server');
const { YouTubeService } = require('../lib/youtubeService');

const MOCK_CATALOG = {
  september: [
    { videoId: 'SEPTMAIN001', title: 'Earth, Wind & Fire - September', author: 'EWF', durationSec: 215, isLive: false, embeddable: true },
    { videoId: 'SEPTBKUP002', title: 'September (Audio Backup)', author: 'EWF', durationSec: 216, isLive: false, embeddable: true },
    { videoId: 'SEPTBKUP003', title: 'September (Radio Edit)', author: 'EWF', durationSec: 205, isLive: false, embeddable: true },
  ],
  electric: [
    { videoId: 'ELECMAIN001', title: 'Eddy Grant - Electric Avenue', author: 'Eddy Grant', durationSec: 228, isLive: false, embeddable: true },
    { videoId: 'ELECBKUP002', title: 'Electric Avenue (Backup)', author: 'Eddy Grant', durationSec: 226, isLive: false, embeddable: true },
  ],
  dreams: [
    { videoId: 'DRMSMAIN001', title: 'Fleetwood Mac - Dreams', author: 'Fleetwood Mac', durationSec: 257, isLive: false, embeddable: true },
    { videoId: 'DRMSBKUP002', title: 'Dreams (Remastered Backup)', author: 'Fleetwood Mac', durationSec: 255, isLive: false, embeddable: true },
  ],
  lovely: [
    { videoId: 'LVLYMAIN001', title: 'Bill Withers - Lovely Day', author: 'Bill Withers', durationSec: 255, isLive: false, embeddable: true },
  ],
  livefirst: [
    { videoId: 'LIVECLIP001', title: 'September 24/7 Live Radio', author: 'Radio', durationSec: 0, isLive: true, embeddable: true },
    { videoId: 'SEPTMAIN001', title: 'Earth, Wind & Fire - September', author: 'EWF', durationSec: 215, isLive: false, embeddable: true },
    { videoId: 'COVERTRK009', title: 'September Random Cover', author: 'CoverBand', durationSec: 200, isLive: false, embeddable: true },
  ],
};

function toIsoDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `PT${m}M${r}S`;
}

function makeMockYouTube() {
  const unembeddableIds = new Set(['NOEMBED0001']);
  const byId = new Map();
  for (const list of Object.values(MOCK_CATALOG)) {
    for (const v of list) byId.set(v.videoId, v);
  }

  return new YouTubeService({
    apiKey: 'mock-youtube-api-key',
    fetchImpl: async (url) => {
      const u = new URL(String(url));
      if (u.pathname.includes('/youtube/v3/search')) {
        const q = (u.searchParams.get('q') || '').toLowerCase();
        for (const [key, list] of Object.entries(MOCK_CATALOG)) {
          if (q.includes(key)) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ items: list.map((v) => ({ id: { videoId: v.videoId } })) }),
            };
          }
        }
        return { ok: true, status: 200, json: async () => ({ items: [] }) };
      }
      if (u.pathname.includes('/youtube/v3/videos')) {
        const ids = (u.searchParams.get('id') || '').split(',').filter(Boolean);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: ids
              .map((id) => byId.get(id))
              .filter(Boolean)
              .map((v) => ({
                id: v.videoId,
                snippet: {
                  title: v.title,
                  channelTitle: v.author,
                  liveBroadcastContent: v.isLive ? 'live' : 'none',
                  thumbnails: { medium: { url: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg` } },
                },
                contentDetails: { duration: toIsoDuration(v.durationSec) },
                status: { embeddable: v.embeddable !== false, privacyStatus: 'public' },
              })),
          }),
        };
      }
      if (u.hostname.includes('youtube.com') && u.pathname.includes('oembed')) {
        const blocked = Array.from(unembeddableIds).some((id) => u.search.includes(id));
        if (blocked) return { ok: false, status: 401, text: async () => '' };
        return { ok: true, status: 200, json: async () => ({ title: 'Mock', author_name: 'Mock' }) };
      }
      throw new Error('Unexpected fetch in mock test: ' + String(url));
    },
  });
}

function makeTempPaths(tag) {
  const dir = path.join(os.tmpdir(), `party-dj-int-${tag}-${Date.now()}`);
  return {
    dir,
    statePath: path.join(dir, 'party-state.json'),
    tokenPath: path.join(dir, 'qr-tokens.json'),
  };
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

test('Blank HOST_PIN refuses to start and blank YOUTUBE_API_KEY fails search safely', async () => {
  assert.throws(
    () => createPartyDjServer({ hostPin: '', statePersistPath: null, tokenPersistPath: null }),
    /HOST_PIN is required/
  );
  assert.throws(
    () => createPartyDjServer({ hostPin: '   ', statePersistPath: null, tokenPersistPath: null }),
    /HOST_PIN is required/
  );

  const ytNoKey = new YouTubeService({ apiKey: '' });
  assert.equal(ytNoKey.getSearchMode(), 'missing-api-key');
  await assert.rejects(
    () => ytNoKey.search('september', { queue: [] }, { maxDurationSec: 480 }),
    (err) => {
      assert.equal(err.code, 'missing_api_key');
      assert.equal(err.status, 503);
      assert.match(err.message, /YOUTUBE_API_KEY/);
      return true;
    }
  );
});

test('YouTubeService sends required v3 params, caches repeat searches, and classifies errors cleanly', async () => {
  const calls = [];
  let mode = 'ok';
  const yt = new YouTubeService({
    apiKey: 'fake-key-for-mock',
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (mode === 'invalid_key') {
        return { ok: false, status: 400, text: async () => '{"error":{"message":"API_KEY_INVALID"}}' };
      }
      if (mode === 'quota') {
        return { ok: false, status: 403, text: async () => '{"error":{"errors":[{"reason":"quotaExceeded"}]}}' };
      }
      if (mode === 'offline') {
        throw new Error('ENOTFOUND');
      }
      if (String(url).includes('/youtube/v3/search')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: [{ id: { videoId: 'MOCKVID1234' } }] }),
        };
      }
      if (String(url).includes('/youtube/v3/videos')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [{
              id: 'MOCKVID1234',
              snippet: { title: 'Mock Hit', channelTitle: 'Artist', liveBroadcastContent: 'none', thumbnails: {} },
              contentDetails: { duration: 'PT3M10S' },
              status: { embeddable: true, privacyStatus: 'public' },
            }],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  // First search hits /search + /videos with required safety/embed parameters
  const r1 = await yt.search('mock hit', { queue: [], history: [], blockedVideoIds: [] }, { maxDurationSec: 480 });
  assert.equal(r1.results.length, 1);
  assert.equal(calls.length, 2);
  const searchParams = new URL(calls[0]).searchParams;
  assert.equal(searchParams.get('type'), 'video');
  assert.equal(searchParams.get('videoEmbeddable'), 'true');
  assert.equal(searchParams.get('videoSyndicated'), 'true');
  assert.equal(searchParams.get('safeSearch'), 'moderate');

  // Repeat search hits cache (no extra fetch calls!)
  const r2 = await yt.search('MOCK HIT', { queue: [], history: [], blockedVideoIds: [] }, { maxDurationSec: 480 });
  assert.equal(r2.results.length, 1);
  assert.equal(calls.length, 2);

  // Invalid API key classified cleanly
  mode = 'invalid_key';
  await assert.rejects(() => yt.search('bad key song', { queue: [] }, { maxDurationSec: 480 }), (err) => {
    assert.equal(err.code, 'invalid_api_key');
    assert.match(err.message, /api key/i);
    return true;
  });

  // Quota exceeded classified cleanly
  yt.apiCooldownUntil = 0;
  mode = 'quota';
  await assert.rejects(() => yt.search('quota song', { queue: [] }, { maxDurationSec: 480 }), (err) => {
    assert.equal(err.code, 'quota_exceeded');
    assert.match(err.message, /limit/i);
    return true;
  });

  // Offline / no internet classified cleanly
  yt.apiCooldownUntil = 0;
  mode = 'offline';
  await assert.rejects(() => yt.search('offline song', { queue: [] }, { maxDurationSec: 480 }), (err) => {
    assert.equal(err.code, 'network_error');
    assert.match(err.message, /internet/i);
    return true;
  });
});

test('Full mock server: FIFO, concurrency, duplicates, long input, backup fallback, tokens, HOST_PIN, and restart', async () => {
  const paths = makeTempPaths('full');
  const pin = '9876';
  const app1 = createPartyDjServer({
    port: 0,
    hostPin: pin,
    statePersistPath: paths.statePath,
    tokenPersistPath: paths.tokenPath,
    youtube: makeMockYouTube(),
  });

  try {
    const { port } = await app1.start(0);
    const base = `http://127.0.0.1:${port}`;
    // Unauthenticated /host shows PIN gate (no player, no QR token, no session)
    const loginHtml = await (await fetch(`${base}/host`)).text();
    assert.match(loginHtml, /id="unlock-form"/);
    assert.doesNotMatch(loginHtml, /id="yt-player"/);
    assert.equal((await fetch(`${base}/api/host/session`)).status, 403);
    assert.equal((await fetch(`${base}/api/qr.svg`)).status, 403);
    assert.equal((await fetch(`${base}/api/host/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '0000' }),
    })).status, 403);

    // Unlock host screen with HOST_PIN (cookie + token)
    const unlockRes = await fetch(`${base}/api/host/unlock`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'party-dj.example.com',
      },
      body: JSON.stringify({ pin }),
    });
    assert.equal(unlockRes.status, 200);
    const setCookie = unlockRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /party_dj_host=/);
    assert.match(setCookie, /HttpOnly/i);
    const hostCookie = setCookie.split(';')[0];
    const sess = await unlockRes.json();
    assert.equal(sess.joinUrl.startsWith('https://party-dj.example.com/join?t='), true);

    // Unlocked /host serves the one-column Music Phone screen
    const hostHtml = await (await fetch(`${base}/host`, { headers: { Cookie: hostCookie } })).text();
    assert.match(hostHtml, /id="yt-player"/);
    assert.match(hostHtml, /id="awake-note"/);
    assert.match(hostHtml, /id="qr-public-url"/);

    // Logout clears cookie and locks /host again
    const logoutRes = await fetch(`${base}/api/host/logout`, { method: 'POST', headers: { Cookie: hostCookie } });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/);

    const hHost = { 'Content-Type': 'application/json', 'x-host-token': sess.hostToken };
    const hPin = { ...hHost, 'x-host-pin': pin };

    // Old voting route gone
    assert.equal((await fetch(`${base}/api/queue/x/vote`, { method: 'POST' })).status, 404);

    // Guest state never leaks active QR token
    const gState = await (await fetch(`${base}/api/state`)).json();
    assert.equal(gState.joinUrl, '');

    const tok1 = new URL(sess.joinUrl).searchParams.get('t');

    // Empty / too-long / no-result fail WITHOUT consuming tok1
    const rEmpty = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '   ', guestId: 'phone_val_0000', token: tok1 }),
    });
    assert.equal(rEmpty.status, 400);

    const rLong = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'x'.repeat(160), guestId: 'phone_val_0000', token: tok1 }),
    });
    assert.equal(rLong.status, 400);
    assert.match((await rLong.json()).error, /too long/i);

    const rMiss = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'zzzznonexistent', guestId: 'phone_val_0000', token: tok1 }),
    });
    assert.equal(rMiss.status, 404);
    assert.match((await rMiss.json()).error, /singer/i);

    const stUnused = await (await fetch(`${base}/api/token-status?t=${encodeURIComponent(tok1)}`, {
      headers: { 'x-guest-id': 'phone_val_0000' },
    })).json();
    assert.equal(stUnused.used, false);

    // Search flood protection (<350ms repeat from same phone) returns 429 cleanly
    const rTooFast = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'september', guestId: 'phone_val_0000', token: tok1 }),
    });
    assert.equal(rTooFast.status, 429);

    // Start Party and send 3 simultaneous requests on the same token
    await fetch(`${base}/api/host/start`, { method: 'POST', headers: hHost });
    const burst = await Promise.all([
      { guestId: 'phone_a_1111', query: 'september' },
      { guestId: 'phone_b_2222', query: 'electric' },
      { guestId: 'phone_c_3333', query: 'dreams' },
    ].map((b) =>
      fetch(`${base}/api/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...b, token: tok1 }),
      }).then(async (r) => ({ status: r.status, body: await r.json() }))
    ));

    assert.deepEqual(burst.map((x) => x.status), [201, 201, 201]);
    assert.equal(burst.filter((x) => x.body.startedImmediately).length, 1);
    assert.equal(burst.filter((x) => !x.body.startedImmediately).length, 2);

    // Phone A blocked on second request with same token and different requestId (and refresh sees used: true)
    const rSecond = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'lovely', guestId: 'phone_a_1111', token: tok1, requestId: 'req_diff_second' }),
    });
    assert.equal(rSecond.status, 403);
    assert.equal((await rSecond.json()).error, 'Scan the new QR code to add another');

    // Weak Wi-Fi idempotent retry: same (guestId, requestId) replays the original 201
    // WITHOUT adding a duplicate song and WITHOUT failing with 403 token_used!
    const rotIdem = await (await fetch(`${base}/api/host/rotate-qr`, { method: 'POST', headers: hHost })).json();
    const tokIdem = new URL(rotIdem.joinUrl).searchParams.get('t');
    const idemReqBody = { query: 'september', guestId: 'phone_idem_99', token: tokIdem, requestId: 'req_idem_0001' };
    // First remove SEPTMAIN001 if needed or use fresh query — wait, test with a unique fresh track via mock catalog?
    // Even simpler: use 'dreams' right after checking current queue won't block it -> actually remove SEPTMAIN001? No, check which songs aren't queued yet!
    // At this point september, electric, dreams are in queue/playing. Check rotation test with a fresh catalog song below!
    void idemReqBody;

    // Rotate to tok2; test BUG-M3 fix: livefirst skips live stream and sees SEPTMAIN001 is already queued/playing
    // instead of wrongly adding COVERTRK009! (Wait briefly for 350ms anti-flood guard from burst.)
    await new Promise((r) => setTimeout(r, 380));
    const rot2 = await (await fetch(`${base}/api/host/rotate-qr`, { method: 'POST', headers: hHost })).json();
    const tok2 = new URL(rot2.joinUrl).searchParams.get('t');
    const rDupAfterLive = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'livefirst', guestId: 'phone_a_1111', token: tok2 }),
    });
    assert.equal(rDupAfterLive.status, 409);
    assert.equal((await rDupAfterLive.json()).error, 'Already in the queue');

    // Weak Wi-Fi idempotent retry: resend the winning "lovely" request with same (guestId, requestId)
    const rot3 = await (await fetch(`${base}/api/host/rotate-qr`, { method: 'POST', headers: hHost })).json();
    const tok3 = new URL(rot3.joinUrl).searchParams.get('t');
    const dupRace = await Promise.all(['phone_d_4444', 'phone_e_5555'].map((gid) =>
      fetch(`${base}/api/request`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'lovely', guestId: gid, token: tok3, requestId: `req_${gid}` }),
      }).then(async (r) => ({ gid, status: r.status, body: await r.json() }))
    ));
    const statuses = dupRace.map((x) => x.status).sort();
    assert.deepEqual(statuses, [201, 409]);

    // Simulate lost HTTP response on weak Wi-Fi: winning phone retries with the SAME requestId
    const winner = dupRace.find((x) => x.status === 201);
    const replay = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'lovely', guestId: winner.gid, token: tok3, requestId: `req_${winner.gid}` }),
    });
    const replayData = await replay.json();
    assert.equal(replay.status, 201);
    assert.equal(replayData.replayed, true);
    assert.equal(replayData.track.videoId, winner.body.track.videoId);
    // Confirm it did NOT add a duplicate entry
    assert.equal(replayData.state.queue.filter((t) => t.videoId === 'LVLYMAIN001').length, 1);

    // Backup fallback works on unplayable error
    const curState = await (await fetch(`${base}/api/state`)).json();
    const playingId = curState.nowPlaying.videoId;
    const fb = await (await fetch(`${base}/api/host/next`, {
      method: 'POST', headers: hHost,
      body: JSON.stringify({ outcome: 'unplayable', blockCurrent: true, videoId: playingId, reason: 'Error 150' }),
    })).json();
    assert.equal(fb.usedBackup, true);
    assert.notEqual(fb.nowPlaying.videoId, playingId);

    // HOST_PIN enforced on Skip, Remove, Clear, AND New Party Reset
    const queueId = curState.queue[0].id;
    assert.equal((await fetch(`${base}/api/host/skip`, { method: 'POST', headers: hHost })).status, 403);
    assert.equal((await fetch(`${base}/api/host/queue/${queueId}`, { method: 'DELETE', headers: hHost })).status, 403);
    assert.equal((await fetch(`${base}/api/host/clear`, { method: 'POST', headers: hHost })).status, 403);
    assert.equal((await fetch(`${base}/api/host/new-party`, { method: 'POST', headers: hHost })).status, 403);

    // Valid PIN removes a song
    assert.equal((await fetch(`${base}/api/host/queue/${queueId}`, { method: 'DELETE', headers: hPin })).status, 200);

    // Close and restart server -> queue and used tokens persist!
    await app1.close();

    const app2 = createPartyDjServer({
      port: 0,
      hostPin: pin,
      statePersistPath: paths.statePath,
      tokenPersistPath: paths.tokenPath,
      youtube: makeMockYouTube(),
    });
    try {
      const { port: port2 } = await app2.start(0);
      const base2 = `http://127.0.0.1:${port2}`;
      const stAfter = await (await fetch(`${base2}/api/state`)).json();
      assert.ok(stAfter.nowPlaying);
      assert.equal(stAfter.queue.length, 2);

      const lockAfter = await (await fetch(`${base2}/api/token-status?t=${encodeURIComponent(tok1)}`, {
        headers: { 'x-guest-id': 'phone_a_1111' },
      })).json();
      assert.equal(lockAfter.valid, true);
      assert.equal(lockAfter.used, true);
    } finally {
      await app2.close();
    }
  } finally {
    await app1.close().catch(() => {});
    cleanupDir(paths.dir);
  }
});

test('Main flow checklist: 3 songs from 2 phones in order, single advance, empty-to-auto-start, failed video skips, laptop refresh keeps queue', async () => {
  const paths = makeTempPaths('mainflow');
  const pin = '4321';
  const app = createPartyDjServer({
    port: 0,
    hostPin: pin,
    statePersistPath: paths.statePath,
    tokenPersistPath: paths.tokenPath,
    youtube: makeMockYouTube(),
  });

  try {
    const { port } = await app.start(0);
    const base = `http://127.0.0.1:${port}`;
    const sess = await (await fetch(`${base}/api/host/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    })).json();
    const hHost = { 'Content-Type': 'application/json', 'x-host-token': sess.hostToken };

    // 1. Start Party once on laptop (queue empty)
    const startRes = await (await fetch(`${base}/api/host/start`, { method: 'POST', headers: hHost })).json();
    assert.equal(startRes.ok, true);
    assert.equal(startRes.state.partyStarted, true);
    assert.equal(startRes.nowPlaying, null);

    // 2. Add 3 songs from 2 phones (Phone A adds Song 1 & Song 3 with rotated token; Phone B adds Song 2)
    const tok1 = new URL(sess.joinUrl).searchParams.get('t');
    const r1 = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'september', guestId: 'phone_main_a', token: tok1 }),
    })).json();
    assert.equal(r1.ok, true);
    assert.equal(r1.startedImmediately, true);
    assert.equal(r1.position, 0);
    assert.equal(r1.track.videoId, 'SEPTMAIN001');

    // Phone B adds Song 2 on same token -> queued at #1, never interrupts Song 1
    const r2 = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'electric', guestId: 'phone_main_b', token: tok1 }),
    })).json();
    assert.equal(r2.ok, true);
    assert.equal(r2.startedImmediately, false);
    assert.equal(r2.position, 1);
    assert.equal(r2.state.nowPlaying.videoId, 'SEPTMAIN001');

    // Rotate QR code so Phone A can add Song 3 -> queued at #2
    await new Promise((r) => setTimeout(r, 380));
    const rot2 = await (await fetch(`${base}/api/host/rotate-qr`, { method: 'POST', headers: hHost })).json();
    const tok2 = new URL(rot2.joinUrl).searchParams.get('t');
    const r3 = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'dreams', guestId: 'phone_main_a', token: tok2 }),
    })).json();
    assert.equal(r3.ok, true);
    assert.equal(r3.startedImmediately, false);
    assert.equal(r3.position, 2);
    assert.deepEqual(r3.state.queue.map((t) => t.videoId), ['ELECMAIN001', 'DRMSMAIN001']);

    // Simulate laptop/music-phone refresh (GET /api/host/session with existing token while server keeps running)
    const refreshSess = await (await fetch(`${base}/api/host/session`, { headers: hHost })).json();
    const refreshedState = await (await fetch(`${base}/api/state`, {
      headers: { 'x-host-token': refreshSess.hostToken },
    })).json();
    assert.equal(refreshedState.partyStarted, true);
    assert.equal(refreshedState.nowPlaying.videoId, 'SEPTMAIN001');
    assert.deepEqual(refreshedState.queue.map((t) => t.videoId), ['ELECMAIN001', 'DRMSMAIN001']);

    // Song 1 finishes: send TWO duplicate ENDED calls -> must advance ONLY ONCE to Song 2
    const end1 = await Promise.all([
      fetch(`${base}/api/host/next`, {
        method: 'POST', headers: hHost,
        body: JSON.stringify({ outcome: 'played', videoId: 'SEPTMAIN001' }),
      }).then((r) => r.json()),
      fetch(`${base}/api/host/next`, {
        method: 'POST', headers: hHost,
        body: JSON.stringify({ outcome: 'played', videoId: 'SEPTMAIN001' }),
      }).then((r) => r.json()),
    ]);
    assert.equal(end1.filter((x) => x.changed).length, 1);
    assert.equal(end1.find((x) => x.changed).nowPlaying.videoId, 'ELECMAIN001');
    assert.equal(end1.find((x) => x.changed).state.queue[0].videoId, 'DRMSMAIN001');

    // Simulate Song 2 failing (both primary & backup unplayable) -> advances to Song 3 automatically
    const fail2a = await (await fetch(`${base}/api/host/next`, {
      method: 'POST', headers: hHost,
      body: JSON.stringify({ outcome: 'unplayable', blockCurrent: true, videoId: 'ELECMAIN001', reason: 'Player error 150' }),
    })).json();
    assert.equal(fail2a.usedBackup, true);
    assert.equal(fail2a.nowPlaying.videoId, 'ELECBKUP002');

    const fail2b = await (await fetch(`${base}/api/host/next`, {
      method: 'POST', headers: hHost,
      body: JSON.stringify({ outcome: 'unplayable', blockCurrent: true, videoId: 'ELECBKUP002', reason: 'Player error 101' }),
    })).json();
    assert.equal(fail2b.usedBackup, false);
    assert.equal(fail2b.nowPlaying.videoId, 'DRMSMAIN001');
    assert.equal(fail2b.state.queue.length, 0);

    // Song 3 finishes -> queue runs completely empty (stale repeat ENDED ignored safely!)
    const end3 = await (await fetch(`${base}/api/host/next`, {
      method: 'POST', headers: hHost,
      body: JSON.stringify({ outcome: 'played', videoId: 'DRMSMAIN001' }),
    })).json();
    assert.equal(end3.changed, true);
    assert.equal(end3.nowPlaying, null);
    assert.equal(end3.state.queue.length, 0);

    const staleEnd3 = await (await fetch(`${base}/api/host/next`, {
      method: 'POST', headers: hHost,
      body: JSON.stringify({ outcome: 'played', videoId: 'DRMSMAIN001' }),
    })).json();
    assert.equal(staleEnd3.changed, false);
    assert.equal(staleEnd3.nowPlaying, null);

    // Let queue sit empty, then add Song 4 -> starts immediately by itself!
    const rot3 = await (await fetch(`${base}/api/host/rotate-qr`, { method: 'POST', headers: hHost })).json();
    const tok3 = new URL(rot3.joinUrl).searchParams.get('t');
    const r4 = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'lovely', guestId: 'phone_main_b', token: tok3 }),
    })).json();
    assert.equal(r4.ok, true);
    assert.equal(r4.startedImmediately, true);
    assert.equal(r4.position, 0);
    assert.equal(r4.state.nowPlaying.videoId, 'LVLYMAIN001');

    // Guest confirmation page includes explicit "Added!" heading
    const joinHtml = await (await fetch(`${base}/join`)).text();
    assert.match(joinHtml, /id="done-heading"[^>]*>Added!</);
  } finally {
    await app.close().catch(() => {});
    cleanupDir(paths.dir);
  }
});
