// personIds and tagIds each match any selected value. Different groups are combined by Immich.
function wlFillFilters() {
  for (const box of document.querySelectorAll('#phfw [data-wl-filter]')) {
    if (box.childElementCount) continue;
    const key = box.dataset.wlFilter;
    const label = t(key === 'people' ? 'photos.view.people' : 'ed.tags');
    const draft = PHS.dr;
    const candidates = new Map();
    let cursor, loading = false, failed = false;

    function render() {
      const chosen = draft[key] || [];
      const available = [...candidates.values()].filter(item => !chosen.some(selected => selected.id === item.id));
      box.innerHTML = '<div class="li phfr"><span>' + imesc(label) + '</span><span class="phfv"><select aria-label="' + mdesc(label) + '"></select></span></div>';
      const select = box.querySelector('select');
      select.add(new Option(chosen.length ? t('common.add') : t('phs.f.any'), ''));
      for (const item of available) select.add(new Option(item.name, item.id));
      select.disabled = !available.length;
      select.onchange = () => {
        if (!select.value) return;
        draft[key] = [...chosen, candidates.get(select.value)];
        render();
      };
      if (chosen.length) {
        const chips = document.createElement('div');
        chips.className = 'chips phsch';
        for (const item of chosen) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'phsc2';
          chip.innerHTML = '<span>' + imesc(item.name) + '</span><i aria-hidden="true">' + IC.x + '</i>';
          chip.setAttribute('aria-label', t('phs.chipRm', {f: item.name}));
          chip.onclick = () => {
            draft[key] = chosen.filter(selected => selected.id !== item.id);
            if (!draft[key].length) delete draft[key];
            render();
          };
          chips.append(chip);
        }
        box.append(chips);
      }
      if (loading || cursor || failed) {
        const row = document.createElement('div');
        row.className = 'pmore';
        if (loading) row.innerHTML = SPIN;
        else {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'glass cap txt press';
          button.textContent = t(failed ? 'common.retry' : 'common.more');
          button.onclick = load;
          row.append(button);
        }
        box.append(row);
      }
    }
    async function load() {
      loading = true;
      failed = false;
      render();
      try {
        const page = key === 'people'
          ? await API.photosx.people({hidden: 'exclude', limit: 60, ...(cursor ? {cursor} : {})})
          : await areq('GET', '/api/photos/tags');
        if (draft !== PHS.dr || !box.isConnected) return;
        for (const item of page.items) {
          candidates.set(item.id, {id: item.id, name: key === 'people' ? pplName(item) : item.value || item.name});
        }
        cursor = page.nextCursor;
      } catch (_) { failed = true; }
      loading = false;
      if (draft === PHS.dr && box.isConnected) render();
    }
    load();
  }
}
