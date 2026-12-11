import test from 'node:test'
import assert from 'node:assert/strict'
import { computeImpact, affectedHours } from '../src/report/impact.mjs'
import { periodFromArgs } from '../src/report/period.mjs'
import { localToMs } from '../src/core/when.mjs'
import { tmpHome } from './helpers/tmp.mjs'
import { addDevice, addEpisode } from './helpers/episodes.mjs'
import { gatherReport } from '../src/report/data.mjs'
import { renderHtml } from '../src/report/html.mjs'

const tz = 'America/Denver'
const at = (day, h, mi=0) => localToMs(2026, 11, day, h, mi, 0, tz)
function fixture(overrides={}) {
  const period = periodFromArgs({from:'2026-11-02',to:'2026-11-03'}, tz)
  return {period, now:at(5,0), tz, episodes:[], detections:[], barks:[],
          coverage:[{start_ms:period.fromMs,end_ms:period.toMs,state:'listening'}], ...overrides}
}
function episode(id, start, end, status='confirmed', count=4) {
  return {id,start_ms:start,end_ms:end,status,barks_est:count}
}
test('separate bursts in one hour count once; crossing boundary counts both', () => {
  assert.equal(affectedHours([[at(2,9,10),at(2,9,11)],[at(2,9,40),at(2,9,41)]],at(2,0),at(3,0),tz),1)
  assert.equal(affectedHours([[at(2,9,59),at(2,10,1)]],at(2,0),at(3,0),tz),2)
  assert.equal(affectedHours([[at(2,9,59),at(2,10)]],at(2,0),at(3,0),tz),1)
})
test('quiet requires full coverage and completed windows, including overnight scope', () => {
  const m=computeImpact(fixture())
  assert.equal(m.periods.morning.bark_free,2)
  assert.equal(m.periods.evening_night.bark_free,1)
  assert.equal(m.days[1].periods.evening_night.state,'incomplete')
  const f=fixture();f.coverage[0].start_ms=at(2,7)
  assert.equal(computeImpact(f).days[0].periods.morning.state,'incomplete')
  assert.equal(computeImpact(fixture({now:at(2,10)})).days[0].periods.morning.state,'in_progress')
})
test('pending or unsure barking cannot be called bark-free in confirmed mode', () => {
  const f=fixture({episodes:[episode(1,at(2,8),at(2,8,1),'pending_review')]})
  const c=computeImpact(f)
  assert.equal(c.clock_hours,0)
  assert.equal(c.days[0].periods.morning.state,'needs_review')
  assert.equal(computeImpact({...f,mode:'detected'}).clock_hours,1)
  assert.equal(computeImpact({...f,episodes:[{...f.episodes[0],status:'rejected'}]}).days[0].periods.morning.state,'bark_free')
})
test('barks per day split by timestamps, including an episode starting before the selected period', () => {
  const e=episode(1,at(1,23,59),at(2,0,2),'confirmed',4)
  const f=fixture({episodes:[e],detections:[{id:7,episode_id:1,start_ms:e.start_ms,end_ms:e.end_ms,barks_est:4}],
    barks:[at(1,23,59),at(2,0),at(2,0,1),at(2,0,1)+1000].map(onset_ms=>({detection_id:7,onset_ms}))})
  const m=computeImpact(f)
  assert.equal(m.barks,3);assert.equal(m.days[0].barks,3);assert.equal(m.days[0].clock_hours,1)
})
test('missing count and unsplittable boundary counts are not fabricated', () => {
  const m=computeImpact(fixture({episodes:[episode(1,at(2,23,59),at(3,0,1),'confirmed',10)]}))
  assert.equal(m.barks,10)
  assert.equal(m.days[0].barks_incomplete,true)
  assert.equal(m.days[1].barks_incomplete,true)
  assert.equal(computeImpact(fixture({episodes:[episode(1,at(2,8),at(2,8,1),'confirmed',null)]})).barks_incomplete,true)
})
test('repeated DST clock-hours count separately; whole fall-back day has 25 hours', () => {
  const start=localToMs(2026,11,1,0,0,0,tz), end=at(2,0)
  assert.equal(affectedHours([[start,end]],start,end,tz),25)
})
test('multiple detections and episodes do not double count the same affected hour', () => {
  const f=fixture({episodes:[episode(1,at(2,9),at(2,9,10)),episode(2,at(2,9,5),at(2,9,20))]})
  const m=computeImpact(f)
  assert.equal(m.clock_hours,1); assert.equal(m.days[0].barks,8)
  assert.equal(m.hours_of_day[9],1)
  assert.equal(m.hours_of_day.reduce((a,b)=>a+b,0),m.clock_hours)
})
test('database-backed report exposes the same impact figures and renders clear labels', () => {
  const t=tmpHome()
  try {
    t.cfg.timezone=tz
    const device=addDevice(t.db)
    const id=addEpisode(t.db,{deviceId:device.id,start:at(2,9,10),end:at(2,9,11),status:'confirmed'})
    t.db.prepare('UPDATE episodes SET barks_est=8 WHERE id=?').run(id)
    const f=fixture()
    t.db.prepare("INSERT INTO coverage_spans(device_id,start_ms,end_ms,state) VALUES(?,?,?,'listening')").run(device.id,f.period.fromMs,f.period.toMs)
    const model=gatherReport({db:t.db,cfg:t.cfg,layout:t.layout,period:f.period,now:f.now,thumbs:0})
    assert.equal(model.impact.clock_hours,1)
    assert.equal(model.impact.days[0].barks,8)
    assert.equal(model.impact.periods.afternoon.bark_free,2)
    const html=renderHtml(model)
    assert.match(html,/Hours with barking interruptions/)
    assert.match(html,/Barks per day and bark-free periods/)
    assert.match(html,/does not establish whether the dogs were unattended/)
    assert.doesNotMatch(html,/min a day on average/)
    assert.match(html,/does not mean continuous barking throughout the hour/)
  } finally {t.cleanup()}
})
test('spring DST day has 23 distinct clock-hours', () => {
  const start=localToMs(2026,3,8,0,0,0,tz),end=localToMs(2026,3,9,0,0,0,tz)
  assert.equal(affectedHours([[start,end]],start,end,tz),23)
})
