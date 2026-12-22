// Full-screen map where taps choose the highways a route should use.
window.Picker = (() => {
  const P = window.Planner, $ = id => document.getElementById(id);
  let x = null;
  const msg = t => { $('pickMsg').textContent = t; };
  const HELP = 'Zoom in for smaller roads. Tap a red label to remove it, or drag it to another road.';

  function open(ctx) {
    if (x) return;
    x = { ...ctx, pts: ctx.start.map(p => ({ ...p })), past: [], layer: L.layerGroup().addTo(ctx.map), raw: null, changed: false, busy: false };
    document.body.classList.add('picking'); $('pick').hidden = false;
    x.map.closePopup(); x.planLayers.remove(); x.map.invalidateSize();
    x.map.on('click', onTap); msg(HELP); draw(); fit();
  }
  function close(then) {
    const c = x; if (!c) return; x = null;
    c.map.off('click', onTap); c.layer.remove(); c.planLayers.addTo(c.map);
    document.body.classList.remove('picking'); $('pick').hidden = true; c.map.invalidateSize();
    if (then) then();
  }
  function fit() { x.map.fitBounds(L.latLngBounds((x.shown || x.route).c.map(c => [c[1], c[0]])), { paddingTopLeft: [30, $('pickTop').offsetHeight + 20], paddingBottomRight: [30, $('pickBar').offsetHeight + 20] }); }

  function draw() {
    x.layer.clearLayers();
    const line = r => { const l = [], n = 1200; for (let i = 0; i <= n; i++) { const p = P.at(r, r.total * i / n); l.push([p.lat, p.lon]); } return l; };
    const r = x.shown || x.route, opt = { interactive: false };
    if (x.shown) L.polyline(line(x.route), { ...opt, color: '#5b6670', weight: 4, dashArray: '6 8' }).addTo(x.layer);
    const l = line(r);
    L.polyline(l, { ...opt, color: '#fff', weight: 10 }).addTo(x.layer); L.polyline(l, { ...opt, color: '#0069c2', weight: 6 }).addTo(x.layer);
    const pin = (p, cls, html, w) => L.marker([p.lat, p.lon], { draggable: cls === 'tap', title: cls === 'tap' ? 'Remove ' + (p.road || 'this road') : p.name, icon: L.divIcon({ className: cls, html, iconSize: [w, 30] }) }).addTo(x.layer);
    pin(x.from, 'pin', 'A', 30); pin(x.to, 'pin end', 'B', 30);
    x.pts.forEach((p, i) => {
      if (!p.shape) return pin(p, 'pin', '•', 30);
      const t = x.esc(p.road || 'Road'), m = pin(p, 'tap', t, 20 + (p.road || 'Road').length * 8);
      m.on('click', () => { if (!x.busy) change(x.pts.filter((_, k) => k !== i)); });
      m.on('dragend', () => { const q = m.getLatLng(); choose(q.lat, q.lng, i); });
    });
    const extra = r.total - x.main.total;
    $('pickSum').textContent = `${x.dur(r.total)}, ${x.dist(r.dist)}` + (Math.abs(extra) < 60 ? ', same time as the fastest route' : extra > 0 ? `, ${x.dur(extra)} longer than the fastest` : `, ${x.dur(-extra)} shorter`);
    $('pickUndo').disabled = x.busy || !x.past.length; $('pickUse').disabled = x.busy || !x.changed || !x.raw;
  }
  function busy(on, t) { x.busy = on; $('pickUndo').disabled = on || !x.past.length; $('pickUse').disabled = on || !x.changed || !x.raw; if (t != null) msg(t); }

  const ask = pts => x.getJSON(x.OSRM + [x.from, ...pts, x.to].map(p => p.lon.toFixed(5) + ',' + p.lat.toFixed(5)).join(';') + '?overview=full&geometries=geojson&annotations=duration,distance', 'route');
  // Try each option (one per side of the highway) and keep the quickest route.
  async function change(...options) {
    const me = x, before = { pts: x.pts, raw: x.raw, shown: x.shown, changed: x.changed };
    busy(true, 'Working out the route…');
    let best = null, err = null;
    for (const pts of options) {
      try { const raw = await ask(pts), route = P.buildRoute(raw.routes[0]); if (!best || route.total < best.shown.total) best = { pts, raw, shown: route }; }
      catch (e) { err = e; }
      if (x !== me) return;
    }
    if (best) { x.past.push(before); Object.assign(x, best, { changed: true }); }
    busy(false, best ? HELP : err.data && err.data.code === 'NoRoute' ? 'You can’t drive through there. Try another road.' : err.message); draw();
  }

  function onTap(e) { if (!x.busy) { const { lat, lng } = e.latlng.wrap(); choose(lat, lng, -1); } }
  let roads = null;
  function loadRoads() { // about 1 MB, so only fetched when the picker is used
    if (roads) return Promise.resolve();
    return new Promise((ok, no) => {
      const s = document.createElement('script'); s.src = 'vendor/roads.js';
      s.onload = () => { roads = P.parseRoads(window.ROADS_RAW); delete window.ROADS_RAW; ok(); };
      s.onerror = () => { s.remove(); no(new Error('Couldn’t load the highway map. Check your connection and try again.')); };
      document.head.append(s);
    });
  }
  async function choose(lat, lon, replace) {
    if (x.busy) return draw();
    const me = x, z = x.map.getZoom();
    if (x.pts.length >= 12 && replace < 0) return msg('That’s the most roads one route can hold. Remove one first.');
    busy(true, 'Finding the highway…');
    try {
      await loadRoads(); if (x !== me) return;
      const tol = Math.min(60, Math.max(1.2, 26 * 156.543 * Math.cos(lat * Math.PI / 180) / 2 ** z)); // about a fingertip, in km
      const hit = P.pickRoad(roads, lat, lon, tol, z < 6 ? 1 : z < 8 ? 2 : 3);
      if (!hit) { busy(false, z < 8 ? 'No major highway right there. Tap closer to one, or zoom in for smaller roads.' : 'No numbered highway right there. Tap closer to one.'); return draw(); }
      // Drive a short stretch each way to land on the exact road, on the side you'd be using.
      const sides = [];
      for (const [p, q] of [[hit.a, hit.b], [hit.b, hit.a]]) {
        const j = await x.getJSON(x.OSRM + [p, q].map(v => v.lon.toFixed(5) + ',' + v.lat.toFixed(5)).join(';') + '?overview=false&steps=true&geometries=geojson', 'route').catch(e => { if (e.data && e.data.code === 'NoRoute') return null; throw e; });
        if (x !== me) return;
        const on = j && P.onRoad(j.routes[0], hit.road, hit);
        if (on && !sides.some(s => s.lat === on.lat && s.lon === on.lon)) sides.push(on);
      }
      if (!sides.length) { busy(false, `Couldn’t get onto ${hit.road} there. Tap a little farther along it.`); return draw(); }
      const rest = x.pts.filter((_, k) => k !== replace);
      await change(...sides.map(p => P.slotIn(rest, { ...p, shape: true, road: hit.road }, x.from, x.to)));
    } catch (e) { if (x === me) { busy(false, e.message); draw(); } }
  }

  $('pickUndo').onclick = () => { if (x.busy || !x.past.length) return; Object.assign(x, x.past.pop()); msg(HELP); draw(); };
  $('pickCancel').onclick = () => close();
  $('pickUse').onclick = async () => {
    const me = x; busy(true, 'Checking the weather on this route…');
    try { const then = await x.done(x.pts, x.raw); if (x === me) close(then); }
    catch (e) { if (x === me) { busy(false, e.message); } }
  };
  const sizes = new ResizeObserver(() => { for (const i of ['pickTop', 'pickBar']) document.body.style.setProperty('--' + i, $(i).offsetHeight + 'px'); });
  sizes.observe($('pickTop')); sizes.observe($('pickBar'));
  return { open };
})();
