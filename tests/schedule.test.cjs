const test = require('node:test');
const assert = require('node:assert/strict');
const { pilotCommand } = require('../.test-build/pilot');
const { makeSchedule } = require('../.test-build/pilot-schedule');
const now = Date.parse('2028-01-31T08:30:00Z');

test('calendar periods use Moscow dates and clamp month end', () => {
  for (const [label, end] of [['3 дня','2028-02-03'],['Неделя','2028-02-07'],['Месяц','2028-02-29']]) {
    assert.equal(new Date(makeSchedule(label, [], now, 1).end).toISOString().slice(0,10), end);
  }
  assert.equal(new Date(makeSchedule('Неделя', [], Date.parse('2028-01-31T21:30Z'), 1).firstDay).getUTCDate(), 1);
});

test('approval books future slots, edits release them and period changes reuse hours', () => {
  let q = {version:0,drafts:[]};
  const run = (text,id) => {const result=pilotCommand(q,text,id,now);q=result.next ?? q;return result};
  run('/schedule 3 дня 12:00 10:00', 1);
  run('/draft Один',2);run('/draft Два',3);
  run('/approve 2 1',4);run('/approve 3 1',5);
  assert.equal(q.drafts[0].scheduledAt, Date.parse('2028-01-31T09:00Z'));
  assert.equal(q.drafts[1].scheduledAt, Date.parse('2028-02-01T07:00Z'));
  run('/edit 2 2 Три',6);
  assert.equal(q.drafts[0].scheduledAt, undefined);
  run('Месяц',7);
  assert.deepEqual(q.schedule.times,['10:00','12:00']);
  assert.equal(run('/schedule Неделя 25:00',8).next,undefined);
  run('/approve 2 3',9);
  assert.equal(q.drafts[0].scheduledAt, Date.parse('2028-01-31T09:00Z'));
  assert.equal(run('3 дня',1).next,undefined);
  assert.equal(pilotCommand(q,'/approve 2 3',11,now).next,undefined);
  run('/cancel 2 4',12);
  assert.equal(q.drafts[0].scheduledAt,undefined);
  assert.equal(pilotCommand(q,'/approve 3 2',13,Date.parse('2028-04-01')).next,undefined);
});
