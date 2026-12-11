// rbl voices: the assisted grouping of barks by sound. Names, merges and splits are also on the review page ("Dogs" tab).
import { openDatabase } from './common.mjs'
import * as vc from '../voices/voices.mjs'

const label = (v) => v.name || `voice ${v.id}`

export async function voices(ctx, { pos, flags }) {
  const sub = pos[0] ?? 'list'
  const db = openDatabase(ctx.layout)
  const num = (x, what) => { const n = Number(x); if (!Number.isInteger(n) || n < 1) throw new Error(`${what} must be a voice number (see rbl voices list)`); return n }
  if (sub === 'list') {
    const j = vc.listVoices(db)
    if (!j.voices.length) console.log('No voices yet. They appear once at least 8 similar barks have been heard (the worker groups them as it goes, or run: rbl voices run).')
    for (const v of j.voices) {
      const s = v.summary ?? {}
      console.log(`#${v.id}  ${v.name ? `"${v.name}"` : '(no name)'}  ${v.n_barks} barks in ${v.n_episodes} episodes${s.f0_hz ? `, pitch ~${Math.round(s.f0_hz)} Hz` : ''}${s.dur_ms ? `, bark ~${Math.round(s.dur_ms)} ms` : ''}`)
    }
    console.log(`${j.total_barks} barks counted, ${j.unassigned} not placed in any voice.`)
  } else if (sub === 'run') {
    const r = await vc.groupBarks(ctx.cfg, ctx.layout)
    console.log(`Grouped ${r.barks} barks: ${r.new_voices} new voice(s), ${r.matched} bark(s) added to existing voices, ${r.unassigned} left unassigned.`)
  } else if (sub === 'name') {
    const id = num(pos[1], 'name <id> <text>')
    const name = pos.slice(2).join(' ')
    if (!name) throw new Error('usage: rbl voices name <id> <name>')
    console.log(`Voice #${id} is now named "${vc.renameVoice(db, id, name).name}".`)
  } else if (sub === 'merge') {
    const r = vc.mergeVoices(db, num(pos[1], 'merge <from> <into>'), num(pos[2], 'merge <from> <into>'))
    console.log(`Merged: ${r.moved} bark(s) moved into voice #${r.into}.`)
  } else if (sub === 'split') {
    const id = num(pos[1], 'split <id>')
    if (flags.bark) {
      const ids = String(flags.bark).split(',').map(Number)
      const r = vc.splitVoice(db, id, ids)
      console.log(`${r.moved} bark(s) moved into new voice #${r.new_voice}.`)
    } else {
      const r = await vc.splitVoiceAuto(db, ctx.cfg, ctx.layout, id)
      console.log(`Voice #${id} divided in two: the smaller half is new voice #${r.new_voice}. Listen on the Dogs tab and merge back if it was wrong.`)
    }
  } else throw new Error('usage: rbl voices list | run | name <id> <name> | merge <from> <into> | split <id> [--bark id,id,...]')
}
