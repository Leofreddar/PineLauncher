const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { onlineId } = require('./catalog.cjs');
const { sessionId } = require('./download.cjs');
const { DownloadEstimate } = require('./download-estimate.cjs');

const activePhases = new Set(['queued', 'connecting', 'downloading', 'checking', 'extracting', 'cancelling', 'running-setup', 'installing']);
const resumablePhases = new Set(['queued', 'connecting', 'downloading', 'checking', 'extracting']);
const pausablePhases = new Set(['queued', 'connecting', 'downloading']);
const cancellablePhases = new Set([...pausablePhases, 'checking', 'extracting']);
const clearablePhases = new Set(['cancelled', 'failed', 'done', 'files-only']);

class DownloadControl {
  #listeners = new Set();
  #resume;
  #gate;
  #abort = new AbortController();

  get paused() { return Boolean(this.#gate); }
  get signal() { return this.#abort.signal; }

  cancel() {
    this.#abort.abort(new Error('Download cancelled.'));
    this.setPaused(false);
  }

  setPaused(paused) {
    if (paused === this.paused) return;
    if (paused) this.#gate = new Promise(resolve => { this.#resume = resolve; });
    else {
      this.#gate = null;
      this.#resume();
    }
    for (const listener of this.#listeners) listener(paused);
  }

  async wait() {
    while (this.#gate) await this.#gate;
    this.signal.throwIfAborted();
  }

  listen(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

}

class DownloadManager {
  #records = new Map();
  #ready = new Map();
  #waiting = [];
  #lanes = new Map();
  #writing = Promise.resolve();
  #dismissed = new Set();
  #sleeping = false;
  #uninstalling = new Set();

  constructor(file, queue, notify, installer) {
    this.file = file;
    this.queue = queue;
    this.notify = notify;
    this.installer = installer;
  }

  async load() {
    const history = await fs.readFile(this.file, 'utf8').then(JSON.parse).catch(() => []);
    const saved = Array.isArray(history) ? history : history?.records;
    if (!Array.isArray(saved)) return;
    for (const id of Array.isArray(history?.dismissed) ? history.dismissed : []) if (sessionId.test(id)) this.#dismissed.add(id);
    for (const item of saved.slice(0, 1060)) {
      if (!sessionId.test(item?.session) || !onlineId.test(item?.game?.id) || typeof item.game.title !== 'string' ||
          typeof item.game.page !== 'string' || typeof item.providerId !== 'string') continue;
      const { control, progress, restartOnWake, ...record } = item;
      if (item.installedSession && sessionId.test(item.installedSession)) {
        this.#ready.set(item.installedSession, item.game);
      }
      if (item.phase === 'done') this.#ready.set(item.session, item.game);
      if (item.phase === 'cancelling') {
        await this.queue.discard?.(item.session).catch(() => {});
        Object.assign(record, { phase: 'cancelled', paused: false, needsVerification: false });
      } else if (resumablePhases.has(item.phase) || (item.phase === 'failed' && !item.extracted && !item.setup &&
        item.message === 'Interrupted when PineLauncher closed. Retry to continue.')) Object.assign(record, {
        phase: 'queued', message: '', needsVerification: false
      }); else if (activePhases.has(item.phase)) Object.assign(record, {
        phase: 'failed', message: 'Interrupted when PineLauncher closed. Retry to continue.', paused: false
      });
      this.#records.set(item.game.id, record);
    }
  }

  restore(resolve) {
    for (const record of [...this.#records.values()].sort((a, b) => (a.queueOrder ?? a.at) - (b.queueOrder ?? b.at))) {
      if (record.phase !== 'queued' || record.control) continue;
      const source = resolve(record.game, record.providerId);
      if (!source) {
        this.#failed(record, new Error('Enable this download’s source to resume it.'));
        continue;
      }
      record.control = new DownloadControl();
      record.control.setPaused(Boolean(record.paused) || this.#sleeping);
      this.#waiting.push({ record, source });
    }
    this.#changed();
    this.#schedule();
  }

  setSleeping(sleeping) {
    this.#sleeping = sleeping;
    for (const record of this.#records.values()) {
      if (sleeping && ['connecting', 'downloading'].includes(record.phase)) record.restartOnWake = true;
      record.control?.setPaused(sleeping || Boolean(record.paused || this.#waiting.some(task => task.parked && task.record === record)));
    }
    this.#changed();
    this.#schedule();
  }

  snapshot() {
    return [...this.#records.values()].sort((a, b) => b.at - a.at)
      .map(({ control, ...record }) => ({ ...record, canPause: Boolean(control) && pausablePhases.has(record.phase),
        canCancel: Boolean(control) && cancellablePhases.has(record.phase), canUninstall: this.canUninstall(record.game.id),
        canClear: clearablePhases.has(record.phase) &&
          !this.canUninstall(record.game.id) }));
  }

  game(id) { return this.#records.get(id)?.game; }
  sourceForFile(file) { return this.#ready.get(this.queue.sessionForFile(file)); }
  record(id) { return this.#records.get(id); }
  canUninstall(id) {
    const record = this.record(id);
    return !!record && !record.update && !record.localId && !activePhases.has(record.phase) &&
      Boolean(record.archiveReceived || record.setup || record.extracted);
  }
  hasActive(id) { return activePhases.has(this.record(id)?.phase); }

  async reusable(excluded) {
    const records = [...this.#records.values()].filter(record => record.phase === 'done' && record.game.page && !excluded.has(record.game.id));
    return (await Promise.all(records.map(async record => await this.queue.requireExtracted(record.session)
      .then(() => record.game.id, () => null)))).filter(Boolean);
  }

  async reuse(id) {
    const record = this.record(id);
    if (record?.phase !== 'done' || this.#uninstalling.has(id)) return null;
    if (!(await this.queue.requireExtracted(record.session).catch(() => null))) return null;
    if (this.record(id) !== record || record.phase !== 'done' || this.#uninstalling.has(id)) return null;
    await this.#finalize(record);
    return record.phase === 'done' ? record.localId : null;
  }

  async forgetInstall(id, session, recycle) {
    const record = this.record(id);
    if (!record || activePhases.has(record.phase) || record.installedSession !== session) return;
    if (record.session === session) await this.queue.discard(session, recycle);
    else {
      await this.queue.discard(record.session, recycle);
      await this.queue.discard(session, recycle);
    }
    this.#ready.delete(session);
    this.#dismissed.add(session);
    this.#records.delete(id);
    this.#changed();
    await this.flush();
  }
  get working() { return !this.#sleeping && this.#lanes.size > 0 && [...this.#records.values()].some(record =>
    ['connecting', 'downloading', 'checking', 'extracting'].includes(record.phase) && !record.paused && !record.needsVerification); }
  get hasBackgroundWork() {
    return [...this.#records.values()].some(record => activePhases.has(record.phase) && record.phase !== 'queued');
  }
  flush() { return this.#writing; }

  #changed(persist = true) {
    const records = this.snapshot();
    this.notify?.(records);
    if (!persist) return;
    const current = records.filter(record => !clearablePhases.has(record.phase));
    const past = records.filter(record => clearablePhases.has(record.phase)).slice(0, 60);
    const json = JSON.stringify({ records: [...current, ...past].map(({ progress, canPause, canCancel, canClear, canUninstall, restartOnWake, ...record }) => record),
      dismissed: [...this.#dismissed] });
    this.#writing = this.#writing.then(async () => {
      const temporary = this.file + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temporary, json, { flag: 'wx', flush: true });
        await fs.rename(temporary, this.file);
      } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
    }).catch(error => console.error('Download history write failed:', error.message));
  }

  #transition(record, phase, message = '') {
    Object.assign(record, { phase, message, progress: null, operationPercent: undefined, needsVerification: false });
    this.#changed();
  }

  enqueue(game, source, afterCurrent = false) {
    const prior = this.#records.get(game.id);
    if (this.#uninstalling.has(game.id)) throw new Error('Wait for uninstall to finish.');
    if (prior && (activePhases.has(prior.phase) || prior.setup || prior.phase === 'choose-target' ||
        prior.phase === 'failed' && prior.extracted)) return this.snapshot();
    const session = prior?.phase === 'failed' ? prior.session : 'dl-' + randomUUID().replace(/-/g, '');
    const record = {
      game: { id: game.id, title: game.title, page: game.page, cover: game.cover || game.screenshots?.[0], icon: game.icon, origin: 'web',
        provider: source.displayName, downloadSize: game.downloadSize, release: game.release, mirror: game.mirror },
      providerId: source.id, session, phase: 'queued', at: Date.now(), paused: false, afterCurrent,
      queueOrder: this.#waiting.reduce((last, item) => Math.max(last, (item.record.queueOrder ?? item.record.at) + 1), Date.now()),
      update: game.update === true || Boolean(prior?.installedSession), installedSession: prior?.installedSession,
      previousRelease: game.previousRelease,
      control: new DownloadControl()
    };
    this.#records.set(game.id, record);
    this.#waiting.push({ record, source });
    this.#changed();
    this.#schedule();
    return this.snapshot();
  }

  move(id, anchor, after) {
    if (id === anchor) return this.snapshot();
    const task = this.#waiting.find(item => item.record.game.id === id);
    const target = this.#waiting.find(item => item.record.game.id === anchor);
    if (!task || !target) throw new Error('Only queued downloads can be reordered.');
    this.#waiting.splice(this.#waiting.indexOf(task), 1);
    this.#waiting.splice(this.#waiting.indexOf(target) + Number(after === true), 0, task);
    const now = Date.now();
    this.#waiting.forEach(({ record }, index) => { record.queueOrder = now + index; });
    this.#changed();
    this.#schedule();
    return this.snapshot();
  }

  requeue(id) {
    const record = this.record(id);
    const task = this.#lanes.get(record?.session);
    if (!task || !['connecting', 'downloading'].includes(record.phase)) throw new Error('This transfer cannot move to the queue right now.');
    if (this.#lanes.size < 2 && !this.#waiting.some(item => !item.record.paused)) return this.snapshot();
    task.parked = true;
    record.afterCurrent = true;
    record.paused = false;
    record.queueOrder = this.#waiting.reduce((last, item) => Math.max(last, (item.record.queueOrder ?? item.record.at) + 1), Date.now());
    record.control.setPaused(true);
    this.#lanes.delete(record.session);
    this.#waiting.push(task);
    this.#transition(record, 'queued');
    this.#schedule();
    return this.snapshot();
  }

  startNow(id) {
    const index = this.#waiting.findIndex(task => task.record.game.id === id && task.record.phase === 'queued');
    if (index < 0) return this.snapshot();
    const [task] = this.#waiting.splice(index, 1);
    Object.assign(task.record, { afterCurrent: false, paused: false });
    task.record.control.setPaused(this.#sleeping || Boolean(task.parked));
    this.#waiting.unshift(task);
    const now = Date.now();
    this.#waiting.forEach(({ record }, order) => { record.queueOrder = now + order; });
    this.#changed();
    this.#schedule();
    return this.snapshot();
  }

  setPaused(id, paused) {
    const record = this.#records.get(id);
    if (!record?.control || !pausablePhases.has(record.phase)) throw new Error('This download cannot be paused at its current step.');
    record.paused = paused;
    const parked = this.#waiting.some(task => task.parked && task.record === record);
    record.control.setPaused(paused || this.#sleeping || parked);
    this.#changed();
    this.#schedule();
    return this.snapshot();
  }

  cancel(id) {
    const record = this.#records.get(id);
    if (!record?.control || !cancellablePhases.has(record.phase)) throw new Error('This download can no longer be cancelled.');
    const index = this.#waiting.findIndex(task => task.record === record);
    record.control.cancel();
    if (index >= 0 && !this.#waiting[index].parked) {
      this.#waiting.splice(index, 1);
      record.control = undefined;
      record.paused = false;
      this.#transition(record, 'cancelled');
      this.#schedule();
    } else this.#transition(record, 'cancelling');
    return this.snapshot();
  }

  async clear(id) {
    const record = this.#records.get(id);
    if (!record || !clearablePhases.has(record.phase) || this.canUninstall(id)) throw new Error('Finish setup or uninstall the download first.');
    if (record.providerId === 'legacy') this.#dismissed.add(record.session);
    this.#records.delete(id);
    this.#changed();
    await this.flush();
    return this.snapshot();
  }

  async uninstall(id, removeFiles, forget) {
    if (!this.canUninstall(id) || this.#uninstalling.has(id)) throw new Error('No unused download is available to uninstall.');
    const record = this.record(id);
    this.#uninstalling.add(id);
    try {
      await this.queue.discard(record.session, removeFiles);
      // An older interrupted record may still carry a setup name. Never recover discarded files.
      this.#dismissed.add(record.session);
      this.#records.delete(id);
      this.#changed();
      await forget(id);
      await this.flush();
    } finally { this.#uninstalling.delete(id); }
  }

  async setup(id) {
    const record = this.#records.get(id);
    if (this.#uninstalling.has(id) || !record?.setup || !['setup', 'failed'].includes(record.phase)) throw new Error('No setup is waiting for this game.');
    this.#transition(record, 'running-setup');
    const output = this.queue.outputFor(record.session);
    try {
      await this.queue.prepare({ id, session: record.session }, output,
        async setup => path.basename(setup) === record.setup);
      record.setup = undefined;
      record.extracted = true;
      await this.#finalize(record);
    } catch (error) {
      await this.#keepIncomplete(record, 'Game setup did not complete.');
      this.#failed(record, error);
    }
    return this.snapshot();
  }

  #schedule() {
    if (this.#sleeping) return;
    for (const task of [...this.#waiting]) {
      if (this.#lanes.size >= 4) break;
      if (task.record.phase !== 'queued' || task.record.paused || task.record.afterCurrent && this.#lanes.size) continue;
      const mirror = task.record.game.mirror;
      const siblings = [...this.#lanes.values()].filter(active => active.source.id === task.source.id);
      if (siblings.some(active => !mirror || !active.record.game.mirror)) continue;
      const sameMirror = mirror ? [...this.#lanes.values()].filter(active =>
        active.record.game.mirror?.toLowerCase() === mirror.toLowerCase()).length : 0;
      const capacity = task.source.simultaneousMirrors?.includes(mirror) ? 2 : 1;
      if (sameMirror >= capacity) continue;
      this.#waiting.splice(this.#waiting.indexOf(task), 1);
      this.#lanes.set(task.record.session, task);
      if (task.parked) {
        task.parked = false;
        this.#transition(task.record, 'connecting');
        task.record.control.setPaused(false);
      } else void this.#run(task);
    }
  }

  #failed(record, error) {
    record.paused = false;
    this.#transition(record, 'failed', error.message.slice(0, 330));
  }

  async #keepIncomplete(record, message) {
    if (record.update || !this.installer?.rememberPending) return;
    try {
      await this.installer.rememberPending(record.game, message);
      record.inLibrary = true;
    } catch (error) { console.error(error.message); }
  }

  #complete(record, localId) {
    if (record.received > 0) record.total = record.received;
    record.setup = undefined;
    record.installedSession = record.session;
    record.localId = localId;
    record.finishedAt = Date.now();
    this.#ready.set(record.session, record.game);
    this.#transition(record, 'done');
  }

  async #finalize(record, chosen) {
    if (!this.installer) return this.#complete(record);
    const installed = await this.installer.installedId?.(record.session);
    if (installed) return this.#complete(record, installed);
    this.#transition(record, 'installing');
    const root = await this.queue.requireExtracted(record.session);
    const targets = await this.installer.targets(root, record.game.title);
    if (!targets.length) {
      const message = 'No supported launch file was found in the extracted files.';
      await this.#keepIncomplete(record, message);
      return this.#transition(record, 'files-only', message);
    }
    const candidate = chosen ? targets.find(item => !path.relative(path.join(root, item.relative), chosen)) :
      targets.length === 1 || targets[0].score - targets[1].score >= 4 ? targets[0] : null;
    if (!candidate) return this.#transition(record, 'choose-target', chosen ?
      'Choose a supported game executable from the extracted folder.' : 'Choose which executable starts this game.');
    const localId = await this.installer.install({ ...record.game, session: record.session }, root, candidate);
    this.#complete(record, localId);
  }

  async install(id, chosen) {
    const record = this.#records.get(id);
    if (this.#uninstalling.has(id) || !record?.extracted || !['choose-target', 'failed'].includes(record.phase)) {
      throw new Error('No extracted download is waiting for installation.');
    }
    try { await this.#finalize(record, chosen); } catch (error) { this.#failed(record, error); }
    return this.snapshot();
  }

  async finishPrevious() {
    for (const old of await this.queue.legacyReady()) {
      if (this.#records.has(old.session) || this.#dismissed.has(old.session)) continue;
      this.#records.set(old.session, { game: { id: old.session, title: old.title || 'Recovered game', page: '', origin: 'web' },
        session: old.session, phase: 'done', providerId: 'legacy', at: Date.now() });
    }
    for (const record of this.#records.values()) {
      if (record.phase === 'failed' && !record.inLibrary && record.game.page && (record.archiveReceived || record.setup || record.extracted)) {
        await this.#keepIncomplete(record, 'The downloaded game could not be prepared.');
        if (record.inLibrary) this.#changed();
      }
      if (record.phase !== 'done' || record.localId) continue;
      record.extracted = true;
      try { await this.#finalize(record); } catch (error) { this.#failed(record, error); }
    }
  }

  async #run(task) {
    const { record, source } = task;
    this.#transition(record, 'connecting');
    const game = { ...record.game, session: record.session, previousRelease: record.previousRelease, update: record.update };
    const estimate = new DownloadEstimate();
    const stopListening = record.control.listen(() => {
      estimate.reset();
      if (record.progress) {
        const { validUntil, eta, rate, ...counts } = record.progress;
        record.progress = counts;
      }
    });
    try {
      await this.flush();
      record.control.signal.throwIfAborted();
      const installed = await this.installer?.installedId?.(record.session);
      if (installed) return this.#complete(record, installed);
      const output = await this.queue.download(game, source, record.control, (event) => {
        if (record.control.signal.aborted || task.parked) return;
        const phase = event.phase || (event.message ? 'connecting' : 'downloading');
        if (phase === 'checking') {
          record.archiveReceived = true;
          record.game.release = event.release || '';
        }
        const changedPhase = phase !== record.phase || Boolean(event.needsVerification) !== Boolean(record.needsVerification);
        record.needsVerification = Boolean(event.needsVerification);
        if (phase === 'connecting' && changedPhase) estimate.reset();
        if (['connecting', 'checking', 'extracting'].includes(phase)) record.progress = null;
        else if (!event.message) {
          record.received = event.overallBytes;
          record.total = event.overallTotal;
          record.progress = { ...event, ...(!record.paused ? estimate.update(event.overallBytes, event.overallTotal) : {}) };
        }
        record.phase = phase;
        record.message = event.message || '';
        record.operationPercent = Number.isInteger(event.operationPercent) ? event.operationPercent : undefined;
        this.#changed(changedPhase);
      });
      await record.control.wait();
      const setup = await this.queue.findSetup(output);
      await record.control.wait();
      if (setup) {
        record.setup = path.basename(setup);
        await this.#keepIncomplete(record, 'Setup needed');
        this.#transition(record, 'setup');
      } else {
        await this.queue.prepare(game, output, async () => false);
        await record.control.wait();
        record.extracted = true;
        await this.#finalize(record);
      }
    } catch (error) {
      if (record.control.signal.aborted) {
        await this.queue.discard?.(record.session).catch(() => {});
        this.#transition(record, 'cancelled');
      } else {
        if (record.restartOnWake) this.#transition(record, 'queued');
        else {
          if (record.archiveReceived) await this.#keepIncomplete(record, 'The downloaded game could not be prepared.');
          this.#failed(record, error);
        }
      }
    } finally {
      stopListening();
      delete record.restartOnWake;
      if (task.parked) {
        const index = this.#waiting.indexOf(task);
        if (index >= 0) this.#waiting.splice(index, 1);
      }
      if (record.phase === 'queued') this.#waiting.push({ record, source });
      else {
        record.control = undefined;
        record.paused = false;
      }
      this.#lanes.delete(record.session);
      this.#schedule();
    }
  }
}

module.exports = { DownloadManager, DownloadControl };
