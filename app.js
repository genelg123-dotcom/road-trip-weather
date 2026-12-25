(() => {
  const P = window.Planner, $ = id => document.getElementById(id), H = 3600;
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const TOWNS = P.parseTowns(window.TOWNS_RAW);
  const GEO = 'https://geocoding-api.open-meteo.com/v1/search', WX = 'https://api.open-meteo.com/v1/forecast', OSRM = 'https://router.project-osrm.org/route/v1/driving/';
  const KEY = 'road-weather-1';

  let places = [null, null];   // {name, lat, lon, tz} in order: start, stops, destination
  let trip = null;             // {route, series, along, label}
  let nights = {}, nightsFor = ''; // per-night times, and the trip they belong to
  let owns = [];               // the person's own routes for this trip: lists of towns to go through
  let stays = [], staysRev = 0; // nights the person added: {name, region, lat, lon, nights}
  let chosen = '';              // which of their own routes was picked, to restore after a reload
  let versus = null; // the route being weighed against the chosen one
  let picks = {}, run = 0, map, layers, plannedFor = '';
  const placesKey = () => places.every(Boolean) ? places.map(p => p.lat + ',' + p.lon).join(';') : '';

  // ---------- form ----------
  for (let h = 3; h <= 24; h++) $('maxDrive').add(new Option(h + ' hours', h, h === 8, h === 8));
  $('stopBy').add(new Option('Any time', ''));
  for (let m = 0; m < 48; m++) { const h = m >> 1, v = `${String(h).padStart(2, '0')}:${m % 2 ? '30' : '00'}`; $('stopBy').add(new Option(`${h % 12 || 12}:${m % 2 ? '30' : '00'} ${h < 12 ? 'AM' : 'PM'}`, v, v === '20:00', v === '20:00')); }
  const pad = n => String(n).padStart(2, '0');
  const localValue = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  function nextHour() { const d = new Date(); d.setHours(d.getHours() + 1, 0, 0, 0); return localValue(d); }
  for (const [id, a, b] of [['eatB', 12, 21], ['eatL', 21, 29], ['eatD', 32, 42]]) {
    $(id).add(new Option('No stop', ''));
    for (let m = a; m <= b; m++) { const h = m >> 1, mm = m % 2 ? '30' : '00'; $(id).add(new Option(`Around ${h % 12 || 12}:${mm} ${h < 12 ? 'AM' : 'PM'}`, `${pad(h)}:${mm}`)); }
  }
  const NEEDS = ['gasIn', 'gasEvery', 'eatB', 'eatL', 'eatD'], FIELDS = ['breakMin', 'units', 'maxDrive', 'stopBy', 'resume', ...NEEDS]; // add new ones at the end

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify({ places, leave: $('leave').value, overnight: $('overnight').checked, nights, nightsFor, owns, stays, chosen, f: FIELDS.map(i => $(i).value) })); } catch {}
  }
  function load() {
    $('leave').value = nextHour();
    try {
      const s = JSON.parse(localStorage.getItem(KEY));
      if (!s) return;
      places = s.places; nights = s.nights || {}; nightsFor = s.nightsFor || ''; owns = s.owns || []; stays = s.stays || []; chosen = s.chosen || ''; $('overnight').checked = s.overnight;
      FIELDS.forEach((id, i) => { if (s.f[i] != null) $(id).value = s.f[i]; });
      $('needs').open = NEEDS.some(i => $(i).value);
      if ($('stopBy').selectedIndex < 0) $('stopBy').value = '20:00';
      if (s.leave > localValue(new Date())) $('leave').value = s.leave;
    } catch {}
  }
  const say = (t = '') => { $('msg').textContent = t; };

  function drawPlaces() {
    $('places').innerHTML = places.map((p, i) => {
      const last = i === places.length - 1, name = i === 0 ? 'From' : last ? 'To' : 'Stop ' + i;
      return `<div class="place"><label for="p${i}">${name}</label><input id="p${i}" data-i="${i}" placeholder="City or ZIP code" value="${esc(p ? p.name : '')}" role="combobox" aria-expanded="false" aria-controls="s${i}" autocomplete="off">
        ${i && !last ? `<button type="button" class="x" data-x="${i}" aria-label="Remove stop ${i}">✕</button>` : ''}<ul class="sug" id="s${i}" role="listbox" hidden></ul></div>`;
    }).join('');
  }
  // Phone connections drop, sometimes halfway through an answer, so one failure gets a second try.
  async function getJSON(url, what) {
    let r, j, lost;
    for (let go = 0; go < 2; go++) {
      if (go) await new Promise(ok => setTimeout(ok, 1200));
      lost = false; j = null;
      try { r = await fetch(url); } catch { lost = true; continue; }
      try { j = await r.json(); } catch { lost = r.ok; }
      if (r.ok && !j) lost = true;
      if (!lost && r.status < 500) break;
    }
    if (lost) throw new Error(`The connection to the ${what} service dropped. Check your signal and try again.`);
    const daily = r.status === 429 && /daily/i.test((j && j.reason) || '');
    if (!r.ok) throw Object.assign(new Error(daily ? `The free ${what} service has reached its daily limit for your internet connection. Try again tomorrow, or switch between Wi-Fi and cell data.` : r.status === 429 ? `The ${what} service is busy. Wait a minute and try again.` : `The ${what} service couldn’t answer (${(j && (j.reason || j.message)) || r.status}).`), { data: j, status: r.status, daily });
    return j;
  }
  // Bundled US towns first ("St. Louis, MO"), then the online search for ZIP codes, landmarks and other countries.
  async function search(q) {
    const local = P.findTowns(q, TOWNS), { city, region, cc, hint } = P.splitPlace(q), exact = region || cc || hint;
    const ask = async (name, land) => ((await getJSON(`${GEO}?count=${land || exact ? 100 : 30}&language=en&format=json&name=${encodeURIComponent(name)}${land ? '&countryCode=' + land : ''}`, 'place search')).results || [])
      .map(r => ({ base: r.name, a2: r.admin2, name: [r.name, r.admin1, r.country_code === 'US' ? '' : r.country].filter(Boolean).join(', '), lat: r.latitude, lon: r.longitude, us: r.country_code === 'US', pop: r.population || 0, town: /^PPL/.test(r.feature_code || ''), a1: P.plain(r.admin1 || ''), c: P.plain(r.country || ''), cc: (r.country_code || '').toLowerCase() }));
    // Never fall back to a place that contradicts the state, province or country typed.
    const fits = r => (!region || r.a1.startsWith(region)) && (!cc || r.cc === cc.toLowerCase()) && (region || !hint || r.a1.startsWith(hint) || r.c.startsWith(hint) || r.cc === hint);
    let list = [];
    if (!local.length || !exact) {
      try {
        list = (await ask(city, cc)).filter(fits);
        const other = /centre/i.test(city) ? city.replace(/centre/i, 'Center') : city.replace(/center/i, 'Centre');
        if (!list.length && other !== city) list = (await ask(other, cc)).filter(fits);
        if (!list.length && !local.length && city !== q.trim()) list = q.includes(',') ? [] : await ask(q.trim(), '');
        if (!list.length && !local.length && hint.length === 2) list = (await ask(city, hint.toUpperCase())).filter(fits);
      } catch (e) { if (!local.length) throw e; }
      list.sort((a, b) => b.us - a.us || b.town - a.town);
      // Plain "Toronto" means the Canadian city, not Toronto, Ohio.
      const big = !exact && list.filter(r => r.cc === 'ca' && r.town && r.pop > 100000 && P.plain(r.base) === P.plain(city)).sort((a, b) => b.pop - a.pop)[0];
      if (big && !(TOWNS.some(w => w.us && P.plain(w.name) === P.plain(city) && w.pop * 3 > big.pop))) local.unshift({ name: big.name, lat: big.lat, lon: big.lon });
      // Tell apart places that share a name within one state or province.
      const same = {}; for (const r of list) same[r.name] = (same[r.name] || 0) + 1;
      for (const r of list) if (same[r.name] > 1 && r.a2) r.name = r.name.replace(r.base, r.base + ' (' + r.a2 + ')');
    }
    const out = [...local];
    for (const r of list) if (!out.some(o => P.km(o.lat, o.lon, r.lat, r.lon) < 8)) out.push({ name: r.name, lat: r.lat, lon: r.lon });
    return out.slice(0, 7);
  }

  // Place suggestions for every .place field inside root. Used by the trip form and "your own route".
  function suggest(root, onEdit, onPick) {
    let timer, found = [], sel = -1;
    const listOf = f => f.closest('.place').querySelector('.sug');
    const close = () => { clearTimeout(timer); found = []; sel = -1; root.querySelectorAll('.sug').forEach(u => { u.hidden = true; }); root.querySelectorAll('[role=combobox]').forEach(x => x.setAttribute('aria-expanded', 'false')); };
    const pick = (f, p) => { f.value = p.name; onPick(+f.dataset.i, p); close(); };
    root.addEventListener('input', e => {
      const f = e.target, q = f.value.trim();
      if (f.dataset.i == null) return;
      onEdit(+f.dataset.i, f.value); close();
      if (q.length < 2) return;
      timer = setTimeout(async () => {
        const list = await search(q).catch(() => []);
        if (document.activeElement !== f || f.value.trim() !== q || !list.length) return;
        found = list; sel = -1;
        const u = listOf(f);
        u.innerHTML = list.map((p, k) => `<li role="option" id="${u.id}o${k}" data-k="${k}">${esc(p.name)}</li>`).join('');
        u.hidden = false; f.setAttribute('aria-expanded', 'true');
      }, 250);
    });
    root.addEventListener('keydown', e => {
      const f = e.target;
      if (!found.length || f.dataset.i == null) return;
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length;
        listOf(f).querySelectorAll('li').forEach((l, k) => l.setAttribute('aria-selected', k === sel));
        f.setAttribute('aria-activedescendant', listOf(f).id + 'o' + sel);
      } else if (e.key === 'Enter') { e.preventDefault(); pick(f, found[Math.max(0, sel)]); }
    });
    root.addEventListener('mousedown', e => {
      const li = e.target.closest('.sug li');
      if (li) { e.preventDefault(); pick(li.closest('.place').querySelector('input'), found[+li.dataset.k]); }
    });
    root.addEventListener('focusout', close);
  }
  function choose(i, p) { places[i] = p; $('p' + i).value = p.name; }
  suggest($('places'), i => { places[i] = null; }, (i, p) => { places[i] = p; });
  $('places').addEventListener('click', e => { if (e.target.dataset.x) { const v = typed(); v.splice(+e.target.dataset.x, 1); redraw(v); } });

  // Text typed but not picked from the list must survive a redraw.
  const typed = () => places.map((p, i) => p || $('p' + i).value);
  function redraw(vals) { places = vals.map(v => typeof v === 'string' ? null : v); drawPlaces(); vals.forEach((v, i) => { if (typeof v === 'string') $('p' + i).value = v; }); }
  $('addStop').onclick = () => { const v = typed(); if (v.length > 7) return say('You can add up to six stops.'); v.splice(-1, 0, ''); redraw(v); $('p' + (v.length - 2)).focus(); };
  $('swap').onclick = () => redraw(typed().reverse());
  $('here').onclick = () => {
    if (!navigator.geolocation) return say('This browser can’t share your location.');
    say('Finding you…');
    navigator.geolocation.getCurrentPosition(g => {
      const { latitude: lat, longitude: lon } = g.coords, n = P.nameAt(lat, lon, TOWNS), v = typed();
      v[0] = { name: n ? `Near ${n.name}, ${n.region}` : 'My location', lat, lon, tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
      redraw(v); $('leave').value = localValue(new Date()); say();
    }, () => say('Couldn’t get your location. Allow location access, or type a city.'), { timeout: 15000 });
  };

  async function forecast(route, max) {
    const pts = P.samples(route, max), vars = 'temperature_2m,apparent_temperature,precipitation_probability,precipitation,snowfall,weather_code,wind_speed_10m,wind_gusts_10m,visibility,is_day';
    let w = await getJSON(`${WX}?latitude=${pts.map(p => p.lat.toFixed(3))}&longitude=${pts.map(p => p.lon.toFixed(3))}&hourly=${vars}&timeformat=unixtime&timezone=auto&forecast_days=16&past_days=1`, 'weather');
    if (!Array.isArray(w)) w = [w];
    return w.map((x, i) => { const h = x.hourly; return { t: pts[i].t, tz: x.timezone, time: h.time, temp: h.temperature_2m, feels: h.apparent_temperature, pop: h.precipitation_probability, precip: h.precipitation, snow: h.snowfall, code: h.weather_code, wind: h.wind_speed_10m, gust: h.wind_gusts_10m, vis: h.visibility, day: h.is_day }; });
  }

  // ---------- load a trip ----------
  async function loadTrip() {
    const id = ++run, busy = on => { $('go').disabled = $('goDrive').disabled = on; };
    busy(true);
    try {
      for (let i = 0; i < places.length; i++) if (!places[i]) {
        const q = $('p' + i).value.trim();
        if (!q) throw new Error(i === 0 ? 'Enter where you’re starting from.' : i === places.length - 1 ? 'Enter where you’re going.' : `Enter a place for stop ${i}, or remove it.`);
        say('Looking up ' + q + '…');
        const r = await search(q);
        if (!r.length) throw new Error(`No place found for “${q}”. Check the spelling, or try a nearby city.`);
        choose(i, r[0]);
      }
      say('Finding the route…');
      let o;
      try {
        o = await getJSON(OSRM + places.map(p => p.lon.toFixed(5) + ',' + p.lat.toFixed(5)).join(';') + '?overview=full&geometries=geojson&annotations=duration,distance' + (places.length === 2 ? '&alternatives=3' : ''), 'route');
      } catch (e) { if (e.data && e.data.code === 'NoRoute') throw new Error('There’s no driving route between those places.'); throw e; }
      const route = P.buildRoute(o.routes[0]);
      if (route.total < 60) throw new Error('Those places are the same. Pick a different destination.');
      say('Getting the forecast along the way…');
      const series = await forecast(route);
      if (id !== run) return;
      trip = makeTrip(o.routes[0], places, series, route);
      trip.group = { list: [trip], state: 'loading' };
      const key = places.map(p => p.lat.toFixed(2) + ',' + p.lon.toFixed(2)).join(';');
      if (key !== nightsFor) { nights = {}; owns = []; chosen = ''; nightsFor = key; stays = stays.filter(w => P.match(route, w.lat, w.lon).off < NEAR); }
      picks = {}; save(); say();
      $('empty').hidden = true; $('main').hidden = false;
      render(true); loadAlerts(trip); findRoutes(trip, o.routes.slice(1), [...places]);
      plannedFor = placesKey();
      if (innerWidth < 960) $('main').scrollIntoView({ behavior: 'smooth' });
      return true;
    } catch (e) { if (id === run) say(e.message); }
    finally { if (id === run) busy(false); }
  }

  // pts: every point sent to the router; ones marked shape only steer the route.
  function makeTrip(r, pts, series, route = P.buildRoute(r)) {
    const stops = r.legs.slice(0, -1).map((l, i) => ({ ...pts[i + 1], t: route.ends[i] })).filter(p => !p.shape).map(({ t, name, lat, lon }) => ({ t, name, lat, lon }));
    return { route, series, along: P.townsAlong(route, TOWNS), stops, from: pts[0], to: pts[pts.length - 1] };
  }
  // Looks for up to three other sensible routes once the first plan is on screen.
  async function findRoutes(main, extra, pts) {
    const g = main.group, current = () => trip && trip.group === g, tries = extra.map(r => ({ r, pts }));
    let failed = 0;
    const ask = (list, opt) => getJSON(OSRM + list.map(p => p.lon.toFixed(5) + ',' + p.lat.toFixed(5)).join(';') + '?overview=full&geometries=geojson' + opt, 'route');
    // Vary the longest stretch between places, steering through a city off the main road.
    let k = 0;
    for (let i = 1; i < pts.length - 1; i++) if (P.km(pts[i].lat, pts[i].lon, pts[i + 1].lat, pts[i + 1].lon) > P.km(pts[k].lat, pts[k].lon, pts[k + 1].lat, pts[k + 1].lon)) k = i;
    for (const w of P.altCities(main.route, pts[k], pts[k + 1], TOWNS)) {
      try {
        // Steer by a point on the highway before the city, so the route can go around downtown.
        const lead = P.buildRoute((await ask([pts[k], w], '')).routes[0]), v = { ...P.at(lead, Math.max(lead.total * .5, lead.total - 1500)), shape: true };
        const via = [...pts.slice(0, k + 1), v, ...pts.slice(k + 1)];
        tries.push({ r: (await ask(via, '&annotations=duration,distance')).routes[0], pts: via });
      } catch { failed++; }
      if (!current()) return;
    }
    for (const c of tries) c.route = P.buildRoute(c.r);
    tries.sort((a, b) => a.route.total - b.route.total);
    for (const c of tries) {
      const route = c.route;
      if (g.list.length >= 4 || route.total > main.route.total * 1.35) continue;
      if (g.list.some(o => P.overlap(route, o.route) > .8)) continue;
      try {
        // The free weather service has a per-minute limit; wait it out once rather than give up.
        const series = await forecast(route, 18).catch(e => {
          if (e.status !== 429 || e.daily || g.waited) throw e;
          g.waited = true;
          return new Promise(ok => setTimeout(ok, 62000)).then(() => { if (!current()) throw e; return forecast(route, 18); });
        });
        if (!current()) return;
        g.list.push({ ...makeTrip(c.r, c.pts, series, route), group: g });
      } catch (e) { failed++; if (e.daily) g.why = e.message; }
    }
    if (!current()) return;
    for (const t of g.list) if (!t.own) t.name = P.routeName(t.along, g.list.filter(o => o !== t).map(o => o.along), t.route.total);
    g.state = failed && g.list.length === 1 ? 'failed' : 'done';
    render(g.list.length > 1);
    for (const towns of [...owns]) if (current()) {
      const t = await addOwn(towns, g, true).catch(() => null);
      if (t && chosen === JSON.stringify(towns) && trip === main) { trip = t; render(); }
    }
    for (const t of g.list) if (t !== main && current()) await loadAlerts(t, 15);
  }
  // A route through towns the person picked. Returns the new route, or throws a message to show.
  // Points that keep directions on route t: the highways the person tapped, plus a few where it leaves the fastest route.
  function holds(t, from, to, gap) {
    const main = t.group.list[0];
    if (t === main) return [];
    const taps = (t.own || []).filter(p => p.shape && p.road != null).map(p => ({ ...p, t: P.match(t.route, p.lat, p.lon).t, keep: true })).filter(p => p.t > from + 60 && p.t < to - 60);
    return [...taps, ...P.shapePoints(t.route, main.route, from, to, gap).filter(p => !taps.some(q => P.km(p.lat, p.lon, q.lat, q.lon) < 15))];
  }
  async function addOwn(towns, g, force, ready) {
    const main = g.list[0], pts = [main.from, ...towns, main.to];
    let j = ready;
    if (!j) try { j = await getJSON(OSRM + pts.map(p => p.lon.toFixed(5) + ',' + p.lat.toFixed(5)).join(';') + '?overview=full&geometries=geojson&annotations=duration,distance', 'route'); }
    catch (e) { if (e.data && e.data.code === 'NoRoute') throw new Error('There’s no driving route through those places.'); throw e; }
    const route = P.buildRoute(j.routes[0]), twin = g.list.find(o => Math.abs(o.route.total - route.total) < 300 && P.overlap(route, o.route) > .98);
    if (twin && !force) throw new Error(`That follows the same roads as the route ${twin.name ? 'via ' + twin.name : 'you have now'}. Pick a town on a different road.`);
    const series = await forecast(route, 24);
    if (!trip || trip.group !== g) throw new Error('The trip changed. Try again.');
    const names = [...new Set(towns.map(p => p.shape ? p.road : p.name.split(',')[0]).filter(Boolean))].slice(0, 4), t = { ...makeTrip(j.routes[0], pts, series, route), group: g, own: towns };
    t.name = !names.length ? 'roads you picked' : names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0];
    g.list.push(t); render(!document.body.classList.contains('driving')); loadAlerts(t, 15);
    return t;
  }
  function ownHtml() {
    return `<div class="talk"><button type="button" id="pickMap">Choose highways on the map</button><button type="button" id="addOwn">Go through a town</button>${trip.group.list.map((t, k) => t.own ? `<button type="button" class="plain" data-drop="${k}">Remove ${esc(t.name)}</button>` : '').join('')}</div>`;
  }
  let own = [''];
  function drawOwn() {
    $('ownTowns').innerHTML = own.map((p, i) => `<div class="place"><label for="w${i}">${i ? 'Then through' : 'Go through'}</label><input id="w${i}" data-i="${i}" placeholder="City or ZIP code" value="${esc(typeof p === 'string' ? p : p.name)}" role="combobox" aria-expanded="false" aria-controls="ws${i}" autocomplete="off">
      ${own.length > 1 ? `<button type="button" class="x" data-ox="${i}" aria-label="Remove town ${i + 1}">✕</button>` : ''}<ul class="sug" id="ws${i}" role="listbox" hidden></ul></div>`).join('');
    $('ownMore').hidden = own.length > 5;
  }
  suggest($('ownTowns'), (i, v) => { own[i] = v; }, (i, p) => { own[i] = p; });
  $('ownTowns').addEventListener('click', e => { if (e.target.dataset.ox) { own.splice(+e.target.dataset.ox, 1); drawOwn(); } });
  $('ownMore').onclick = () => { own.push(''); drawOwn(); $('w' + (own.length - 1)).focus(); };
  $('ownCancel').onclick = () => $('own').close();
  function openOwn() {
    own = trip.group.list[0].stops.map(({ name, lat, lon }) => ({ name, lat, lon })); // keep the trip's stops unless removed
    own.push(''); $('ownMsg').textContent = '';
    $('ownWhere').textContent = `From ${trip.from.name} to ${trip.to.name}. Name the towns in the order you’d reach them.`;
    drawOwn(); $('own').showModal(); $('w' + (own.length - 1)).focus();
  }
  $('ownForm').addEventListener('submit', async e => {
    e.preventDefault();
    const g = trip.group, msg = t => { $('ownMsg').textContent = t; };
    $('ownGo').disabled = true; msg('Checking the route and its weather…');
    try {
      const towns = [];
      for (const p of own) {
        if (typeof p !== 'string') { towns.push(p); continue; }
        if (!p.trim()) continue;
        const r = await search(p.trim());
        if (!r.length) throw new Error(`No place found for “${p.trim()}”. Check the spelling, or try a nearby city.`);
        towns.push(r[0]);
      }
      if (!towns.length) throw new Error('Enter at least one town to go through.');
      const t = await addOwn(towns, g);
      owns.push(towns); save(); versus = t; render(); $('own').close();
      document.querySelector('.routes').scrollIntoView();
    } catch (x) { msg(x.message); }
    finally { $('ownGo').disabled = false; }
  });

  function openPicker() {
    const old = trip, g = old.group, plain = ({ name, lat, lon, t }) => ({ name, lat, lon, t });
    const start = old.own ? old.own : [...old.stops, ...staysOn(old).map(q => ({ ...q, name: q.name }))].sort((a, b) => a.t - b.t).filter((p, i, a) => !i || P.km(p.lat, p.lon, a[i - 1].lat, a[i - 1].lon) >= NEAR).map(plain);
    Picker.open({ map, planLayers: layers, from: old.from, to: old.to, start, route: old.route, main: g.list[0].route, getJSON, OSRM, dur, dist, esc,
      async done(pts, raw) {
        const towns = pts.map(({ name, lat, lon, shape, road }) => shape ? { lat, lon, shape, road: road || '' } : { name, lat, lon });
        const t = await addOwn(towns, g, !!old.own, raw);
        // Changing one of your own routes replaces it.
        if (old.own) { g.list = g.list.filter(q => q !== old); owns = owns.filter(w => w !== old.own); }
        if (versus === old && old.own) versus = null;
        owns.push(towns); trip = t; picks = {}; chosen = JSON.stringify(towns); save();
        return () => { render(true); document.querySelector('.routes')?.scrollIntoView(); };
      } });
  }

  function routesHtml(o) {
    const g = trip.group;
    if (g.state === 'loading') return '<p class="soft">Looking for other routes to compare…</p>' + ownHtml();
    if (g.list.length < 2) return `<p class="soft">${g.state === 'failed' ? 'Other routes couldn’t be loaded. ' + (g.why || 'Plan the trip again to retry.') : 'No other sensible route found.'} Add your own to compare.</p>${ownHtml()}`;
    const rows = g.list.map((t, k) => {
      const p = planFor(t, o, t === trip ? picks : {}), r = P.rate(p, t.series);
      return { t, k, p, r, al: t.alerts ? alertsFor(p, t).filter(a => /Warning/.test(a.event)) : [] };
    });
    const cur = rows.find(r => r.t === trip), clear = rows.filter(r => !r.r.missing), 
      // A route has to spare you at least one rough hour before it's called better.
      best = clear.reduce((a, b) => b.r.cost <= a.r.cost - 4 ? b : a, clear.includes(cur) ? cur : clear[0]);
    const fast = Math.min(...rows.map(r => r.t.route.total)), hrs = n => n + (n === 1 ? ' rough hour' : ' rough hours'), endTz = tzAt(trip.route.total);
    const title = !best || clear.length < rows.length ? 'Compare routes' : best === cur ? (rows.some(r => r.r.cost >= cur.r.cost + 4) ? 'You’re on the route with the best weather' : 'The weather is about the same on every route') : `Better weather via ${esc(best.t.name || 'another route')}`;
    const less = best && best !== cur ? cur.r.rough - best.r.rough : 0, more = best ? best.t.route.total - trip.route.total : 0;
    const trade = best && best !== cur && clear.length === rows.length ? `<p>${less > 0 ? hrs(less).replace(' ', ' fewer ') : 'Milder weather'}, with ${Math.abs(more) < 60 ? 'the same' : dur(Math.abs(more)) + (more > 0 ? ' more' : ' less')} driving.</p>` : '';
    return `<section class="routes"><h3>${title}</h3>${trade}<div class="opts">${rows.map(({ t, k, p, r, al }) => {
      const extra = t.route.total - fast;
      return `<button type="button" data-route="${k}" aria-pressed="${t === trip}"><span>${t.name ? 'Via ' + esc(t.name) : 'Route ' + (k + 1)}${t.own ? ' <b>(yours)</b>' : ''}<small>${dur(t.route.total)}, ${dist(t.route.dist)}${extra < 60 ? ', fastest' : `, ${dur(extra)} longer`}</small><small>Arrive ${fmt(p.arrive, endTz, { weekday: 'short' })} ${clock(p.arrive, endTz)}</small></span>
        <span>${r.missing ? 'Forecast incomplete' : r.rough ? `${r.worst.label}<small>${hrs(r.rough)}</small>` : r.worst.label || 'Clear going'}${al.length ? `<small><b>${esc([...new Set(al.map(a => a.event))].join(', '))}</b></small>` : ''}</span></button>`;
    }).join('')}</div>${ownHtml()}${versusHtml(rows)}</section>`;
  }

  // ---------- weigh two routes ----------
  const hoursOf = n => { const h = Math.round(n); return h + (h === 1 ? ' hour' : ' hours'); };
  const viaName = t => t.name ? 'via ' + t.name : 'route ' + (trip.group.list.indexOf(t) + 1);
  function describe(row) {
    const { t, p, al } = row, f = P.facts(p, t.series), stamp = (u, x) => fmt(u, tzAt(x, t), { weekday: 'short' }) + ' ' + clock(u, tzAt(x, t));
    const place = x => { const q = P.at(t.route, x), n = P.nameAt(q.lat, q.lon, TOWNS); return n ? n.name + ', ' + n.region : 'open road'; };
    const runs = f.runs.map(r => r.n === 1 ? `${r.label} near ${place(r.t0)}, ${stamp(r.utc0, r.t0)}` : `${r.label} from ${place(r.t0)} to ${place(r.t1)}, ${stamp(r.utc0, r.t0)} to ${clock(r.utc1, tzAt(r.t1, t))}`);
    return { t, p, f, runs, place, stamp, warn: [...new Set(al.map(a => a.event))], nights: nightsOf(p), score: f.cost + 10 * new Set(al.map(a => a.event)).size };
  }
  // What a does better than b, most important first.
  function strengths(a, b) {
    const out = [], fewer = (x, y) => y - x;
    if (!a.f.missing && !b.f.missing) {
      if (!a.warn.length && b.warn.length) out.push('No official weather warnings');
      if (fewer(a.f.rough, b.f.rough) >= 1) out.push(a.f.rough ? `${hoursOf(b.f.rough - a.f.rough).replace(' ', ' fewer rough ')}` : 'No rough weather in the forecast');
      if (fewer(a.f.winter, b.f.winter) >= 1) out.push(a.f.winter ? `Less snow and ice: ${hoursOf(a.f.winter)} instead of ${b.f.winter}` : 'No snow or ice expected');
      if (b.f.gust.v - a.f.gust.v >= 12) out.push(`Calmer: top gusts ${speed(a.f.gust.v)} instead of ${speed(b.f.gust.v)}`);
      if (a.f.low.v - b.f.low.v >= 3) out.push(`Warmer: lowest ${deg(a.f.low.v)} instead of ${deg(b.f.low.v)}`);
      if (b.f.dark - a.f.dark >= 1) out.push(`${hoursOf(b.f.dark - a.f.dark)} less driving in the dark`);
    }
    if (b.t.route.total - a.t.route.total >= 600) out.push(dur(b.t.route.total - a.t.route.total) + ' less driving');
    if (b.t.route.dist - a.t.route.dist >= 25) out.push(dist(b.t.route.dist - a.t.route.dist) + ' shorter');
    if (b.nights > a.nights) out.push(b.nights - a.nights === 1 ? 'One less night away' : `${b.nights - a.nights} fewer nights away`);
    return out;
  }
  function verdict(a, b) {
    const cap = s => s[0].toUpperCase() + s.slice(1);
    if (a.f.missing || b.f.missing) return 'Part of the forecast isn’t available yet, so this compares driving only. Check again closer to the day.';
    const [mild, harsh] = a.score <= b.score ? [a, b] : [b, a], extra = mild.t.route.total - harsh.t.route.total, m = cap(viaName(mild.t));
    if (harsh.score - mild.score < 4) return Math.abs(extra) < 600 ? 'These two are close to even on both weather and time.' : `The weather is about even, so the shorter drive ${viaName(extra > 0 ? harsh.t : mild.t)} makes sense.`;
    if (extra < 600) return `${m} looks better: milder weather without a longer drive.`;
    if (harsh.warn.length && !mild.warn.length) return `${m} looks safer. It adds ${dur(extra)} of driving, but avoids the ${harsh.warn.join(' and ')}.`;
    return extra > 2.5 * H ? `${m} has milder weather, but adds ${dur(extra)} of driving. More hours at the wheel is a risk too, so waiting for better weather may beat both.` : `${m} has milder weather and adds ${dur(extra)} of driving.`;
  }
  function claudeText(a, b) {
    const one = (d, tag) => `${tag}: ${viaName(d.t)}\n- ${dist(d.t.route.dist)}, ${dur(d.t.route.total)} of driving, ${d.nights} overnight ${d.nights === 1 ? 'stop' : 'stops'}\n- Leave ${d.stamp(d.p.leave, 0)}, arrive ${d.stamp(d.p.arrive, d.t.route.total)}\n` +
      d.p.days.filter(x => x.night).map(x => `- Sleep near ${d.place(x.to)}, arrive ${d.stamp(x.arrive, x.to)}\n`).join('') +
      (d.f.low ? `- Coldest ${deg(d.f.low.v)} near ${d.place(d.f.low.t)}. Top gusts ${speed(d.f.gust.v)} near ${d.place(d.f.gust.t)}. About ${hoursOf(d.f.dark)} in the dark.\n` : '') +
      `- Warnings in effect as I pass: ${d.warn.join(', ') || 'none found'}\n- Rough stretches: ${d.runs.slice(0, 8).join('; ') || 'none in the forecast'}${d.f.missing ? '\n- Part of this trip is beyond the forecast' : ''}`;
    return `Help me choose between two driving routes from ${trip.from.name} to ${trip.to.name}, mostly by weather. Go through the pros and cons of each, say which you’d pick and why, then ask me anything that could change your answer (vehicle, tires, who’s driving, how flexible we are).\n\n${one(a, 'Route A')}\n\n${one(b, 'Route B')}\n\nForecast checked ${new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}. Drive times don’t include traffic or closures.`;
  }
  function versusHtml(rows) {
    const others = rows.filter(r => r.t !== trip), score = r => r.r.cost + 10 * r.al.length;
    const other = others.find(r => r.t === versus) || others.reduce((a, b) => score(b) < score(a) ? b : a);
    const a = describe(rows.find(r => r.t === trip)), b = describe(other), text = claudeText(a, b);
    const card = (d, e, title) => {
      const good = strengths(d, e), bad = [...d.warn.map(w => w + ' in effect as you pass'), ...d.runs.slice(0, 5)];
      if (d.runs.length > 5) bad.push(`${d.runs.length - 5} more rough stretches`);
      const list = x => `<ul>${x.map(s => `<li>${esc(s)}</li>`).join('')}</ul>`;
      return `<div><h4>${title}<br>${esc(viaName(d.t))}</h4><b>Pros</b>${good.length ? list(good) : '<p>No clear advantage</p>'}<b class="care">Watch for</b>${bad.length ? list(bad) : `<p>${d.f.missing ? 'Forecast incomplete' : 'Nothing rough in the forecast'}</p>`}</div>`;
    };
    return `<section class="versus"><h3>Pros and cons</h3><label>Compare your route with<select id="versus">${others.map(r => `<option value="${r.k}"${r === other ? ' selected' : ''}>${esc(viaName(r.t)[0].toUpperCase() + viaName(r.t).slice(1))}</option>`).join('')}</select></label>
      <p class="verdict">${esc(verdict(a, b))}</p><div class="two">${card(a, b, 'Your route')}${card(b, a, 'The other route')}</div>
      <div class="talk"><a class="btn" href="https://claude.ai/new?q=${esc(encodeURIComponent(text))}" target="_blank" rel="noopener">Talk it over with Claude</a><button type="button" id="copyTrip">Copy the comparison</button></div>
      <p class="soft">Opens a Claude chat with both routes filled in. Nothing is sent until you tap it.</p><textarea id="tripText" readonly hidden aria-label="Route comparison">${esc(text)}</textarea></section>`;
  }

  // Official US and Canadian alerts for points along the road. Loads after the plan is on screen.
  async function loadAlerts(mine, max = 30) {
    const step = Math.max(1, Math.ceil(mine.series.length / max)), pts = mine.series.filter((_, i) => i % step === 0 || i === mine.series.length - 1);
    let failed = 0, failedCa = 0;
    const got = await Promise.all(pts.map(async s => {
      const p = P.at(mine.route, s.t), n = P.nameAt(p.lat, p.lon, TOWNS), list = [];
      let canada = !!n && !!n.ca;
      try {
        const r = await fetch(`https://api.weather.gov/alerts/active?point=${+p.lat.toFixed(4)},${+p.lon.toFixed(4)}`);
        if (r.ok) list.push(...(await r.json()).features.map(f => f.properties));
        else if (r.status >= 500 || r.status === 429) failed += !canada;
        else canada = canada || p.lat > 41.6; // 4xx: outside the US
      } catch { failed += !canada; }
      if (canada) try {
        const d = .01, r = await fetch(`https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=100&bbox=${[p.lon - d, p.lat - d, p.lon + d, p.lat + d].map(v => v.toFixed(4))}`);
        if (!r.ok) throw 0;
        list.push(...P.canadaAlerts((await r.json()).features, p.lat, p.lon));
      } catch { failedCa++; }
      return { t: s.t, list };
    }));
    if (!trip || trip.group !== mine.group) return;
    mine.alerts = got; mine.alertsFailed = failed; mine.alertsFailedCa = failedCa; render();
  }
  function alertsFor(plan, tr = trip) {
    const out = new Map();
    for (const d of plan.days) for (const c of d.points) {
      let near = tr.alerts[0];
      for (const a of tr.alerts) if (Math.abs(a.t - c.t) < Math.abs(near.t - c.t)) near = a;
      for (const a of near.list) {
        const from = Date.parse(a.onset || a.effective) / 1000, to = Date.parse(a.ends || a.expires) / 1000;
        if (c.utc + H < from || c.utc > to || out.has(a.event + !!a.canada)) continue;
        out.set(a.event + !!a.canada, { ...a, c, to });
      }
    }
    return [...out.values()];
  }
  function alertHtml(plan) {
    if (!trip.alerts) return '';
    const list = alertsFor(plan), fail = (trip.alertsFailed ? '<p>Some National Weather Service alerts couldn’t be loaded. Check weather.gov before you leave.</p>' : '')
      + (trip.alertsFailedCa ? '<p>Some Environment Canada alerts couldn’t be loaded. Check weather.gc.ca before you leave.</p>' : '');
    if (!list.length) return fail;
    return `<div class="alerts"><h3>Weather alerts on your route</h3>${list.map(a => {
      const p = P.at(trip.route, a.c.t), n = P.nameAt(p.lat, p.lon, TOWNS), tz = tzAt(a.c.t);
      return `<details><summary><b>${esc(a.event)}</b> ${n ? 'near ' + esc(n.name + ', ' + n.region) : ''}, in effect when you pass ${fmt(a.c.utc, tz, { weekday: 'long' })} at ${clock(a.c.utc, tz)}</summary><p>${esc(a.description || a.headline || '')}</p>${a.instruction ? `<p>${esc(a.instruction)}</p>` : ''}${a.canada ? '<p>From Environment Canada.</p>' : ''}</details>`;
    }).join('')}</div>${fail}`;
  }

  // ---------- formatting ----------
  const us = () => $('units').value === 'us';
  const deg = c => Math.round(us() ? c * 1.8 + 32 : c) + '°';
  const dist = k => Math.round(us() ? k * .621371 : k).toLocaleString() + (us() ? ' mi' : ' km');
  const speed = k => Math.round(us() ? k * .621371 : k) + (us() ? ' mph' : ' km/h');
  const dur = s => { const m = Math.round(s / 60), h = Math.floor(m / 60); return (h ? h + ' h ' : '') + (m % 60 || !h ? m % 60 + ' min' : ''); };
  const fmt = (u, tz, o) => new Intl.DateTimeFormat('en-US', { timeZone: tz, ...o }).format(u * 1000);
  const clock = (u, tz) => fmt(u, tz, { hour: 'numeric', minute: '2-digit' });
  const dayName = (u, tz) => fmt(u, tz, { weekday: 'long', month: 'short', day: 'numeric' });
  const zone = (u, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(u * 1000).find(p => p.type === 'timeZoneName').value;
  const CODES = { 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Cloudy', 45: 'Fog', 48: 'Icy fog', 51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Light showers', 81: 'Showers', 82: 'Heavy showers', 85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorms', 96: 'Thunderstorms, hail', 99: 'Thunderstorms, hail' };
  function icon(w) {
    if (!w) return '<svg viewBox="0 0 40 40" aria-hidden="true"></svg>';
    const c = w.code, sun = w.day ? '<circle cx="CX" cy="CY" r="R" fill="#f5b301"/>' : '<path d="M22 6a13 13 0 1 0 12 19A11 11 0 0 1 22 6z" fill="#8fa9c4"/>';
    const orb = (x, y, r) => sun.replace('CX', x).replace('CY', y).replace('R', r);
    const cloud = '<path d="M11 28a7 7 0 0 1 .6-14A9.5 9.5 0 0 1 29.500 13 7.500 7.500 0 0 1 30 28z" fill="#9fb0bf"/>';
    const drops = (col, d) => `<path d="${d}" stroke="${col}" stroke-width="2.600" stroke-linecap="round" fill="none"/>`;
    let s;
    if (c <= 1) s = orb(20, 20, 11);
    else if (c === 2) s = orb(26, 13, 8) + cloud;
    else if (c === 3) s = cloud;
    else if (c <= 48) s = drops('#9fb0bf', 'M7 13h26M11 20h22M7 27h22');
    else if (c >= 95) s = cloud + '<path d="M21 22l-6 9h5l-2 7 8-10h-5l3-6z" fill="#f5b301"/>';
    else if ((c >= 71 && c <= 77) || c === 85 || c === 86) s = cloud + drops('#58b4e8', 'M12 33v.1M20 33v.1M28 33v.1M16 37v.1M24 37v.1');
    else s = cloud + drops([56, 57, 66, 67].includes(c) ? '#e0526a' : '#2f86d0', 'M13 32l-2 5M21 32l-2 5M29 32l-2 5');
    return `<svg viewBox="0 0 40 40" aria-hidden="true">${s}</svg>`;
  }
  const tzAt = (t, tr = trip) => { let s = tr.series[0]; for (const x of tr.series) if (Math.abs(x.t - t) < Math.abs(s.t - t)) s = x; return s.tz; };
  const col = l => `var(--l${l})`;

  // ---------- show the plan ----------
  function options() {
    const [d, t] = $('leave').value.split('T'), [y, mo, da] = d.split('-').map(Number), [h, mi] = t.split(':').map(Number);
    return { leave: P.localToUtc(y, mo, da, h, mi, tzAt(0)), overnight: $('overnight').checked, maxDrive: +$('maxDrive').value, stopBy: $('stopBy').value, resume: $('resume').value, breakMin: +$('breakMin').value, nights };
  }
  function leaveChoices(o) {
    const now = Date.now() / 1000, rows = [];
    for (const h of [-6, -3, 0, 3, 6, 12, 24]) {
      const leave = o.leave + h * H;
      if (h && leave < now - 600) continue;
      const p = planFor(trip, { ...o, leave }, h ? {} : picks), r = P.rate(p, trip.series);
      if (h && r.missing) continue;
      rows.push({ h, leave, p, r });
    }
    return rows;
  }
  const NEAR = 8; // km: closer than this counts as on the route
  const nightsOf = p => p.days.reduce((n, d) => n + (d.night ? d.night.nights || 1 : 0), 0);
  // The person's nights that this route passes, placed along it.
  function staysOn(t) {
    if (t.staysRev !== staysRev) {
      t.stays = stays.map(w => { const m = P.match(t.route, w.lat, w.lon); return { ...w, src: w, t: m.t, off: m.off, id: 'stay' }; }).filter(w => w.off < NEAR);
      t.staysRev = staysRev;
    }
    return t.stays;
  }
  const planFor = (t, o, pk = {}) => P.plan(t.route, { ...o, stays: staysOn(t) }, x => tzAt(x, t), t.along, pk);
  // Change the added nights, keeping each night's own times with the place they were set for.
  function changeStays(fn) {
    const before = planFor(trip, options(), picks).days, old = nights;
    fn(); staysRev++; picks = {}; nights = {};
    const after = planFor(trip, options()).days.filter(d => d.night);
    for (const k in old) {
      const at = before[k] && before[k].to, d = after.reduce((a, b) => !a || Math.abs(b.to - at) < Math.abs(a.to - at) ? b : a, null);
      if (d && Math.abs(d.to - at) < H) nights[d.night.index] = old[k];
    }
    save(); render();
  }
  async function addStay(place, count) {
    const mine = trip, m = P.match(mine.route, place.lat, place.lon);
    if ([mine.from, mine.to].some(p => P.km(p.lat, p.lon, place.lat, place.lon) < NEAR)) throw new Error('That’s where your trip starts or ends. Pick a place in between.');
    if (stays.some(w => P.km(w.lat, w.lon, place.lat, place.lon) < NEAR)) throw new Error('You already have a night there. Change how many nights in its blue box.');
    const w = { name: place.name.split(',')[0], region: place.region || place.name.split(',').slice(1).join(',').trim(), lat: place.lat, lon: place.lon, nights: count, spot: !!place.spot };
    let made = null, towns;
    if (m.off >= NEAR) { // off the route: go through it, keeping the rest of the way as it is
      const main = mine.group.list[0], hold = holds(mine, 0, mine.route.total);
      const low = x => x.spot ? x.name[0].toLowerCase() + x.name.slice(1) : x.name;
      const kept = staysOn(mine).filter(q => !mine.stops.some(z => P.km(z.lat, z.lon, q.lat, q.lon) < NEAR)).map(q => ({ name: low(q), lat: q.lat, lon: q.lon, t: q.t }));
      const seq = P.slotIn([...mine.stops, ...kept, ...hold].sort((a, b) => a.t - b.t), { name: low(w), lat: w.lat, lon: w.lon }, mine.from, mine.to);
      towns = seq.map(({ name, lat, lon, shape, road }) => shape ? { lat, lon, shape, road } : { name, lat, lon });
      made = await addOwn(towns, mine.group, true);
      if (P.match(made.route, w.lat, w.lon).off >= NEAR) { mine.group.list = mine.group.list.filter(t => t !== made); render(); throw new Error('There’s no road close to that spot. Pick somewhere nearer a road.'); }
      if (trip !== mine) throw new Error('The route changed. Try again.');
    }
    changeStays(() => { stays.push(w); if (made) { trip = made; owns.push(towns); chosen = JSON.stringify(towns); } });
    const n = document.querySelector(`[data-stay="${stays.indexOf(w)}"]`); if (n) n.scrollIntoView({ block: 'center' });
  }
  function staysHtml(o) {
    const off = stays.filter(w => !staysOn(trip).some(q => q.src === w));
    return `<section class="add"><button type="button" id="addStay">Add a night anywhere</button><p class="soft">Or tap any spot on the map.</p>${off.map(w => `<p>Your night in ${esc(w.name)} isn’t on this route. <button type="button" class="plain" data-unstay="${stays.indexOf(w)}">Remove it</button></p>`).join('')}</section>`;
  }
  let stayAt = '';
  suggest($('stayPlace'), (i, v) => { stayAt = v; }, (i, p) => { stayAt = p; });
  $('stayCancel').onclick = () => $('stay').close();
  function openStay() { stayAt = ''; $('st0').value = ''; $('stayNights').value = '1'; $('stayMsg').textContent = ''; $('stay').showModal(); $('st0').focus(); }
  $('stayForm').addEventListener('submit', async e => {
    e.preventDefault();
    const msg = t => { $('stayMsg').textContent = t; };
    $('stayGo').disabled = true; msg('Working it into your trip…');
    try {
      let p = stayAt;
      if (typeof p === 'string') {
        if (!p.trim()) throw new Error('Enter where you want to sleep.');
        const r = await search(p.trim());
        if (!r.length) throw new Error(`No place found for “${p.trim()}”. Check the spelling, or try a nearby city.`);
        p = r[0];
      }
      await addStay(p, +$('stayNights').value); $('stay').close();
      document.querySelector(`[data-stay="${stays.length - 1}"]`)?.scrollIntoView({ block: 'center' });
    } catch (x) { msg(x.message); }
    finally { $('stayGo').disabled = false; }
  });
  // Map popups offer the town if there is one, or else the exact spot.
  function spotHtml(lat, lon) {
    const n = P.nameAt(lat, lon, TOWNS), town = n && n.d < NEAR;
    const p = town ? { name: n.name, region: n.region, lat: n.lat, lon: n.lon } : { name: n ? 'Your spot near ' + n.name : 'Your spot', region: n ? n.region : '', lat, lon, spot: true };
    return `<button type="button" class="here" data-spot="${esc(JSON.stringify(p))}">Spend a night ${town ? 'in ' + esc(n.name) : 'here'}</button>`;
  }
  async function onSpot(e) {
    const b = e.target.closest('[data-spot]'); if (!b) return;
    b.disabled = true; b.textContent = 'Working it in…';
    try { await addStay(JSON.parse(b.dataset.spot), 1); map.closePopup(); } catch (x) { b.textContent = x.message; }
  }

  // Would a slightly longer day (up to 3 h more, 12 h at most) save a night?
  function saveNight(o, plan) {
    if (!o.overnight || plan.days.length < 2) return null;
    for (let h = o.maxDrive + 1; h <= Math.min(12, o.maxDrive + 3); h++) {
      const p = planFor(trip, { ...o, maxDrive: h });
      if (p.days.length < plan.days.length) return { h, p };
    }
    return null;
  }
  function nightWeather(n) {
    let low = Infinity, wet = 0, worst = { level: 0, label: '' }, any = false;
    for (let u = n.arrive; u <= n.resume; u += H) {
      const w = P.weatherAt(trip.series, n.t, u); if (!w) continue;
      any = true; low = Math.min(low, w.temp); wet = Math.max(wet, w.pop || 0);
      const h = P.hazard(w); if (h.level > worst.level) worst = h;
    }
    return any ? { low, wet, worst } : null;
  }

  // Where a day's drive goes: the stops passed that day, then the overnight town or destination.
  function dayTargets(d) {
    const end = d.night ? { ...P.at(trip.route, d.to), ...(d.night.town || {}), name: d.night.town ? d.night.town.name + ', ' + d.night.town.region : 'Tonight’s stop' } : trip.to;
    return [...trip.stops.filter(s => s.t > d.from + 120 && s.t < d.to - 120), end];
  }
  // On a route that isn't the fastest, add points that keep directions on it.
  function shaped(d, gap) {
    const list = dayTargets(d);
    if (trip === trip.group.list[0]) return list;
    const end = list.pop();
    return [...list, ...holds(trip, d.from, d.to, gap)].sort((a, b) => a.t - b.t).concat(end);
  }
  // Returns {url, left}: left holds gas and meal stops that didn't fit.
  function gmaps(d, halts = []) { // no origin: Google Maps starts from the phone's location; phones allow only three stops
    const list = shaped(d, Math.max(3600, (d.to - d.from) / 2)), end = list.pop();
    for (const h of halts) if (!h.end && h.town && !list.some(p => !p.shape && P.km(p.lat, p.lon, h.town.lat, h.town.lon) < 8)) list.push({ lat: h.town.lat, lon: h.town.lon, t: h.t, halt: h, q: /^[A-Z]{2}$/.test(h.town.region) ? h.town.name + ', ' + h.town.region : '' });
    list.sort((p, q) => p.t - q.t);
    // Too many: drop steering points first, then meals, then the last fill-ups, then highways the person tapped.
    const left = [], drop = [p => p.shape && !p.keep, p => p.halt && !p.halt.gas, p => p.halt, p => p.shape];
    for (const f of drop) while (list.length > 3 && list.some(f)) { const [p] = list.splice(list.findLastIndex ? list.findLastIndex(f) : list.findIndex(f), 1); if (p.halt) left.unshift(p.halt); }
    const at = p => p.q || p.lat.toFixed(5) + ',' + p.lon.toFixed(5);
    return { left, url: 'https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=' + at(end) + (list.length ? '&waypoints=' + encodeURIComponent(list.map(at).join('|')) : '') };
  }

  const time12 = v => { const [h, m] = v.split(':').map(Number); return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`; };
  // The three settings for one night. Ids are stable so focus survives a redraw.
  function nightControls(n, limits) {
    const i = n.index, s = n.set, opt = (v, label, cur) => `<option value="${v}"${String(v) === String(cur) ? ' selected' : ''}>${label}</option>`;
    const times = Array.from({ length: 48 }, (_, k) => pad(k >> 1) + (k % 2 ? ':30' : ':00'));
    // Show the time you'd really leave, so any other time, the usual one included, can be picked.
    const at = P.parts(n.resume, n.tz), leaves = pad(at.hour) + ':' + pad(at.minute);
    if (!times.includes(leaves)) { times.push(leaves); times.sort(); }
    const sel = (key, label, body) => `<label>${label}<select id="${key}${i}" data-own="${key}" data-n="${i}">${body}</select></label>`;
    const count = n.stay ? `<label>How many nights<select data-count="${stays.indexOf(n.stay.src)}" id="count${i}">${[1, 2, 3, 4, 5, 6, 7].map(k => opt(k, k, n.nights)).join('')}</select></label>` : '';
    return `<div class="own">${count}${!limits ? '' : sel('maxDrive', 'Most driving this day', Array.from({ length: 22 }, (_, k) => opt(k + 3, k + 3 + ' hours', s.maxDrive)).join(''))}
      ${!limits ? '' : sel('stopBy', 'Off the road by', opt('', 'Any time', s.stopBy) + times.map(t => opt(t, time12(t), s.stopBy)).join(''))}
      ${sel('resume', 'Back on the road at', times.map(t => opt(t, time12(t), leaves)).join(''))}</div>`;
  }
  function setNight(n, key, value) {
    const base = { maxDrive: +$('maxDrive').value, stopBy: $('stopBy').value, resume: $('resume').value }, own = nights[n] = nights[n] || {};
    own[key] = key === 'maxDrive' ? +value : value;
    if (key === 'maxDrive' && own.maxDrive > 14) own.stopBy = '';
    for (const k in own) if (k !== 'resume' && own[k] === base[k]) delete own[k]; // a picked start time always counts
    if (!Object.keys(own).length) delete nights[n];
    // Later stops move, and so does this one unless only the morning changed.
    for (const k in picks) if (+k > n || (+k === n && key !== 'resume')) delete picks[k];
    save(); render(); $(key + n)?.focus({ preventScroll: true });
  }

  function render(fit) {
    if (!trip || !$('leave').value || !$('resume').value) return;
    const o = options(), plan = planFor(trip, o, picks), r = P.rate(plan, trip.series);
    const endTz = tzAt(trip.route.total), startTz = tzAt(0), nights = nightsOf(plan), rests = plan.days.reduce((s, d) => s + d.arrive - d.leave - (d.to - d.from), 0);
    const pts = [];
    const near = p => { const n = P.nameAt(p.lat, p.lon, TOWNS); return n ? (n.d < 8 ? '' : 'Near ') + n.name + ', ' + n.region : 'Open road'; };

    const want = needs(), halts = P.roadStops(trip.route, plan, trip.along, want, tzAt), g1 = halts.find(s => s.gas), end = P.at(trip.route, trip.route.total).km;
    if (g1) g1.first = true;
    const enough = !g1 && (want.gasIn || want.gasEvery) >= end ? '<p>You should make it all the way without stopping for gas.</p>' : '';
    let worstPt = null;
    const days = plan.days.map((d, di) => {
      const passed = new Set();
      const rows = d.points.map((c, i) => {
        const sf = P.surface(trip.series, c.t, c.utc), pos = P.at(trip.route, c.t), w = P.weatherAt(trip.series, c.t, c.utc), hz = P.hazard(w), tz = tzAt(c.t);
        const prevTz = i ? tzAt(d.points[i - 1].t) : (di ? tz : null);
        let name = c.t === 0 ? trip.from.name : c.t >= trip.route.total ? trip.to.name : c.end && d.night && d.night.town ? d.night.town.name + ', ' + d.night.town.region : di && c.start && plan.days[di - 1].night.town ? plan.days[di - 1].night.town.name + ', ' + plan.days[di - 1].night.town.region : near(pos);
        const via = trip.stops.filter(s => !passed.has(s) && s.t > (i ? d.points[i - 1].t : d.from - 1) && s.t <= c.t && !(d.night && s.t > d.to - 120));
        via.forEach(s => passed.add(s));
        const k = pts.push({ ...pos, w, hz, name, utc: c.utc, tz }) - 1;
        if (hz.level > 1 && (!worstPt || P.rank(hz) > P.rank(worstPt.hz))) worstPt = pts[k];
        const bits = !w ? ['No forecast this far ahead yet'] : [
          CODES[w.code] || 'Mixed', w.pop >= 10 ? w.pop + '% chance of precipitation' : '', 'wind ' + speed(w.wind) + (w.gust > w.wind * 1.4 && w.gust > 30 ? ', gusts ' + speed(w.gust) : ''),
          Math.abs(w.feels - w.temp) >= 4 ? 'feels like ' + deg(w.feels) : ''].filter(Boolean);
        return `<li data-k="${k}" style="--c:${col(hz.level)}"><time>${clock(c.utc, tz)}${tz !== prevTz && (prevTz === null || zone(c.utc, tz) !== zone(c.utc, prevTz)) ? `<small>${esc(zone(c.utc, tz))}</small>` : ''}</time><i class="lane"></i>${icon(w)}
          <div class="where"><b>${esc(name)}</b><span>${hz.level ? `<em>${hz.label}.</em> ` : ''}${esc(bits.join(', '))}</span>${sf && sf.level > 1 ? `<span class="sf">${sf.label === 'Icy' ? 'Road likely icy' : /covered/.test(sf.label) ? 'Road likely snow-covered' : 'Some snow or slush likely on the road'}</span>` : ''}${via.length ? `<span>Passed ${esc(via.map(s => s.name).join(', '))}</span>` : ''}</div><span class="deg">${w ? deg(w.temp) : '–'}</span></li>`;
      }).join('');
      const a = P.at(trip.route, d.from), b = P.at(trip.route, d.to);
      let night = '';
      if (d.night) {
        const n = d.night, pos = P.at(trip.route, d.to), nw = nightWeather({ t: d.to, arrive: d.arrive, resume: n.resume });
        const label = n.town ? [n.town.name, n.town.region].filter(Boolean).join(', ') : near(pos), q = n.town && !n.town.spot ? 'hotels near ' + label : `hotels near ${pos.lat.toFixed(4)},${pos.lon.toFixed(4)}`;
        const morning = P.weatherAt(trip.series, d.to, n.resume);
        night = `<section class="night"${n.stay ? ` data-stay="${stays.indexOf(n.stay.src)}"` : ''}><h3>${n.town && n.town.spot ? 'Sleep at ' + esc(label[0].toLowerCase() + label.slice(1)) : 'Sleep in ' + esc(label)}</h3><dl><div><dt>Arrive</dt><dd>${clock(d.arrive, n.tz)}</dd></div><div><dt>Leave ${fmt(n.resume, n.tz, { weekday: 'long' })}</dt><dd>${clock(n.resume, n.tz)}</dd></div><div><dt>Time off the road</dt><dd>${dur(Math.round((n.resume - d.arrive) / 900) * 900)}</dd></div>
          ${nw ? `<div><dt>Overnight low</dt><dd>${deg(nw.low)}</dd></div><div><dt>Overnight weather</dt><dd>${nw.worst.level ? nw.worst.label : nw.wet >= 30 ? nw.wet + '% chance of precipitation' : 'Quiet'}</dd></div>` : ''}${morning ? `<div><dt>When you leave</dt><dd>${deg(morning.temp)}, ${(CODES[morning.code] || 'mixed').toLowerCase()}</dd></div>` : ''}</dl>
          ${n.options.length > 1 ? `<label>Stop somewhere else<select id="n${n.index}" data-night="${n.index}">${n.options.map(w => `<option value="${esc(w.id)}"${n.town && w.id === n.town.id ? ' selected' : ''}>${esc(w.name + ', ' + w.region)}: arrive ${clock(d.leave + P.wall(w.t - d.from, o.breakMin * 60), tzAt(w.t))}</option>`).join('')}</select></label>` : ''}
          ${n.town ? '' : '<p>No town sits close to the road here. Check for lodging before you rely on this stop.</p>'}
          ${n.auto ? `<p>${n.byHours ? `Chosen to keep this day within ${n.set.maxDrive} hours of driving.` : `Chosen to get you off the road by ${time12(n.set.stopBy)}.`}</p>` : ''}
          ${nightControls(n, o.overnight)}
          ${n.late ? `<p>You’d get in too late to leave at ${time12(n.set.resume)}, so this gives you 8 hours of rest first. To leave sooner, change “Back on the road at”.</p>` : n.resume - d.arrive < 6 * H ? `<p>Short night: only ${dur(n.resume - d.arrive)} off the road.</p>` : ''}
          ${n.over > 300 ? `<p>This is ${dur(n.over)} past your limit for the day, because you chose it.</p>` : ''}
          ${n.stay ? `<button type="button" data-unstay="${stays.indexOf(n.stay.src)}">Remove this night</button>` : ''}
          <a href="https://www.google.com/maps/search/${encodeURIComponent(q)}" target="_blank" rel="noopener">Find hotels here</a></section>`;
      }
      const today = halts.filter(s => s.day === di), gm = gmaps(d, today);
      return `<section class="day"><h3>${nights ? `Day ${di + 1}: ` : ''}${dayName(d.leave, tzAt(d.from))}</h3><p>${dist(b.km - a.km)}, ${dur(d.to - d.from)} of driving</p>${o.nights[di] && (o.overnight || d.night) ? `<p class="mine">This day has its own times. <button type="button" data-reset="${di}">Use the usual times</button></p>` : ''}<div class="drive"><button type="button" data-drive="${di}">Start driving</button><a href="${esc(gm.url)}" target="_blank" rel="noopener">Open in Google Maps</a></div>${gm.left.length ? `<p class="soft fit">Google Maps only takes three stops on a phone, so its link leaves out ${esc(gm.left.map(s => stopTitle(s).toLowerCase() + ' in ' + s.town.name).join(', '))}.</p>` : ''}${stopsHtml(today)}<ol class="hours">${rows}</ol>${night}</section>`;
    }).join('');

    const ch = leaveChoices(o), cur = ch.find(c => !c.h), less = saveNight(o, plan), wasOpen = $('cmp')?.open;
    // Only recommend setting off between 5 AM and 8 PM.
    const best = ch.reduce((a, b) => { const h = P.parts(b.leave, startTz).hour; return h >= 5 && h < 20 && b.r.cost < a.r.cost ? b : a; }, cur);
    const past = o.leave < Date.now() / 1000 - H;
    const sameDay = dayName(plan.arrive, endTz) === dayName(plan.leave, startTz);
    drawMap.road = pavement(plan);
    $('out').innerHTML = `${tintHtml()}<section class="sum"><h2>Arrive ${sameDay ? 'at' : fmt(plan.arrive, endTz, { weekday: 'long' }) + ' at'} ${clock(plan.arrive, endTz)}</h2>
      <p>${esc(trip.from.name)} to ${esc(trip.to.name)}: ${dist(trip.route.dist)}, ${dur(plan.drive)} of driving${nights ? `, ${nights} ${nights > 1 ? 'nights' : 'night'} on the way` : ''}.${rests > 60 ? ` The arrival time also includes ${dur(rests)} of rest breaks.` : ''}</p>
      ${past ? '<p class="warn care">That departure time has already passed.</p>' : ''}
      ${worstPt ? `<p class="warn ${worstPt.hz.level < 3 ? 'care' : ''}">Watch for ${worstPt.hz.label.toLowerCase()} around ${esc(worstPt.name.replace(/^Near /, ''))}, ${fmt(worstPt.utc, worstPt.tz, { weekday: 'long' })} at ${clock(worstPt.utc, worstPt.tz)}.</p>` : r.missing < r.n ? '<p>No rough weather in the forecast for the hours you’re driving.</p>' : ''}
      ${r.missing ? `<p>${r.missing === r.n ? 'This trip is' : 'Part of this trip is'} outside the 16-day forecast. Check again closer to the day.</p>` : ''}${enough}${less ? `<p class="less"><button type="button" data-max="${less.h}">Drive up to ${less.h} hours a day</button> to save a night and arrive ${fmt(less.p.arrive, endTz, { weekday: 'long' })} at ${clock(less.p.arrive, endTz)}.</p>` : ''}${alertHtml(plan)}</section>${roadsHtml(drawMap.road)}${routesHtml(o)}
      ${ch.length > 1 ? `<details class="leave" id="cmp"${wasOpen ? ' open' : ''}><summary>${best !== cur && !cur.r.missing && best.r.cost < cur.r.cost ? `Leaving ${fmt(best.leave, startTz, { weekday: 'long' })} at ${clock(best.leave, startTz)} looks better` : 'Compare departure times'}</summary><div class="opts">${ch.map(c => `<button type="button" data-leave="${c.leave}" aria-pressed="${!c.h}"><span>${fmt(c.leave, startTz, { weekday: 'short' })} ${clock(c.leave, startTz)}<small>Arrive ${fmt(c.p.arrive, endTz, { weekday: 'short' })} ${clock(c.p.arrive, endTz)}</small></span><span>${c.r.missing ? 'Forecast incomplete' : c.r.rough ? `${c.r.worst.label}<small>${c.r.rough} rough ${c.r.rough > 1 ? 'hours' : 'hour'}</small>` : c.r.worst.label || 'Clear going'}</span></button>`).join('')}</div></details>` : ''}
      ${staysHtml(o)}
      ${days}`;
    drawMap(plan, pts, fit); drawMap.halts = halts;
    halts.forEach(s => { const p = P.at(trip.route, s.t); if (!s.end) L.marker([p.lat, p.lon], { title: stopTitle(s), icon: L.divIcon({ className: 'pin halt', html: s.gas ? 'Gas' : 'Eat', iconSize: [38, 24] }) }).addTo(layers).bindPopup(`<b>${stopTitle(s)}</b><br>${esc(stopTown(s) || 'Open road')}, ${clock(s.utc, s.tz)}`); });
  }

  const needs = () => { const f = us() ? 1.609344 : 1, g = id => Math.max(0, +$(id).value || 0) * f; return { gasIn: g('gasIn'), gasEvery: g('gasEvery'), meals: { breakfast: $('eatB').value, lunch: $('eatL').value, dinner: $('eatD').value }, brk: +$('breakMin').value * 60 }; };
  const stopTitle = s => { const m = s.meals.join(' and '), t = s.gas ? 'Gas' + (m ? ' and ' + m : '') : m; return t[0].toUpperCase() + t.slice(1); };
  const stopTown = s => s.town && s.town.name ? [s.town.name, s.town.region].filter(Boolean).join(', ') : s.end && s.t >= trip.route.total - 1 ? trip.to.name : '';
  const lateStop = s => { const h = P.parts(s.utc, s.tz).hour; return h >= 22 || h < 6; };
  function stopLinks(s, gasText, eatText) {
    const p = P.at(trip.route, s.t), town = stopTown(s), late = lateStop(s), where = town && !(s.town && s.town.spot) ? town : `${p.lat.toFixed(4)},${p.lon.toFixed(4)}`;
    const link = (what, text) => `<a href="https://www.google.com/maps/search/${encodeURIComponent(what + ' near ' + where)}" target="_blank" rel="noopener">${text}</a>`;
    return (s.gas ? link(late ? '24 hour gas stations' : 'gas stations', gasText) : '') + (s.meals.length ? link(late ? 'restaurants open 24 hours' : 'restaurants', eatText) : '');
  }
  function stopsHtml(list) {
    if (!list.length) return '';
    return `<div class="stops"><h4>Gas and meals</h4><ul>${list.map(s => {
      const town = stopTown(s), w = P.weatherAt(trip.series, s.t, s.utc), late = lateStop(s);
      return `<li><b>${stopTitle(s)} ${town ? 'in ' + esc(town) : 'around here'}, ${clock(s.utc, s.tz)}</b><span>${[s.gas ? `${dist(s.since)} since ${s.first ? 'you set off' : 'the last fill-up'}` : '', s.end ? 'when you arrive' : '', w ? `${deg(w.temp)}, ${(CODES[w.code] || 'mixed').toLowerCase()}` : ''].filter(Boolean).join('. ')}</span>
        ${s.gas && !town ? '<span class="warn care">No town sits close to the road here. Fill up earlier to be safe.</span>' : ''}${late ? '<span>Many places are closed at this hour, so check for one that’s open 24 hours.</span>' : ''}
        <div>${stopLinks(s, 'Gas prices and hours', 'Places to eat')}</div></li>`;
    }).join('')}</ul></div>`;
  }
  // ---------- road conditions ----------
  let tint = 'weather'; try { tint = localStorage.getItem('road-weather-tint') || tint; } catch {}
  // Likely pavement every 15 minutes of driving: {t, utc, tz, s}.
  function pavement(plan) {
    const out = [], brk = +$('breakMin').value * 60;
    for (const d of plan.days) for (let t = d.from; ; t = Math.min(d.to, t + 900)) { const utc = d.leave + P.wall(t - d.from, brk); out.push({ t, utc, tz: tzAt(t), s: P.surface(trip.series, t, utc) }); if (t >= d.to) break; }
    return out;
  }
  // States and provinces the route passes through, in order.
  function regionsOn(route) {
    const seen = [], n = Math.max(20, Math.ceil(route.total / 300)); let last = '';
    for (let i = 0; i <= n; i++) {
      const p = P.at(route, route.total * i / n), w = P.nameAt(p.lat, p.lon, TOWNS), r = w && (w.us || w.ca) ? w.region : '';
      if (r && (r === last || i === 0 || i === n) && !seen.includes(r)) seen.push(r); // two samples running, so a town across a border river doesn't count
      last = r;
    }
    return seen;
  }
  function roadsHtml(road) {
    const runs = []; let miss = 0;
    road.forEach((c, i) => { if (!c.s) { miss++; return; } const l = runs[runs.length - 1], p = road[i - 1]; if (l && p && p.s && p.s.label === c.s.label && c.utc - p.utc < 2 * H) l.b = c; else runs.push({ s: c.s, a: c, b: c }); });
    const spot = c => { const p = P.at(trip.route, c.t), n = P.nameAt(p.lat, p.lon, TOWNS); return n ? n.name + ', ' + n.region : 'open road'; }, when = c => `${fmt(c.utc, c.tz, { weekday: 'short' })} ${clock(c.utc, c.tz)}`;
    const bad = runs.filter(r => r.s.level > 1).sort((x, y) => y.s.level - x.s.level || (y.b.t - y.a.t) - (x.b.t - x.a.t)), show = bad.slice(0, 5).sort((x, y) => x.a.utc - y.a.utc), wet = runs.some(r => r.s.level === 1);
    trip.regions = trip.regions || regionsOn(trip.route);
    const links = trip.regions.filter(r => ROADS511[r]).map(r => `<a class="btn" href="${ROADS511[r][1]}" target="_blank" rel="noopener">${esc(ROADS511[r][0])}</a>`).join('');
    return `<section class="roads"><h3>Road conditions</h3>
      ${show.length ? `<ul>${show.map(r => { const a = spot(r.a), b = spot(r.b); return `<li><i style="background:var(--r${r.s.level})"></i><span><b>${r.s.label}</b> ${a === b ? 'near ' + esc(a) : 'from ' + esc(a) + ' to ' + esc(b)}, ${when(r.a)}${r.b.utc - r.a.utc > 900 ? ' to ' + when(r.b) : ''}</span></li>`; }).join('')}</ul>${bad.length > show.length ? `<p>And ${bad.length - show.length} shorter ${bad.length - show.length > 1 ? 'stretches' : 'stretch'}. Choose “Road conditions” at the top of the plan to see them all.</p>` : ''}` : miss === road.length ? '' : `<p>No snow or ice likely on the road${miss ? ' for the part we have a forecast for' : ''}.${wet ? ' Some of it may be wet.' : ''}</p>`}
      ${miss ? '<p>Part of this trip is too far ahead to estimate.</p>' : ''}
      <p class="soft">This is an estimate from the forecast, not a report. It can’t tell whether a road has been plowed, salted or closed, and bridges freeze first. ${links ? 'Check the official maps before you leave:' : 'Check the official road reports before you leave.'}</p>
      ${links ? `<div class="talk">${links}</div>` : ''}</section>`;
  }
  const tintHtml = () => `<div class="tint"><div role="group" aria-label="What the route colors show"><button type="button" data-tint="weather" aria-pressed="${tint !== 'road'}">Weather</button><button type="button" data-tint="road" aria-pressed="${tint === 'road'}">Road conditions</button></div><button type="button" id="bigger">Full-screen map</button>${(tint === 'road' ? [['r0', 'Dry'], ['r1', 'Wet'], ['r2', 'Snow'], ['r3', 'Ice']] : [['l0', 'Good'], ['l1', 'Minor'], ['l2', 'Rough'], ['l3', 'Severe']]).map(([c, t]) => `<span><i style="background:var(--${c})"></i>${t}</span>`).join('')}</div>`;
  function drawMap(plan, pts, fit) {
    if (!map) {
      map = L.map('map', { scrollWheelZoom: false, zoomControl: false });
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
      layers = L.layerGroup().addTo(map);
      Radar.add(map);
      const x = L.control({ position: 'topleft' });
      x.onAdd = () => { const b = L.DomUtil.create('button', 'shrink'); b.type = 'button'; b.textContent = 'Close map'; L.DomEvent.disableClickPropagation(b); b.onclick = () => bigMap(false); return b; };
      x.addTo(map); L.control.zoom({ position: 'topleft' }).addTo(map);
      map.on('click', e => {
        if (document.body.matches('.driving, .picking')) return;
        const { lat, lng } = e.latlng.wrap(), n = P.nameAt(lat, lng, TOWNS);
        L.popup().setLatLng(e.latlng).setContent(`<b>${n ? (n.d < NEAR ? '' : 'Near ') + esc(n.name + ', ' + n.region) : 'This spot'}</b>${spotHtml(lat, lng)}`).openOn(map);
      });
      $('map').addEventListener('click', onSpot);
    }
    layers.clearLayers();
    const css = (l, k = 'l') => { const e = document.createElement('i'); e.style.color = `var(--${k}${l})`; document.body.append(e); const c = getComputedStyle(e).color; e.remove(); return c; };
    const C = [0, 1, 2, 3].map(l => css(l)), R = [0, 1, 2, 3].map(l => css(l, 'r')), seg = Math.max(60, trip.route.total / 1500), line = [];
    for (let t = 0; t < trip.route.total + seg; t += seg) { const p = P.at(trip.route, t); line.push([p.lat, p.lon]); }
    const bounds = L.latLngBounds(line);
    trip.group.list.forEach((t, k) => {
      if (t === trip) return;
      const l = [], sg = Math.max(60, t.route.total / 800);
      for (let u = 0; u < t.route.total + sg; u += sg) { const p = P.at(t.route, u); l.push([p.lat, p.lon]); }
      bounds.extend(l);
      L.polyline(l, { color: '#fff', weight: 9, interactive: false }).addTo(layers);
      L.polyline(l, { color: '#5b6670', weight: 5, bubblingMouseEvents: false }).addTo(layers).on('click', () => pickRoute(k)).bindTooltip('Via ' + esc(t.name || 'route ' + (k + 1)) + '. Tap to use this route.', { sticky: true });
    });
    L.polyline(line, { color: '#fff', weight: 9 }).addTo(layers);
    if (tint === 'road') {
      const road = drawMap.road;
      for (let i = 0; i < road.length; i++) {
        let j = i; const lv = c => c.s ? c.s.level : -1; while (j + 1 < road.length && lv(road[j + 1]) === lv(road[i])) j++;
        const a = i ? (road[i - 1].t + road[i].t) / 2 : 0, b = j < road.length - 1 ? (road[j].t + road[j + 1].t) / 2 : trip.route.total, s = [];
        for (let t = a; t < b; t += seg) { const p = P.at(trip.route, t); s.push([p.lat, p.lon]); }
        const e = P.at(trip.route, b); s.push([e.lat, e.lon]);
        L.polyline(s, { color: road[i].s ? R[road[i].s.level] : '#7a8794', weight: 7 }).addTo(layers); i = j;
      }
    }
    // Colour each stretch by the weather at the checkpoint nearest to it.
    else for (let i = 0; i < pts.length; i++) {
      const a = i ? (pts[i - 1].t + pts[i].t) / 2 : 0, b = i < pts.length - 1 ? (pts[i].t + pts[i + 1].t) / 2 : trip.route.total, s = [];
      for (let t = a; t < b; t += seg) { const p = P.at(trip.route, t); s.push([p.lat, p.lon]); }
      const e = P.at(trip.route, b); s.push([e.lat, e.lon]);
      L.polyline(s, { color: C[pts[i].hz.level], weight: 5 }).addTo(layers);
    }
    pts.forEach((p, k) => {
      const sf = tint === 'road' && P.surface(trip.series, p.t, p.utc);
      p.m = L.circleMarker([p.lat, p.lon], { radius: tint === 'road' ? 3 : 6, color: '#fff', weight: tint === 'road' ? 1 : 2, fillColor: tint === 'road' ? (sf ? R[sf.level] : '#7a8794') : C[p.hz.level], fillOpacity: 1, bubblingMouseEvents: false }).addTo(layers)
        .bindPopup(`<b>${esc(p.name)}</b><br>${clock(p.utc, p.tz)}${p.w ? `, ${deg(p.w.temp)}, ${(CODES[p.w.code] || 'mixed').toLowerCase()}` : ''}${spotHtml(p.lat, p.lon)}`);
    });
    const pin = (lat, lon, txt, cls, title) => L.marker([lat, lon], { title, icon: L.divIcon({ className: 'pin ' + cls, html: txt, iconSize: [30, 30] }) }).addTo(layers);
    trip.stops.forEach(s => pin(s.lat, s.lon, '•', '', s.name));
    plan.days.forEach((d, i) => { if (d.night) { const p = P.at(trip.route, d.to); pin(p.lat, p.lon, i + 1, '', 'Night ' + (i + 1)); } });
    pin(trip.to.lat, trip.to.lon, '★', 'end', trip.to.name);
    drawMap.pts = pts; drawMap.plan = plan;
    map.invalidateSize();
    if (fit && !document.body.matches('.driving, .picking')) map.fitBounds(bounds, { padding: [30, 30] });
  }

  function pickRoute(k) {
    trip = trip.group.list[k]; picks = {}; chosen = trip.own ? JSON.stringify(trip.own) : ''; save(); render();
    if (!trip.alerts) loadAlerts(trip);
  }

  // ---------- events ----------
  function drive(i) {
    bigMap(false);
    const d = drawMap.plan.days[i];
    Nav.start({ map, planLayers: layers, targets: shaped(d), halts: drawMap.halts.filter(s => s.day === i && !s.end).map(s => { const p = P.at(trip.route, s.t), town = stopTown(s); return { t: s.t, tz: s.tz, lat: p.lat, lon: p.lon, gas: s.gas, title: stopTitle(s) + (town ? ' in ' + town : ''), aloud: stopTitle(s) + ' stop', town: s.town ? s.town.name : '', links: stopLinks(s, 'Find gas', 'Find food') }; }), tripRoute: trip.route, getJSON, forecast, OSRM, icon, deg, clock, us, col, CODES, esc, tz: tzAt(d.to) });
  }
  // Drive from the form: plan first if this trip isn't planned yet, then start whichever day it is now.
  $('goDrive').onclick = async () => {
    if (!trip || plannedFor !== placesKey()) {
      Nav.unlock(); // phones only allow speech that begins on a tap, and planning takes a moment
      if (!await loadTrip()) return;
    }
    const now = Date.now() / 1000, days = drawMap.plan.days; let i = 0;
    if (now < drawMap.plan.arrive + 12 * H) days.forEach((d, k) => { if (now > d.leave - 2 * H) i = k; });
    drive(i);
  };
  function bigMap(on) {
    if (!map || document.body.classList.contains('big') === on) return;
    document.body.classList.toggle('big', on); map.invalidateSize(); map.scrollWheelZoom[on ? 'enable' : 'disable']();
    if (!on) $('map').scrollIntoView({ block: 'nearest' });
  }
  addEventListener('keydown', e => { if (e.key === 'Escape') bigMap(false); });
  $('form').addEventListener('submit', e => { e.preventDefault(); loadTrip(); });
  const unitUi = () => document.querySelectorAll('.unit').forEach(e => { e.textContent = us() ? 'miles' : 'km'; });
  $('units').addEventListener('change', () => { for (const i of ['gasIn', 'gasEvery']) if (+$(i).value) $(i).value = Math.round($(i).value * (us() ? .621371 : 1.609344)); unitUi(); });
  const nightUi = () => { unitUi(); $('nightOpts').hidden = !$('overnight').checked; $('longDay').hidden = !$('overnight').checked || +$('maxDrive').value <= 11; };
  const change = () => { nightUi(); if (trip) { save(); render(); } };
  // A very long day can't fit before an evening cut-off, so lift it. It can be set again.
  $('maxDrive').addEventListener('change', () => { if (+$('maxDrive').value > 14) $('stopBy').value = ''; });
  ['leave', 'overnight', ...FIELDS].forEach(i => $(i).addEventListener('change', () => { if (i !== 'units' && !NEEDS.includes(i)) picks = {}; change(); }));
  $('out').addEventListener('change', e => { if (e.target.dataset.count != null) { const id = e.target.id, w = stays[+e.target.dataset.count], v = +e.target.value; changeStays(() => { w.nights = v; }); return $(id)?.focus({ preventScroll: true }); } if (e.target.id === 'versus') { versus = trip.group.list[+e.target.value]; render(); return $('versus').focus({ preventScroll: true }); } if (e.target.dataset.own) return setNight(+e.target.dataset.n, e.target.dataset.own, e.target.value); if (e.target.dataset.night != null) { const n = +e.target.dataset.night; for (const k in picks) if (+k > n) delete picks[k]; picks[n] = e.target.value; render(); $('n' + n)?.focus(); } });
  $('out').addEventListener('click', e => {
    if (e.target.id === 'bigger') return bigMap(true);
    if (e.target.dataset.tint) { tint = e.target.dataset.tint; try { localStorage.setItem('road-weather-tint', tint); } catch {} render(); return $('out').querySelector(`[data-tint=${tint}]`).focus({ preventScroll: true }); }
    if (e.target.dataset.drive != null) {
      return drive(+e.target.dataset.drive);
    }
    if (e.target.id === 'addOwn') return openOwn();
    if (e.target.id === 'pickMap') return openPicker();
    if (e.target.id === 'addStay') return openStay();
    if (e.target.dataset.unstay != null) { const i = +e.target.dataset.unstay; changeStays(() => stays.splice(i, 1)); return $('addStay').focus({ preventScroll: true }); }
    if (e.target.dataset.drop != null) {
      const g = trip.group, t = g.list[+e.target.dataset.drop];
      g.list = g.list.filter(q => q !== t); owns = owns.filter(w => w !== t.own); if (versus === t) versus = null;
      if (trip === t) { trip = g.list[0]; picks = {}; chosen = ''; }
      save(); render(); return $('addOwn').focus({ preventScroll: true });
    }
    if (e.target.id === 'copyTrip') {
      const box = $('tripText'), b = e.target;
      const manual = () => { box.hidden = false; box.focus(); box.select(); b.textContent = 'Select and copy the text below'; };
      return navigator.clipboard ? navigator.clipboard.writeText(box.value).then(() => { b.textContent = 'Copied'; }, manual) : manual();
    }
    if (e.target.dataset.reset != null) { const n = +e.target.dataset.reset; delete nights[n]; for (const k in picks) if (+k >= n) delete picks[k]; save(); return render(); }
    const rt = e.target.closest('[data-route]');
    if (rt) { pickRoute(+rt.dataset.route); return $('out').querySelector(`[data-route="${rt.dataset.route}"]`)?.focus({ preventScroll: true }); }
    if (e.target.dataset.max) { $('maxDrive').value = e.target.dataset.max; picks = {}; return change(); }
    const b = e.target.closest('[data-leave]'), li = e.target.closest('li[data-k]');
    if (b) { const p = P.parts(+b.dataset.leave, tzAt(0)); $('leave').value = `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`; picks = {}; change(); }
    else if (li) { const p = drawMap.pts[+li.dataset.k]; map.setView([p.lat, p.lon], Math.max(map.getZoom(), 8)); p.m.openPopup(); }
  });
  $('example').onclick = () => { places = [{ name: 'Denver, Colorado', lat: 39.73915, lon: -104.9847, tz: 'America/Denver' }, { name: 'Chicago, Illinois', lat: 41.85003, lon: -87.65005, tz: 'America/Chicago' }]; drawPlaces(); loadTrip(); };

  load(); drawPlaces(); nightUi();
  window.appReady = true;
})();
