import { icon } from './icons.js';

const close = document.querySelector('.modal-close');
const title = document.querySelector('#shortcut-title');
const status = document.querySelector('.shortcut-status');
const amount = status.querySelector('output');
const meter = document.querySelector('#shortcut-meter');
const errorText = document.querySelector('.shortcut-error');

close.innerHTML = icon('close', 16);
close.addEventListener('click', () => window.close());
document.addEventListener('keydown', event => { if (event.key === 'Escape') window.close(); });

window.shortcutProgress.onChange(({ title: name, light, percent, error }) => {
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  title.textContent = name;
  title.title = name;
  status.hidden = meter.hidden = Boolean(error);
  errorText.hidden = !error;
  errorText.textContent = error || '';
  meter.value = percent;
  amount.value = percent + '%';
});
