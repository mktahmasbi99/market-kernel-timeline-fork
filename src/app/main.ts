/**
 * The page: the start screen, the open timeline, and what joins them — opening,
 * saving, the toolbar, the keyboard, settings and themes.
 *
 * One document is open at a time, as a Session: the parsed document, its undo
 * history, the zip it came from (read lazily), the images added since, and
 * where it is saved back to.
 */

// First: it keeps the page as it was loaded, before any other module runs.
import { PAGE_SOURCE } from './source';
import { detectLanguage, setLanguage, t, tn, translatePage } from '../core/i18n';
import { describeScale, nearestPreset, presetsFor, pxPerDayOf, specText, stepPreset, type ScaleSpec } from '../core/scale';
import { byId, h, isMac, isTyping } from './dom';
import { deleteServerTimeline, FileError, listServerTimelines, openFromServer, openPicker, PICKER_TYPES, readTimeline, serverSaveAvailable, type SavedTimeline } from './files';
import { Minimap } from './minimap';
import { setupEditing } from './editing';
import { setupEras } from './eras';
import { embeddedTimeline, exportPage, readEmbedded } from './export';
import { setupInfo } from './info';
import { setupMusic, syncMusic } from './music';
import { applyStyle } from './look';
import { newTimeline, setupProperties } from './properties';
import { setupReading } from './reading';
import { renderShelf } from './shelf';
import { applyUpdate, canUpdate, checkForUpdate, isPwa, justUpdated, startUpdates, updateState, type UpdateState } from './update';
import { listRecent, listServerRecent, permitted, removeRecent, removeServerRecent, savedRecent, searchSavedTimelines, type RecentFile } from './recent';
import { closeSession, openFile, rememberPosition, save, showStart, startSession, updateTitle } from './session';
import { saveSettings, settingsSheet, type Settings } from './settings';
import { app, emit, on } from './state';
import { dialog, menu, toast, type MenuItem } from './ui';
import { Strip } from './view';

/* ------------------------------------------------------------------ *
 * Settings: language and theme
 * ------------------------------------------------------------------ */

const darkQuery = matchMedia('(prefers-color-scheme: dark)');

