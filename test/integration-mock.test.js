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
  superstition: [
    { videoId: 'SUPRMAIN001', title: 'Stevie Wonder - Superstition', author: 'Stevie Wonder', durationSec: 245, isLive: false, embeddable: true },
  ],
  stayin: [
    { videoId: 'STAYMAIN001', title: 'Bee Gees - Stayin Alive', author: 'Bee Gees', durationSec: 240, isLive: false, embeddable: true },
  ],
  disco: [
    { videoId: 'DISCMAIN001', title: 'Chic - Le Freak', author: 'Chic', durationSec: 230, isLive: false, embeddable: true },
  ],
  groove: [
    { videoId: 'GRVVMAIN001', title: 'Earth, Wind & Fire - Lets Groove', author: 'EWF', durationSec: 235, isLive: false, embeddable: true },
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
    () => createPartyDjServer({ hostPin: '', statePersistPath: null }),
    /HOST_PIN is required/
  );
  assert.throws(
    () => createPartyDjServer({ hostPin: '   ', statePersistPath: null }),
    /HOST_PIN is required/
  );
  assert.throws(
    () => createPartyDjServer({ hostPin: '12', statePersistPath: null }),
    /at least 4 characters/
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

  const r1 = await yt.search('mock hit', { queue: [], history: [], blockedVideoIds: [] }, { maxDurationSec: 480 });
  assert.equal(r1.results.length, 1);
  assert.equal(calls.length, 2);
  const searchParams = new URL(calls[0]).searchParams;
  assert.equal(searchParams.get('type'), 'video');
  assert.equal(searchParams.get('videoEmbeddable'), 'true');
  assert.equal(searchParams.get('videoSyndicated'), 'true');
  assert.equal(searchParams.get('safeSearch'), 'moderate');

  // Repeat search hits cache
  const r2 = await yt.search('MOCK HIT', { queue: [], history: [], blockedVideoIds: [] }, { maxDurationSec: 480 });
  assert.equal(r2.results.length, 1);
  assert.equal(calls.length, 2);

  mode = 'invalid_key';
  await assert.rejects(() => yt.search('bad key song', { queue: [] }, { maxDurationSec: 480 }), (err) => {
    assert.equal(err.code, 'invalid_api_key');
    return true;
  });

  yt.apiCooldownUntil = 0;
  mode = 'quota';
  await assert.rejects(() => yt.search('quota song', { queue: [] }, { maxDurationSec: 480 }), (err) => {
    assert.equal(err.code, 'quota_exceeded');
    return true;
  });

  yt.apiCooldownUntil = 0;
  mode = 'offline';
  await assert.rejects(() => yt.search('offline song', { queue: [] }, { maxDurationSec: 480 }), (err) => {
    assert.equal(err.code, 'network_error');
    return true;
  });
});

