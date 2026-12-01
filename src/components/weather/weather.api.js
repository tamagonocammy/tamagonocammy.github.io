/**
 * Open-Meteo client: current conditions, the next few hours, a 3-day outlook and air quality.
 * No API key needed. The city name is geocoded once and the coordinates are kept in localStorage;
 * weather results are cached so new tabs render instantly.
 *
 * With a weather station (an airport ICAO code like "SKBO") the current conditions come from its
 * latest METAR report instead of the model, via Iowa State's mirror (CORS-enabled, no key). The
 * forecast models can't time Bogotá's showers, so a real observation beats any of them for "now".
 * A missing or stale report falls back to the model.
 */
class WeatherForecastClient {
  static CACHE_TTL_MS = 10 * 60 * 1000;
  static HOURLY_SLOTS = 5;
  static HOURLY_STEP = 3; // hours between slots in the popup's hourly row
  static DAILY_DAYS = 3;
  // Hourly rain from the model is mostly noise here: over November 2026 in Bogotá it showed rain
  // for 107 daytime hours against 13 actually wet ones at the airport (METAR SKBO). Below this
  // rate a wet code is ignored and the sky is judged by cloud cover instead; the rain-chance
  // figure still reports the risk.
  static RAIN_MIN_MM_PER_HOUR = 0.5;
  static CLOUDY_PERCENT = 60;
  // METARs come hourly (plus extra reports when the weather changes); older than this, use the model.
  static OBS_MAX_AGE_MS = 90 * 60 * 1000;

  /**
   * WMO weather codes (what Open-Meteo returns) to the condition names the component
   * maps to icons and translations.
   */
  static CONDITIONS = [
    { codes: [0, 1], condition: "clear", description: "clear sky" },
    { codes: [2, 3], condition: "clouds", description: "cloudy" },
    { codes: [45, 48], condition: "fog", description: "fog" },
    { codes: [51, 53, 55, 56, 57], condition: "drizzle", description: "drizzle" },
    { codes: [61, 63, 65, 66, 67, 80, 81, 82], condition: "rain", description: "rain" },
    { codes: [71, 73, 75, 77, 85, 86], condition: "snow", description: "snow" },
    { codes: [95, 96, 99], condition: "thunderstorm", description: "thunderstorm" },
  ];

  constructor(location, station = null) {
    this.location = location;
    this.station = station ? String(station).trim().toUpperCase() : null;
    // v6: current conditions can come from a station observation (source/observedAt fields)
    this.cacheKey = `weatherCache:v6:${location}:${this.station || ""}`;
    // v2: also keeps the country code (the station lookup needs it)
    this.placeKey = `weatherPlace:v2:${location}`;
  }

  /**
   * Returns cached weather when it is fresh enough, otherwise fetches it.
   * Pass force = true to skip the cache.
   */
  async getWeather(force = false) {
    if (!force) {
      const cached = this.readCache();
      if (cached) return cached;
    }

    const place = await this.resolvePlace();
    if (place.error) {
      console.warn(window.i18n?.t("weather.api_error") || "Weather API returned an error:", place.message);
      return place;
    }

    const coords = `latitude=${place.latitude}&longitude=${place.longitude}`;
    const forecastUrl =
      `https://api.open-meteo.com/v1/forecast?${coords}` +
      "&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code,is_day,precipitation,cloud_cover" +
      "&hourly=temperature_2m,weather_code,is_day,precipitation_probability,precipitation,cloud_cover" +
      "&daily=temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max" +
      `&timezone=auto&forecast_days=${WeatherForecastClient.DAILY_DAYS + 1}&timeformat=unixtime&wind_speed_unit=kmh`;
    const airUrl = `https://air-quality-api.open-meteo.com/v1/air-quality?${coords}&current=european_aqi,pm2_5`;

    const [forecast, air, observation] = await Promise.all([
      this.fetchJson(forecastUrl),
      this.fetchJson(airUrl),
      this.fetchObservation(place.country),
    ]);

    if (forecast.error) {
      console.warn(window.i18n?.t("weather.api_error") || "Weather API returned an error:", forecast.message);
      return forecast;
    }

    const weather = {
      ...this.withObservation(this.parseCurrent(forecast), observation),
      // A missing hourly/daily block or a failed air-quality call shouldn't hide the current weather;
      // the popup just skips those rows.
      hourly: this.parseHourly(forecast),
      daily: this.parseDaily(forecast),
      rainChance: this.parseRainChance(forecast),
      airQuality: air.error ? null : this.parseAirQuality(air),
      fetchedAt: Date.now(),
    };

    this.writeCache(weather);
    return weather;
  }

