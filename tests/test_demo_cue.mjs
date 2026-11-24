// 離線 cue 的 DOM/timer/Web Audio 模擬，不代表實體聲光、影音或瀏覽器驗收。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../tools/demo-cue.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
assert.equal(scripts.length, 1, 'one inline script is expected');
const source = scripts[0][1];

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {resolve = yes; reject = no;});
  return {promise, resolve, reject};
}

function harness({resume, noAudio = false} = {}) {
  function target(initial = {}) {
    const listeners = new Map(), classes = new Set();
    return {
      textContent: '', disabled: false, checked: false, ...initial,
      addEventListener(type, callback) {
        const callbacks = listeners.get(type) || [];
        callbacks.push(callback); listeners.set(type, callbacks);
      },
      classList: {add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name)},
      listeners,
      dispatch(type) {return Promise.all((listeners.get(type) || []).map(callback => callback({type})));},
      click() {return this.disabled ? Promise.resolve([]) : this.dispatch('click');},
    };
  }
  const nodes = {
    '#fire': target(), '#cancel': target({disabled: true}), '#cue': target({textContent: 'READY'}),
    '#status': target(), '#sound': target(),
  };
  const document = target({hidden: false});
  document.querySelector = selector => {assert.ok(nodes[selector], selector);return nodes[selector];};
  const window = target(), timers = new Map(), contexts = [], tones = [], gains = [];
  let nextTimer = 0;
  class AudioContext {
    constructor() {this.currentTime = 17;this.destination = {};this.closeCalls = 0;this.resumeCalls = 0;contexts.push(this);}
    resume() {this.resumeCalls += 1;return resume ? resume() : Promise.resolve();}
    close() {this.closeCalls += 1;return Promise.resolve();}
    createOscillator() {
      const tone = {
        frequency: {value: 0}, connects: [], starts: [], stops: [], disconnects: 0, onended: null,
        connect(other) {this.connects.push(other);},
        start(at) {this.starts.push(at);}, stop(at) {this.stops.push(at);},
        disconnect() {this.disconnects += 1;},
      };
      tones.push(tone); return tone;
    }
    createGain() {
      const gain = {gain: {value: 0}, connects: [], disconnects: 0,
        connect(other) {this.connects.push(other);}, disconnect() {this.disconnects += 1;}};
      gains.push(gain); return gain;
    }
  }
  if (!noAudio) window.AudioContext = AudioContext;
  const context = vm.createContext({
    window, document,
    setTimeout(callback, delay) {const id = ++nextTimer;timers.set(id, {callback, delay});return id;},
    clearTimeout(id) {timers.delete(id);},
    // 即使未來程式意外新增這些 API，也要讓模擬立即失敗，而不是發送網路。
    fetch() {throw new Error('network forbidden in offline cue');},
    WebSocket() {throw new Error('network forbidden in offline cue');},
  });
  vm.runInContext(source, context, {filename: 'demo-cue.html:inline', timeout: 1000});
  return {
    nodes, document, window, timers, contexts, tones, gains,
    fire: () => nodes['#fire'].click(), cancel: () => nodes['#cancel'].click(),
    run(delay) {
      const matching = [...timers].filter(([, timer]) => timer.delay === delay);
      assert.equal(matching.length, 1, `exactly one timer with ${delay} ms delay`);
      const [id, timer] = matching[0];timers.delete(id);timer.callback();
    },
  };
}

test('offline cue creates exactly one numbered visual event after delay and releases reset timer', async () => {
  const h = harness();
  await h.fire();
  assert.equal(h.nodes['#cue'].textContent, 'READY');
  assert.equal(h.nodes['#fire'].disabled, true);
  assert.equal(h.nodes['#cancel'].disabled, false);
  assert.equal(h.timers.size, 1);
  await h.fire(); // 模擬 disabled button 不再送出 click。
  assert.equal(h.timers.size, 1);
  h.run(3000);
  assert.equal(h.nodes['#cue'].textContent, 'EVENT 1');
  assert.equal(h.nodes['#cue'].classList.contains('lit'), true);
  assert.match(h.nodes['#status'].textContent, /不是已量得/);
  assert.equal(h.tones.length, 0);
  h.run(1500);
  assert.equal(h.timers.size, 0);
  assert.equal(h.nodes['#cue'].classList.contains('lit'), false);
  assert.equal(h.nodes['#fire'].disabled, false);
  await h.fire();h.run(3000);
  assert.equal(h.nodes['#cue'].textContent, 'EVENT 2');
  await h.window.dispatch('pagehide');
});

test('cancel removes a pending cue and does not consume an event number', async () => {
  const h = harness();
  await h.fire();await h.cancel();
  assert.equal(h.timers.size, 0);
  assert.equal(h.nodes['#cue'].textContent, 'READY');
  assert.equal(h.nodes['#fire'].disabled, false);
  assert.equal(h.nodes['#cancel'].disabled, true);
  await h.fire();h.run(3000);
  assert.equal(h.nodes['#cue'].textContent, 'EVENT 1');
  await h.cancel();
  assert.equal(h.timers.size, 0);
});

