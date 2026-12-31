/**
 * The field-kind classifier of content/content.js must agree with perception.ts's
 * computeFieldKind, element for element.
 *
 * content.js is a standalone classic script with no imports, so it carries its own copy of the
 * classifier. A copy that drifts from the original would make the screenshot mask and the text
 * path disagree about what a sensitive field is, so this test pins them together through the real
 * message path: the probe's focus.fieldKind (the content.js copy) against computeFieldKind called
 * the way perception.ts calls it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { computeFieldKind } from '../../src/content/perception.ts';

const CONTENT_SRC = fs.readFileSync(new URL('../../content/content.js', import.meta.url), 'utf8');

interface ParityListener {
  dispatch: (action: string, payload?: any) => Promise<any>;
}

function makeListener(): ParityListener {
  const document: any = {
    title: 'Form',
    body: { innerText: 'Form' },
    activeElement: null,
    documentElement: {},
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => null }),
    elementFromPoint: () => null,
  };
  const window: any = {
    location: { href: 'https://example.com/form' },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: () => ({}),
  };
  const chrome = { runtime: { onMessage: { addListener: (fn: any) => { (globalThis as any).__tarkParityListener = fn; } } } };
  new Function('window', 'document', 'chrome', CONTENT_SRC)(window, document, chrome);
  return {
    dispatch: (action: string, payload?: any) => new Promise((resolve) => {
      (globalThis as any).__tarkParityListener({ action, payload }, {}, (res: any) => resolve(res));
    }),
  };
}

function domEl(spec: { tag: string; attrs?: Record<string, string>; value?: string; editable?: boolean; labels?: Array<{ textContent: string }> }): any {
  const attrs = spec.attrs ?? {};
  const getAttribute = (name: string) => (name in attrs ? attrs[name] : null);
  return {
    tagName: spec.tag.toUpperCase(),
    nodeType: 1,
    id: attrs.id ?? '',
    get type() { return attrs.type ?? ''; },
    value: spec.value ?? '',
    disabled: false,
    readOnly: false,
    isContentEditable: spec.editable === true,
    getAttribute,
    closest: () => null,
    labels: spec.labels ?? null,
  };
}

// Every shape the classifier must tell apart: the three masked kinds by type, name, id and
// autocomplete, the unmasked kinds, and the non-input elements that have no kind at all.
const CASES: Array<{ name: string; spec: { tag: string; attrs?: Record<string, string>; value?: string; editable?: boolean; labels?: Array<{ textContent: string }> } }> = [
  { name: 'password by type', spec: { tag: 'input', attrs: { type: 'password' } } },
  { name: 'password by name', spec: { tag: 'input', attrs: { name: 'password' } } },
  { name: 'password by id', spec: { tag: 'input', attrs: { id: 'signupPasswort' } } },
  { name: 'card by name', spec: { tag: 'input', attrs: { name: 'cc-number' } } },
  { name: 'card by id', spec: { tag: 'input', attrs: { id: 'cardNumber' } } },
  { name: 'card cvv', spec: { tag: 'input', attrs: { name: 'cvv' } } },
  { name: 'card kreditkarte', spec: { tag: 'input', attrs: { name: 'kreditkarte' } } },
  { name: 'otp by autocomplete', spec: { tag: 'input', attrs: { autocomplete: 'one-time-code' } } },
  { name: 'otp by name', spec: { tag: 'input', attrs: { name: 'otpCode' } } },
  { name: 'otp by id', spec: { tag: 'input', attrs: { id: 'twofa-code' } } },
  { name: 'otp bare code name', spec: { tag: 'input', attrs: { name: 'code' } } },
  { name: 'otp api token', spec: { tag: 'input', attrs: { name: 'api_token' } } },
  { name: 'otp csrf token', spec: { tag: 'input', attrs: { id: 'csrfToken' } } },
  { name: 'otp verification code', spec: { tag: 'input', attrs: { name: 'verificationCode' } } },
  // A "code" name that names ordinary data must not become a masked field: a postal code, a
  // coupon code or a country code is fillable, and its form raises no confirmation card.
  { name: 'postcode is address', spec: { tag: 'input', attrs: { name: 'postcode' } } },
  { name: 'postal-code is address', spec: { tag: 'input', attrs: { name: 'postal-code' } } },
  { name: 'zip_code is address', spec: { tag: 'input', attrs: { id: 'zip_code' } } },
  { name: 'zipcode is address', spec: { tag: 'input', attrs: { name: 'zipcode' } } },
  { name: 'promo code is text', spec: { tag: 'input', attrs: { name: 'promo_code' } } },
  { name: 'coupon code is text', spec: { tag: 'input', attrs: { name: 'couponCode' } } },
  { name: 'area code is text', spec: { tag: 'input', attrs: { name: 'area_code' } } },
  { name: 'country code is text', spec: { tag: 'input', attrs: { name: 'country-code' } } },
  { name: 'currency code is text', spec: { tag: 'input', attrs: { name: 'currencyCode' } } },
  { name: 'sort code is text', spec: { tag: 'input', attrs: { name: 'sort_code' } } },
  { name: 'email by type', spec: { tag: 'input', attrs: { type: 'email' } } },
  { name: 'email by name', spec: { tag: 'input', attrs: { name: 'email' } } },
  { name: 'search by type', spec: { tag: 'input', attrs: { type: 'search' } } },
  { name: 'search by name', spec: { tag: 'input', attrs: { name: 'query' } } },
  { name: 'address by name', spec: { tag: 'input', attrs: { name: 'street' } } },
  { name: 'plain text', spec: { tag: 'input', attrs: { name: 'username' } } },
  { name: 'bare input', spec: { tag: 'input' } },
  { name: 'textarea plain', spec: { tag: 'textarea', attrs: { name: 'message' } } },
  { name: 'textarea password', spec: { tag: 'textarea', attrs: { name: 'password' } } },
  { name: 'textarea api token', spec: { tag: 'textarea', attrs: { name: 'api_token' } } },
  { name: 'textarea code editor', spec: { tag: 'textarea', attrs: { id: 'code' } } },
  { name: 'textarea card notes', spec: { tag: 'textarea', attrs: { name: 'card-notes' } } },
  { name: 'input card title', spec: { tag: 'input', attrs: { name: 'card-title' } } },
  { name: 'input source code', spec: { tag: 'input', attrs: { name: 'source_code' } } },
  { name: 'input card number', spec: { tag: 'input', attrs: { name: 'card_number' } } },
  { name: 'input standalone card', spec: { tag: 'input', attrs: { name: 'card' } } },
  { name: 'button has no kind', spec: { tag: 'button' } },
  { name: 'select has no kind', spec: { tag: 'select' } },
  { name: 'card by aria-label', spec: { tag: 'input', attrs: { name: 'number', 'aria-label': 'Card number' } } },
  { name: 'cvv by placeholder', spec: { tag: 'input', attrs: { name: 'x1', placeholder: 'CVV' } } },
  { name: 'otp by title', spec: { tag: 'input', attrs: { name: 'x2', title: 'One-time code' } } },
  { name: 'card by associated label', spec: { tag: 'input', attrs: { name: 'n' }, labels: [{ textContent: 'Credit Card' }] } },
  { name: 'contenteditable otp', spec: { tag: 'div', editable: true, attrs: { 'aria-label': 'Verification code' } } },
  { name: 'contenteditable code editor', spec: { tag: 'div', editable: true, attrs: { role: 'textbox', 'aria-label': 'Editor code' } } },
  { name: 'contenteditable numbered section code', spec: { tag: 'div', editable: true, attrs: { role: 'textbox', 'aria-label': 'Section 14 code' } } },
  { name: 'contenteditable digit otp', spec: { tag: 'div', editable: true, attrs: { 'aria-label': '6-digit code' } } },
  { name: 'role textbox card', spec: { tag: 'div', attrs: { role: 'textbox', 'aria-label': 'Card number' } } },
  { name: 'non-input button aria-label card stays undefined', spec: { tag: 'button', attrs: { 'aria-label': 'Card number' } } },
  { name: 'attribute_code is text', spec: { tag: 'input', attrs: { name: 'attribute_code' } } },
  { name: 'qualified filter attribute_code is text', spec: { tag: 'input', attrs: { name: 'attribute_code', id: 'attributeGrid_filter_attribute_code' } } },
  { name: 'bracketed filter attribute_code is text', spec: { tag: 'input', attrs: { name: 'filter[attribute_code]' } } },
  { name: 'dotted attribute.code is text', spec: { tag: 'input', attrs: { name: 'attribute.code' } } },
  { name: 'tax_code is text', spec: { tag: 'input', attrs: { name: 'tax_code' } } },
  { name: 'otp cross-attribute bare code', spec: { tag: 'input', attrs: { name: 'x2', placeholder: 'Code' } } },
  { name: 'otp code_input', spec: { tag: 'input', attrs: { name: 'code_input' } } },
  { name: 'otp auth.code', spec: { tag: 'input', attrs: { name: 'auth.code' } } },
  { name: 'otp attribute_code with enter code placeholder', spec: { tag: 'input', attrs: { name: 'attribute_code', placeholder: 'Enter code' } } },
  { name: 'checkbox name=code stays undefined', spec: { tag: 'input', attrs: { type: 'checkbox', name: 'code', id: 'id_707', value: 'bestsellers' } } },
  { name: 'checkbox show password stays undefined', spec: { tag: 'input', attrs: { type: 'checkbox', 'aria-label': 'Show password' } } },
  { name: 'checkbox remember_card stays undefined', spec: { tag: 'input', attrs: { type: 'checkbox', name: 'remember_card' } } },
  { name: 'radio payment_method card stays undefined', spec: { tag: 'input', attrs: { type: 'radio', name: 'payment_method', 'aria-label': 'Card number' } } },
  { name: 'submit verify code stays undefined', spec: { tag: 'input', attrs: { type: 'submit', value: 'Verify code' } } },
  { name: 'button card number stays undefined', spec: { tag: 'input', attrs: { type: 'button', value: 'Card number' } } },
  { name: 'reset password stays undefined', spec: { tag: 'input', attrs: { type: 'reset', value: 'Reset password' } } },
  { name: 'hidden csrf_token stays undefined', spec: { tag: 'input', attrs: { type: 'hidden', name: 'csrf_token', value: 'abc' } } },
  { name: 'file verification_doc stays undefined', spec: { tag: 'input', attrs: { type: 'file', name: 'verification_doc' } } },
  { name: 'image card alt stays undefined', spec: { tag: 'input', attrs: { type: 'image', alt: 'Pay with card' } } },
  { name: 'range code stays undefined', spec: { tag: 'input', attrs: { type: 'range', name: 'code' } } },
  { name: 'color card_color stays undefined', spec: { tag: 'input', attrs: { type: 'color', name: 'card_color' } } },
  { name: 'number otp_code stays otp', spec: { tag: 'input', attrs: { type: 'number', name: 'otp_code' } } },
  { name: 'tel cc-number stays cc', spec: { tag: 'input', attrs: { type: 'tel', name: 'cc-number' } } },
];

test('the content.js classifier matches perception.ts computeFieldKind on every case', async () => {  for (const { name, spec } of CASES) {
    const el = domEl(spec);
    const expected = computeFieldKind(el, spec.tag, (spec.attrs?.type ?? ''));
    const fixture = makeListener();
    await fixture.dispatch('EFFECT_PROBE_BEGIN');
    const originalActive = el;
    // The probe reads document.activeElement; re-run the script with this element focused.
    const document2: any = {
      title: 'Form',
      body: { innerText: 'Form' },
      activeElement: originalActive,
      documentElement: {},
      querySelectorAll: () => [],
      createTreeWalker: () => ({ nextNode: () => null }),
      elementFromPoint: () => null,
    };
    const window2: any = {
      location: { href: 'https://example.com/form' },
      scrollX: 0,
      scrollY: 0,
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: () => ({}),
    };
    const chrome2 = { runtime: { onMessage: { addListener: (fn: any) => { (globalThis as any).__tarkParityListener = fn; } } } };
    new Function('window', 'document', 'chrome', CONTENT_SRC)(window2, document2, chrome2);
    await (globalThis as any).__tarkParityListener({ action: 'EFFECT_PROBE_BEGIN' }, {}, () => {});
    const res: any = await new Promise((resolve) => {
      (globalThis as any).__tarkParityListener({ action: 'EFFECT_PROBE_END' }, {}, (r: any) => resolve(r));
    });
    const got = res?.detail?.focus?.fieldKind;
    assert.equal(got, expected, `case "${name}": content.js said ${JSON.stringify(got)}, perception.ts says ${JSON.stringify(expected)}`);
  }
});

// The kinds themselves, not only the agreement of the two copies: a "code" name that names
// ordinary data (a postal code, a coupon code) must stay fillable, while a field that can hold a
// secret the user must type stays masked. Hardcoded expectations, so a shared bug in both copies
// cannot pass.
const EXPECTED: Array<{ spec: { tag: string; attrs?: Record<string, string> }; kind: string | undefined; why: string }> = [
  { spec: { tag: 'input', attrs: { name: 'postcode' } }, kind: 'address', why: 'a postal code is address data, not a one-time code' },
  { spec: { tag: 'input', attrs: { name: 'postal-code' } }, kind: 'address', why: 'a hyphenated postal code is address data' },
  { spec: { tag: 'input', attrs: { id: 'zip_code' } }, kind: 'address', why: 'a zip code is address data' },
  { spec: { tag: 'input', attrs: { name: 'zipcode' } }, kind: 'address', why: 'a zip code is address data' },
  { spec: { tag: 'input', attrs: { name: 'promo_code' } }, kind: 'text', why: 'a coupon code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'couponCode' } }, kind: 'text', why: 'a coupon code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'area_code' } }, kind: 'text', why: 'a phone area code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'country-code' } }, kind: 'text', why: 'a country code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'currencyCode' } }, kind: 'text', why: 'a currency code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'sort_code' } }, kind: 'text', why: 'a bank sort code is fillable data, not a delivered secret' },
  { spec: { tag: 'input', attrs: { name: 'code' } }, kind: 'otp', why: 'a bare code field stays masked: it may hold a one-time code' },
  { spec: { tag: 'input', attrs: { name: 'api_token' } }, kind: 'otp', why: 'an API token is a secret' },
  { spec: { tag: 'input', attrs: { id: 'csrfToken' } }, kind: 'otp', why: 'a CSRF token is a secret' },
  { spec: { tag: 'input', attrs: { name: 'verificationCode' } }, kind: 'otp', why: 'a verification code is a delivered secret' },
  { spec: { tag: 'input', attrs: { autocomplete: 'one-time-code' } }, kind: 'otp', why: 'the standard one-time-code autocomplete stays masked' },
  // camelCase names must stay masked too: the classifier lowercases, so a boundary rule that
  // demands a separator would silently unmask the most common OTP naming there is.
  { spec: { tag: 'input', attrs: { name: 'otpCode' } }, kind: 'otp', why: 'camelCase OTP naming stays masked' },
  { spec: { tag: 'input', attrs: { name: '2faCode' } }, kind: 'otp', why: 'camelCase two-factor naming stays masked' },
  { spec: { tag: 'input', attrs: { name: 'mfaCode' } }, kind: 'otp', why: 'camelCase MFA naming stays masked' },
  { spec: { tag: 'input', attrs: { name: 'smsOtp' } }, kind: 'otp', why: 'camelCase SMS OTP naming stays masked' },
  { spec: { tag: 'input', attrs: { id: 'myOtp' } }, kind: 'otp', why: 'an otp suffix stays masked' },
  // A code the user receives by email is a one-time secret, even though the name says email.
  { spec: { tag: 'input', attrs: { name: 'email_code' } }, kind: 'otp', why: 'an emailed code is a secret' },
  { spec: { tag: 'input', attrs: { name: 'emailCode' } }, kind: 'otp', why: 'an emailed code is a secret' },
  { spec: { tag: 'input', attrs: { name: 'emailOtp' } }, kind: 'otp', why: 'an emailed OTP is a secret' },
  { spec: { tag: 'input', attrs: { type: 'email', name: 'login_email' } }, kind: 'email', why: 'a plain email field stays fillable' },
  // German place names are address data, not something else: the standalone rule for "ort" must
  // keep the compounds that carry it.
  { spec: { tag: 'input', attrs: { name: 'wohnort' } }, kind: 'address', why: 'a residence field is address data' },
  { spec: { tag: 'input', attrs: { name: 'geburtsort' } }, kind: 'address', why: 'a birthplace field is address data' },
];

test('the classifier kinds are right, not only agreed upon: benign code names stay fillable', async () => {
  for (const { spec, kind, why } of EXPECTED) {
    const el = domEl(spec);
    const got = computeFieldKind(el, spec.tag, spec.attrs?.type ?? '');
    assert.equal(got, kind, `${spec.attrs?.name || spec.attrs?.id || spec.attrs?.autocomplete || spec.tag}: ${why} (got ${JSON.stringify(got)})`);
  }
});

// Two more pinned kinds: a passcode is a secret, and a bare TAN field (German banking) is one too.
const EXPECTED_MORE: Array<{ spec: { tag: string; attrs?: Record<string, string> }; kind: string | undefined; why: string }> = [
  { spec: { tag: 'input', attrs: { name: 'passcode' } }, kind: 'otp', why: 'a passcode is a secret the user types in' },
  { spec: { tag: 'input', attrs: { name: 'tan' } }, kind: 'otp', why: 'a TAN is a one-time code the user types in' },
];

test('a passcode and a TAN field stay masked', async () => {
  for (const { spec, kind, why } of EXPECTED_MORE) {
    const el = domEl(spec);
    const got = computeFieldKind(el, spec.tag, spec.attrs?.type ?? '');
    assert.equal(got, kind, `${spec.attrs?.name}: ${why} (got ${JSON.stringify(got)})`);
  }
});

const CODE_AND_CARD_CASES: Array<{ spec: { tag: string; attrs?: Record<string, string> }; kind: string | undefined; why: string }> = [
  { spec: { tag: 'textarea', attrs: { id: 'code' } }, kind: 'text', why: 'a code editor textarea is fillable' },
  { spec: { tag: 'textarea', attrs: { name: 'source_code' } }, kind: 'text', why: 'a source code textarea is fillable' },
  { spec: { tag: 'textarea', attrs: { name: 'card-notes' } }, kind: 'text', why: 'a card notes textarea is not a credit card number' },
  { spec: { tag: 'textarea', attrs: { name: 'api_token' } }, kind: 'otp', why: 'an explicit API token textarea stays masked' },
  { spec: { tag: 'input', attrs: { name: 'card-title' } }, kind: 'text', why: 'a Kanban/Trello card title is fillable' },
  { spec: { tag: 'input', attrs: { name: 'flashcard' } }, kind: 'text', why: 'a flashcard input is fillable' },
  { spec: { tag: 'input', attrs: { name: 'source_code' } }, kind: 'text', why: 'a source code input is fillable' },
  { spec: { tag: 'input', attrs: { name: 'airport_code' } }, kind: 'text', why: 'an airport code input is fillable' },
  { spec: { tag: 'input', attrs: { id: 'code-editor' } }, kind: 'text', why: 'a code-editor input is fillable' },
  { spec: { tag: 'input', attrs: { name: 'card' } }, kind: 'cc', why: 'a standalone card input stays masked' },
  { spec: { tag: 'input', attrs: { name: 'card_number' } }, kind: 'cc', why: 'a card_number input stays masked' },
  { spec: { tag: 'input', attrs: { name: 'cc-name' } }, kind: 'cc', why: 'a WHATWG cc-name input stays masked' },
  { spec: { tag: 'input', attrs: { name: 'invite_code', autocomplete: 'one-time-code' } }, kind: 'otp', why: 'one-time-code autocomplete is never bypassed by a benign name' },
];

test('non-secret code/card fields stay fillable while real card and secret fields stay masked', () => {
  for (const { spec, kind, why } of CODE_AND_CARD_CASES) {
    const el = domEl(spec);
    const got = computeFieldKind(el, spec.tag, spec.attrs?.type ?? '');
    assert.equal(got, kind, `${spec.tag} ${JSON.stringify(spec.attrs)}: ${why} (got ${JSON.stringify(got)})`);
  }
});

test('C2: accessible labels, placeholders, titles, aria-labelledby and non-input holders classify accurately', () => {
  const lblNode = { textContent: 'Security code' };
  const docById: any = {
    getElementById: (id: string) => (id === 'lbl-cvc' ? lblNode : null),
    querySelector: (sel: string) => (sel === 'label[for="pan"]' ? { textContent: 'Card number' } : null),
  };
  const withDoc = (spec: Parameters<typeof domEl>[0]) => ({ ...domEl(spec), ownerDocument: docById });
  assert.equal(computeFieldKind(withDoc({ tag: 'input', attrs: { name: 'number', 'aria-label': 'Card number' } }), 'input', 'text'), 'cc');
  assert.equal(computeFieldKind(withDoc({ tag: 'input', attrs: { id: 'pan', name: 'n' } }), 'input', 'text'), 'cc');
  assert.equal(computeFieldKind(withDoc({ tag: 'input', attrs: { 'aria-labelledby': 'lbl-cvc' } }), 'input', 'text'), 'otp');
  assert.equal(computeFieldKind(withDoc({ tag: 'input', attrs: { placeholder: 'CVV' } }), 'input', 'text'), 'cc');
  assert.equal(computeFieldKind(withDoc({ tag: 'input', attrs: { title: 'One-time code' } }), 'input', 'text'), 'otp');
  assert.equal(computeFieldKind(withDoc({ tag: 'div', editable: true, attrs: { 'aria-label': 'Verification code' } }), 'div', ''), 'otp');
  assert.equal(computeFieldKind(withDoc({ tag: 'div', editable: true, attrs: { role: 'textbox', 'aria-label': 'Editor code' } }), 'div', ''), undefined);
  assert.equal(computeFieldKind(withDoc({ tag: 'div', editable: true, attrs: { role: 'textbox', 'aria-label': 'Section 14 code' } }), 'div', ''), undefined);
  assert.equal(computeFieldKind(withDoc({ tag: 'div', editable: true, attrs: { 'aria-label': 'Python code' } }), 'div', ''), undefined);
  assert.equal(computeFieldKind(withDoc({ tag: 'div', editable: true, attrs: { 'aria-label': 'Token counter' } }), 'div', ''), undefined);
  assert.equal(computeFieldKind(withDoc({ tag: 'div', editable: true, attrs: { 'aria-label': '6-digit code' } }), 'div', ''), 'otp');
  assert.equal(computeFieldKind(withDoc({ tag: 'div', editable: true, attrs: { 'aria-label': 'API token' } }), 'div', ''), 'otp');
  assert.equal(computeFieldKind(withDoc({ tag: 'div', attrs: { role: 'textbox', 'aria-label': 'Card number' } }), 'div', ''), 'cc');
  assert.equal(computeFieldKind(withDoc({ tag: 'button', attrs: { 'aria-label': 'Card number' } }), 'button', ''), undefined);
});

const BENIGN_DOMAIN_CODE_CASES: Array<{ spec: { tag: string; attrs?: Record<string, string> }; kind: string; why: string }> = [
  { spec: { tag: 'input', attrs: { name: 'attribute_code' } }, kind: 'text', why: 'attribute_code is a qualified domain code' },
  { spec: { tag: 'input', attrs: { name: 'attribute_code', id: 'attributeGrid_filter_attribute_code' } }, kind: 'text', why: 'each evidence piece has a domain qualifier before code' },
  { spec: { tag: 'input', attrs: { name: 'tax_code' } }, kind: 'text', why: 'tax_code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'store_code' } }, kind: 'text', why: 'store_code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'category_code' } }, kind: 'text', why: 'category_code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'gl_code' } }, kind: 'text', why: 'gl_code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'hs_code' } }, kind: 'text', why: 'hs_code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'carrier_code' } }, kind: 'text', why: 'carrier_code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'project_code' } }, kind: 'text', why: 'project_code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'locale_code' } }, kind: 'text', why: 'locale_code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'reason_code' } }, kind: 'text', why: 'reason_code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'dial_code' } }, kind: 'text', why: 'dial_code is fillable' },
  { spec: { tag: 'input', attrs: { name: 'filter[attribute_code]' } }, kind: 'text', why: 'bracketed attribute_code stays fillable' },
  { spec: { tag: 'input', attrs: { name: 'attribute.code' } }, kind: 'text', why: 'dotted attribute.code stays fillable' },
];

test('benign domain *_code fields classify as text when every code piece is domain-qualified', () => {
  for (const { spec, kind, why } of BENIGN_DOMAIN_CODE_CASES) {
    const el = domEl(spec);
    const got = computeFieldKind(el, spec.tag, spec.attrs?.type ?? '');
    assert.equal(got, kind, `${JSON.stringify(spec.attrs)}: ${why} (got ${JSON.stringify(got)})`);
  }
});

const OTP_SECURITY_REGRESSION_CASES: Array<{ spec: { tag: string; attrs?: Record<string, string> }; why: string }> = [
  { spec: { tag: 'input', attrs: { name: 'code' } }, why: 'bare name=code stays masked' },
  { spec: { tag: 'input', attrs: { name: 'code', id: 'input_1' } }, why: 'generic id cannot qualify bare name=code' },
  { spec: { tag: 'input', attrs: { name: 'x2', placeholder: 'Code' } }, why: 'cross-attribute join cannot qualify bare placeholder=Code' },
  { spec: { tag: 'input', attrs: { name: 'field_1', id: 'code' } }, why: 'generic name cannot qualify bare id=code' },
  { spec: { tag: 'input', attrs: { placeholder: 'Enter code' } }, why: 'generic prompt verb enter cannot qualify code' },
  { spec: { tag: 'input', attrs: { placeholder: 'Enter 6-digit code' } }, why: '6-digit code is an OTP' },
  { spec: { tag: 'input', attrs: { name: 'code_1' } }, why: 'numeric suffix code_1 is unqualified' },
  { spec: { tag: 'input', attrs: { name: 'code_input' } }, why: 'code_input must not be treated as a code editor' },
  { spec: { tag: 'input', attrs: { name: 'reset_code' } }, why: 'reset_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'recovery_code' } }, why: 'recovery_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'backup_code' } }, why: 'backup_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'auth_code' } }, why: 'auth_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'auth.code' } }, why: 'auth.code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'login_code' } }, why: 'login_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'confirmation_code' } }, why: 'confirmation_code is a security code' },
  { spec: { tag: 'input', attrs: { name: '2fa_code' } }, why: '2fa_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'mfa_code' } }, why: 'mfa_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'totp_code' } }, why: 'totp_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'sms_code' } }, why: 'sms_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'email_code' } }, why: 'email_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'device_code' } }, why: 'device_code is a security code' },
  { spec: { tag: 'input', attrs: { name: 'attribute_code', autocomplete: 'one-time-code' } }, why: 'one-time-code autocomplete overrides benign name' },
  { spec: { tag: 'input', attrs: { name: 'attribute_code', placeholder: 'Enter code' } }, why: 'unqualified placeholder forces fail-closed to otp' },
  { spec: { tag: 'input', attrs: { name: 'promo_code', placeholder: 'Code' } }, why: 'bare Code in another attribute forces fail-closed to otp' },
  { spec: { tag: 'input', attrs: { name: 'reset_code', id: 'promo_code' } }, why: 'explicit security code overrides benign qualifier in another attribute' },
  { spec: { tag: 'input', attrs: { name: 'auth.code', id: 'store_code' } }, why: 'dotted auth.code overrides benign qualifier in another attribute' },
];

test('security-regression guards: bare, generic, and explicit OTP/security code fields stay masked as otp', () => {
  for (const { spec, why } of OTP_SECURITY_REGRESSION_CASES) {
    const el = domEl(spec);
    const got = computeFieldKind(el, spec.tag, spec.attrs?.type ?? '');
    assert.equal(got, 'otp', `${JSON.stringify(spec.attrs)}: ${why} (got ${JSON.stringify(got)})`);
  }
});

test('all 10 non-text input types return undefined while text/omitted/number/tel/password/contenteditable keep masked kinds', () => {
  const nonTextSpecs: Array<{ tag: string; attrs?: Record<string, string>; value?: string }> = [
    { tag: 'input', attrs: { type: 'checkbox', name: 'code', id: 'id_707' }, value: 'bestsellers' },
    { tag: 'input', attrs: { type: 'checkbox', 'aria-label': 'Show password' } },
    { tag: 'input', attrs: { type: 'checkbox', name: 'remember_card' } },
    { tag: 'input', attrs: { type: 'radio', name: 'payment_method', 'aria-label': 'Card number' } },
    { tag: 'input', attrs: { type: 'submit', value: 'Verify code' } },
    { tag: 'input', attrs: { type: 'button', value: 'Card number' } },
    { tag: 'input', attrs: { type: 'reset', value: 'Reset password' } },
    { tag: 'input', attrs: { type: 'hidden', name: 'csrf_token', value: 'abc' } },
    { tag: 'input', attrs: { type: 'file', name: 'verification_doc' } },
    { tag: 'input', attrs: { type: 'image', alt: 'Pay with card' } },
    { tag: 'input', attrs: { type: 'range', name: 'code' } },
    { tag: 'input', attrs: { type: 'color', name: 'card_color' } },
  ];
  for (const spec of nonTextSpecs) {
    const el = domEl(spec);
    assert.equal(computeFieldKind(el, 'input', spec.attrs?.type ?? ''), undefined, `explicit type ${spec.attrs?.type}`);
    assert.equal(computeFieldKind(el, 'input', ''), undefined, `empty type arg fallback ${spec.attrs?.type}`);
  }

  assert.equal(computeFieldKind(domEl({ tag: 'input', attrs: { type: 'text', name: 'otp_code' } }), 'input', 'text'), 'otp');
  assert.equal(computeFieldKind(domEl({ tag: 'input', attrs: { name: 'code' } }), 'input', ''), 'otp');
  assert.equal(computeFieldKind(domEl({ tag: 'input', attrs: { type: 'number', name: 'otp_code' } }), 'input', 'number'), 'otp');
  assert.equal(computeFieldKind(domEl({ tag: 'input', attrs: { type: 'tel', name: 'cc-number' } }), 'input', 'tel'), 'cc');
  assert.equal(computeFieldKind(domEl({ tag: 'input', attrs: { type: 'password' } }), 'input', 'password'), 'password');
  assert.equal(computeFieldKind(domEl({ tag: 'div', editable: true, attrs: { 'aria-label': 'Verification code' } }), 'div', ''), 'otp');
});
