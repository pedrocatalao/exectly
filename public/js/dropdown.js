// Styled dropdowns for every <select>.

import { h } from './core.js';

// Every <select> gets a styled button and option list in front of it. The
// select stays (hidden) as the source of truth: code reads and sets its value
// and options as before, forms submit it, and the button follows along.

const selectValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');

const selectIndex = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');

function enhanceSelect(sel) {
  if (sel._dd) return;
  const text = h('span', { class: 'dd-text' });
  const btn = h('button', { type: 'button', class: 'dd-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false' }, text, h('span', { class: 'dd-chev', 'aria-hidden': 'true' }));
  const wrap = h('span', { class: 'dd' });
  sel.replaceWith(wrap);
  wrap.append(btn, sel); // the button first: a click on the field's label opens it
  sel.tabIndex = -1;
  sel.setAttribute('aria-hidden', 'true');
  const sync = () => {
    const o = sel.selectedOptions[0];
    text.textContent = o ? o.textContent : sel.dataset.placeholder || '—';
    btn.disabled = sel.disabled;
    btn.classList.toggle('placeholder', !o || o.value === '');
  };
  // Code sets .value and .selectedIndex directly; keep the button in step.
  Object.defineProperty(sel, 'value', { configurable: true, get: () => selectValue.get.call(sel), set: (v) => (selectValue.set.call(sel, v), sync()) });
  Object.defineProperty(sel, 'selectedIndex', { configurable: true, get: () => selectIndex.get.call(sel), set: (v) => (selectIndex.set.call(sel, v), sync()) });
  new MutationObserver(sync).observe(sel, { childList: true, subtree: true, attributes: true, characterData: true });
  sel.addEventListener('change', sync);
  sel._dd = { sync };
  sync();
  btn.addEventListener('click', () => openDropdown(sel, btn));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openDropdown(sel, btn);
    }
  });
}

let openDd = null;

function closeDropdown(focusBack = false) {
  if (!openDd) return;
  const { pop, btn, cleanup } = openDd;
  openDd = null;
  cleanup();
  pop.remove();
  btn.setAttribute('aria-expanded', 'false');
  if (focusBack) btn.focus();
}

function openDropdown(sel, btn) {
  if (openDd?.sel === sel) return closeDropdown(true);
  closeDropdown();
  const options = [...sel.options];
  // Long lists (time zones) get a box to type in.
  const filter = options.length > 12 ? h('input', { type: 'text', class: 'dd-filter', placeholder: 'Type to filter…', 'aria-label': 'Filter' }) : null;
  const list = h('div', { class: 'dd-list', role: 'listbox', tabindex: '-1' });
  const pop = h('div', { class: 'dd-pop', popover: 'manual' }, filter, list);
  let shown = [];
  let active = -1;
  const setActive = (i) => {
    shown[active]?.el.classList.remove('active');
    active = Math.max(0, Math.min(i, shown.length - 1));
    const item = shown[active];
    if (!item) return;
    item.el.classList.add('active');
    item.el.scrollIntoView({ block: 'nearest' });
  };
  const choose = (opt) => {
    if (opt.disabled) return;
    if (sel.value !== opt.value) {
      sel.value = opt.value;
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    closeDropdown(true);
  };
  const render = () => {
    const q = filter?.value.trim().toLowerCase() || '';
    shown = options
      .filter((o) => !q || o.textContent.toLowerCase().includes(q))
      .map((o) => ({
        opt: o,
        el: h('div', { class: `dd-opt${o.selected ? ' selected' : ''}${o.disabled ? ' disabled' : ''}`, role: 'option', 'aria-selected': String(o.selected), onpointerdown: (e) => e.preventDefault(), onclick: () => choose(o) }, o.textContent),
      }));
    list.replaceChildren(...(shown.length ? shown.map((x) => x.el) : [h('div', { class: 'dd-empty' }, 'No matches')]));
    active = -1;
    setActive(Math.max(0, shown.findIndex((x) => x.opt.selected)));
  };
  // Type-ahead without a filter box: jump to the first option starting with what was typed.
  let typed = '';
  let typedAt = 0;
  const onKey = (e) => {
    if (e.key === 'ArrowDown') (e.preventDefault(), setActive(active + 1));
    else if (e.key === 'ArrowUp') (e.preventDefault(), setActive(active - 1));
    else if (e.key === 'Home' && !filter) (e.preventDefault(), setActive(0));
    else if (e.key === 'End' && !filter) (e.preventDefault(), setActive(shown.length - 1));
    else if (e.key === 'Enter' || (e.key === ' ' && !filter)) {
      e.preventDefault();
      if (shown[active]) choose(shown[active].opt);
    } else if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), closeDropdown(true));
    else if (e.key === 'Tab') closeDropdown();
    else if (!filter && e.key.length === 1) {
      typed = Date.now() - typedAt < 700 ? typed + e.key.toLowerCase() : e.key.toLowerCase();
      typedAt = Date.now();
      const i = shown.findIndex((x) => x.opt.textContent.toLowerCase().startsWith(typed));
      if (i >= 0) setActive(i);
    }
  };
  (filter || list).addEventListener('keydown', onKey);
  filter?.addEventListener('input', render);

  // In a dialog, the list goes inside it, so it isn't behind it or inert.
  (btn.closest('dialog') || document.body).append(pop);
  const place = () => {
    const r = btn.getBoundingClientRect();
    const room = window.innerHeight - r.bottom - 12;
    const up = room < 220 && r.top > room;
    pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - Math.max(r.width, 200) - 8))}px`;
    pop.style.minWidth = `${r.width}px`;
    pop.style.maxHeight = `${Math.min(340, (up ? r.top : window.innerHeight - r.bottom) - 16)}px`;
    if (up) (pop.style.top = 'auto'), (pop.style.bottom = `${window.innerHeight - r.top + 4}px`);
    else (pop.style.bottom = 'auto'), (pop.style.top = `${r.bottom + 4}px`);
  };
  pop.showPopover?.();
  place();
  render();
  btn.setAttribute('aria-expanded', 'true');
  (filter || list).focus();

  const onDown = (e) => {
    if (!pop.contains(e.target) && !btn.contains(e.target)) closeDropdown();
  };
  const onScroll = (e) => {
    if (!pop.contains(e.target)) place();
  };
  document.addEventListener('pointerdown', onDown, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', place);
  openDd = {
    sel,
    btn,
    pop,
    cleanup: () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', place);
    },
  };
}

// Selects are made in many places; style each as it reaches the page.
new MutationObserver((records) => {
  for (const r of records)
    for (const n of r.addedNodes) {
      if (!(n instanceof Element)) continue;
      if (n.tagName === 'SELECT') enhanceSelect(n);
      else n.querySelectorAll?.('select').forEach(enhanceSelect);
    }
}).observe(document.documentElement, { childList: true, subtree: true });

// A page change while a list is open: close it.
window.addEventListener('exectly:route', () => closeDropdown());
