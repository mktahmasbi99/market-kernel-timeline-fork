import { checker, load } from '../tools/load.mjs';

const { savedRecent, searchSavedTimelines } = await load('app/recent');
const { check, done } = checker();
const files = [
  { name: 'z.timeline', title: 'Zulu' },
  { name: 'a.timeline', title: 'Alpha' },
  { name: 'b.timeline', title: 'Beta' },
  ...Array.from({ length: 5 }, (_, i) => ({ name: `extra-${i}.timeline`, title: `Extra ${i}` })),
];
const recent = files.map((file, i) => ({ key: file.name, ...file, kind: 'history', span: '', items: 0, opened: i + 1, server: true }));

check('recent lists existing NAS files newest first and caps them at five', savedRecent(files, recent).map((file) => file.name), ['extra-4.timeline', 'extra-3.timeline', 'extra-2.timeline', 'extra-1.timeline', 'extra-0.timeline']);
check('a recent entry removed from history stays out without deleting its NAS file', savedRecent(files, recent.filter((file) => file.name !== 'z.timeline')).some((file) => file.name === 'z.timeline'), false);
check('recent omits removed or local-only files', savedRecent(files.slice(1), [recent[0], { ...recent[1], handle: {}, server: false }]), []);
check('library remains alphabetical when searched', searchSavedTimelines([...files], '').map((file) => file.title), ['Alpha', 'Beta', 'Extra 0', 'Extra 1', 'Extra 2', 'Extra 3', 'Extra 4', 'Zulu']);
check('search matches title case-insensitively and not filename', searchSavedTimelines([...files], 'BETA').map((file) => file.name), ['b.timeline']);
check('search with no match returns an empty list', searchSavedTimelines([...files], 'missing'), []);

done('recent');