export function applyTheme(): void {
  const choice = app.settings.theme;
  const dark = choice === 'dark' || (choice === 'system' && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  // The file's paper has a light and a dark version; applyStyle also redraws the mini-map.
  applyStyle();
}
darkQuery.addEventListener('change', applyTheme);

export function applyLanguage(): void {
  setLanguage(app.settings.language === 'system' ? detectLanguage() : app.settings.language);
  translatePage();
  if (app.session) {
    updateTitle();
    app.strip.changed();
    updateScaleLabel();
  }
  emit('language');
}

export function updateSettings(change: Partial<Settings>): void {
  app.settings = { ...app.settings, ...change };
  saveSettings(app.settings);
  if ('theme' in change) applyTheme();
  if ('music' in change) void syncMusic();
  if ('language' in change) applyLanguage();
  const strip = app.strip;
  strip.showMinor = app.settings.showMinor;
  strip.secondRuler = app.settings.secondRuler;
  strip.reduceMotion = app.settings.reduceMotion;
  if (app.session) strip.refresh();
}

/* ------------------------------------------------------------------ *
 * The start screen
 * ------------------------------------------------------------------ */

async function pickFile(): Promise<void> {
  const picker = openPicker();
  if (picker) {
    try {
      const [handle] = await picker({ types: PICKER_TYPES, excludeAcceptAllOption: false });
      if (handle) await openFile(await handle.getFile(), handle);
    } catch {
      /* cancelled */
    }
    return;
  }
  byId<HTMLInputElement>('file-input').click();
}

async function renderRecent(): Promise<void> {
  const list = await listRecent();
  const box = byId('recent-list');
  const urls: string[] = [];
  box.replaceChildren(
    ...list.map((file) => {
      const url = file.cover ? URL.createObjectURL(file.cover) : '';
      if (url) urls.push(url);
      return coverCard(file, url);
    }),
  );
  byId('recent').hidden = list.length === 0;
}

function refreshRecentView(): void {
  if (serverSaveAvailable()) void renderSavedTimelines();
  else void renderRecent();
}

async function renderSavedTimelines(): Promise<void> {
  const section = byId('saved-timelines');
  if (!serverSaveAvailable()) {
    section.hidden = true;
    byId('saved-timelines-list').replaceChildren();
    return;
  }
  try {
    const files = await listServerTimelines();
    savedFiles = files;
    try {
      renderSharedRecent(await listServerRecent(files), files);
    } catch (error) {
      byId('recent-list').replaceChildren(
        h('p', { class: 'saved-list-error', role: 'status' }, t('start', 'Could not load shared Recent: {error}', { error: String((error as Error).message ?? error) })),
        h('button', { class: 'button', type: 'button', onclick: () => void renderSavedTimelines() }, t('start', 'Retry')),
      );
      byId('recent').hidden = false;
    }
    renderSavedLibrary();
    section.hidden = false;
  } catch (error) {
    savedFiles = [];
    section.hidden = false;
    byId('recent').hidden = true;
    byId('recent-list').replaceChildren();
    byId('saved-timelines-list').replaceChildren(
      h('p', { class: 'saved-list-error', role: 'status' }, t('start', 'Could not load saved timelines: {error}', { error: String((error as Error).message ?? error) })),
      h('button', { class: 'button', type: 'button', onclick: () => void renderSavedTimelines() }, t('start', 'Retry')),
    );
  }
}

function renderSharedRecent(recent: RecentFile[], files = savedFiles): void {
  const recentFiles = savedRecent(files, recent);
  const covers = new Map(files.map((file) => [file.name, timelineCoverUrl(file)]));
  byId('recent-list').replaceChildren(...recentFiles.map((file) => coverCard(file, covers.get(file.name) ?? '')));
  byId('recent').hidden = recentFiles.length === 0;
}

async function refreshSharedRecent(): Promise<void> {
  if (!serverSaveAvailable() || byId('start').hidden || document.hidden) return;
  try {
    renderSharedRecent(await listServerRecent(savedFiles));
  } catch {
    // Keep the last good list visible through a brief NAS connection interruption.
  }
}

let savedFiles: SavedTimeline[] = [];

function renderSavedLibrary(): void {
  const query = byId<HTMLInputElement>('library-search').value;
  byId('saved-timelines-list').replaceChildren(...searchSavedTimelines(savedFiles, query).map(savedTimelineCard));
}

function savedTimelineCard(file: SavedTimeline): HTMLElement {
  return h(
    'div',
    { class: 'cover' },
    h(
      'button',
      { class: 'cover-open', type: 'button', onclick: () => void openSavedTimeline(file.name), 'aria-label': `${file.title}, ${file.name}` },
      timelineCover(file),
      h('span', { class: 'cover-title' }, file.title),
      h('span', { class: 'cover-name' }, file.name),
    ),
  );
}

function timelineCoverUrl(file: SavedTimeline): string {
  return `/api/timeline-covers/${encodeURIComponent(file.name)}?revision=${encodeURIComponent(file.revision)}`;
}

function timelineCover(file: SavedTimeline): HTMLElement {
  return coverPhoto(timelineCoverUrl(file));
}

function coverPhoto(url: string): HTMLElement {
  const empty = () => h('span', { class: 'cover-image cover-image--empty' });
  return h('img', {
    class: 'cover-image',
    src: url,
    alt: '',
    onerror: (event: Event) => (event.currentTarget as HTMLImageElement).replaceWith(empty()),
  });
}

async function openSavedTimeline(name: string): Promise<void> {
  try {
    const { file, saved } = await openFromServer(name);
    await openFile(file, null, false, saved);
  } catch (error) {
    toast(t('start', 'Could not open {name}: {error}', { name, error: String((error as Error).message ?? error) }), { kind: 'error' });
    void renderSavedTimelines();
  }
}

async function deleteOpenTimeline(): Promise<void> {
  const session = app.session;
  if (!session?.serverFile || app.readOnly) return;

  const input = h('input', { class: 'field-input', type: 'text', autofocus: true, autocomplete: 'off', spellcheck: 'false', 'aria-label': t('menu', 'Type DELETE to confirm') });
  const error = h('p', { class: 'field-hint', role: 'status', 'aria-live': 'polite', hidden: true });
  input.addEventListener('input', () => {
    if (input.value === 'DELETE') error.hidden = true;
  });
  const result = await dialog({
    title: t('menu', 'Delete timeline?'),
    body: h(
      'div',
      {},
      h('p', { class: 'dialog-text' }, t('menu', 'Permanently delete {name} from the NAS? This cannot be undone.', { name: session.doc.title })),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, t('menu', 'Type DELETE to confirm')), input),
      error,
    ),
    buttons: [
      { label: t('ui', 'Cancel'), value: 'cancel' },
      { label: t('menu', 'Delete permanently'), value: 'delete', primary: true, danger: true },
    ],
    check: (value) => {
      if (value !== 'delete' || input.value === 'DELETE') return true;
      error.textContent = t('menu', 'Type DELETE exactly to confirm deletion.');
      error.hidden = false;
      return false;
    },
  });
  if (result !== 'delete' || !(await closeSession())) return;

  const title = session.doc.title;
  try {
    await deleteServerTimeline(session.serverFile!);
  } catch (error) {
    showStart();
    toast(t('menu', 'Could not delete {name}: {error}', { name: title, error: String((error as Error).message ?? error) }), { kind: 'error' });
    return;
  }

  await removeServerRecent(session.serverFile!.name).catch(() => undefined);
  showStart();
  toast(t('menu', 'Deleted {name}.', { name: title }));
}