test('background transition cancels pending/reset timers and foreground does not restart automatically', async () => {
  const h = harness();
  await h.fire();h.document.hidden = true;
  await h.document.dispatch('visibilitychange');
  assert.equal(h.timers.size, 0);
  assert.equal(h.nodes['#cue'].textContent, 'READY');
  assert.match(h.nodes['#status'].textContent, /背景/);
  h.document.hidden = false;await h.document.dispatch('visibilitychange');
  assert.equal(h.timers.size, 0);
  await h.fire();h.run(3000);
  assert.equal(h.timers.size, 1);
  h.document.hidden = true;await h.document.dispatch('visibilitychange');
  assert.equal(h.timers.size, 0);
  assert.equal(h.nodes['#cue'].classList.contains('lit'), false);
});

test('pagehide stops own tone, clears timers, closes its context and allows a fresh context later', async () => {
  const h = harness();h.nodes['#sound'].checked = true;
  await h.fire();h.run(3000);
  assert.equal(h.contexts.length, 1);
  assert.equal(h.tones.length, 1);
  const tone = h.tones[0], gain = h.gains[0], audio = h.contexts[0];
  assert.equal(tone.frequency.value, 880);
  assert.equal(gain.gain.value, .08);
  assert.deepEqual(tone.starts, [17]);
  assert.deepEqual(tone.stops, [17.12]);
  await h.window.dispatch('pagehide');
  assert.equal(h.timers.size, 0);
  assert.equal(audio.closeCalls, 1);
  assert.equal(tone.stops.length, 2);
  assert.equal(tone.disconnects, 1);
  assert.equal(h.nodes['#cue'].textContent, 'READY');
  // 模擬舊 audio graph 的 ended 回呼，只有該 tone/gain 被釋放。
  tone.onended();
  assert.equal(gain.disconnects, 1);
  await h.fire();
  assert.equal(h.contexts.length, 2);
  assert.equal(h.contexts[1].resumeCalls, 1);
  await h.window.dispatch('pagehide');
  assert.equal(h.contexts[1].closeCalls, 1);
});

test('cancel while AudioContext.resume is pending prevents later resolve from scheduling a cue', async () => {
  const waiting = deferred(), h = harness({resume: () => waiting.promise});
  h.nodes['#sound'].checked = true;
  const fire = h.fire();
  assert.equal(h.timers.size, 0);
  assert.equal(h.nodes['#fire'].disabled, true);
  await h.cancel();waiting.resolve();await fire;
  assert.equal(h.timers.size, 0);
  assert.equal(h.nodes['#cue'].textContent, 'READY');
  assert.equal(h.tones.length, 0);
  assert.equal(h.nodes['#fire'].disabled, false);
  await h.window.dispatch('pagehide');
});

test('pagehide while resume is pending prevents delayed activation and releases context', async () => {
  const waiting = deferred(), h = harness({resume: () => waiting.promise});
  h.nodes['#sound'].checked = true;
  const fire = h.fire();await h.window.dispatch('pagehide');waiting.resolve();await fire;
  assert.equal(h.contexts[0].closeCalls, 1);
  assert.equal(h.timers.size, 0);
  assert.equal(h.tones.length, 0);
  assert.equal(h.nodes['#fire'].disabled, false);
});

test('old resume rejection cannot cancel a newer visual-only cue', async () => {
  const waiting = deferred(), h = harness({resume: () => waiting.promise});
  h.nodes['#sound'].checked = true;
  const stale = h.fire();await h.cancel();
  h.nodes['#sound'].checked = false;await h.fire();
  waiting.reject(new Error('synthetic audio resume failure'));await stale;
  assert.equal(h.timers.size, 1);
  h.run(3000);
  assert.equal(h.nodes['#cue'].textContent, 'EVENT 1');
  assert.equal(h.tones.length, 0);
  await h.window.dispatch('pagehide');
});

test('ended callback for old tone never clears current tone after another event starts', async () => {
  const h = harness();h.nodes['#sound'].checked = true;
  await h.fire();h.run(3000);const first = h.tones[0];await h.cancel();
  await h.fire();h.run(3000);const current = h.tones[1];
  first.onended();
  assert.equal(current.disconnects, 0);
  await h.window.dispatch('pagehide');
  assert.equal(current.disconnects, 1);
  assert.equal(current.stops.length, 2);
  current.onended();assert.equal(h.gains[1].disconnects, 1);
  assert.equal(h.timers.size, 0);
});

test('missing Web Audio gives a visible error and visual-only cue remains usable', async () => {
  const h = harness({noAudio: true});h.nodes['#sound'].checked = true;
  await h.fire();
  assert.equal(h.timers.size, 0);
  assert.equal(h.nodes['#fire'].disabled, false);
  assert.match(h.nodes['#status'].textContent, /聲音無法啟用/);
  h.nodes['#sound'].checked = false;await h.fire();h.run(3000);
  assert.equal(h.nodes['#cue'].textContent, 'EVENT 1');
  await h.window.dispatch('pagehide');
});
