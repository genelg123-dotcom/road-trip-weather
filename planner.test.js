// Run with: node planner.test.js
const assert = require('assert'), P = require('./planner.js'), H = 3600;
// Straight road along 40°N, 20 h of driving, 1600 km.
const n = 2001, c = Array.from({ length: n }, (_, i) => [-105 + 19 * i / (n - 1), 40]);
const seg = v => Array(n - 1).fill(v / (n - 1));
const route = P.buildRoute({ geometry: { coordinates: c }, duration: 20 * H, distance: 1.6e6, legs: [{ duration: 20 * H, annotation: { duration: seg(20 * H), distance: seg(1.6e6) } }] }, false);
const tz = t => t < 5 * H ? 'America/Denver' : 'America/Chicago';
const utc = s => Date.parse(s) / 1000, loc = (u, z) => { const p = P.parts(u, z); return p.hour + p.minute / 60; };
const o = { leave: utc('2026-12-23T15:00:00Z'), overnight: true, maxDrive: 8, stopBy: '20:00', resume: '08:00', breakMin: 15 };

assert.equal(Math.round(P.at(route, 10 * H).km), 800);
for (const w of [0, 1, 1.9, 2, 2.1, 5, 9.7]) assert(Math.abs(P.driveIn(P.wall(w * H, 900), 900) - w * H) < 1);
let p = P.plan(route, o, tz, []);
assert.deepEqual(p.days.map(d => Math.round((d.to - d.from) / H * 10) / 10), [8, 8, 4]);
assert.equal(loc(p.days[0].arrive, 'America/Chicago'), 17.75);            // 9:00 CST + 8 h + 3 breaks
assert.equal(loc(p.days[1].leave, 'America/Chicago'), 8);
// Clock limit wins over the driving limit, read in the arrival zone.
p = P.plan(route, { ...o, stopBy: '15:00', breakMin: 0 }, tz, []);
assert.equal(loc(p.days[0].arrive, 'America/Chicago'), 15);
// Towns: stays within the limit and a pick overrides it.
const towns = [{ name: 'Big', region: 'NE', lat: 40, lon: -105 + 19 * 7.6 / 20, pop: 50000 }, { name: 'Small', region: 'NE', lat: 40, lon: -105 + 19 * 6.5 / 20, pop: 2000 }];
const along = P.townsAlong(route, towns);
p = P.plan(route, o, tz, along); assert.equal(p.days[0].night.town.name, 'Big'); assert(p.days[0].to <= 8 * H);
const small = along.find(w => w.name === 'Small');
p = P.plan(route, o, tz, along, { 0: small.id }); assert.equal(p.days[0].night.town.name, 'Small');
// Driving through: one day, a checkpoint every hour.
p = P.plan(route, { ...o, overnight: false, breakMin: 0 }, tz, []);
assert.equal(p.days.length, 1); assert.equal(p.days[0].points.length, 21);
// Late departure and daylight saving change.
p = P.plan(route, { ...o, leave: utc('2026-12-24T04:00:00Z') }, tz, []); assert(p.days.length >= 3);
assert.equal(P.localToUtc(2027, 3, 14, 8, 0, 'America/Chicago'), utc('2027-03-14T13:00:00Z'));
assert.equal(P.hazard({ code: 66, temp: -1, precip: 1, snow: 0, gust: 10, vis: 9000 }).level, 3);
assert.equal(P.hazard({ code: 0, temp: 20, precip: 0, snow: 0, gust: 10, vis: 9000 }).level, 0);
// GPS matching and turn list.
let m = P.match(route, 40.0005, -95.5); assert(Math.abs(m.km - 800) < 1 && m.off < 0.06 && Math.abs(m.bearing - 90) < 1);
assert(P.match(route, 40.1, -95.5, m.i).off > 10);
const turns = P.maneuvers({ legs: [{ steps: [
  { distance: 1000, name: 'A St', maneuver: { type: 'depart' } }, { distance: 2000, name: 'B St', maneuver: { type: 'turn', modifier: 'left' } },
  { distance: 9000, name: '', ref: 'I 80', exits: '12', destinations: 'I 80 East: Omaha, Lincoln', maneuver: { type: 'off ramp', modifier: 'slight right' } }, { distance: 0, name: '', maneuver: { type: 'arrive' } }] }] });
