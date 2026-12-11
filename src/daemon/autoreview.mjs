// Rule reviewer (off by default). When the owner turns it on, clear cases are decided without a listen:
// an episode with very little detected barking is rejected, one with a lot is accepted, and everything in
// between stays pending for the owner. With both limits set to the same number nothing is left in between: every
// episode is decided by the rule and the review page drops its queue (decidesAll). Decisions are ordinary review rows with reviewer 'rule', so they are
// append-only, visible in the manifest and the report, and the owner can override any of them on the review page.
import { submitReview } from '../ui/api.mjs'

export const RULE_REVIEWER = 'rule'

export function ruleFor(cfg) {
  const a = cfg.auto_review ?? {}
  const rej = Number(a.reject_max_active_s), con = Number(a.confirm_min_active_s)
  const mb = a.confirm_min_barks == null ? NaN : Number(a.confirm_min_barks)
  return { enabled: Boolean(a.enabled), rejectMaxS: Number.isFinite(rej) ? rej : null, confirmMinS: Number.isFinite(con) ? con : null, minBarks: Number.isFinite(mb) && mb > 0 ? mb : null }
}

// True when the rule leaves nothing for the owner: it is on and the two limits meet.
export function decidesAll(rule) { return Boolean(rule.enabled) && rule.rejectMaxS != null && rule.confirmMinS != null && rule.confirmMinS <= rule.rejectMaxS }

const tooFewBarks = (ep, rule) => rule.minBarks != null && (ep.barks_est ?? 0) < rule.minBarks

// What the rule would decide for one episode row: 'reject', 'confirm' or null (leave for the owner).
export function ruleDecision(ep, rule) {
  const s = ep.active_ms / 1000
  if (rule.rejectMaxS != null && s <= rule.rejectMaxS) return 'reject'
  if (rule.confirmMinS != null && s > rule.confirmMinS) {
    // long enough, but too few separate barks: not accepted. Rejected when the limits meet, otherwise left for the owner.
    if (tooFewBarks(ep, rule)) return rule.rejectMaxS != null && rule.confirmMinS <= rule.rejectMaxS ? 'reject' : null
    return 'confirm'
  }
  return null
}

export function applyAutoReview(db, cfg, { now = Date.now(), dryRun = false, force = false } = {}) {
  const rule = ruleFor(cfg)
  const out = { enabled: rule.enabled, applied: !dryRun, confirmed: [], rejected: [], skipped: [], left: 0 }
  if (!rule.enabled && !force) return out
  if (rule.rejectMaxS != null && rule.confirmMinS != null && rule.confirmMinS < rule.rejectMaxS) throw new Error('auto_review: confirm_min_active_s is below reject_max_active_s')
  for (const ep of db.prepare("SELECT * FROM episodes WHERE status = 'pending_review' ORDER BY start_ms").all()) {
    const d = ruleDecision(ep, rule)
    if (!d) { out.left++; continue }
    const s = (ep.active_ms / 1000).toFixed(1)
    const note = d === 'reject' && tooFewBarks(ep, rule) && ep.active_ms / 1000 > rule.rejectMaxS ? `rule: ${s} s of detected barking but only ${ep.barks_est ?? 0} separate bark${(ep.barks_est ?? 0) === 1 ? '' : 's'}, fewer than ${rule.minBarks}` : d === 'reject' ? `rule: ${s} s of detected barking, at or under ${rule.rejectMaxS} s` : `rule: ${s} s of detected barking, over ${rule.confirmMinS} s`
    if (d === 'confirm' && !ep.excerpt_file_id) { out.skipped.push(ep.id); continue }
    if (!dryRun) {
      try { submitReview(db, cfg, ep.id, { decision: d, note }, now, { reviewer: RULE_REVIEWER }) } catch (e) { out.skipped.push(ep.id); continue }
    }
    (d === 'confirm' ? out.confirmed : out.rejected).push(ep.id)
  }
  return out
}

// How the rule's two limits compare with what the owner decided by ear (latest owner decision per episode).
export function ruleTrackRecord(db, rule) {
  const rows = db.prepare(`SELECT e.active_ms, e.barks_est, r.decision FROM reviews r JOIN episodes e ON e.id = r.episode_id
                           WHERE r.id IN (SELECT MAX(id) FROM reviews WHERE reviewer != ? GROUP BY episode_id) AND r.decision IN ('confirm', 'reject')`).all(RULE_REVIEWER)
  const t = { above: { confirm: 0, reject: 0 }, below: { confirm: 0, reject: 0 }, between: { confirm: 0, reject: 0 } }
  for (const r of rows) { const d = ruleDecision(r, rule); t[d === 'confirm' ? 'above' : d === 'reject' ? 'below' : 'between'][r.decision]++ }
  return t
}