function coverCard(file: RecentFile, url: string): HTMLElement {
  const open = async () => {
    if (serverSaveAvailable() && (file.server || !file.handle)) {
      try {
        const { file: archive, saved } = await openFromServer(file.name);
        if (!file.server) {
          // Upgrade Recent entries written before server-backed records were marked.
          if ((await readTimeline(archive)).doc.title !== file.title) throw new Error('The saved file title no longer matches this Recent entry.');
        }
        await openFile(archive, null, false, saved);
      } catch (error) {
        toast(t('start', 'Could not open {name}: {error}', { name: file.name, error: String((error as Error).message ?? error) }), { kind: 'error' });
      }
      return;
    }
    if (!file.handle) {
      toast(t('start', 'This browser cannot reopen files by itself — use Open.'));
      return;
    }
    if (!(await permitted(file.handle))) return;
    try {
      await openFile(await file.handle.getFile(), file.handle);
    } catch {
      toast(t('start', '{name} is no longer where it was.', { name: file.name }), { kind: 'error' });
      await removeRecent(file.key);
      refreshRecentView();
    }
  };
  return h(
    'div',
    { class: 'cover' },
    h(
      'button',
      { class: 'cover-open', type: 'button', onclick: () => void open(), 'aria-label': `${file.title}, ${file.name}` },
      url ? coverPhoto(url) : h('span', { class: 'cover-image cover-image--empty' }),
      h('span', { class: 'cover-title' }, file.title),
      h('span', { class: 'cover-meta' }, [file.kind === 'life' ? t('start', 'Life') : t('start', 'History'), file.span, tn('start', '{count} item', '{count} items', file.items)].filter(Boolean).join(' · ')),
      h('span', { class: 'cover-name' }, file.name),
    ),
    h('button', {
      class: 'cover-remove icon-button',
      type: 'button',
      title: t('start', 'Remove from Recent'),
      'aria-label': t('start', 'Remove {name} from Recent', { name: file.name }),
      onclick: async () => {
        try {
          if (serverSaveAvailable() && file.server) await removeServerRecent(file.name);
          else await removeRecent(file.key);
          refreshRecentView();
        } catch (error) {
          toast(t('start', 'Could not remove {name} from Recent: {error}', { name: file.name, error: String((error as Error).message ?? error) }), { kind: 'error' });
        }
      },
      text: '×',
    }),
  );
}

/* ------------------------------------------------------------------ *
 * The toolbar
 * ------------------------------------------------------------------ */

export function updateScaleLabel(): void {
  const spec = describeScale(app.strip.view.pxPerDay);
  byId('scale').textContent = specText(spec);
}

/** The presets, and nothing else — only those the open file can be shown at: a century a pixel is not offered to two centuries of flight. */
function scaleMenu(): void {
  const current = app.strip.view.pxPerDay;
  const [lo, hi] = app.strip.extentDays;
  const nearest = nearestPreset(current);
  const items: MenuItem[] = presetsFor(hi - lo).map((spec) => ({
    label: specText(spec),
    checked: spec === nearest && Math.abs(Math.log(pxPerDayOf(spec) / current)) < 0.02,
    run: () => setScale(spec),
  }));
  menu(byId('scale'), items, 'menu--scale');
}