assert.deepEqual(turns.map(x => [x.km, x.text]), [[1, 'Turn left onto B St'], [3, 'Take exit 12 toward Omaha'], [12, 'Arrive at your destination']]);
// Other routes.
const bent = P.buildRoute({ geometry: { coordinates: c.map(([x, y], i) => [x, y - 2 * Math.sin(Math.PI * i / (n - 1))]) }, duration: 22 * H, distance: 1.7e6, legs: [] });
assert(P.overlap(route, route) === 1 && P.overlap(bent, route) < .1);
assert(P.shapePoints(bent, route, 0, bent.total).length > 10); assert.equal(P.shapePoints(route, route, 0, route.total).length, 0);
const far = P.altCities(route, { lat: 40, lon: -105 }, { lat: 40, lon: -86 }, [{ name: 'South', lat: 38, lon: -95, pop: 5e5 }, { name: 'OnRoad', lat: 40.05, lon: -95, pop: 9e5 }, { name: 'TooFar', lat: 30, lon: -95, pop: 9e6 }]);
assert.deepEqual(far.map(w => w.name), ['South']);
const raw = P.parseTowns(['Saint Louis|MO|38.63|-90.2|300000', 'St. Louis|MI|43.4|-84.6|7000', 'Springfield|MO|37.2|-93.3|169000', 'Springfield|IL|39.8|-89.6|114000', 'Toronto|ca|43.7|-79.4|2600000', 'Kansas City|MO|39.1|-94.6|500000'].join('\n'));
const f = q => P.findTowns(q, raw).map(w => w.name);
assert.deepEqual(f('St. Louis, MO'), ['Saint Louis, Missouri']); assert.equal(f('st louis')[0], 'Saint Louis, Missouri');
assert.deepEqual(f('springfield il'), ['Springfield, Illinois']); assert.equal(f('Springfield')[0], 'Springfield, Missouri');
assert.equal(f('Kansas City')[0], 'Kansas City, Missouri'); assert.deepEqual(f('Toronto, CA'), []); assert.equal(raw[4].region, 'Canada');
p = P.plan(route, { ...o, maxDrive: 24, stopBy: '' }, tz, []); assert.equal(p.days.length, 1);
p = P.plan(route, { ...o, maxDrive: 15, stopBy: '' }, tz, []); assert.deepEqual(p.days.map(d => Math.round((d.to - d.from) / H)), [15, 5]);
// Each night can have its own times.
p = P.plan(route, { ...o, nights: { 0: { maxDrive: 5, resume: '06:00' }, 1: { stopBy: '12:00' } } }, tz, []);
assert.equal(Math.round((p.days[0].to - p.days[0].from) / H), 5); assert.equal(loc(p.days[1].leave, 'America/Chicago'), 6);
assert.equal(loc(p.days[1].arrive, 'America/Chicago'), 12); assert.equal(loc(p.days[2].leave, 'America/Chicago'), 8);
assert.equal(Math.round((p.days[2].to - p.days[2].from) / H), 8);
// Late arrival with an early start chosen for that night leaves the same morning.
p = P.plan(route, { ...o, maxDrive: 14, stopBy: '', nights: { 0: { resume: '05:00' } } }, tz, []); assert((p.days[1].leave - p.days[0].arrive) / H < 6);
// Highway speeds are corrected, town streets are not, and leg ends add up.
const leg = (m, s) => ({ duration: s + 10, annotation: { duration: [s], distance: [m] } });
const mix = P.buildRoute({ geometry: { coordinates: [[-100, 40], [-99, 40], [-98.99, 40]] }, duration: 3600 + 120 + 20, distance: 96600 + 1000, legs: [leg(96600, 3600), leg(1000, 120)] });
assert(Math.abs(mix.ends[0] - (3600 / 1.19 + 10)) < 1); assert(Math.abs(mix.total - mix.ends[0] - 130) < 1); assert.equal(mix.ends[1], mix.total);
// Rough stretches are grouped, and extremes found.
const N = 72, T0 = o.leave - 6 * H, col = fn => Array.from({ length: N }, (_, i) => fn(i));
const ser = [{ t: 0, tz: 'America/Denver', time: col(i => T0 + i * H), temp: col(i => i === 9 ? -12 : 2), feels: col(() => 0), pop: col(() => 0), precip: col(() => 0), snow: col(() => 0),
  code: col(i => i >= 8 && i <= 10 ? 73 : 3), wind: col(() => 10), gust: col(i => i === 12 ? 70 : 20), vis: col(() => 9000), day: col(i => i < 11 ? 1 : 0) }];
