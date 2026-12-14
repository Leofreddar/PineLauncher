class MirrorUnavailableError extends Error {
  constructor(status) {
    super(status ? 'The file is unavailable (HTTP ' + status + ').' : 'The host reports that the file is unavailable.');
    this.name = 'MirrorUnavailableError';
  }
}

async function checkMultipart(offer, check, signal) {
  for (let offset = 0; offset < offer.length; offset += 3) {
    signal?.throwIfAborted();
    const batch = new AbortController();
    const probeSignal = signal ? AbortSignal.any([signal, batch.signal]) : batch.signal;
    try {
      await Promise.all(offer.slice(offset, offset + 3).map(async part => {
        try {
          await check(part, probeSignal);
        } catch (error) {
          if (error instanceof MirrorUnavailableError) {
            throw new Error('Part ' + part.number + ' is unavailable. ' + error.message);
          }
          signal?.throwIfAborted();
        }
      }));
    } finally { batch.abort(); }
  }
}

async function raceMirrors(ordered, control, attempt, { parallel, saved, report, fatal }) {
  const pending = [...ordered];
  const failures = [];
  while (pending.length) {
    await control?.wait();
    const offers = [pending.shift()];
    if (parallel && !saved(offers[0])) {
      for (let index = 0; index < pending.length && offers.length < 3;) {
        const next = pending[index];
        if (offers.some(offer => offer[0].mirror === next[0].mirror)) index++;
        else offers.push(...pending.splice(index, 1));
      }
    }
    const contenders = offers.map(offer => ({ offer, process: new AbortController() }));
    let winner;
    let terminal;
    const settled = await Promise.all(contenders.map(async candidate => {
      const { offer, process } = candidate;
      const signal = control ? AbortSignal.any([control.signal, process.signal]) : process.signal;
      const scoped = {
        signal, get paused() { return Boolean(control?.paused); }, listen: listener => control?.listen(listener),
        async wait() { signal.throwIfAborted(); await control?.wait(); signal.throwIfAborted(); }
      };
      const claim = () => {
        signal.throwIfAborted();
        if (winner) return;
        winner = candidate;
        for (const contender of contenders) if (contender !== winner) contender.process.abort();
      };
      try {
        const output = await attempt(offer, scoped, event => {
          if (signal.aborted) return;
          if (event.overallBytes > 0) claim();
          if (winner === candidate || !winner && contenders.find(item => !item.failed) === candidate) report(event);
        }, claim);
        return { output };
      } catch (error) {
        candidate.failed = true;
        if (process.signal.aborted) return { deferred: offer };
        if (fatal(error)) {
          terminal = error;
          for (const contender of contenders) if (contender !== candidate) contender.process.abort();
        }
        failures.push((offer[0].mirror ? offer[0].mirror + ': ' : '') + error.message);
        return {};
      }
    }));
    control?.signal.throwIfAborted();
    if (terminal) throw terminal;
    const complete = settled.find(item => item.output);
    if (complete) return complete.output;
    pending.unshift(...settled.flatMap(item => item.deferred ? [item.deferred] : []));
  }
  throw new Error(failures.length > 1 ? 'No mirror completed the download. ' + failures.join(' ').slice(0, 265) :
    failures[0] || 'No mirror is available.');
}

module.exports = { MirrorUnavailableError, checkMultipart, raceMirrors };