function setScale(spec: ScaleSpec): void {
  app.strip.go({ ...app.strip.view, pxPerDay: pxPerDayOf(spec) });
}

function zoomStep(direction: 1 | -1): void {
  // Continuous zoom in between; the buttons and keys snap to the presets.
  const next = stepPreset(app.strip.view.pxPerDay, direction);
  if (next) setScale(next);
  else app.strip.zoomBy(direction > 0 ? 2 : 0.5, undefined, true);
}

/** Where the project lives, as a link: opened by the reader in a new tab, never fetched by the page. */
const homeLink = (): HTMLAnchorElement => h('a', { class: 'home-link', href: __APP_HOME__, target: '_blank', rel: 'noopener noreferrer' }, __APP_HOME__.replace(/^https?:\/\//, ''));

/** About: what the page is, its version, and where the project lives. */
function about(): void {
  const logo = document.querySelector<HTMLImageElement>('.start-logo')?.getAttribute('src');
  void dialog({
    title: t('about', 'About Timeline'),
    body: h(
      'div',
      { class: 'about' },
      logo ? h('img', { class: 'about-logo', src: logo, alt: '', width: '56', height: '56' }) : null,
      h('p', {}, t('about', 'A chronology viewer and editor in one HTML file. It works from a disk and never touches the network.')),
      h('p', { class: 'about-version' }, `${t('about', 'Version')} ${__APP_VERSION__}`),
      h('p', {}, homeLink()),
    ),
    buttons: [{ label: t('ui', 'Close'), value: 'ok', primary: true }],
  });
}

function moreMenu(): void {
  const session = app.session;
  if (!session) return;
  const mod = isMac() ? '⌘' : 'Ctrl+';
  if (app.readOnly) {
    menu(byId('more'), [
      { label: t('menu', 'Print or save as PDF'), run: () => window.print() },
      { label: t('menu', 'Settings'), run: () => emit('settings'), separator: true },
      { label: t('menu', 'About Timeline'), run: about, separator: true },
    ]);
    return;
  }
  const items: MenuItem[] = [
    { label: t('menu', 'Open…'), run: () => void pickFile() },
    { label: t('menu', 'New timeline…'), run: () => void newTimeline() },
    { label: t('menu', 'Save'), hint: `${mod}S`, run: () => void save(), separator: true },
    { label: t('menu', 'Export as a web page…'), run: () => void exportPage(), disabled: !PAGE_SOURCE, separator: true },
    { label: t('menu', 'Print or save as PDF'), run: () => window.print() },
    { label: t('menu', 'Settings'), run: () => emit('settings'), separator: true },
    { label: t('menu', 'About Timeline'), run: about, separator: true },
    { label: t('menu', 'Close'), run: () => void closeSession().then((ok) => ok && showStart()), separator: true },
  ];
  if (!serverSaveAvailable()) items.splice(3, 0, { label: t('menu', 'Save as…'), run: () => void save(true) });
  if (serverSaveAvailable() && session.serverFile) items.push({ label: t('menu', 'Delete timeline'), run: () => void deleteOpenTimeline(), separator: true });
  menu(byId('more'), items);
}

/* ------------------------------------------------------------------ *
 * Keyboard (Task §5.3) — the parts that are the strip's
 * ------------------------------------------------------------------ */

function onKey(event: KeyboardEvent): void {
  const session = app.session;
  const mod = event.metaKey || event.ctrlKey;
  if (mod && event.key.toLowerCase() === 's') {
    event.preventDefault();
    if (session) void save(event.shiftKey && !serverSaveAvailable());
    return;
  }
  if (!session || byId('app').hidden || isTyping(event.target) || document.querySelector('dialog[open]')) return;
  if (mod && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    if (event.shiftKey) session.history.redo();
    else session.history.undo();
    return;
  }
  if (mod && event.key.toLowerCase() === 'y') {
    event.preventDefault();
    session.history.redo();
    return;
  }
  if (mod || event.altKey) return;
  const strip = app.strip;
  const w = strip.view.width;
  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowRight': {
      const sign = event.key === 'ArrowLeft' ? -1 : 1;
      strip.panBy(sign * (event.shiftKey ? w : w / 4), true);
      break;
    }
    case '+':
    case '=':
      zoomStep(1);
      break;
    case '-':
    case '_':
      zoomStep(-1);
      break;
    case '0':
      strip.fit();
      break;
    case 'Home':
      strip.goStart();
      break;
    case 'End':
      strip.goTo(strip.extentDays[1] - (w / 2 - 48) / strip.view.pxPerDay);
      break;
    case 't':
    case 'T':
      strip.goToday();
      break;
    default:
      return;
  }
  event.preventDefault();
}

