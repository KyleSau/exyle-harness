'use strict';
// The title bar commits immediately. Settings previews the same preferences
// until Save succeeds, including when Escape dismisses the dialog.
(() => {
  const $ = id => document.getElementById(id);
  const root = document.documentElement;
  const themes = { matrix: 'Matrix', graphite: 'Graphite', ion: 'Ion', ember: 'Ember', light: 'Daylight' };
  const systemMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const picker = $('theme-picker');
  const gallery = $('theme-gallery');
  const motion = $('reduce-motion');
  let theme = 'matrix';
  let reduced = false;
  try {
    const saved = localStorage.getItem('exyle.theme');
    if (Object.hasOwn(themes, saved)) theme = saved;
    reduced = localStorage.getItem('exyle.reduced') === 'true';
  } catch {}

  function apply(choice, reduce) {
    root.dataset.theme = choice;
    root.classList.toggle('still', reduce || systemMotion.matches);
    motion.checked = reduce || systemMotion.matches;
    motion.disabled = systemMotion.matches;
    $('theme').title = 'Choose theme · ' + themes[choice];
    for (const option of document.querySelectorAll('[data-choice]')) {
      const active = option.dataset.choice === choice;
      option.setAttribute('aria-checked', String(active));
      option.tabIndex = active ? 0 : -1;
    }
    window.exyle.setTitleBarTheme?.(choice === 'light');
  }

  function save() {
    theme = root.dataset.theme;
    if (!systemMotion.matches) reduced = motion.checked;
    try {
      localStorage.setItem('exyle.theme', theme);
      localStorage.setItem('exyle.reduced', String(reduced));
    } catch {}
  }

  for (const group of [picker, gallery]) {
    for (const [key, name] of Object.entries(themes)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'radio');
      button.dataset.choice = key;
      button.innerHTML = '<span class="swatch" aria-hidden="true"><i></i></span>' + name +
        '<svg aria-hidden="true"><use href="#i-check"/></svg>';
      button.addEventListener('click', () => {
        apply(key, motion.checked);
        if (group === picker) {
          save();
          picker.hidePopover();
          $('theme').focus();
        }
      });
      group.append(button);
    }
  }
  // In the popover the arrow keys navigate without committing a choice.
  picker.addEventListener('keydown', e => {
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    const options = [...picker.children];
    const step = ['ArrowUp', 'ArrowLeft'].includes(e.key) ? -1 : 1;
    const i = e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1 :
      (options.indexOf(document.activeElement) + step + options.length) % options.length;
    options[i].focus();
  });
  picker.addEventListener('toggle', () => {
    if (picker.matches(':popover-open')) picker.querySelector('[aria-checked=true]').focus({ preventScroll: true });
  });
  picker.addEventListener('focusout', e => {
    if (e.relatedTarget && !picker.contains(e.relatedTarget) && e.relatedTarget !== $('theme')) picker.hidePopover();
  });
  motion.addEventListener('change', () => apply(root.dataset.theme, motion.checked));
  systemMotion.addEventListener('change', () => apply(root.dataset.theme, reduced));

  const dialog = $('settings');
  const tabs = [...dialog.querySelectorAll('[role=tab]')];
  const compact = matchMedia('(max-width: 680px)');
  function orient() {
    tabs[0].parentElement.setAttribute('aria-orientation', compact.matches ? 'horizontal' : 'vertical');
  }
  orient();
  compact.addEventListener('change', orient);
  function activate(tab) {
    for (const t of tabs) {
      t.setAttribute('aria-selected', String(tab === t));
      t.tabIndex = tab === t ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = tab !== t;
    }
    if (dialog.open) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => activate(tab));
    tab.addEventListener('keydown', e => {
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (next == null) return;
      e.preventDefault();
      const target = tabs[(next + tabs.length) % tabs.length];
      activate(target);
      target.focus();
    });
  });
  // Keep radio groups reachable with a single Tab stop. Changes here only preview the selected value.
  for (const group of dialog.querySelectorAll('[role=radiogroup]')) {
    group.addEventListener('keydown', e => {
      const options = [...group.querySelectorAll('[role=radio]:enabled')];
      const i = options.indexOf(e.target);
      if (i < 0) return;
      const next = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1, Home: 0, End: options.length - 1 }[e.key];
      if (next == null) return;
      e.preventDefault();
      const target = options[(next + options.length) % options.length];
      target.click();
      target.focus();
    });
  }

  // Only these three panes contain draft preferences. Connector and account
  // actions each commit separately, and opening a folder switches immediately.
  const preferences = [$('agent-tab'), $('general-tab'), $('appearance-tab')];
  const snapshot = (tab) => {
    const pane = $(tab.getAttribute('aria-controls'));
    return JSON.stringify([
      ...[...pane.querySelectorAll('input, select')].map(el => el.type === 'checkbox' ? el.checked : el.value),
      pane.querySelector('[role=radio][aria-checked=true]')?.textContent,
    ]);
  };
  const original = new Map();
  let busy = false;
  function refresh() {
    const changed = preferences.filter(tab => snapshot(tab) !== original.get(tab));
    const panes = changed.map(tab => tab.textContent.trim()).join(', ');
    $('settings-status').textContent = busy ? 'Saving…' : panes ? `Unsaved changes in ${panes}` : '';
    $('settings-cancel').textContent = panes ? 'Cancel' : 'Close';
    $('settings-save').disabled = busy || !panes;
    for (const b of $('chime').children) b.tabIndex = b.getAttribute('aria-checked') === 'true' ? 0 : -1;
  }
  function begin(beforeRestart) {
    window.exyleAppearance.beforeRestart = beforeRestart;
    for (const tab of preferences) original.set(tab, snapshot(tab));
    activate(tabs[0]);
    for (const panel of dialog.querySelectorAll('[role=tabpanel]')) panel.scrollTop = 0;
    $('quick-ask').removeAttribute('aria-invalid');
    refresh();
  }
  function saving(value) {
    busy = value;
    dialog.querySelector('form').inert = busy;
    refresh();
  }
  dialog.addEventListener('change', refresh);
  dialog.addEventListener('click', refresh);
  $('quick-ask').addEventListener('change', () => {
    $('quick-ask-error').hidden = true;
    $('quick-ask').removeAttribute('aria-invalid');
  });
  dialog.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  dialog.addEventListener('close', () => {
    apply(theme, reduced);
    activate(tabs[0]);
  });
  apply(theme, reduced);
  window.exyleAppearance = { save, begin, saving };
})();
