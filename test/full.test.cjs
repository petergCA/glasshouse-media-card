/* glasshouse-media-card layout: full tests: node test/full.test.cjs (needs jsdom on NODE_PATH). Synthetic data only; service calls are recorded, never sent. */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require(require.resolve('jsdom', { paths: [process.cwd(), __dirname] }));

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) passed++; else { failed++; console.log('  FAIL', m); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
const throws = (f, re, m) => { try { f(); ok(false, `${m} (no throw)`); } catch (e) { ok(re.test(e.message), `${m}: ${e.message}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const src = fs.readFileSync(path.join(__dirname, '..', 'glasshouse-media-card.js'), 'utf8');
const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only', pretendToBeVisual: true });
const w = dom.window; w.eval(src);
const L = w.customElements.get('glasshouse-media-full').logic;
const st = (state, attributes = {}, last_changed = '2026-01-01T00:00:00Z') => ({ state, attributes, last_changed });

(async () => {
  const IN = (c) => c.shadowRoot.querySelector('glasshouse-media-full').shadowRoot;
  // logic
  eq(L.orderBy([['a', 1], ['b', 2], ['c', 3]], ['c', 'a']).map((r) => r[0]), ['c', 'a', 'b'], 'order: listed first, rest keep theirs');
  eq(L.dndSummary([]), 'Off everywhere', 'dnd none'); eq(L.dndSummary(['A', 'B']), 'On: A, B', 'dnd two'); eq(L.dndSummary(['A', 'B', 'C']), 'On in 3 rooms', 'dnd many');
  const S = { 'mp.a': st('playing', { group_members: ['mp.a', 'mp.b'], media_title: 'x' }), 'mp.b': st('playing', { group_members: ['mp.a', 'mp.b'] }), 'mp.c': st('idle', { group_members: ['mp.c'] }) };
  eq(L.speakerPlan(S, ['mp.a', 'mp.c'], 'mp.a').steps, [['join', { entity_id: 'mp.a', group_members: ['mp.c'] }], ['unjoin', { entity_id: ['mp.b'] }]], 'plan: join first, then drop the extra');
  eq(L.speakerPlan(S, ['mp.b'], null).steps, [['unjoin', { entity_id: ['mp.b'] }]], 'plan: fresh start pulls a member out of its group');
  eq(L.nowPlayer({ 'mp.tv': st('playing', { source: 'TV' }), 'mp.x': st('paused', { media_title: 'Song' }) }, ['mp.tv', 'mp.x'], [], ['TV']), 'mp.x', 'TV input never counts as music');
  eq(L.nowPlayer({ 'mp.s': st('idle'), 'mp.e': st('playing', { media_title: 'Radio' }) }, ['mp.s'], ['mp.e'], ['TV']), 'mp.e', 'another player playing is followed');
  eq(L.favorites(st('idle', { source_list: ['Line-In', 'Pop Mix', 'TV', 'Jazz'] })), ['Pop Mix', 'Jazz'], 'favorites drop inputs');
  eq(L.spItem({ track: { type: 'track', uri: 'u:1', name: ' Song ', artists: [{ name: 'A' }, { name: 'B' }] } }), { kind: 'track', uri: 'u:1', id: undefined, name: 'Song', sub: 'A, B', img: '' }, 'spotify item unwrapped');

  // config
  const Card = w.customElements.get('glasshouse-media-card');
  const full = (c) => ({ ...c, layout: 'full' });
  throws(() => new Card().setConfig({ layout: 'full' }), /speakers/, 'speakers required');
  throws(() => new Card().setConfig({ layout: 'full', speakers: ['mp.a'], zones: [{ entity: 'mp.z' }] }), /follows/, 'zone needs follows');

  // render
  const cfg = { speakers: [{ entity: 'mp.a', name: 'Alpha' }, { entity: 'mp.b', name: 'Beta' }, { entity: 'mp.c', name: 'Gamma' }], zones: [{ entity: 'mp.z', name: 'Zone', follows: 'mp.a' }],
    extra: [{ entity: 'mp.e', name: 'Echo one' }], order: ['mp.e', 'mp.a'], dnd: { title: 'Do not disturb', items: [{ name: 'Echo one', entity: 'sw.e1' }, { name: 'Echo two', entity: 'sw.e2' }] } };
  const states = { ...S, 'mp.z': st('on', { volume_level: 0.3 }), 'mp.e': st('idle', { volume_level: 0.4 }), 'sw.e1': st('on'), 'sw.e2': st('off') };
  states['mp.a'].attributes.volume_level = 0.5;
  const calls = []; const el = w.document.createElement('glasshouse-media-card'); el.setConfig(full(cfg)); w.document.body.append(el);
  el.hass = { states, callService: (d, s, data) => { calls.push([`${d}.${s}`, data]); return Promise.resolve(); }, connection: { sendMessagePromise: () => Promise.resolve({ response: {} }) } };
  const R = () => el.shadowRoot.querySelector('glasshouse-media-full').shadowRoot; const $ = (q) => R().querySelector(q), $$ = (q) => [...R().querySelectorAll(q)];
  eq($$('.sp-n').map((x) => x.textContent), ['Echo one', 'Alpha', 'Beta', 'Gamma', 'Zone'], 'rows follow the order');
  eq($$('.spr .sp-b.sel').length, 3, 'group members checked (Alpha, Beta) and the zone mirrors Alpha');
  eq($('.dn-v').textContent, 'On: Echo one', 'dnd summary');
  ok($('.np-t').textContent === 'x', 'now playing shows the group');
  // tapping Gamma's check while the group plays joins it
  $$('.spr')[3].querySelector('.sp-b').click();
  eq(calls.pop(), ['media_player.join', { entity_id: 'mp.a', group_members: ['mp.c'] }], 'check joins the playing group');
  // volume on the Echo row
  const r = $$('.spr')[0].querySelector('.vol'); r.value = '62'; r.dispatchEvent(new w.Event('change'));
  eq(calls.pop(), ['media_player.volume_set', { entity_id: 'mp.e', volume_level: 0.62 }], 'echo volume');
  // master volume: Alpha (0.5) and the zone that follows it (0.3) play; Beta has no volume, so it's left out
  ok(!$('.mvh').hidden && $('.head .meta').hidden, 'master shows for 2+ playing, hint hides');
  eq($('.mv-p').textContent, '50%', 'master shows the loudest');
  const mvr = $('.mvh .vol'); mvr.value = '25'; mvr.dispatchEvent(new w.Event('change'));
  eq(calls.splice(-2).sort((x, y) => x[1].entity_id.localeCompare(y[1].entity_id)), [['media_player.volume_set', { entity_id: 'mp.a', volume_level: 0.25 }], ['media_player.volume_set', { entity_id: 'mp.z', volume_level: 0.15 }]], 'master halves both, balance kept');
  eq(L.masterPlan({ a: 0.03, b: 0.02 }, 0.4, L.masterPlan({ a: 0.2, b: 0.1 }, 0.03, null).memo).set, { a: 0.4, b: 0.2 }, 'remembered ratio survives rounding down low');
  // dnd sheet
  $('.dn').click(); eq($$('.ec-n').map((x) => x.textContent), ['Echo one', 'Echo two'], 'sheet lists every switch');
  $$('.ec')[1].click(); eq(calls.pop(), ['homeassistant.toggle', { entity_id: 'sw.e2' }], 'tile toggles its switch');
  $('.sh-close').click(); ok(!$('.scrim'), 'sheet closes');
  el.remove();

  // linked parts: a check in the speakers card shows in the Now playing card at once
  throws(() => new Card().setConfig(full({ ...cfg, part: 'now' })), /link/, 'part needs link');
  const hass2 = { states: { ...states, 'mp.a': st('paused', { group_members: ['mp.a'], media_title: 'x' }), 'mp.b': st('idle', { group_members: ['mp.b'] }) }, callService: (d, s, data) => { calls.push([`${d}.${s}`, data]); return Promise.resolve(); }, connection: { sendMessagePromise: () => Promise.resolve({ response: {} }) } };
  const now = w.document.createElement('glasshouse-media-card'); now.setConfig(full({ ...cfg, part: 'now', link: 't' })); w.document.body.append(now); now.hass = hass2;
  const spk = w.document.createElement('glasshouse-media-card'); spk.setConfig(full({ ...cfg, part: 'speakers', link: 't' })); w.document.body.append(spk); spk.hass = hass2;
  ok(!IN(now).querySelector('.spk') && IN(now).querySelector('.np'), 'now part has only Now playing');
  ok(!IN(spk).querySelector('.np') && IN(spk).querySelector('.spk'), 'speakers part has only Speakers');
  eq(IN(now).querySelector('.np-on span').textContent, 'Alpha · Paused', 'paused speaker shown');
  [...IN(spk).querySelectorAll('.spr')].find((r) => r.textContent.includes('Beta')).querySelector('.sp-b').click();
  eq(IN(now).querySelector('.np-on span').textContent, 'Alpha + Beta · Paused', 'check in one card updates the other');
  eq(spk.getGridOptions().columns, 'full', 'speakers part fills a wide section');
  now.remove(); spk.remove();
  // compact stays the default; a wrong layout is refused
  throws(() => new Card().setConfig({ layout: 'big', players: ['media_player.a'] }), /layout/, 'unknown layout refused');
  const cmp = w.document.createElement('glasshouse-media-card'); cmp.setConfig({ players: ['media_player.a'] }); ok(!cmp._full, 'no layout = compact');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