const fx = P.facts(P.plan(route, { ...o, overnight: false, breakMin: 0 }, tz, []), ser);
assert.deepEqual(fx.runs.map(r => [r.label, r.n]), [['Snow', 3], ['Strong gusts', 1]]); assert.equal(fx.low.v, -12); assert.equal(fx.winter, 3); assert.equal(fx.dark, 15);
p = P.plan(route, { ...o, maxDrive: 9.8, stopBy: '', breakMin: 0 }, tz, []); assert.equal(p.days.length, 2); // 20 h: the last 24 min are not worth a third day
// Nights the person adds anywhere.
const st = (h, x = {}) => ({ t: h * H, name: 'S' + h, region: 'NE', lat: 40, lon: -100, nights: 1, ...x });
const names = q => q.days.map(d => d.night && d.night.town ? d.night.town.name : d.night ? 'auto' : 'end');
p = P.plan(route, { ...o, stays: [st(3)] }, tz, []); assert.deepEqual(names(p), ['S3', 'auto', 'auto', 'end']);
p = P.plan(route, { ...o, stays: [st(9)] }, tz, []); assert.deepEqual(names(p), ['S9', 'auto', 'end']); assert.equal(Math.round(p.days[0].night.over), H); // just past the limit
p = P.plan(route, { ...o, stays: [st(11)] }, tz, []); assert.deepEqual(names(p), ['auto', 'S11', 'auto', 'end']);
p = P.plan(route, { ...o, overnight: false, stays: [st(5, { nights: 3 }), st(12)] }, tz, []); assert.deepEqual(names(p), ['S5', 'S12', 'end']);
assert.equal(Math.floor((p.days[1].leave - p.days[0].arrive) / 86400), 2); assert.equal(loc(p.days[1].leave, 'America/Chicago'), 8);
// Tapping a highway: close calls go to the bigger road, and the probe points sit on either side.
const line = (cls, road, la) => ({ cls, road, pts: [[la, -99], [la, -98]], box: [la, -99, la, -98] }), net = [line(3, 'NE 2', 40.001), line(1, 'I 80', 40.004), line(1, 'I 76', 41)];
const hit = P.pickRoad(net, 40, -98.5, 5); assert.equal(hit.road, 'I 80'); assert(Math.abs(hit.lon + 98.5) < .001 && hit.a.lon < -98.6 && hit.b.lon > -98.4);
assert.equal(P.pickRoad(net, 40, -98.5, 5, 3).road, 'I 80'); assert.equal(P.pickRoad(net, 43, -98.5, 5), null);
const step = (ref, la) => ({ ref, name: '', geometry: { coordinates: [[-98.5, la]] } });
assert.equal(P.onRoad({ legs: [{ steps: [step('K 4', 40), step('I 80; US 6', 40.004), step('I 180', 40)] }] }, 'I 80', { lat: 40, lon: -98.5 }).lat, 40.004);
global.window = { }; require('./vendor/roads.js'); const all = P.parseRoads(window.ROADS_RAW);
assert.equal(P.pickRoad(all, 39.05, -98.4, 25, 1).road, 'I 70'); assert.equal(P.pickRoad(all, 41.0, -99.5, 60, 1).road, 'I 80');
assert.deepEqual(P.slotIn([{ lat: 40, lon: -95 }], { lat: 40, lon: -100, x: 1 }, { lat: 40, lon: -105 }, { lat: 40, lon: -86 }).map(q => q.x), [1, undefined]);
// Getting in at 2 AM must not cost a whole extra day.
for (const h of [14.5, 16]) {
  const q = P.plan(route, { ...o, leave: utc('2026-12-23T06:00:00Z') + h * H, maxDrive: 12.5, stopBy: '' }, () => 'America/Chicago', []).days[0], off = (q.night.resume - q.arrive) / H;
  assert(off >= 6 && off < 8.3, 'rest ' + off); assert(q.night.late);
}
p = P.plan(route, { ...o, overnight: false, stays: [st(14, { nights: 2 })], leave: utc('2026-12-23T18:00:00Z') }, () => 'America/Chicago', []);
assert.equal(loc(p.days[1].leave, 'America/Chicago'), 8); assert.equal(P.parts(p.days[1].leave, 'America/Chicago').day, 25);
// A start time picked for that night is used however short the rest; the usual one needs 4 hours.
const late = (h, x) => { const q = P.plan(route, { ...o, leave: utc('2026-12-23T06:00:00Z') + h * H, maxDrive: 12.5, stopBy: '', ...x }, () => 'America/Chicago', []).days[0]; return Math.round((q.night.resume - q.arrive) / 360) / 10; };
assert.equal(late(13), 5); assert.equal(late(16, { nights: { 0: { resume: '08:00' } } }), 2); assert.equal(late(16, { nights: { 0: { resume: '06:30' } } }), .5);
// Towns with a state or province, with or without the comma.
for (const [q, city, region, cc] of [['Centreville New Brunswick', 'Centreville', 'new brunswick', 'CA'], ['Centreville, NB', 'Centreville', 'new brunswick', 'CA'], ['Centreville N.B.', 'Centreville', 'new brunswick', 'CA'], ['Centreville, New Brunswick, Canada', 'Centreville', 'new brunswick', 'CA'], ['Quebec City, Québec', 'Quebec City', 'quebec', 'CA'], ['Toronto Canada', 'Toronto', '', 'CA'], ['Bridgewater', 'Bridgewater', '', ''], ['Kansas City', 'Kansas City', '', ''], ['Ontario, CA', 'Ontario', 'california', 'US'], ['Tiny Place Iowa', 'Tiny Place', 'iowa', 'US'], ['Ontario', 'Ontario', '', ''], ['04736', '04736', '', '']]) {
  const r = P.splitPlace(q); assert.deepEqual([r.city, r.region, r.cc], [city, region, cc], q);
}
// Canadian alerts: only live ones whose area covers the point.
const area = { type: 'Polygon', coordinates: [[[-68, 46], [-67, 46], [-67, 47], [-68, 47], [-68, 46]], [[-67.3, 46.1], [-67.2, 46.1], [-67.2, 46.2], [-67.3, 46.2], [-67.3, 46.1]]] };
const ca = (status_en, x = {}) => ({ geometry: area, properties: { status_en, alert_name_en: 'winter storm warning', risk_colour_en: 'orange', validity_datetime: '2026-12-22T19:00:00Z', event_end_datetime: '2026-12-23T07:00:00Z', ...x } });
assert.deepEqual(P.canadaAlerts([ca('ended'), ca('issued')], 46.43, -67.71).map(a => a.event), ['Winter Storm Warning (orange level)']);
assert.equal(P.canadaAlerts([ca('issued')], 45.9, -67.71).length, 0); assert.equal(P.canadaAlerts([ca('issued')], 46.15, -67.25).length, 0);
assert.equal(P.canadaAlerts([ca('issued', { event_end_datetime: null, expiration_datetime: 'x', risk_colour_en: null })], 46.43, -67.71)[0].ends, 'x');
// Gas and meals: never farther than the range, eat near the hour, and share a stop when they coincide.
{
  const pl = P.plan(route, { ...o, leave: utc('2026-12-23T13:00:00Z') }, () => 'America/Chicago', []), end = P.at(route, route.total).km, al = [];
  for (let t = 1800; t < route.total; t += 1800) al.push({ id: 't' + t, name: 'T' + t, region: 'NE', pop: 5000, off: 1, t });
  const go = (w, a = al) => P.roadStops(route, pl, a, { gasIn: 0, gasEvery: 0, meals: {}, brk: 900, ...w }, () => 'America/Chicago');
  const g = go({ gasIn: 200, gasEvery: 400 }); let last = 0;
  g.forEach((s, i) => { assert(s.gas && s.km - last <= (i ? 400 : 200) + .01 && s.km > last); last = s.km; }); assert(end - last <= 400.01);
  assert.equal(go({}).length, 0); assert.equal(go({ gasIn: 200 }).length, 1); assert.equal(go({ gasIn: end + 5 }).length, 0);
  const dry = go({ gasIn: 200 }, [])[0]; assert(dry.town === null && dry.km < 200);
  const m = go({ meals: { lunch: '12:00', dinner: '18:00' } }); assert(m.length >= 1);
  for (const s of m) { const q = P.parts(s.utc, s.tz), h = q.hour + q.minute / 60; assert(s.end || Math.abs(h - (s.meals[0] === 'lunch' ? 12 : 18)) <= .76, h); }
}
// Pavement estimate from the day before: rain then a hard freeze is ice, and it stays icy after the rain stops.
{
  const mk = f => [{ t: 0, time: Array.from({ length: 48 }, (_, i) => i * H), ...Object.fromEntries(['temp', 'precip', 'snow', 'code', 'day'].map(k => [k, Array.from({ length: 48 }, (_, i) => (f(i)[k] ?? 0))])) }], at = (f, h) => P.surface(mk(f), 0, h * H);
  assert.equal(at(() => ({ temp: 10 }), 30).label, 'Dry');
  assert.equal(at(i => ({ temp: 8, precip: i > 27 ? 1 : 0 }), 30).label, 'Wet');
  assert.equal(at(i => ({ temp: 8, precip: i === 10 ? 2 : 0 }), 30).label, 'Dry');
  assert.equal(at(i => ({ temp: i < 28 ? 3 : -5, precip: i > 22 && i < 28 ? 2 : 0 }), 30).label, 'Icy');
  assert.equal(at(i => ({ temp: -6, precip: i > 24 ? 1 : 0, snow: i > 24 ? .7 : 0 }), 30).label, 'Snow-covered');
  assert.equal(at(i => ({ temp: -1, precip: i === 29 ? .3 : 0, code: i === 29 ? 66 : 0 }), 30).label, 'Icy');
  assert.equal(at(i => ({ temp: i < 20 ? -4 : 9, precip: i < 18 ? .5 : 0, snow: i < 18 ? .35 : 0, day: 1 }), 34).label, 'Dry');
  assert.equal(at(() => ({ temp: 5 }), 60), null);
}
console.log('All planner tests passed');
