'use strict';

const path = require('path');
const assert = require('assert/strict');
const { safeStorage } = require('electron');

/**
 * Saved keys through the real preload, IPC, store and settings window: the
 * window never receives them, a blank field keeps them, and each
 * "Remove saved key" button clears only its own key.
 */
module.exports = async function checkSavedKeyControls(win, root, temp) {
  const { Store } = require(path.join(root, 'src/main/store'));
  const keys = { image: 'smoke-image-key-7101', voice: 'smoke-voice-key-7102', mail: 'smoke-mail-pass-7103' };
  const secret = /smoke-image-key|smoke-voice-key|smoke-mail-pass/;
  const js = (source) => win.webContents.executeJavaScript(source);
  const stored = () => new Store(temp, { secretStorage: safeStorage }).getSettings();
  const wait = async (source) => {
    for (let n = 0; n < 150; n++) { if (await js(source)) return; await new Promise((r) => setTimeout(r, 40)); }
    throw new Error(`Saved key UI did not reach expected state: ${source}`);
  };
  const reloadToSettings = async () => {
    await new Promise((resolve) => { win.webContents.once('did-finish-load', resolve); win.webContents.reload(); });
    await wait('!!document.querySelector(".library-view")');
    await js('document.querySelector(\'[data-view="settings"]\').click()');
    await wait('!!document.querySelector("#s-img-key")');
  };
  const removeButtons = () => js('document.querySelectorAll(".remove-saved-key").length');
  const confirmRemoval = async () => {
    await wait('!!document.querySelector("dialog[open]")');
    await js('[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === "Remove").click()');
    await wait('!document.querySelector("dialog[open]")');
  };
  const flags = async () => {
    const s = await js('window.api.getSettings()');
    return [s.images.geminiApiKeySet, s.audio.elevenApiKeySet, s.kindle.smtp.passSet];
  };

  const before = await js('window.api.getSettings()');
  try {
    await js(`window.api.saveSettings(${JSON.stringify({ images: { geminiApiKey: keys.image }, audio: { elevenApiKey: keys.voice },
      kindle: { method: 'smtp', smtp: { host: 'smtp.example.test', user: 'smoke', pass: keys.mail } } })})`);
    assert.deepEqual(await flags(), [true, true, true]);
    assert.doesNotMatch(JSON.stringify(await js('window.api.getSettings()')), secret);
    assert.equal(stored().images.geminiApiKey, keys.image);

    await reloadToSettings();
    assert.equal(await removeButtons(), 3, 'one Remove saved key button per saved key');
    const view = await js('document.documentElement.outerHTML + JSON.stringify([...document.querySelectorAll("input")].map(i => i.value))');
    assert.doesNotMatch(view, secret);
    assert.deepEqual(await js('["#s-img-key","#s-aud-key","#s-smtp-pass"].map(s => document.querySelector(s).value)'), ['', '', '']);

    // Saving with the fields left blank keeps every stored key.
    await js('[...document.querySelectorAll(".card")].find(c => c.textContent.includes("Gemini API key ·")).querySelector(".btn-primary").click()');
    await js('[...document.querySelectorAll(".card")].find(c => c.textContent.includes("Audiobook · ElevenLabs")).querySelector(".btn-primary").click()');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(await flags(), [true, true, true]);
    assert.deepEqual([stored().images.geminiApiKey, stored().audio.elevenApiKey, stored().kindle.smtp.pass], [keys.image, keys.voice, keys.mail]);

    // Each button removes only its own key.
    await js('document.querySelectorAll(".remove-saved-key")[0].click()');
    await confirmRemoval();
    await wait('document.querySelectorAll(".remove-saved-key").length === 2');
    assert.deepEqual(await flags(), [false, true, true]);
    assert.deepEqual([stored().images.geminiApiKey, stored().audio.elevenApiKey, stored().kindle.smtp.pass], ['', keys.voice, keys.mail]);

    // Cancelling the confirmation removes nothing.
    await js('document.querySelectorAll(".remove-saved-key")[0].click()');
    await wait('!!document.querySelector("dialog[open]")');
    await js('[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === "Cancel").click()');
    await wait('!document.querySelector("dialog[open]")');
    assert.deepEqual(await flags(), [false, true, true]);

    await js('document.querySelectorAll(".remove-saved-key")[0].click()');
    await confirmRemoval();
    await wait('document.querySelectorAll(".remove-saved-key").length === 1');
    await js('document.querySelectorAll(".remove-saved-key")[0].click()');
    await confirmRemoval();
    await wait('document.querySelectorAll(".remove-saved-key").length === 0');
    assert.deepEqual(await flags(), [false, false, false]);
    assert.deepEqual([stored().images.geminiApiKey, stored().audio.elevenApiKey, stored().kindle.smtp.pass], ['', '', '']);

    // Typing a key and saving stores it and empties the field.
    await js(`(() => { const i = document.querySelector("#s-img-key"); i.value = ${JSON.stringify(keys.image)}; })()`);
    await js('[...document.querySelectorAll(".card")].find(c => c.textContent.includes("Gemini API key ·")).querySelector(".btn-primary").click()');
    await wait('document.querySelectorAll(".remove-saved-key").length === 1');
    assert.equal(stored().images.geminiApiKey, keys.image);
    assert.doesNotMatch(await js('document.documentElement.outerHTML + JSON.stringify([...document.querySelectorAll("input")].map(i => i.value))'), secret);
  } finally {
    await js(`window.api.saveSettings(${JSON.stringify({ images: { geminiApiKey: null }, audio: { elevenApiKey: null },
      kindle: { method: before.kindle.method || 'mail', smtp: { host: before.kindle.smtp.host || '', user: before.kindle.smtp.user || '', pass: null } } })})`).catch(() => {});
    await new Promise((resolve) => { win.webContents.once('did-finish-load', resolve); win.webContents.reload(); });
    await wait('!!document.querySelector(".library-view")').catch(() => {});
  }
  console.log('  Saved key UI passed: no key in the window, blank keeps, Remove saved key clears only its own key, typed key replaces and empties the field.');
};