test('One shared QR code: same after refresh/restart, 30s gap, max 5 waiting, concurrency, PIN gate, and audio only on /host', async () => {
  const paths = makeTempPaths('sharedqr');
  const pin = '9876';
  const app1 = createPartyDjServer({
    port: 0,
    hostPin: pin,
    trustProxy: true,
    statePersistPath: paths.statePath,
    youtube: makeMockYouTube(),
  });

  try {
    const { port } = await app1.start(0);
    const base = `http://127.0.0.1:${port}`;

    // Removed endpoints return 404; /api/search requires host auth
    assert.equal((await fetch(`${base}/api/queue/x/vote`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${base}/api/token-status`)).status, 404);
    assert.equal((await fetch(`${base}/api/host/rotate-qr`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${base}/api/search?q=september`)).status, 403);
    assert.match(await (await fetch(`${base}/robots.txt`)).text(), /Disallow: \//);

    // Malformed JSON returns JSON 400 (no HTML stack trace)
    const badJsonRes = await fetch(`${base}/api/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJsonRes.status, 400);
    assert.match(badJsonRes.headers.get('content-type') || '', /application\/json/i);
    assert.equal((await badJsonRes.json()).ok, false);

    // Unauthenticated /host shows PIN gate
    const loginHtml = await (await fetch(`${base}/host`)).text();
    assert.match(loginHtml, /id="unlock-form"/);
    assert.doesNotMatch(loginHtml, /id="yt-player"/);
    assert.equal((await fetch(`${base}/api/host/session`)).status, 403);
    assert.equal((await fetch(`${base}/api/qr.svg`)).status, 403);

    // Unlock host with PIN -> static public QR URL (no ?t= token!)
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
    const hostCookie = (unlockRes.headers.get('set-cookie') || '').split(';')[0];
    const sess1 = await unlockRes.json();
    assert.equal(sess1.joinUrl, 'https://party-dj.example.com/join');
    assert.equal(sess1.joinUrl.includes('?t='), false);

    const qrSvg1 = await (await fetch(`${base}/api/qr.svg`, { headers: { Cookie: hostCookie } })).text();

    // Refresh keeps the exact same QR URL and SVG
    const sessRefresh = await (await fetch(`${base}/api/host/session`, { headers: { Cookie: hostCookie } })).json();
    const qrSvgRefresh = await (await fetch(`${base}/api/qr.svg`, { headers: { Cookie: hostCookie } })).text();
    assert.equal(sessRefresh.joinUrl, sess1.joinUrl);
    assert.equal(qrSvgRefresh, qrSvg1);

    // Guest /join page has NO audio/video/YouTube player (sound only plays on /host)
    const joinHtml = await (await fetch(`${base}/join`)).text();
    assert.match(joinHtml, /id="done-heading"[^>]*>Added!</);
    assert.doesNotMatch(joinHtml, /<iframe/i);
    assert.doesNotMatch(joinHtml, /<audio/i);
    assert.doesNotMatch(joinHtml, /<video/i);
    assert.doesNotMatch(joinHtml, /youtube\.com\/iframe_api/i);
    assert.doesNotMatch(joinHtml, /Scan the new QR code/i);

    const hHost = { 'Content-Type': 'application/json', 'x-host-token': sess1.hostToken };
    const hPin = { ...hHost, 'x-host-pin': pin };

    // Empty / too-long / no-result fail cleanly
    assert.equal((await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '   ', guestId: 'phone_val_0000' }),
    })).status, 400);

    assert.equal((await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'x'.repeat(160), guestId: 'phone_val_0000' }),
    })).status, 400);

    const rMiss = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'zzzznonexistent', guestId: 'phone_val_0000' }),
    });
    assert.equal(rMiss.status, 404);
    assert.match((await rMiss.json()).error, /singer/i);

    // Start Party and send 3 simultaneous requests from 3 phones -> every song appears once
    await fetch(`${base}/api/host/start`, { method: 'POST', headers: hHost });
    const burst = await Promise.all([
      { guestId: 'phone_a_1111', query: 'september' },
      { guestId: 'phone_b_2222', query: 'electric' },
      { guestId: 'phone_c_3333', query: 'dreams' },
    ].map((b) =>
      fetch(`${base}/api/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(b),
      }).then(async (r) => ({ status: r.status, body: await r.json() }))
    ));

    assert.deepEqual(burst.map((x) => x.status), [201, 201, 201]);
    assert.equal(burst.filter((x) => x.body.startedImmediately).length, 1);
    assert.equal(burst.filter((x) => !x.body.startedImmediately).length, 2);

    // Phone A blocked during 30s cooldown on a different requestId
    await new Promise((r) => setTimeout(r, 380));
    const rCooldown = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'lovely', guestId: 'phone_a_1111', requestId: 'req_cooldown_check' }),
    });
    assert.equal(rCooldown.status, 429);
    const cdBody = await rCooldown.json();
    assert.equal(cdBody.code, 'cooldown');
    assert.match(cdBody.error, /wait \d+s/i);

    // After 30s gap, Phone A can add another song WITHOUT rescanning!
    await new Promise((r) => setTimeout(r, 380));
    app1.store.guestLastRequestAt.set('phone_a_1111', Date.now() - 31_000);
    const rSecond = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'lovely', guestId: 'phone_a_1111', requestId: 'req_second_ok' }),
    });
    assert.equal(rSecond.status, 201);

    // Idempotent retry after dropped response replays original 201 instead of hitting cooldown
    const replay = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'lovely', guestId: 'phone_a_1111', requestId: 'req_second_ok' }),
    });
    assert.equal(replay.status, 201);
    assert.equal((await replay.json()).replayed, true);

    // Duplicate after live stream skipped returns "Already in the queue"
    const rDupAfterLive = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'livefirst', guestId: 'phone_d_4444' }),
    });
    assert.equal(rDupAfterLive.status, 409);
    assert.equal((await rDupAfterLive.json()).error, 'Already in the queue');

    // HOST_PIN enforced on Skip, Remove, Clear, Reset
    const curState = await (await fetch(`${base}/api/state`)).json();
    const queueId = curState.queue[0].id;
    assert.equal((await fetch(`${base}/api/host/skip`, { method: 'POST', headers: hHost })).status, 403);
    assert.equal((await fetch(`${base}/api/host/queue/${queueId}`, { method: 'DELETE', headers: hHost })).status, 403);
    assert.equal((await fetch(`${base}/api/host/clear`, { method: 'POST', headers: hHost })).status, 403);
    assert.equal((await fetch(`${base}/api/host/new-party`, { method: 'POST', headers: hHost })).status, 403);

    // Backup fallback works on unplayable error
    const playingId = curState.nowPlaying.videoId;
    const fb = await (await fetch(`${base}/api/host/next`, {
      method: 'POST', headers: hHost,
      body: JSON.stringify({ outcome: 'unplayable', blockCurrent: true, videoId: playingId, reason: 'Error 150' }),
    })).json();
    assert.equal(fb.usedBackup, true);

    assert.equal((await fetch(`${base}/api/host/queue/${queueId}`, { method: 'DELETE', headers: hPin })).status, 200);

    // Restart server -> queue persists AND shared QR URL/SVG stays identical!
    await app1.close();
    const app2 = createPartyDjServer({
      port: 0,
      hostPin: pin,
      trustProxy: true,
      statePersistPath: paths.statePath,
      youtube: makeMockYouTube(),
    });
    try {
      const { port: port2 } = await app2.start(0);
      const base2 = `http://127.0.0.1:${port2}`;
      const unlock2 = await fetch(`${base2}/api/host/unlock`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'party-dj.example.com',
        },
        body: JSON.stringify({ pin }),
      });
      const cookie2 = (unlock2.headers.get('set-cookie') || '').split(';')[0];
      const sess2 = await unlock2.json();
      const qrSvg2 = await (await fetch(`${base2}/api/qr.svg`, { headers: { Cookie: cookie2 } })).text();

      assert.equal(sess2.joinUrl, sess1.joinUrl);
      assert.equal(qrSvg2, qrSvg1);

      const stAfter = await (await fetch(`${base2}/api/state`)).json();
      assert.ok(stAfter.nowPlaying);
      assert.equal(stAfter.queue.length, 2);
    } finally {
      await app2.close();
    }
  } finally {
    await app1.close().catch(() => {});
    cleanupDir(paths.dir);
  }
});