/* ------------------------------------------------------------------ *
 * Files from outside: drag and drop, the file input
 * ------------------------------------------------------------------ */

function listenForFiles(): void {
  byId<HTMLInputElement>('file-input').addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) void openFile(file);
  });
  window.addEventListener('dragover', (event) => {
    if (event.dataTransfer?.types.includes('Files')) {
      event.preventDefault();
      document.body.classList.add('dropping');
    }
  });
  window.addEventListener('dragleave', (event) => {
    if (!event.relatedTarget) document.body.classList.remove('dropping');
  });
  window.addEventListener('drop', (event) => {
    document.body.classList.remove('dropping');
    const items = [...(event.dataTransfer?.items ?? [])].filter((item) => item.kind === 'file');
    if (!items.length) return;
    // Images dropped on the strip in edit mode are the editor's (it stops the event first).
    event.preventDefault();
    if (items.every((item) => item.type.startsWith('image/'))) {
      if (app.session) toast(t('files', 'To add photos, turn on edit mode and drop them on the strip.'));
      return;
    }
    // Handles must be asked for before the first await: after it the DataTransfer is empty.
    const withHandle = items[0] as DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileSystemHandle | null> };
    const handlePromise = withHandle.getAsFileSystemHandle?.() ?? Promise.resolve(null);
    const file = items[0]!.getAsFile();
    void (async () => {
      const handle = await handlePromise.catch(() => null);
      if (file) await openFile(file, handle && handle.kind === 'file' ? (handle as FileSystemFileHandle) : null);
    })();
  });
}

/* ------------------------------------------------------------------ *
 * The PWA: updates, files from the system
 * ------------------------------------------------------------------ */

function updateText(state: UpdateState): string {
  switch (state.kind) {
    case 'checking':
      return t('update', 'Checking for a new version…');
    case 'latest':
      return t('update', 'This is the latest version.');
    case 'offline':
      return t('update', 'No connection — try again later.');
    case 'ready':
      return state.version ? t('update', 'Version {version} is ready.', { version: state.version }) : t('update', 'A new version is ready.');
    default:
      return '';
  }
}

/** Saves or closes what is open, then lets the new version in. */
async function update(): Promise<void> {
  if (!(await closeSession())) return;
  applyUpdate();
}

/** The settings' last lines: the version, and in the PWA the update button. */
function versionBlock(): Node {
  const line = h('p', { class: 'toggle-hint', id: 'settings-update' }, `${t('settings', 'Version')} ${__APP_VERSION__}`);
  if (!isPwa()) return line;
  const status = h('span', { class: 'update-status' }, updateText(updateState()));
  const button = h('button', { class: 'button', type: 'button', id: 'update-button' });
  const sync = () => {
    const state = updateState();
    status.textContent = updateText(state);
    button.textContent = state.kind === 'ready' ? t('update', 'Update') : t('update', 'Check for updates');
    button.disabled = !canUpdate() || state.kind === 'checking';
  };
  button.addEventListener('click', () => (updateState().kind === 'ready' ? void update() : void checkForUpdate()));
  sync();
  on('update', sync);
  return h('div', { class: 'settings-version' }, line, status, button);
}

function setupUpdates(): void {
  startUpdates((state) => {
    const note = byId('update-note');
    note.hidden = state.kind !== 'ready';
    if (state.kind === 'ready') {
      note.replaceChildren(updateText(state), ' ', h('button', { class: 'update-banner-action button button--primary', type: 'button', onclick: () => void update() }, t('update', 'Restart to update')));
    }
    byId('more').classList.toggle('has-update', state.kind === 'ready');
    emit('update');
  });
  if (justUpdated()) toast(t('update', 'Updated to {version}', { version: __APP_VERSION__ }));
  if (isPwa()) void navigator.storage?.persist?.();
}

/**
 * A .timeline double-clicked in the Finder or Explorer opens in the installed app
 * (file_handlers in the manifest). Wired after the start screen is up, so nothing
 * that start-up opens lands on top of it.
 */
