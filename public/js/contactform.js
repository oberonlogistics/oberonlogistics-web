'use strict';

// General contact (home and /carriers/) posts to the Philo intake form of
// funnel "Website Inquiry" (#43), which notifies info@. Only a 2xx answer
// shows a thank-you. Any other answer, an error or a timeout falls back to a
// mailto draft and a tel: link, and says nothing was received.
(function () {
  var INTAKE_URL = 'https://philo.oberonlogistics.com/api/intake/e687e2bead19a7a9f6139aa504edd7d17a1170a1681ed43c';
  var TIMEOUT_MS = 20000;
  var PHONE_HREF = 'tel:+13072228150';
  var PHONE_TEXT = '+1 (307) 222-8150';
  var INBOX = {
    info: 'info@oberonlogistics.com'
  };
  // Mail apps drop very long mailto URLs, so the draft is shortened to fit.
  var MAX_MAILTO_LENGTH = 1800;

  var form = document.querySelector('#form-lead');
  if (!form) return;
  // Own validation while this script is running so the in-page note shows
  // on phones, where the browser's bubble is easy to miss. With the script
  // absent, the required attributes still block an empty submit.
  form.noValidate = true;

  ['name', 'phone'].forEach(function (fieldName) {
    var input = form.elements.namedItem(fieldName);
    if (!input || !input.addEventListener) return;
    input.addEventListener('input', function () {
      input.setCustomValidity('');
    });
  });

  var button = form.querySelector('button[type="submit"]');
  var sending = false;

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (sending) return;
    if (!fieldsAreValid(form)) {
      showProblem(form, validationMessage(form));
      return;
    }
    var fields = readFields(form);
    sending = true;
    if (button) button.disabled = true;
    showSending(form);
    send(payloadFor(form, fields)).then(function (outcome) {
      if (outcome === 'ok') {
        // Philo may 2xx honeypot spam; skip GA4 so it matches a real lead.
        var honeypot = valueOf(form, '_hp').trim() !== '';
        form.reset();
        showThanks(form);
        if (!honeypot && typeof gtag === 'function') {
          gtag('event', 'generate_lead', { form_id: form.id || 'form-lead' });
        }
        return;
      }
      var email = inboxEmail(form);
      showHandoff(form, email, buildMailto(email, fields), outcome);
    }).finally(function () {
      sending = false;
      if (button) button.disabled = false;
    });
  });

  // Flat on purpose: Philo maps name/email/phone to columns and keeps every
  // other top-level key in the lead's `fields`.
  function payloadFor(formEl, fields) {
    var payload = {
      name: fields.name.trim(),
      email: fields.email.trim(),
      phone: fields.phone.trim(),
      message: fields.message.trim(),
      source_form: String(formEl.getAttribute('data-source-form') || ''),
      _hp: valueOf(formEl, '_hp')
    };
    // First-touch UTM / click IDs / referrer / landing for Philo only
    // (ADR-0018 top-level intake keys). Never sent to Meta or GA4.
    if (window.__olAttribution && typeof window.__olAttribution.applyTo === 'function') {
      try { window.__olAttribution.applyTo(payload); } catch (e) { /* ignore */ }
    }
    return payload;
  }

  // Resolves to 'ok' (2xx), 'busy' (429) or 'failed' (anything else).
  function send(payload) {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = controller && setTimeout(function () { controller.abort(); }, TIMEOUT_MS);
    return fetch(INTAKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined
    }).then(function (response) {
      if (response.ok) return 'ok';
      return response.status === 429 ? 'busy' : 'failed';
    }, function () {
      return 'failed';
    }).finally(function () {
      clearTimeout(timer);
    });
  }

  function inboxEmail(formEl) {
    var key = String(formEl.getAttribute('data-lead-inbox') || 'info').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(INBOX, key) ? INBOX[key] : INBOX.info;
  }

  function valueOf(formEl, fieldName) {
    var input = formEl.elements.namedItem(fieldName);
    if (!input || !('value' in input)) return '';
    return String(input.value);
  }

  function fieldsAreValid(formEl) {
    [
      ['name', 'Enter your name.'],
      ['phone', 'Enter your phone number.']
    ].forEach(function (pair) {
      var input = formEl.elements.namedItem(pair[0]);
      if (!input || !input.setCustomValidity) return;
      input.setCustomValidity(String(input.value || '').trim() ? '' : pair[1]);
    });
    if (formEl.checkValidity()) return true;
    var invalid = formEl.querySelector(':invalid');
    if (invalid && typeof invalid.focus === 'function') invalid.focus();
    return false;
  }

  function validationMessage(formEl) {
    if (!valueOf(formEl, 'name').trim()) return 'Enter your name. Nothing was sent.';
    if (!valueOf(formEl, 'phone').trim()) return 'Enter your phone number. Nothing was sent.';
    var email = formEl.elements.namedItem('email');
    if (email && email.checkValidity && !email.checkValidity()) {
      return 'Enter a valid email address, or leave it blank. Nothing was sent.';
    }
    return 'Check the highlighted fields. Nothing was sent.';
  }

  function readFields(formEl) {
    return {
      name: valueOf(formEl, 'name'),
      email: valueOf(formEl, 'email'),
      phone: valueOf(formEl, 'phone'),
      message: valueOf(formEl, 'message')
    };
  }

  function oneLine(value) {
    return String(value || '').replace(/[\r\n]+/g, ' ').trim();
  }

  function formatBody(fields) {
    var lines = [
      'Name: ' + oneLine(fields.name),
      'Email: ' + (oneLine(fields.email) || '(not provided)'),
      'Phone: ' + oneLine(fields.phone)
    ];
    var memo = String(fields.message || '').replace(/\r\n/g, '\n').trim();
    if (memo) lines.push('', 'Message:', memo);
    return lines.join('\n');
  }

  // encodeURIComponent, not URLSearchParams: mailto needs %20, not +.
  function mailtoUrl(email, subject, body) {
    return 'mailto:' + email +
      '?subject=' + encodeURIComponent(subject) +
      '&body=' + encodeURIComponent(body);
  }

  function buildMailto(email, fields) {
    var subject = 'Website inquiry - Oberon Logistics';
    var exact = mailtoUrl(email, subject, formatBody(fields));
    if (exact.length <= MAX_MAILTO_LENGTH) return exact;

    var note = '\n\n[Draft shortened so the email link can open. Paste anything missing, then send the email yourself.]';
    var base = {
      name: oneLine(fields.name).slice(0, 200),
      email: oneLine(fields.email).slice(0, 200),
      phone: oneLine(fields.phone).slice(0, 80)
    };
    var memo = String(fields.message || '').replace(/\r\n/g, '\n').trim();
    // Always try the shortened name/email/phone at least once, even with an
    // empty memo, before falling back to the generic draft.
    var keep = memo.length;
    while (true) {
      keep = Math.max(0, keep - 200);
      var shortened = memo.slice(0, keep).trim() + note;
      var url = mailtoUrl(email, subject, formatBody({
        name: base.name,
        email: base.email,
        phone: base.phone,
        message: shortened
      }));
      if (url.length <= MAX_MAILTO_LENGTH) return url;
      if (keep === 0) break;
    }
    return mailtoUrl(
      email,
      subject,
      'Please include your name, phone, and message in this email before you send it.'
    );
  }

  function statusNode(formEl) {
    var el = formEl.querySelector('[data-lead-status]');
    if (el) return el;
    el = document.createElement('div');
    el.setAttribute('data-lead-status', '');
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.tabIndex = -1;
    formEl.appendChild(el);
    return el;
  }

  function link(href, text) {
    var anchor = document.createElement('a');
    anchor.href = href;
    // text-dark is !important, so it stays readable inside #contact-us,
    // which otherwise paints every link light green and white on hover.
    anchor.className = 'text-dark text-decoration-underline';
    anchor.textContent = text;
    return anchor;
  }

  function contactParagraph(email, href) {
    var p = document.createElement('p');
    p.className = 'mb-0';
    p.append('Email ');
    p.append(link(href, email));
    p.append(' or call ');
    p.append(link(PHONE_HREF, PHONE_TEXT));
    p.append('.');
    return p;
  }

  function openStatus(formEl) {
    var status = statusNode(formEl);
    if (!status.hasAttribute('tabindex')) status.tabIndex = -1;
    status.classList.add('alert', 'alert-light', 'text-dark', 'text-start', 'mt-3', 'mb-0');
    // Not replaceChildren: it is missing in Safari < 14 and Chrome < 86.
    status.textContent = '';
    status.hidden = false;
    return status;
  }

  function showProblem(formEl, message) {
    var status = openStatus(formEl);
    var lead = document.createElement('p');
    lead.className = 'mb-2';
    lead.textContent = message;
    status.append(lead, contactParagraph(inboxEmail(formEl), 'mailto:' + inboxEmail(formEl)));
  }

  function showSending(formEl) {
    openStatus(formEl).textContent = 'Sending…';
  }

  function showThanks(formEl) {
    var status = openStatus(formEl);
    status.textContent = 'Thank you. We received your message and will be in touch.';
    status.focus();
  }

  function showHandoff(formEl, email, mailto, outcome) {
    var status = openStatus(formEl);
    var lead = document.createElement('p');
    lead.className = 'mb-2';
    lead.textContent = outcome === 'busy'
      ? 'Too many messages from your connection, so we did not receive this one. Wait a minute and try again, or reach us directly.'
      : 'We could not confirm your message went through, so we may not have received it. Try again, or reach us directly.';

    var contact = contactParagraph(email, mailto);
    contact.className = 'mb-2';

    var draft = document.createElement('p');
    draft.className = 'mb-0';
    draft.textContent = 'The email link opens a draft in your mail app with what you typed. You still need to send that email. We have not received it.';

    status.append(lead, contact, draft);
    status.focus();
  }
})();
