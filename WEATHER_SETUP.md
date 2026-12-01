# Weather Integration Setup Guide

This startpage includes a **weather widget** powered by [Open-Meteo](https://open-meteo.com), shown in the status bar.

## What You Get

- Current temperature and condition for a configured location, optionally from a real weather station
- A popup with feels-like, humidity, wind, sunrise/sunset, the next hours, a 3-day outlook, chance of rain and air quality
- Localized condition strings (es/en/eo)
- Friendly fallback text if the API call fails, with technical details tucked away

## Setup

There's no API key and no signup: Open-Meteo is free for non-commercial use. Just set your location in `userconfig.js`:

```javascript
temperature: {
  location: "Bogota",
  scale: "C", // or "F"
  station: "SKBO", // optional, see below
}
```

If your city shares its name with another place, add the ISO country code: `"Bogota, CO"`, `"Paris, FR"`. Without one, the most populated match wins.

### Real observations for "now" (optional)

Forecast models guess the current weather; in places with scattered afternoon showers (like Bogotá) they often show rain on a dry day. Set `station` to a nearby airport's ICAO code (`SKBO` for Bogotá El Dorado, `KJFK`, `EGLL`...) and the current temperature, condition, feels-like, humidity and wind come from its latest METAR report instead. The hourly row and 3-day outlook still come from Open-Meteo.

- Reports come via [Iowa State's mesonet](https://mesonet.agron.iastate.edu) (free, no key), hourly plus extra reports when the weather changes
- If the report is missing or older than 90 minutes, the widget falls back to the model; the popup says which one you're seeing ("Measured at SKBO · 13:00" or "Model forecast")
- The station must be in the same country as the location

## How It Works

1. The location is geocoded once and the coordinates are saved in localStorage (`weatherPlace:v2:<location>`)
2. The forecast, air quality and (if set) the station report are fetched in parallel and cached for 10 minutes (`weatherCache:v6:<location>:<station>`)
3. The widget refreshes every 15 minutes, and when a tab becomes visible with stale data

## Troubleshooting

### Weather for the wrong place

Add the country code to the location, or clear the saved coordinates and reload:

```javascript
Object.keys(localStorage).filter((k) => k.startsWith("weatherPlace")).forEach((k) => localStorage.removeItem(k));
```

### "City not found"

- Check the spelling, or try the city's name in English
- If you added a country code, make sure it's the two-letter ISO code (`CO`, not `COL`)

### No weather shown at all

- Confirm `weather` isn't in `CONFIG.disabled`
- Check the browser console for the underlying error (`weather.api_error`)

## Privacy Notes

- Requests go directly from your browser to Open-Meteo's API, with your location's coordinates
- With `station` set, your browser also asks Iowa State's mesonet for that station's latest report (only the station code is sent)
- This startpage does not run a backend service for weather

## Related Docs

- [AI_SETUP.md](AI_SETUP.md)
- [README.md](README.md)