function listenForLaunches(): void {
  const queue = (window as unknown as { launchQueue?: { setConsumer(consumer: (params: { files: FileSystemFileHandle[] }) => void): void } }).launchQueue;
  queue?.setConsumer(async ({ files }) => {
    const handle = files[0];
    if (!handle) return;
    if (app.busy || document.querySelector('dialog[open]')) {
      toast(t('files', 'Finish what is open, then open {name} again.', { name: handle.name }));
      return;
    }
    await openFile(await handle.getFile(), handle);
  });
}

/* ------------------------------------------------------------------ *
 * An exported page (export.ts)
 * ------------------------------------------------------------------ */

/** Opens the timeline the page carries, at once: it has no start screen, no other file, nothing to close. */
async function openEmbedded(data: NonNullable<ReturnType<typeof embeddedTimeline>>): Promise<void> {
  byId('start').hidden = true;
  byId('home').hidden = true;
  byId('edit-toggle').hidden = true;
  try {
    await startSession(await readEmbedded(data));
  } catch (error) {
    toast(error instanceof FileError ? error.message : t('files', 'The file could not be opened: {error}', { error: String((error as Error).message ?? error) }), { kind: 'error', duration: 0 });
  }
}

/* ------------------------------------------------------------------ *
 * Start
 * ------------------------------------------------------------------ */

function start(): void {
  applyTheme();
  applyLanguage();
  byId('version').textContent = __APP_VERSION__;
  // The start screen's last line: the version, and where the project lives.
  byId('version').after(' · ', homeLink());

  app.strip = new Strip(byId('strip'), {
    select: (id) => emit('select', id),
    open: (id) => emit('open', id),
    viewChanged: () => {
      app.minimap.update();
      updateScaleLabel();
    },
    settled: () => rememberPosition(),
  });
  app.strip.showMinor = app.settings.showMinor;
  app.strip.secondRuler = app.settings.secondRuler;
  app.strip.reduceMotion = app.settings.reduceMotion;
  app.minimap = new Minimap(byId('minimap'), app.strip);

  byId('open-file').addEventListener('click', () => void pickFile());
  byId('new-timeline').addEventListener('click', () => void newTimeline());
  byId('home').addEventListener('click', () => void closeSession().then((ok) => ok && showStart()));
  byId('zoom-in').addEventListener('click', () => zoomStep(1));
  byId('zoom-out').addEventListener('click', () => zoomStep(-1));
  byId('scale').addEventListener('click', scaleMenu);
  byId('fit').addEventListener('click', () => app.strip.fit());
  byId('today').addEventListener('click', () => app.strip.goToday());
  byId('more').addEventListener('click', moreMenu);
  document.addEventListener('keydown', onKey);
  window.addEventListener('beforeunload', (event) => {
    rememberPosition();
    if (app.session?.history.dirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  const embedded = embeddedTimeline();
  app.readOnly = !!embedded;
  if (!embedded) listenForFiles();
  setupReading();
  // An exported page is read, not edited: there is no edit mode to turn on.
  if (!embedded) {
    setupEditing();
    setupEras();
  }
  setupMusic((on) => updateSettings({ music: on }));
  setupProperties();
  setupInfo();
  on('settings', () => void settingsSheet({ settings: app.settings, change: updateSettings, extra: versionBlock, readOnly: app.readOnly }));
  byId('start-settings').addEventListener('click', () => emit('settings'));
  byId<HTMLInputElement>('library-search').addEventListener('input', renderSavedLibrary);
  on('start', () => {
    void renderSavedTimelines();
    if (!serverSaveAvailable()) {
      void renderRecent();
      void renderShelf();
    }
  });
  if (serverSaveAvailable()) {
    window.addEventListener('focus', () => void refreshSharedRecent());
    document.addEventListener('visibilitychange', () => void refreshSharedRecent());
    window.setInterval(() => void refreshSharedRecent(), 30_000);
  }
  on('language', () => { if (!serverSaveAvailable()) void renderShelf(); });
  on('opened', () => updateScaleLabel());
  if (embedded) void openEmbedded(embedded);
  else {
    setupUpdates();
    showStart();
    listenForLaunches();
  }
  // For the browser tests and the screenshot tool: the state, the views. Nothing secret lives here.
  (window as unknown as { timeline: typeof app }).timeline = app;
  document.documentElement.dataset.ready = 'true';
}

start();
