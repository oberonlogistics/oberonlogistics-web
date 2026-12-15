'use strict';

// First-touch ad attribution for Philo intake (ADR-0018 keys). Captures UTM
// tags, click IDs, referrer and landing URL once per tab in sessionStorage,
// then form scripts merge the values into the Philo JSON on submit. A blocked
// or missing sessionStorage must not break any page or form.
(function () {
  if (window.__olAttributionInit) return;
  window.__olAttributionInit = true;

  var STORAGE_KEY = 'ol_attribution';
  var PARAM_KEYS = [
    'gclid',
    'gbraid',
    'wbraid',
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'fbclid'
  ];
  var ALL_KEYS = PARAM_KEYS.concat(['_referrer', '_landing_page']);

  function storageAvailable() {
    try {
      return typeof window.sessionStorage !== 'undefined' && window.sessionStorage !== null;
    } catch (e) {
      return false;
    }
  }

  function alreadyCaptured() {
    if (!storageAvailable()) return false;
    try {
      return sessionStorage.getItem(STORAGE_KEY) !== null;
    } catch (e) {
      return false;
    }
  }

  function readStored() {
    if (!storageAvailable()) return null;
    try {
      var raw = sessionStorage.getItem(STORAGE_KEY);
      if (raw === null) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed;
    } catch (e) {
      return {};
    }
  }

  function writeStored(values) {
    if (!storageAvailable()) return;
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(values));
    } catch (e) { /* ignore quota / private mode */ }
  }

  function captureFirstTouch() {
    if (alreadyCaptured()) return;
    var found = {};
    var params;
    try {
      params = new URLSearchParams(location.search);
    } catch (e) {
      params = null;
    }
    if (params) {
      for (var i = 0; i < PARAM_KEYS.length; i++) {
        var key = PARAM_KEYS[i];
        var value = params.get(key);
        if (value === null) continue;
        value = String(value).trim();
        if (value === '') continue;
        found[key] = value;
      }
    }
    var referrer = typeof document.referrer === 'string' ? document.referrer.trim() : '';
    if (referrer !== '') found._referrer = referrer;
    var landing = String(location.href || '').split('#')[0];
    if (landing !== '') found._landing_page = landing;
    writeStored(found);
  }

  function get() {
    var stored = readStored();
    if (!stored) return {};
    var out = {};
    for (var i = 0; i < ALL_KEYS.length; i++) {
      var key = ALL_KEYS[i];
      if (!Object.prototype.hasOwnProperty.call(stored, key)) continue;
      var value = stored[key];
      if (typeof value !== 'string') continue;
      value = value.trim();
      if (value === '') continue;
      out[key] = value;
    }
    return out;
  }

  // Merge first-touch values onto a Philo intake payload (top-level keys).
  function applyTo(payload) {
    if (!payload || typeof payload !== 'object') return payload;
    var stored = get();
    for (var key in stored) {
      if (Object.prototype.hasOwnProperty.call(stored, key)) {
        payload[key] = stored[key];
      }
    }
    return payload;
  }

  captureFirstTouch();

  window.__olAttribution = {
    get: get,
    applyTo: applyTo
  };
})();
