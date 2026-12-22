# Road trip weather

Hour-by-hour weather along your drive, with overnight stops, route comparison, live radar and turn-by-turn directions.

It's a plain web page with no build step and no accounts or keys. Trips are saved only in your own browser.

## Files

- `planner.js`: trip logic (hours, overnight stops, weather hazards, routes). Test it with `node planner.test.js`.
- `app.js`: the form, plan and map
- `nav.js`: driving mode
- Gas and meal stops are worked out by `roadStops` in `planner.js`; prices and hours open in Google Maps
- `roads511.js`: official road condition sites; the road color estimate is `surface` in `planner.js`
- `radar.js`: radar layer
- `pick.js`: choosing highways on the map
- `vendor/`: map library, font, town list and highway list, with their licenses

To run it locally: `python3 -m http.server`, then open http://localhost:8000

## Data

Weather from Open-Meteo, alerts from the US National Weather Service and Environment and Climate Change Canada, routes from OSRM, radar from the Iowa Environmental Mesonet, maps © OpenStreetMap contributors, towns from GeoNames (CC BY 4.0), highways from Natural Earth (public domain). The free services are for light, personal use.

Drive times are estimates and don't include traffic or closures.