  /**
   * Turns the configured location into coordinates, once (cities don't move).
   * Accepts "City" or "City, CC" (ISO country code) to pick between same-named places;
   * without a country, the most populated match wins (so "Bogota" is Bogotá, Colombia).
   */
  async resolvePlace() {
    try {
      const saved = JSON.parse(localStorage.getItem(this.placeKey));
      if (saved?.latitude !== undefined) return saved;
    } catch {
      // Corrupt or unavailable storage: look it up again.
    }

    const [name, country] = this.location.split(",").map((part) => part.trim());
    const data = await this.fetchJson(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&format=json`,
    );
    if (data.error) return data;

    const results = data.results || [];
    const match = country ? results.find((r) => r.country_code?.toLowerCase() === country.toLowerCase()) : results[0];
    if (!match) return { error: true, status: 404, message: this.describeError(404) };

    const place = { latitude: match.latitude, longitude: match.longitude, country: match.country_code };
    try {
      localStorage.setItem(this.placeKey, JSON.stringify(place));
    } catch {
      // Best-effort.
    }
    return place;
  }

  async fetchJson(url) {
    try {
      const res = await fetch(url);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { error: true, status: res.status, message: this.describeError(res.status, data) };
      return data;
    } catch (err) {
      return { error: true, message: err?.message || String(err) };
    }
  }

  describeError(status, data) {
    const t = (key, fallback) => {
      const value = window.i18n?.t(key);
      return value && value !== key ? value : fallback;
    };
    if (status === 404) return t("weather.errors.city_not_found", "City not found");
    if (status === 429) return t("weather.errors.rate_limited", "Too many requests, try again later");
    return data?.reason || `HTTP ${status}`;
  }

  /** WMO code to { condition, description }; unknown codes count as cloudy. */
  conditionOf(code) {
    return WeatherForecastClient.CONDITIONS.find((c) => c.codes.includes(code)) || WeatherForecastClient.CONDITIONS[1];
  }

  /**
   * Like conditionOf, but a drizzle/rain code with only light precipitation counts as clear or
   * cloudy (by cloud cover), so a sunny sky with a fraction of a millimetre doesn't show a rain
   * cloud. `precipitation` is the amount over `intervalSeconds` (an hour for hourly data, 15
   * minutes for current conditions). Missing precipitation data keeps the code as is.
   */
  observedCondition(code, precipitation, cloudCover, intervalSeconds = 3600) {
    const result = this.conditionOf(code);
    const wet = result.condition === "drizzle" || result.condition === "rain";
    if (!wet || precipitation === null || precipitation === undefined) return result;
    const perHour = precipitation * (3600 / (intervalSeconds || 3600));
    if (perHour >= WeatherForecastClient.RAIN_MIN_MM_PER_HOUR) return result;
    const cloudy = (cloudCover ?? 100) >= WeatherForecastClient.CLOUDY_PERCENT;
    return WeatherForecastClient.CONDITIONS[cloudy ? 1 : 0];
  }

  /**
   * Latest METAR for the configured station, or null (no station, request failed, unknown
   * station, or too old). Iowa State groups stations by country, e.g. network CO__ASOS.
   */
  async fetchObservation(country) {
    if (!this.station || !country) return null;
    const url =
      "https://mesonet.agron.iastate.edu/json/current.py" +
      `?station=${encodeURIComponent(this.station)}&network=${encodeURIComponent(country.toUpperCase())}__ASOS`;
    const data = await this.fetchJson(url);
    if (data.error) {
      console.warn(`Weather station ${this.station} unavailable, using the forecast model:`, data.message);
      return null;
    }
    return this.parseObservation(data.last_ob); // An unknown station answers {}
  }

  parseObservation(ob) {
    const observedAt = Date.parse(ob?.utc_valid);
    const tempF = ob?.["airtemp[F]"];
    if (!observedAt || tempF === null || tempF === undefined) return null;
    if (Date.now() - observedAt > WeatherForecastClient.OBS_MAX_AGE_MS) return null;

    const toC = (f) => ((f - 32) * 5) / 9;
    const temp = toC(tempF);
    const dewF = ob["dewpointtemp[F]"];
    const feelsF = ob["feelslike[F]"];
    const windKt = ob["windspeed[kt]"];
    const missing = (v) => v === null || v === undefined;
    return {
      observedAt,
      temperature: Math.round(temp),
      feelsLike: missing(feelsF) ? null : Math.round(toC(feelsF)),
      humidity: missing(dewF) ? null : this.relativeHumidity(temp, toC(dewF)),
      windKmh: missing(windKt) ? null : Math.round(windKt * 1.852),
      condition: this.metarCondition(ob.presentwx, ob["skycover[code]"], ob.raw),
    };
  }

  /** Relative humidity (%) from temperature and dew point in °C (Magnus formula). */
  relativeHumidity(temp, dew) {
    const magnus = (t) => Math.exp((17.625 * t) / (243.04 + t));
    return Math.max(0, Math.min(100, Math.round((100 * magnus(dew)) / magnus(temp))));
  }

  /**
   * METAR present weather and sky cover to a condition name, or null when the report has neither.
   * Weather only "in the vicinity" (VC...) doesn't count: it isn't happening at the station.
   */
  metarCondition(presentWx, skyCover, raw) {
    const wx = (presentWx || []).filter((w) => w && !w.startsWith("VC"));
    const has = (re) => wx.some((w) => re.test(w));
    if (has(/TS/)) return "thunderstorm";
    if (has(/SN|SG|PL/)) return "snow";
    if (has(/RA|SH|GR|GS|UP/)) return "rain";
    if (has(/DZ/)) return "drizzle";
    if (has(/FC/)) return "tornado";
    if (has(/SQ/)) return "squall";
    if (has(/FG/)) return "fog";
    if (has(/BR/)) return "mist";
    if (has(/HZ/)) return "haze";
    if (has(/FU/)) return "smoke";
    if (has(/VA/)) return "ash";
    if (has(/DU/)) return "dust";
    if (has(/SA/)) return "sand";

    // BKN (5-7 oktas) and up is cloudy, in line with CLOUDY_PERCENT
    const layers = (skyCover || []).filter(Boolean);
    if (layers.some((c) => ["BKN", "OVC", "VV"].includes(c))) return "clouds";
    if (layers.length || /CAVOK/.test(raw || "")) return "clear";
    return null;
  }

  /**
   * Overlays a station observation on the model's current conditions. Fields the report lacks
   * keep the model's value; today's high/low stretch to include the observed temperature.
   */
  withObservation(current, observation) {
    if (!observation) return { ...current, source: "model", station: this.station };
    const pick = (key) => observation[key] ?? current[key];
    const condition = pick("condition");
    return {
      ...current,
      temperature: observation.temperature,
      feelsLike: pick("feelsLike"),
      humidity: pick("humidity"),
      windKmh: pick("windKmh"),
      condition,
      description: condition === current.condition ? current.description : condition,
      tempMax: Math.max(current.tempMax, observation.temperature),
      tempMin: Math.min(current.tempMin, observation.temperature),
      source: "station",
      station: this.station,
      observedAt: observation.observedAt,
    };
  }

  parseCurrent(data) {
    const { current, daily } = data;
    const { condition, description } = this.observedCondition(
      current.weather_code,
      current.precipitation,
      current.cloud_cover,
      current.interval, // current values cover the last 15 minutes, not an hour
    );
    return {
      temperature: Math.round(current.temperature_2m),
      feelsLike: Math.round(current.apparent_temperature),
      tempMin: Math.round(daily.temperature_2m_min[0]),
      tempMax: Math.round(daily.temperature_2m_max[0]),
      humidity: current.relative_humidity_2m,
      windKmh: Math.round(current.wind_speed_10m),
      sunrise: daily.sunrise[0] * 1000,
      sunset: daily.sunset[0] * 1000,
      timezone: data.utc_offset_seconds,
      isDay: current.is_day === 1,
      condition,
      description,
    };
  }

  /** Index of the first hourly entry that is still ahead of now. */
  nextHourIndex(data) {
    const now = data.current.time;
    const index = data.hourly.time.findIndex((t) => t > now);
    return index === -1 ? data.hourly.time.length : index;
  }

  /** The next few hours, every HOURLY_STEP hours. */
  parseHourly(data) {
    if (!data.hourly?.time) return [];
    const { time, temperature_2m, weather_code, is_day, precipitation, cloud_cover } = data.hourly;
    const slots = [];
    for (let i = this.nextHourIndex(data); i < time.length && slots.length < WeatherForecastClient.HOURLY_SLOTS; i += WeatherForecastClient.HOURLY_STEP) {
      slots.push({
        time: time[i] * 1000,
        temperature: Math.round(temperature_2m[i]),
        condition: this.observedCondition(weather_code[i], precipitation?.[i], cloud_cover?.[i]).condition,
        isDay: is_day[i] === 1,
      });
    }
    return slots;
  }

  /**
   * The next few days (today is skipped: the popup already shows it).
   * The icon comes from the midday hour rather than the daily code, which reports the day's
   * worst weather and would show rain for any afternoon shower; light rain is filtered the same
   * way as the current and hourly icons.
   */
  parseDaily(data) {
    if (!data.daily?.time || !data.hourly?.time) return [];
    const { daily, hourly } = data;
    const offset = data.utc_offset_seconds;

    return daily.time.slice(1, WeatherForecastClient.DAILY_DAYS + 1).map((dayStart, n) => {
      const i = n + 1;
      const middayIndex = hourly.time.indexOf(dayStart + 12 * 3600);
      return {
        weekday: new Date((dayStart + offset) * 1000).getUTCDay(),
        tempMin: Math.round(daily.temperature_2m_min[i]),
        tempMax: Math.round(daily.temperature_2m_max[i]),
        condition:
          middayIndex === -1
            ? this.conditionOf(null).condition
            : this.observedCondition(
                hourly.weather_code[middayIndex],
                hourly.precipitation?.[middayIndex],
                hourly.cloud_cover?.[middayIndex],
              ).condition,
        rainChance: daily.precipitation_probability_max[i] ?? 0,
      };
    });
  }

  /** Highest chance of rain over the next 3 hours, in percent. */
  parseRainChance(data) {
    const chances = data.hourly?.precipitation_probability;
    if (!chances) return null;
    const start = this.nextHourIndex(data);
    const next = chances.slice(start, start + 3).filter((c) => c !== null);
    return next.length ? Math.max(...next) : null;
  }

  /**
   * European AQI (0-100+) folded into the component's 1 (good) to 5 (very poor) scale,
   * using the EAQI's own bands of 20, plus the fine-particle reading.
   */
  parseAirQuality(data) {
    const aqi = data.current?.european_aqi;
    if (aqi === null || aqi === undefined) return null;
    return {
      index: Math.min(5, Math.max(1, Math.ceil(aqi / 20))),
      pm25: Math.round(data.current.pm2_5 ?? 0),
    };
  }

  readCache() {
    try {
      const cached = JSON.parse(localStorage.getItem(this.cacheKey));
      if (cached && Date.now() - cached.fetchedAt < WeatherForecastClient.CACHE_TTL_MS) return cached;
    } catch {
      // Corrupt or unavailable storage: just fetch.
    }
    return null;
  }

  writeCache(weather) {
    try {
      localStorage.setItem(this.cacheKey, JSON.stringify(weather));
    } catch {
      // Storage full or blocked: caching is best-effort.
    }
  }
}
