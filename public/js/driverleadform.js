'use strict';

// Recruiting forms (the application on each /jobs/<slug>/ posting and the
// Careers inquiry) post to Philo intake. With the flag off, submit validates
// locally and sends nothing.
(function () {
  if (window.__olDriverLeadInit) return;
  window.__olDriverLeadInit = true;

  const LEADS_ENABLED = true;
  const INTAKE_URL = 'https://philo.oberonlogistics.com/api/intake/185cb5e8b9d518811e281e320036b771705d2d4c33655703';
  const TIMEOUT_MS = 20000;
  const FALLBACK = 'Email recruiting@oberonlogistics.com or call +1 (307) 222-8150.';

  document.querySelectorAll('form[data-intake-form]').forEach(function (form) {
    var status = form.querySelector('[data-intake-status]');
    var button = form.querySelector('button[type="submit"]');
    var sending = false;

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (sending) return;
      var invalid = firstInvalid(form);
      if (invalid) {
        show(status, problemFor(invalid) + ' Nothing was sent.');
        invalid.focus();
        return;
      }
      if (!LEADS_ENABLED) {
        show(status, 'Applications are not open on this page yet. Nothing was sent. ' + FALLBACK);
        return;
      }
      sending = true;
      button.disabled = true;
      show(status, 'Sending…');
      // One ID for this attempt: Philo gets event_id in the intake body;
      // on ok the browser Lead reuses it so Meta can dedupe both.
      var eventId = newEventId();
      var payload = readPayload(form);
      payload.event_id = eventId;
      // First-touch UTM / click IDs / referrer / landing for Philo only
      // (ADR-0018 top-level intake keys). Never sent to Meta or GA4.
      if (window.__olAttribution && typeof window.__olAttribution.applyTo === 'function') {
        try { window.__olAttribution.applyTo(payload); } catch (e) { /* ignore */ }
      }
      // Philo returns 201 for honeypot spam but never sends CAPI; skip the
      // browser Lead so Meta does not get an unmatched pixel event.
      var honeypot = typeof payload._hp === 'string' && payload._hp.trim() !== '';
      send(payload).then(function (message) {
        if (message.ok) {
          form.reset();
          if (!honeypot) trackLead(form, eventId);
        }
        show(status, message.text);
      }).finally(function () {
        sending = false;
        button.disabled = false;
      });
    });
  });

  function firstInvalid(form) {
    Array.prototype.forEach.call(
      form.querySelectorAll('input[required]:not([type="radio"]), select[required], textarea[required]'),
      function (input) {
        input.setCustomValidity(input.value.trim() ? '' : 'Required');
      }
    );
    // Not a bare :invalid, which also matches the fieldset around a radio group.
    return form.querySelector('input:invalid, select:invalid, textarea:invalid');
  }

  function problemFor(input) {
    if (input.type === 'email' && input.value.trim()) return 'Enter a valid email address.';
    if (input.type === 'number' && input.value.trim()) return 'Enter a number of years from 0 to 60.';
    var label = input.getAttribute('data-label') || input.name;
    return 'Missing answer: ' + label + (/\?$/.test(label) ? '' : '.');
  }

  // Flat on purpose: Philo maps name/email/phone to columns and files every
  // other top-level key under the lead's `fields` itself. Nesting a `fields`
  // key here would store the answers one level too deep.
  function readPayload(form) {
    var payload = {};
    Array.prototype.forEach.call(form.elements, function (input) {
      if (!input.name || input.disabled) return;
      // Set below in JS; ignore any HTML value so a stale/duplicate cannot win.
      if (input.name === 'web_lead' || input.name === 'sms_consent') return;
      if ((input.type === 'radio' || input.type === 'checkbox') && !input.checked) return;
      var value = input.value.trim();
      // Digits-only for Philo/Meta: never send a phone that starts with + or 00.
      if (input.name === 'phone') value = normalizePhone(value);
      payload[input.name] = value;
    });
    // Philo Meta CAPI consentKey is web_lead: "came from the website". Always
    // true for every recruiting-form submit so every real website lead can
    // go to Meta CAPI (Philo still skips CAPI on honeypot spam).
    payload.web_lead = 'true';
    // Texting consent only — always explicit from the optional checkbox.
    // Never hard-code true; false when unchecked or when no box is present.
    var smsConsent = form.elements.namedItem('sms_consent');
    payload.sms_consent = (smsConsent && smsConsent.checked) ? 'true' : 'false';
    return payload;
  }

  // Strip a leading + and/or a leading 00, then keep digits only.
  // Example: "+1 (404) 555-0100" and "001 404 555 0100" both become "14045550100".
  function normalizePhone(value) {
    var s = String(value || '').trim();
    if (s.charAt(0) === '+') s = s.slice(1);
    if (s.slice(0, 2) === '00') s = s.slice(2);
    return s.replace(/\D/g, '');
  }

  function send(payload) {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = controller && setTimeout(function () { controller.abort(); }, TIMEOUT_MS);
    return fetch(INTAKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined
    }).then(function (response) {
      if (response.ok) {
        return { ok: true, text: 'Thank you. We received your submission and will be in touch.' };
      }
      if (response.status === 429) {
        return { ok: false, text: 'Too many submissions from your connection. Wait a minute and try again. ' + FALLBACK };
      }
      return { ok: false, text: 'Your submission was not received. Try again, or ' + lowerFirst(FALLBACK) };
    }, function () {
      return { ok: false, text: 'We could not confirm your submission went through. Try again, or ' + lowerFirst(FALLBACK) };
    }).finally(function () {
      clearTimeout(timer);
    });
  }

  // Meta Pixel conversion, only after Philo accepted the lead. Event name
  // and the same eventID already sent as intake event_id: no form values
  // go to Meta. A blocked pixel must not break the form. Meta dedupes the
  // browser Lead against Philo's CAPI Lead when both share this ID.
  // GA4 generate_lead fires under the same conditions; form_id only, no PII.
  function trackLead(form, eventId) {
    if (form.getAttribute('data-ol-lead-tracked') === '1') return;
    form.setAttribute('data-ol-lead-tracked', '1');
    if (typeof fbq === 'function') {
      try {
        fbq('track', 'Lead', {}, { eventID: eventId });
      } catch (e) { /* ignore */ }
    }
    if (typeof gtag === 'function') {
      gtag('event', 'generate_lead', { form_id: form.id || 'form-driver-lead' });
    }
  }

  function newEventId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'ol-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function lowerFirst(text) {
    return text.charAt(0).toLowerCase() + text.slice(1);
  }

  function show(status, message) {
    status.textContent = message;
    status.hidden = false;
    status.focus();
  }
})();
