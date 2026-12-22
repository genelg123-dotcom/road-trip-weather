// Pure trip logic: no page or network code, so it can be tested on its own.
(function (root) {
  const H = 3600;

  // ---------- time zones ----------
  const fmts = {};
  function parts(utc, tz) {
    fmts[tz] = fmts[tz] || new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    const p = {};
    for (const x of fmts[tz].formatToParts(utc * 1000)) p[x.type] = +x.value;
    return p;
  }
  function offset(utc, tz) {
    const p = parts(utc, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) / 1000 - Math.floor(utc / 60) * 60;
  }
  // Local wall time (day may overflow the month) in a zone to UTC seconds.
  function localToUtc(y, mo, d, h, mi, tz) {
    const wall = Date.UTC(y, mo - 1, d, h, mi) / 1000;
    const guess = wall - offset(wall, tz);
    return wall - offset(guess, tz);
  }
  // First time the clock reads "HH:MM" in tz at or after utc.
  function nextClock(utc, hhmm, tz) {
    const [h, m] = hhmm.split(':').map(Number), p = parts(utc, tz);
    for (let i = 0; ; i++) {
      const t = localToUtc(p.year, p.month, p.day + i, h, m, tz);
      if (t >= utc || i > 2) return t;
    }
  }

  // ---------- geometry ----------
  function km(a, b, c, d) {
    const r = Math.PI / 180, x = Math.sin((c - a) * r / 2), y = Math.sin((d - b) * r / 2);
    return 12742 * Math.asin(Math.min(1, Math.sqrt(x * x + Math.cos(a * r) * Math.cos(c * r) * y * y)));
  }

  // OSRM's car profile drives at about 80% of the speed limit (75 mph becomes 60), which makes
  // highway trips hours too long. Bring highway stretches up to about 95% of the limit and
  // leave town streets alone, where lights and traffic make the slower figure fair.
  function realSeconds(sec, metres) {
    const v = sec > 0 ? metres / sec * 3.6 : 0; // km/h
    return sec / (1 + .19 * Math.min(1, Math.max(0, (v - 56) / 24)));
  }
  // Turn an OSRM route into cumulative driving seconds (T) and km (D) along its points.
  function buildRoute(r, correct = true) {
    const c = r.geometry.coordinates, n = c.length, T = new Float64Array(n), D = new Float64Array(n);
    const du = [], di = [], ends = []; // ends: driving seconds at the end of each leg
    let total = 0;
    for (const l of r.legs) {
      let saved = 0;
      if (l.annotation) l.annotation.duration.forEach((s, i) => {
        const m = l.annotation.distance[i], t = correct ? realSeconds(s, m) : s;
        du.push(t); di.push(m); saved += s - t;
      });
      ends.push(total += l.duration - saved);
    }
    if (!r.legs.length) total = r.duration;
    const exact = du.length === n - 1;
    for (let i = 1; i < n; i++) {
      const s = exact ? di[i - 1] / 1000 : km(c[i - 1][1], c[i - 1][0], c[i][1], c[i][0]);
      D[i] = D[i - 1] + s;
      T[i] = T[i - 1] + (exact ? du[i - 1] : s);
    }
    // Scale so the ends match the totals, which include the router's turn delays.
    const kt = T[n - 1] ? total / T[n - 1] : 1, kd = D[n - 1] ? r.distance / 1000 / D[n - 1] : 1;
    for (let i = 0; i < n; i++) { T[i] *= kt; D[i] *= kd; }
    return { c, T, D, ends, total, dist: r.distance / 1000 };
  }
  function at(route, t) {
    const { T, D, c } = route;
    let lo = 0, hi = T.length - 1;
    if (t <= 0) return { t: 0, lat: c[0][1], lon: c[0][0], km: 0 };
    if (t >= T[hi]) return { t: T[hi], lat: c[hi][1], lon: c[hi][0], km: D[hi] };
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (T[m] <= t) lo = m; else hi = m; }
    const f = T[hi] > T[lo] ? (t - T[lo]) / (T[hi] - T[lo]) : 0, mix = (a, b) => a + (b - a) * f;
    return { t, lat: mix(c[lo][1], c[hi][1]), lon: mix(c[lo][0], c[hi][0]), km: mix(D[lo], D[hi]) };
  }
  // Points where we fetch weather: every 40 minutes of driving, wider on very long trips.
  // Each point counts toward the free weather service's daily limit, so keep them few.
  function samples(route, max = 45) {
    const n = Math.min(max, Math.max(2, Math.ceil(route.total / (H * 2 / 3)) + 1));
    return Array.from({ length: n }, (_, i) => at(route, route.total * i / (n - 1)));
  }

  // Where on the route is this GPS fix? Looks just ahead of the last match first, so
  // a road that crosses or doubles back on itself doesn't make the position jump.
  function match(route, lat, lon, hint = null) {
    const { c, T, D } = route, ky = 111.32, kx = ky * Math.cos(lat * Math.PI / 180);
    const scan = (a, b) => {
      let best = { off: Infinity };
      for (let i = a; i < b; i++) {
        const x1 = (c[i][0] - lon) * kx, y1 = (c[i][1] - lat) * ky, dx = (c[i + 1][0] - c[i][0]) * kx, dy = (c[i + 1][1] - c[i][1]) * ky;
        const len = dx * dx + dy * dy, f = len ? Math.min(1, Math.max(0, -(x1 * dx + y1 * dy) / len)) : 0;
        const off = Math.hypot(x1 + f * dx, y1 + f * dy);
        if (off < best.off) best = { off, i, t: T[i] + (T[i + 1] - T[i]) * f, km: D[i] + (D[i + 1] - D[i]) * f, bearing: Math.atan2(dx, dy) * 180 / Math.PI };
      }
      return best;
    };
    if (hint != null) {
      let a = hint, b = hint;
      while (a > 0 && D[hint] - D[a] < 0.3) a--;
      while (b < c.length - 1 && D[b] - D[hint] < 5) b++;
      const m = scan(a, b);
      if (m.off < 0.06) return m;
    }
    return scan(0, c.length - 1);
  }
  // ---------- picking a highway on the map ----------
  // raw: lines of "class|name|encoded line"; class 1 interstate, 2 US highway, 3 state highway.
  function parseRoads(raw) {
    return raw.split('\n').map(r => {
      const i = r.indexOf('|'), j = r.indexOf('|', i + 1), s = r.slice(j + 1), pts = []; let k = 0, y = 0, x = 0;
      const next = () => { let v = 0, sh = 0, c; do { c = s.charCodeAt(k++) - 63; v |= (c & 31) << sh; sh += 5; } while (c >= 32); return v & 1 ? ~(v >> 1) : v >> 1; };
      const box = [90, 180, -90, -180];
      while (k < s.length) { y += next(); x += next(); const la = y / 1000, lo = x / 1000; pts.push([la, lo]); box[0] = Math.min(box[0], la); box[1] = Math.min(box[1], lo); box[2] = Math.max(box[2], la); box[3] = Math.max(box[3], lo); }
      return { cls: +r.slice(0, i), road: r.slice(i + 1, j), pts, box };
    });
  }
  // Best highway for a tap within tol km; bigger roads win close calls. Also returns a point some way
  // along the highway on each side (a, b), used to find the exact road and its two directions.
  function pickRoad(roads, lat, lon, tol, maxClass = 3) {
    const ky = 111.32, kx = ky * Math.cos(lat * Math.PI / 180), my = tol / ky, mx = tol / kx; let best = null;
    for (const r of roads) {
      if (r.cls > maxClass || lat < r.box[0] - my || lat > r.box[2] + my || lon < r.box[1] - mx || lon > r.box[3] + mx) continue;
      for (let i = 1; i < r.pts.length; i++) {
        const [p, q] = [r.pts[i - 1], r.pts[i]], x = (p[1] - lon) * kx, y = (p[0] - lat) * ky, dx = (q[1] - p[1]) * kx, dy = (q[0] - p[0]) * ky, len = dx * dx + dy * dy;
        const f = len ? Math.min(1, Math.max(0, -(x * dx + y * dy) / len)) : 0, d = Math.hypot(x + f * dx, y + f * dy), score = d / tol + (r.cls - 1) * .2;
        if (d <= tol && (!best || score < best.score)) best = { score, r, i, lat: p[0] + (q[0] - p[0]) * f, lon: p[1] + (q[1] - p[1]) * f };
      }
    }
    if (!best) return null;
    const { r, i } = best, reach = r.cls === 1 ? 12 : 6;
    const walk = (k, step) => {
      let at = [best.lat, best.lon], left = reach;
      for (; k >= 0 && k < r.pts.length; k += step) { const d = km(at[0], at[1], r.pts[k][0], r.pts[k][1]); if (d >= left) { const f = left / d; return { lat: at[0] + (r.pts[k][0] - at[0]) * f, lon: at[1] + (r.pts[k][1] - at[1]) * f }; } left -= d; at = r.pts[k]; }
      return { lat: at[0], lon: at[1] };
    };
    return { road: r.road, lat: best.lat, lon: best.lon, a: walk(i - 1, -1), b: walk(i, 1) };
  }
  // The point nearest p on the part of a short route (with steps) that is signed as the wanted highway.
  function onRoad(raw, road, p) {
    const num = new RegExp('(^|[^0-9A-Z])' + road.split(' ').pop().replace(/[^0-9A-Z]/gi, '') + '([^0-9]|$)', 'i'); let best = null;
    for (const l of raw.legs) for (const s of l.steps) {
      if (!num.test(s.ref || '') && !num.test(s.name || '')) continue;
      for (const [lon, lat] of s.geometry.coordinates) { const d = km(lat, lon, p.lat, p.lon); if (!best || d < best.d) best = { lat, lon, d }; }
    }
    return best && best.d < 6 ? { lat: best.lat, lon: best.lon } : null;
  }
  // Put w into seq where it adds the least distance.
  function slotIn(seq, w, from, to) {
    const all = [from, ...seq, to], far = (a, b) => km(a.lat, a.lon, b.lat, b.lon);
    let spot = 0, least = Infinity;
    for (let i = 0; i < all.length - 1; i++) { const add = far(all[i], w) + far(w, all[i + 1]) - far(all[i], all[i + 1]); if (add < least) { least = add; spot = i; } }
    return [...seq.slice(0, spot), w, ...seq.slice(spot)];
  }

  // ---------- other routes ----------
  // Cities well off the current road that could anchor a different way from a to b.
  function altCities(route, a, b, towns, max = 3) {
    const base = km(a.lat, a.lon, b.lat, b.lon), out = [];
    if (base < 80) return out;
    const road = Array.from({ length: 200 }, (_, i) => at(route, route.total * i / 199));
    const list = [];
    for (const w of towns) {
      if (w.pop < (base < 400 ? 8000 : 40000)) continue;
      const d1 = km(a.lat, a.lon, w.lat, w.lon), d2 = km(w.lat, w.lon, b.lat, b.lon), ratio = (d1 + d2) / base;
      if (ratio > 1.25 || Math.min(d1, d2) < base * .2) continue;
      if (road.some(p => km(p.lat, p.lon, w.lat, w.lon) < Math.max(20, base * .06))) continue;
      list.push({ ...w, score: Math.log10(w.pop) - (ratio - 1) * 12 });
    }
    list.sort((x, y) => y.score - x.score);
    for (const w of list) if (out.length < max && !out.some(o => km(o.lat, o.lon, w.lat, w.lon) < Math.max(40, base * .15))) out.push(w);
    return out;
  }
  // Share (0 to 1) of route a that runs on the same roads as route b.
  function overlap(a, b, n = 150) {
    let same = 0;
    for (let i = 0; i < n; i++) { const p = at(a, a.total * (i + .5) / n); if (match(b, p.lat, p.lon).off < 1.5) same++; }
    return same / n;
  }
  // Points that hold directions to a chosen route where it leaves the fastest one.
  function shapePoints(route, fastest, from, to, gap = 1.25 * H) {
    const out = [], n = Math.max(1, Math.round((to - from) / gap));
    for (let i = 0; i < n; i++) { const p = at(route, from + (to - from) * (i + .5) / n); if (match(fastest, p.lat, p.lon).off > 3) out.push({ ...p, shape: true }); }
    return out;
  }
  // Short name from the biggest cities only this route passes: "Omaha and Des Moines".
  function routeName(along, others, total) {
    const seen = new Set(others.flatMap(o => o.map(w => w.id))), pick = [];
    const mid = along.filter(w => w.t > total * .08 && w.t < total * .92), own = mid.filter(w => !seen.has(w.id));
    for (const w of (own.length ? own : mid).sort((a, b) => b.us - a.us || b.pop - a.pop))
      if (pick.length < 2 && !pick.some(p => km(p.lat, p.lon, w.lat, w.lon) < 60)) pick.push(w);
    return pick.sort((a, b) => a.t - b.t).map(w => w.name).join(' and ');
  }

  // Turn list with the distance along the route where each one happens.
  // silent(leg): that leg ends at a shaping point, not a real stop.
  function maneuvers(r, silent = () => false) {
    const out = []; let km = 0;
    r.legs.forEach((l, leg) => l.steps.forEach(s => {
      const m = s.maneuver, plain = ['new name', 'continue', 'notification'].includes(m.type) && (!m.modifier || m.modifier === 'straight');
      if (m.type !== 'depart' && !plain && !(m.type === 'arrive' && silent(leg))) out.push({ km, leg, type: m.type, dir: m.modifier || '', text: say(s, leg === r.legs.length - 1) });
      km += s.distance / 1000;
    }));
    return out;
  }
  function say(s, last) {
    const m = s.maneuver, d = m.modifier || '', first = x => (x || '').split(/[;,]/)[0].trim();
    const ref = first(s.ref), road = s.name && ref && s.name !== ref ? `${s.name} (${ref})` : s.name || ref;
    const toward = first((s.destinations || '').split(':').pop()), side = /left/.test(d) ? 'left' : /right/.test(d) ? 'right' : '';
    const onto = road ? ' onto ' + road : toward ? ' toward ' + toward : '';
    switch (m.type) {
      case 'arrive': return last ? 'Arrive at your destination' : 'Arrive at your stop';
      case 'off ramp': return (s.exits ? 'Take exit ' + first(s.exits) : 'Take the exit' + (side ? ' on the ' + side : '')) + (toward ? ' toward ' + toward : onto);
      case 'on ramp': return 'Take the ramp' + (side ? ' on the ' + side : '') + (toward ? ' toward ' + toward : onto);
      case 'merge': return 'Merge' + (side ? ' ' + side : '') + onto;
      case 'fork': return 'Keep ' + (side || 'straight') + (toward ? ' toward ' + toward : onto);
      case 'roundabout': case 'rotary': return 'At the roundabout, take exit ' + (m.exit || 1) + onto;
      case 'exit roundabout': case 'exit rotary': return 'Leave the roundabout' + onto;
      default: return (d === 'uturn' ? 'Make a U-turn' : d === 'straight' || !d ? 'Continue straight' : /^slight/.test(d) ? 'Bear ' + side : /^sharp/.test(d) ? 'Turn sharp ' + side : 'Turn ' + side) + onto;
    }
  }

  // ---------- towns ----------
  function parseTowns(raw) {
    const names = new Intl.DisplayNames(['en'], { type: 'region' }), seen = {};
    const place = r => /^[A-Z]/.test(r) ? r : seen[r] = seen[r] || names.of(r.toUpperCase());
    return raw.split('\n').map(l => { const [name, region, lat, lon, pop] = l.split('|'); const ca = region.startsWith('ca-'); return { name, us: /^[A-Z]/.test(region), ca, region: ca ? region.slice(3) : place(region), lat: +lat, lon: +lon, pop: +pop }; });
  }
  const STATES = 'AL Alabama,AK Alaska,AZ Arizona,AR Arkansas,CA California,CO Colorado,CT Connecticut,DE Delaware,DC District of Columbia,FL Florida,GA Georgia,HI Hawaii,ID Idaho,IL Illinois,IN Indiana,IA Iowa,KS Kansas,KY Kentucky,LA Louisiana,ME Maine,MD Maryland,MA Massachusetts,MI Michigan,MN Minnesota,MS Mississippi,MO Missouri,MT Montana,NE Nebraska,NV Nevada,NH New Hampshire,NJ New Jersey,NM New Mexico,NY New York,NC North Carolina,ND North Dakota,OH Ohio,OK Oklahoma,OR Oregon,PA Pennsylvania,RI Rhode Island,SC South Carolina,SD South Dakota,TN Tennessee,TX Texas,UT Utah,VT Vermont,VA Virginia,WA Washington,WV West Virginia,WI Wisconsin,WY Wyoming'
    .split(',').map(s => [s.slice(0, 2), s.slice(3)]);
  const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\./g, '').replace(/\bst\b/g, 'saint').replace(/\bft\b/g, 'fort').replace(/\bmt\b/g, 'mount').replace(/[^a-z0-9]+/g, ' ').trim();
  const stateName = h => (STATES.find(([c, n]) => c.toLowerCase() === h) || ['', ''])[1].toLowerCase();
  const PROVINCES = 'AB Alberta,BC British Columbia,MB Manitoba,NB New Brunswick,NL Newfoundland and Labrador,NL Newfoundland,NS Nova Scotia,NT Northwest Territories,NU Nunavut,ON Ontario,PE Prince Edward Island,PEI Prince Edward Island,QC Quebec,PQ Quebec,SK Saskatchewan,YT Yukon'
    .split(',').map(s => { const i = s.indexOf(' '); return [s.slice(0, i), s.slice(i + 1)]; });
  // Is the point inside a GeoJSON Polygon or MultiPolygon?
  function inside(geo, lat, lon) {
    const ring = r => { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [x, y] = r[i], [u, v] = r[j]; if (y > lat !== v > lat && lon < (u - x) * (lat - y) / (v - y) + x) c = !c; } return c; };
    const list = !geo ? [] : geo.type === 'Polygon' ? [geo.coordinates] : geo.type === 'MultiPolygon' ? geo.coordinates : [];
    return list.some(([outer, ...holes]) => ring(outer) && !holes.some(ring));
  }
  // Environment Canada alerts covering a point, in the same shape as the US ones. Their feed still lists ended alerts.
  function canadaAlerts(features, lat, lon) {
    return features.filter(f => f.properties.status_en !== 'ended' && inside(f.geometry, lat, lon)).map(({ properties: a }) => {
      const name = (a.alert_name_en || 'weather alert').replace(/\b[a-z]/g, c => c.toUpperCase());
      return { event: name + (a.risk_colour_en ? ` (${a.risk_colour_en} level)` : ''), onset: a.validity_datetime || a.publication_datetime, ends: a.event_end_datetime || a.expiration_datetime, description: a.alert_text_en || '', canada: true };
    });
  }
  // Splits "Centreville New Brunswick", "Centreville, NB" or "Centreville, New Brunswick, Canada" into
  // the town, its state or province in plain full form, and its country code. Anything else comes back as hint.
  function splitPlace(q) {
    const [first, ...rest] = q.split(',').map(s => s.trim()); let city = first, hint = plain(rest.join(' ')), cc = '';
    const land = [['canada', 'CA'], ['mexico', 'MX'], ['united states', 'US'], ['usa', 'US']], all = [...PROVINCES.map(p => [...p, 'CA']), ...STATES.map(p => [...p, 'US'])];
    const cut = (s, end) => { const w = s.split(/\s+/), k = end.split(' ').length; return w.length > k && plain(w.slice(-k).join(' ')) === end ? w.slice(0, -k).join(' ') : null; };
    for (const [n, c] of land) {
      if (rest.length ? hint === n || hint.endsWith(' ' + n) : cut(city, n)) { cc = c; if (rest.length) hint = hint.slice(0, -n.length).trim(); else city = cut(city, n); break; }
    }
    const known = ([c, n, k]) => !cc || cc === k;
    if (hint) { const r = all.find(x => known(x) && (x[0].toLowerCase() === hint || plain(x[1]) === hint)) || (hint.length > 2 && all.find(x => known(x) && plain(x[1]).startsWith(hint))); return r ? { city, region: plain(r[1]), cc: r[2], hint } : { city, region: '', cc, hint }; }
    if (!rest.length) for (const x of all) for (const e of [plain(x[1]), x[0].toLowerCase()]) { const c = known(x) && cut(city, e); if (c) return { city: c, region: plain(x[1]), cc: x[2], hint: '' }; }
    return { city, region: '', cc, hint: '' };
  }
  // US towns matching "st louis, mo", "Springfield Missouri" or "saint lo", biggest first.
  function findTowns(q, towns) {
    let [city, hint = ''] = q.split(',').map(plain), states = null;
    const match = h => STATES.filter(([c, n]) => c.toLowerCase() === h || (h.length > 2 && plain(n).startsWith(h)));
    if (hint) { hint = hint.replace(/ (usa?|united states)$/, ''); states = match(hint).map(s => s[0]); if (!states.length) states = STATES.filter(([, n]) => plain(n).startsWith(hint)).map(s => s[0]); }
    else for (const [c, n] of STATES) for (const e of [c.toLowerCase(), plain(n)]) if (!states && city.endsWith(' ' + e) && towns.some(w => w.region === c && plain(w.name) === city.slice(0, -e.length - 1))) { states = [c]; city = city.slice(0, -e.length - 1); }
    if (city.length < 2) return [];
    const full = Object.fromEntries(STATES);
    return towns.filter(w => w.us && (!states || states.includes(w.region)) && plain(w.name).startsWith(city))
      .sort((a, b) => (plain(b.name) === city) - (plain(a.name) === city) || b.pop - a.pop).slice(0, 5)
      .map(w => ({ name: w.name + ', ' + (full[w.region] || w.region), lat: w.lat, lon: w.lon }));
  }
  // Towns within maxKm of the road, each with the driving time (t) where the route passes it.
  function townsAlong(route, towns, maxKm = 10) {
    const cell = 0.25, grid = new Map(), key = (a, b) => Math.floor(a / cell) + ',' + Math.floor(b / cell);
    const step = Math.max(45, route.total / 6000);
    for (let t = 0; t <= route.total; t += step) {
      const p = at(route, t), k = key(p.lat, p.lon);
      grid.has(k) ? grid.get(k).push(p) : grid.set(k, [p]);
    }
    const out = [];
    for (const w of towns) {
      let best = null, bd = maxKm;
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++)
        for (const p of grid.get(key(w.lat + i * cell, w.lon + j * cell)) || []) {
          const d = km(w.lat, w.lon, p.lat, p.lon);
          if (d < bd) { bd = d; best = p; }
        }
      if (best) out.push({ ...w, t: best.t, off: bd, id: w.name + '|' + w.region + '|' + w.lat });
    }
    return out.sort((a, b) => a.t - b.t);
  }
  // Nearest place worth naming; bigger places win when distances are close.
  function nameAt(lat, lon, towns) {
    let best = null, bs = Infinity;
    for (const w of towns) {
      if (Math.abs(w.lat - lat) > 0.8) continue;
      const d = km(lat, lon, w.lat, w.lon), s = (d + 2) / Math.log10(w.pop + 10);
      if (d < 70 && s < bs) { bs = s; best = { ...w, d }; }
    }
    return best;
  }

  // ---------- plan ----------
  // Clock time for a stretch of driving, with a rest break after every two hours at the wheel.
  const wall = (drive, brk) => drive + Math.max(0, Math.ceil(drive / (2 * H) - 1e-6) - 1) * brk;
  function driveIn(w, brk) { // inverse of wall
    const block = 2 * H + brk, k = Math.floor(w / block);
    return k * 2 * H + Math.min(2 * H, w - k * block);
  }

  // Where to fill up and eat. w: {gasIn, gasEvery (km), meals: {Lunch: '12:00'}, brk (s)}. Returns stops in order:
  // {t, km, utc, day, tz, town or null, gas, since (km since the last fill-up), meals: [names]}
  function roadStops(route, plan, along, w, tzAt) {
    const all = at(route, route.total).km, out = [], kmOf = t => at(route, t).km;
    const dayOf = t => Math.max(0, plan.days.findIndex(d => t <= d.to + 1));
    const make = (t, town) => { const day = dayOf(t), d = plan.days[day]; return { t, km: kmOf(t), utc: d.leave + wall(t - d.from, w.brk), day, tz: tzAt(t), town, gas: false, meals: [] }; };
    const towns = along.map(x => ({ x, km: kmOf(x.t) })), beds = plan.days.filter(d => d.night).map(d => d.to);
    let last = 0, limit = w.gasIn || w.gasEvery || 0;
    for (let n = 0; limit >= 15 && n < 60 && limit < all; n++) {
      const range = limit - last, ok = towns.filter(c => c.km > last + range * .1 && c.km <= limit);
      // Bigger towns, close to the road, not too early, and ideally where you're sleeping anyway.
      const score = c => Math.log10(c.x.pop + 10) - (limit - c.km) / range * 5 - c.x.off * .1 + (beds.some(b => Math.abs(b - c.x.t) < 600) ? 1.5 : 0);
      const best = ok.filter(c => c.km >= last + range * .6).sort((a, b) => score(b) - score(a))[0] || ok[ok.length - 1];
      let s;
      if (best) s = make(best.x.t, best.x);
      else { let lo = 0, hi = route.total; for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (kmOf(m) < last + range * .85) lo = m; else hi = m; } s = make(lo, null); }
      out.push(Object.assign(s, { gas: true, since: s.km - last }));
      last = s.km; if (!w.gasEvery) break; limit = last + w.gasEvery;
    }
    plan.days.forEach((d, day) => {
      const utc = t => d.leave + wall(t - d.from, w.brk);
      for (const [name, clock] of Object.entries(w.meals || {})) {
        if (!clock) continue;
        for (let after = d.leave + 1200, n = 0; n < 4; n++) {
          let u = after; for (let i = 0; i < 3; i++) u = nextClock(after, clock, tzAt(Math.min(d.to, d.from + driveIn(u - d.leave, w.brk))));
          if (u > d.arrive + 2700) break;
          after = u + 12 * H;
          const gas = out.find(s => s.gas && s.day === day && Math.abs(s.utc - u) <= 2700);
          if (gas) { gas.meals.push(name); continue; }
          if (u > d.arrive - 1800) { const s = make(d.to, d.night ? d.night.town : null); out.push(Object.assign(s, { day, end: true, meals: [name] })); continue; }
          const near = along.filter(x => x.t > d.from && x.t < d.to && utc(x.t) > d.leave + 1200 && Math.abs(utc(x.t) - u) <= 2700), rate = x => Math.log10(x.pop + 10) - Math.abs(utc(x.t) - u) / 1800 - x.off * .1;
          const best = near.sort((a, b) => rate(b) - rate(a))[0];
          out.push(Object.assign(make(best ? best.t : d.from + driveIn(u - d.leave, w.brk), best || null), { meals: [name] }));
        }
      }
    });
    return out.sort((a, b) => a.t - b.t);
  }
  // When to set off again. A time picked for this very night is always used (least = 0). Otherwise the
  // usual time, unless that leaves under 4 hours: then sleep 8 hours and go, not wait a whole day.
  function restUntil(arrive, clock, tz, least) {
    const usual = nextClock(arrive, clock, tz);
    if (usual - arrive >= least * H) return { resume: usual, late: false };
    return { resume: Math.ceil((arrive + 8 * H) / 900) * 900, late: true };
  }
  // o.nights: {dayIndex: {maxDrive, stopBy, resume}} overrides the general settings for one day.
  // o.stays: places the person chose to sleep, [{t, name, region, lat, lon, nights}]. They count even with
  // overnight off, and may run up to 1.5 h past the day's limit rather than force a stop just before.
  // o: {leave, overnight, maxDrive (h), stopBy, resume, breakMin}; picks: {nightIndex: townId}
  function plan(route, o, tzAt, along, picks = {}) {
    const brk = (o.breakMin || 0) * 60, days = [], total = route.total;
    let pos = 0, now = o.leave;
    for (let n = 0; n < 60; n++) {
      const left = total - pos, own = (o.nights || {})[n] || {}, s = { maxDrive: o.maxDrive, stopBy: o.stopBy, resume: o.resume, ...own };
      let budget = left;
      if (o.overnight) {
        budget = Math.min(left, s.maxDrive * H);
        // "Off the road by" is read in the time zone where that evening ends.
        // No time set means only the driving limit applies.
        if (s.stopBy) for (let i = 0; i < 3; i++) {
          const until = nextClock(now + 60, s.stopBy, tzAt(pos + budget));
          budget = Math.min(left, s.maxDrive * H, Math.max(H / 2, driveIn(until - now, brk)));
        }
      }
      const stay = (o.stays || []).filter(w => w.t > pos + 60 && w.t < total - 60 && w.t <= pos + budget + (o.overnight ? 1.5 * H : 0)).sort((a, b) => a.t - b.t)[0];
      if (stay) {
        const arrive = now + wall(stay.t - pos, brk), tz = tzAt(stay.t);
        let { resume, late } = restUntil(arrive, s.resume, tz, own.resume ? 0 : 4);
        for (let i = 1; i < (stay.nights || 1); i++) { resume = nextClock(resume + 12 * H, s.resume, tz); late = false; }
        days.push({ from: pos, to: stay.t, leave: now, arrive, night: { index: n, town: stay, stay, nights: stay.nights || 1, options: [], auto: false, set: s, over: Math.max(0, stay.t - pos - budget), resume, late, tz } });
        pos = stay.t; now = resume;
        continue;
      }
      if (left - budget < H / 2) { // finish rather than stop within half an hour of the end
        days.push({ from: pos, to: total, leave: now, arrive: now + wall(left, brk) });
        break;
      }
      const target = pos + budget;
      const score = w => Math.log10(w.pop + 10) - (target - w.t) / H * 0.9 - w.off * 0.06;
      const options = along.filter(w => w.t > pos + Math.min(H, budget / 2) && w.t > target - 2.5 * H && w.t <= target + H * 0.75 && w.t < total - 600)
        .sort((a, b) => score(b) - score(a));
      const auto = options.find(w => w.t <= target && w.t >= target - 1.5 * H) || null;
      const town = options.find(w => w.id === picks[n]) || auto;
      const to = town ? town.t : target, arrive = now + wall(to - pos, brk), tz = tzAt(to);
      // Six hours' rest at least, or three when a time was chosen for this very night.
      const { resume, late } = restUntil(arrive, s.resume, tz, own.resume ? 0 : 4);
      // Offer a spread of places, not five suburbs of the same city.
      const shown = [];
      for (const w of [town, ...options]) if (w && shown.length < 6 && !shown.some(q => q.id === w.id || (w !== town && km(q.lat, q.lon, w.lat, w.lon) < 20))) shown.push(w);
      days.push({ from: pos, to, leave: now, arrive, night: { index: n, town, options: shown.sort((a, b) => a.t - b.t), auto: town === auto, set: s, byHours: budget >= s.maxDrive * H - 60, resume, late, tz, target } });
      pos = to; now = resume;
    }
    // One checkpoint for each hour on the road, plus the start and end of each day.
    days.forEach(d => {
      const span = d.arrive - d.leave, cps = [];
      for (let w = 0; w < span - 900; w += H) cps.push({ utc: d.leave + w, t: Math.min(d.to, d.from + driveIn(w, brk)) });
      cps.push({ utc: d.arrive, t: d.to, end: true });
      cps[0].start = true;
      d.points = cps;
    });
    return { days, leave: o.leave, arrive: days[days.length - 1].arrive, drive: total };
  }

  // ---------- weather ----------
  // Metric in; level 0 fine, 1 minor, 2 take care, 3 dangerous.
  function hazard(w) {
    if (!w) return { level: 0, label: '' };
    const c = w.code, found = [];
    if (c >= 95) found.push([3, 'Thunderstorms']);
    if ([56, 57, 66, 67].includes(c)) found.push([3, 'Freezing rain']);
    const snow = (c >= 71 && c <= 77) || c === 85 || c === 86;
    if (snow || w.snow > 0) found.push(w.snow >= 1 ? [3, 'Heavy snow'] : [2, 'Snow']);
    else if (w.precip > 0.1 && w.temp <= 1) found.push([2, 'Possible ice']);
    if (w.gust >= 80) found.push([3, 'Dangerous gusts']); else if (w.gust >= 60) found.push([2, 'Strong gusts']);
    if (w.vis != null && w.vis < 400) found.push([3, 'Dense fog']); else if (w.vis != null && w.vis < 1600) found.push([2, 'Low visibility']);
    if (!snow && w.precip >= 7) found.push([2, 'Heavy rain']); else if (!snow && w.precip >= 1) found.push([1, 'Rain']);
    if (w.temp >= 38) found.push([1, 'Extreme heat']);
    found.sort((a, b) => b[0] - a[0]);
    return found.length ? { level: found[0][0], label: found[0][1] } : { level: 0, label: '' };
  }
  // series: one per sample {t, tz, time[], temp[], ...}
  function weatherAt(series, t, utc) {
    let s = series[0];
    for (const x of series) if (Math.abs(x.t - t) < Math.abs(s.t - t)) s = x;
    const i = Math.round((utc - s.time[0]) / H);
    if (i < 0 || i >= s.time.length || s.temp[i] == null) return null;
    return { temp: s.temp[i], feels: s.feels[i], pop: s.pop[i], precip: s.precip[i] || 0, snow: s.snow[i] || 0,
      code: s.code[i], wind: s.wind[i], gust: s.gust[i], vis: s.vis[i], day: s.day[i] };
  }
  // Likely state of the pavement, worked out from the 24 hours of weather before utc. An estimate: it can't
  // know about plowing or salt. Level 0 dry, 1 wet, 2 snow, 3 ice; null without a forecast.
  function surface(series, t, utc) {
    let s = series[0];
    for (const x of series) if (Math.abs(x.t - t) < Math.abs(s.t - t)) s = x;
    const end = Math.round((utc - s.time[0]) / H);
    if (end < 0 || end >= s.time.length || s.temp[end] == null) return null;
    let wet = 0, snow = 0, ice = 0, road = 0; // mm of water
    for (let i = Math.max(0, end - 24); i <= end; i++) {
      const T = s.temp[i]; if (T == null) continue;
      const fell = s.precip[i] || 0, flakes = Math.min(fell || Infinity, (s.snow[i] || 0) / .7), rain = Math.max(0, fell - flakes); // 7 cm of snow is 10 mm of water
      road = T + (s.day[i] ? 1.5 : -1); // pavement runs warmer by day and colder by night
      wet = wet * .5 - .05 - (s.day[i] ? .1 : 0); snow *= .85; ice *= .92; // runoff, drying, traffic
      wet = Math.min(3, Math.max(0, wet)) + rain; snow += flakes;
      if ([56, 57, 66, 67].includes(s.code[i])) { ice += Math.max(.3, rain); wet = 0; }
      if (road > 1) { const m = road * .5, a = Math.min(snow, m), b = Math.min(ice, m); snow -= a; ice -= b; wet += a + b; }
      else if (road < -.5) { ice += wet; wet = 0; }
    }
    const r = (level, label) => ({ level, label });
    return ice > .2 ? r(3, 'Icy') : snow > 1.5 ? r(2, 'Snow-covered') : snow > .25 ? r(2, 'Some snow or slush') : wet > .1 ? r(1, 'Wet') : r(0, 'Dry');
  }
  const rank = h => h.level * 2 + !/gusts/.test(h.label); // snow, ice and storms lead over wind
  function rate(p, series) {
    let worst = { level: 0, label: '' }, rough = 0, cost = 0, missing = 0, n = 0;
    for (const d of p.days) for (const c of d.points) {
      const w = weatherAt(series, c.t, c.utc), h = hazard(w);
      n++; if (!w) missing++;
      if (rank(h) > rank(worst)) worst = h;
      if (h.level >= 2) rough++;
      cost += [0, 1, 4, 12][h.level];
    }
    return { worst, rough, cost, missing, n };
  }

  // What a plan is like to drive: extremes, dark hours, and runs of rough weather.
  function facts(p, series) {
    const f = { low: null, gust: null, dark: 0, winter: 0, rough: 0, cost: 0, missing: 0, runs: [] };
    p.days.forEach((d, di) => {
      let run = null;
      d.points.forEach((c, i) => {
        const w = weatherAt(series, c.t, c.utc), h = hazard(w), next = d.points[i + 1];
        if (!w) { f.missing++; run = null; return; }
        const hrs = next ? (next.utc - c.utc) / H : 0;
        if (f.low == null || w.temp < f.low.v) f.low = { v: w.temp, t: c.t, utc: c.utc };
        if (f.gust == null || w.gust > f.gust.v) f.gust = { v: w.gust, t: c.t, utc: c.utc };
        if (!w.day) f.dark += hrs;
        f.cost += [0, 1, 4, 12][h.level];
        if (h.level < 2) { run = null; return; }
        f.rough++;
        if (/snow|ice|freezing/i.test(h.label)) f.winter++;
        if (run && run.label === h.label) { run.t1 = c.t; run.utc1 = c.utc; run.n++; }
        else f.runs.push(run = { label: h.label, level: h.level, day: di, t0: c.t, utc0: c.utc, t1: c.t, utc1: c.utc, n: 1 });
      });
    });
    return f;
  }

  root.Planner = { parseRoads, pickRoad, onRoad, slotIn, facts, parts, localToUtc, nextClock, km, buildRoute, match, maneuvers, altCities, overlap, shapePoints, routeName, at, samples, parseTowns, surface, roadStops, inside, canadaAlerts, splitPlace, plain, findTowns, stateName, rank, townsAlong, nameAt, wall, driveIn, plan, hazard, weatherAt, rate };
  if (typeof module !== 'undefined') module.exports = root.Planner;
})(typeof window !== 'undefined' ? window : globalThis);