test('Main flow: 3 songs in order, empty-to-auto-start, failed video skips, 6th waiting song blocked until one plays', async () => {
  const paths = makeTempPaths('mainflow');
  const pin = '4321';
  const app = createPartyDjServer({
    port: 0,
    hostPin: pin,
    statePersistPath: paths.statePath,
    youtube: makeMockYouTube(),
  });

  try {
    const { port } = await app.start(0);
    const base = `http://127.0.0.1:${port}`;
    const sess = await (await fetch(`${base}/api/host/unlock`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    })).json();
    const hHost = { 'Content-Type': 'application/json', 'x-host-token': sess.hostToken };

    await fetch(`${base}/api/host/start`, { method: 'POST', headers: hHost });

    // Phone B starts Song 1 immediately
    const r1 = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'september', guestId: 'phone_main_b' }),
    })).json();
    assert.equal(r1.startedImmediately, true);

    // Phone A queues 5 waiting songs (simulating 30s elapsed between each), 6th blocked!
    const q1 = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'electric', guestId: 'phone_main_a' }),
    })).json();
    assert.equal(q1.position, 1);

    await new Promise((r) => setTimeout(r, 380));
    app.store.guestLastRequestAt.set('phone_main_a', Date.now() - 31_000);
    const q2 = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'dreams', guestId: 'phone_main_a' }),
    })).json();
    assert.equal(q2.position, 2);

    await new Promise((r) => setTimeout(r, 380));
    app.store.guestLastRequestAt.set('phone_main_a', Date.now() - 31_000);
    const q3 = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'lovely', guestId: 'phone_main_a' }),
    })).json();
    assert.equal(q3.position, 3);

    await new Promise((r) => setTimeout(r, 380));
    app.store.guestLastRequestAt.set('phone_main_a', Date.now() - 31_000);
    const q4 = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'stayin', guestId: 'phone_main_a' }),
    })).json();
    assert.equal(q4.position, 4);

    await new Promise((r) => setTimeout(r, 380));
    app.store.guestLastRequestAt.set('phone_main_a', Date.now() - 31_000);
    const q5 = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'disco', guestId: 'phone_main_a' }),
    })).json();
    assert.equal(q5.position, 5);

    await new Promise((r) => setTimeout(r, 380));
    app.store.guestLastRequestAt.set('phone_main_a', Date.now() - 31_000);
    const q6Res = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'superstition', guestId: 'phone_main_a' }),
    });
    assert.equal(q6Res.status, 429);
    const q6 = await q6Res.json();
    assert.equal(q6.code, 'guest_limit');
    assert.match(q6.error, /5 songs waiting/i);
    assert.match(q6.error, /plays or is skipped/i);

    // Duplicate ENDED advances only once (moves electric into nowPlaying, freeing a slot for Phone A!)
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

    // Phone A can now add 1 more song because one of their songs moved to playing!
    await new Promise((r) => setTimeout(r, 380));
    app.store.guestLastRequestAt.set('phone_main_a', Date.now() - 31_000);
    const qSlotFreed = await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'groove', guestId: 'phone_main_a' }),
    });
    assert.equal(qSlotFreed.status, 201);

    // Failed video tries backup then advances
    const failA = await (await fetch(`${base}/api/host/next`, {
      method: 'POST', headers: hHost,
      body: JSON.stringify({ outcome: 'unplayable', blockCurrent: true, videoId: 'ELECMAIN001' }),
    })).json();
    assert.equal(failA.usedBackup, true);
    const failB = await (await fetch(`${base}/api/host/next`, {
      method: 'POST', headers: hHost,
      body: JSON.stringify({ outcome: 'unplayable', blockCurrent: true, videoId: 'ELECBKUP002' }),
    })).json();
    assert.equal(failB.nowPlaying.videoId, 'DRMSMAIN001');

    // Drain remaining queue to empty
    for (const vid of ['DRMSMAIN001', 'LVLYMAIN001', 'STAYMAIN001', 'DISCMAIN001', 'GRVVMAIN001']) {
      await fetch(`${base}/api/host/next`, {
        method: 'POST', headers: hHost,
        body: JSON.stringify({ outcome: 'played', videoId: vid }),
      });
    }
    const drained = await (await fetch(`${base}/api/state`)).json();
    assert.equal(drained.nowPlaying, null);

    // Stale duplicate ENDED when empty is safely ignored
    const stale = await (await fetch(`${base}/api/host/next`, {
      method: 'POST', headers: hHost,
      body: JSON.stringify({ outcome: 'played', videoId: 'GRVVMAIN001' }),
    })).json();
    assert.equal(stale.changed, false);

    // Song added to empty queue (after 30s cooldown) starts by itself
    app.store.guestLastRequestAt.set('phone_main_b', Date.now() - 31_000);
    const afterEmpty = await (await fetch(`${base}/api/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'superstition', guestId: 'phone_main_b' }),
    })).json();
    assert.equal(afterEmpty.startedImmediately, true);
    assert.equal(afterEmpty.state.nowPlaying.videoId, 'SUPRMAIN001');
  } finally {
    await app.close().catch(() => {});
    cleanupDir(paths.dir);
  }
});

test('Security hardening: X-Forwarded-For cannot bypass PIN lockout, X-Forwarded-Host ignored off-proxy, client backups ignored', async () => {
  const pin = '8642';
  const app = createPartyDjServer({
    port: 0,
    hostPin: pin,
    trustProxy: false,
    statePersistPath: null,
    youtube: makeMockYouTube(),
  });

  try {
    const { port } = await app.start(0);
    const base = `http://127.0.0.1:${port}`;

    // 6 wrong PIN attempts -> 7th blocked 429 even when rotating X-Forwarded-For!
    for (let i = 0; i < 6; i += 1) {
      const r = await fetch(`${base}/api/host/unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${i}` },
        body: JSON.stringify({ pin: '0000' }),
      });
      assert.equal(r.status, 403);
    }
    const locked = await fetch(`${base}/api/host/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99' },
      body: JSON.stringify({ pin }),
    });
    assert.equal(locked.status, 429);

    // Separate instance verifies X-Forwarded-Host poisoning ignored when trustProxy=false,
    // and client-supplied fake backups on POST /api/queue are completely ignored.
    const appB = createPartyDjServer({
      port: 0,
      hostPin: pin,
      trustProxy: false,
      statePersistPath: null,
      youtube: makeMockYouTube(),
    });
    try {
      const { port: portB } = await appB.start(0);
      const baseB = `http://127.0.0.1:${portB}`;
      const unlockB = await (await fetch(`${baseB}/api/host/unlock`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'evil.example.com',
        },
        body: JSON.stringify({ pin }),
      })).json();
      assert.equal(unlockB.joinUrl.includes('evil.example.com'), false);

      const hHost = { 'Content-Type': 'application/json', 'x-host-token': unlockB.hostToken };
      await fetch(`${baseB}/api/host/start`, { method: 'POST', headers: hHost });
      // Guest cannot call POST /api/queue (host-only now — blocks direct duration/live bypass!)
      const guestQueueRes = await fetch(`${baseB}/api/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoId: 'SEPTMAIN001',
          guestId: 'phone_attacker_1',
          backups: [
            { videoId: 'NOT-REAL!!', title: 'Attacker Title', durationSec: 9999, thumbnail: 'https://evil.example/x.gif' },
          ],
        }),
      });
      assert.equal(guestQueueRes.status, 403);

      // Even host POST /api/queue ignores client-supplied fake backups
      const qRes = await (await fetch(`${baseB}/api/queue`, {
        method: 'POST',
        headers: hHost,
        body: JSON.stringify({
          videoId: 'SEPTMAIN001',
          backups: [
            { videoId: 'NOT-REAL!!', title: 'Attacker Title', durationSec: 9999, thumbnail: 'https://evil.example/x.gif' },
          ],
        }),
      })).json();
      assert.equal(qRes.ok, true);
      assert.equal(qRes.track.backups.length, 0);

      // Cooldown pre-check runs BEFORE youtube.search() (0 API calls when blocked!)
      let searchCalls = 0;
      const origSearch = appB.youtube.search.bind(appB.youtube);
      appB.youtube.search = async (...args) => { searchCalls += 1; return origSearch(...args); };
      await fetch(`${baseB}/api/request`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'dreams', guestId: 'phone_quota_test' }),
      });
      assert.equal(searchCalls, 1);
      await new Promise((r) => setTimeout(r, 380));
      const blockedCd = await fetch(`${baseB}/api/request`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'lovely', guestId: 'phone_quota_test' }),
      });
      assert.equal(blockedCd.status, 429);
      assert.equal(searchCalls, 1);

      // getVerifiedVideo fails closed when YouTube Data API key is missing (no durationSec:0 bypass)
      const ytNoKey = new YouTubeService({
        apiKey: '',
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ title: 'Fake Live', author_name: 'Bad' }) }),
      });
      assert.equal(await ytNoKey.getVerifiedVideo('jfKfPfyJRdk'), null);

      // Starting another server on the same busy port rejects cleanly with EADDRINUSE
      const appBusy = createPartyDjServer({ port: portB, hostPin: pin, statePersistPath: null });
      await assert.rejects(() => appBusy.start(portB), (err) => err && err.code === 'EADDRINUSE');
    } finally {
      await appB.close();
    }
  } finally {
    await app.close();
  }
});
