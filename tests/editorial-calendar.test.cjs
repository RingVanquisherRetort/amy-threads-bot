const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildEditorialCalendar: build } = require('../.test-build/mcp/lib/editorial-calendar.js');

const rules = {
  startDate: '2026-01-05', days: 3, timeZone: 'UTC', now: '2026-01-04T00:00:00Z',
  publicationsPerDay: 1, weekdays: [1, 2, 3, 4, 5, 6, 7],
  windows: [{start: '09:00', end: '10:00'}], minimumGapMinutes: 30,
};
const at = (date, time) => date + 'T' + time + ':00.000Z';
const plan = overrides => build({ ...rules, ...overrides });
const dates = result => result.days.map(x => x.date);
const iso = result => result.proposed.map(x => x.at);
const on = (result, date) => result.proposed.filter(x => x.localDate === date);

test('3 days are inclusive of start and exclusive of end', () => {
  assert.deepEqual(dates(plan()), ['2026-01-05','2026-01-06','2026-01-07']);
  assert.deepEqual(iso(plan()), dates(plan()).map(d => at(d, '09:00')));
});
test('7 elapsed calendar dates cross a year boundary', () => {
  const d = dates(plan({startDate:'2026-12-29', days:7, windows:[]}));
  assert.equal(d.length, 7);
  assert.equal(d.at(-1), '2027-01-04');
});
test('30 is exact calendar days, not one calendar month', () => {
  const d = dates(plan({startDate:'2028-01-31', days:30, windows:[]}));
  assert.equal(d.length, 30);
  assert.equal(d.at(-1), '2028-02-29');
});
test('weekends are skipped unless selected, and Sunday is day 7', () => {
  const startDate = '2026-01-09';
  assert.deepEqual(plan({startDate, weekdays:[1,2,3,4,5]}).proposed.map(s=>s.localDate), ['2026-01-09']);
  assert.deepEqual(plan({startDate, weekdays:[7]}).proposed.map(s=>s.localDate), ['2026-01-11']);
});
test('earliest slots span windows, obey quota and ignore overlap', () => {
  const p = plan({publicationsPerDay:3, windows:[
    {start:'15:00',end:'16:00'}, {start:'09:15',end:'09:50'}, {start:'09:00',end:'09:45'},
  ]});
  assert.deepEqual(on(p, rules.startDate).map(s=>s.localTime), ['09:00','09:30','15:00']);
});
test('equal-to-now and elapsed slots are excluded even at exact minute boundary', () => {
  const p = plan({now:'2026-01-05T09:00:00Z'});
  assert.equal(p.proposed[0].at, at(rules.startDate,'09:01'));
  assert.equal(plan({now:'2026-01-08T00:00:00Z'}).proposed.length, 0);
});
test('same-day snapshots of occupied and confirmed moments count only once', () => {
  const confirmed = [{id:'A',at:'2026-01-05T08:00:00Z'}];
  const p = plan({now:'2026-01-05T08:30:00Z', publicationsPerDay:2,
    occupied:[at(rules.startDate,'08:00'),at(rules.startDate,'08:00')], confirmed});
  assert.deepEqual(p.days[0], {date:rules.startDate, requested:2, occupied:1, proposed:1, missing:0});
  assert.equal(on(p,rules.startDate)[0].localTime,'09:00');
});
test('externally occupied UTC minute is unavailable even with gap zero', () => {
  const p = plan({publicationsPerDay:2, minimumGapMinutes:0, occupied:['2026-01-05T09:00:42Z']});
  assert.deepEqual(on(p,rules.startDate).map(s=>s.localTime), ['09:01']);
});
test('fixed reservations on both sides constrain new slots; exact gap is allowed', () => {
  const p = plan({publicationsPerDay:4, occupied:[at(rules.startDate,'08:40'),at(rules.startDate,'09:40')]});
  assert.deepEqual(on(p,rules.startDate).map(s=>s.localTime), ['09:10']);
});
test('a reservation before the horizon still blocks close proposals', () => {
  const p = plan({windows:[{start:'00:00',end:'00:30'}], occupied:['2026-01-04T23:45:00Z']});
  assert.equal(p.proposed[0].at, at(rules.startDate,'00:15'));
});
test('minimum gap applies to proposed slots across midnight', () => {
  const p = plan({now:'2026-01-05T23:50:00Z', windows:[
    {start:'23:55',end:'24:00'}, {start:'00:00',end:'00:35'},
  ]});
  assert.equal(p.proposed[0].at, at(rules.startDate,'23:55'));
  assert.equal(p.proposed[1].at, at('2026-01-06','00:25'));
});
test('recalculation preserves confirmed records and regenerates suggestions without mutation', () => {
  const records = Object.freeze([
    Object.freeze({id:'weekday',at:'2026-01-05T09:00:00Z',note:'keep'}),
    Object.freeze({id:'outside',at:'2026-01-10T09:00:00Z'}),
  ]);
  const p = plan({confirmed:records, publicationsPerDay:2, windows:[{start:'15:00',end:'16:00'}]});
  assert.deepEqual(p.confirmed, records);
  assert.notEqual(p.confirmed, records);
  assert.deepEqual(on(p,rules.startDate).map(s=>s.localTime), ['15:00']);
  assert.ok(p.proposed.every(s=>s.status==='proposed'));
});
test('nonworking dates retain existing bookings without filling new slots', () => {
  const p = plan({weekdays:[], confirmed:[{id:'one',at:at(rules.startDate,'09:00')}]});
  assert.equal(p.proposed.length, 0);
  assert.deepEqual(p.days[0], {date:rules.startDate,requested:0,occupied:1,proposed:0,missing:0});
});
test('thin windows return a shortfall rather than violating the gap or end', () => {
  const p = plan({publicationsPerDay:3, windows:[{start:'09:10',end:'09:11'}]});
  assert.deepEqual(p.days[0], {date:rules.startDate,requested:3,occupied:0,proposed:1,missing:2});
});
test('timezone determines the calendar date and weekday, not UTC', () => {
  const p = plan({timeZone:'Pacific/Kiritimati', weekdays:[1],
    windows:[{start:'00:05',end:'00:06'}]});
  assert.equal(p.proposed[0].localDate,'2026-01-05');
  assert.equal(p.proposed[0].at,at('2026-01-04','10:05'));
});
test('spring DST excludes nonexistent local minutes without shifting the window', () => {
  const p = plan({timeZone:'Europe/Paris', startDate:'2026-03-29',
    windows:[{start:'02:10',end:'02:20'}]});
  assert.equal(on(p,'2026-03-29').length,0);
  assert.equal(p.days[0].missing,1);
  assert.equal(p.proposed[0].at,at('2026-03-30','00:10'));
});
test('autumn DST has two separate instants and uses actual elapsed minutes', () => {
  const p = plan({timeZone:'America/New_York', startDate:'2026-11-01',
    publicationsPerDay:2, minimumGapMinutes:60, windows:[{start:'01:30',end:'01:31'}]});
  assert.deepEqual(on(p,'2026-11-01').map(x=>[x.localTime,x.at]),
    [['01:30',at('2026-11-01','05:30')],['01:30',at('2026-11-01','06:30')]]);
});
test('autumn ambiguity can still use the second occurrence after the first has elapsed', () => {
  const p = plan({timeZone:'Europe/Paris', startDate:'2026-10-25',now:'2026-10-25T00:31:00Z',
    windows:[{start:'02:30',end:'02:31'}]});
  assert.equal(p.proposed[0].at,at('2026-10-25','01:30'));
});
test('bad dates, time zone, windows, limits and duplicates are rejected', () => {
  for (const invalid of [{days:4},{startDate:'2026-02-29'},{now:'2026-01-05T24:00:00Z'},
    {timeZone:'Europe/Nothing'},{timeZone:'+03:00'},{minimumGapMinutes:-1},{publicationsPerDay:1.5},
    {weekdays:[0]},{windows:[{start:'23:00',end:'01:00'}]},
    {confirmed:[{id:'X',at:at(rules.startDate,'10:00')},{id:'X',at:at(rules.startDate,'11:00')}]},
  ]) assert.throws(()=>plan(invalid), RangeError);
});
