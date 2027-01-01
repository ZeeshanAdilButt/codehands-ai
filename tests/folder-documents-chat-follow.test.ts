import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyDocumentsChat, createPlatform, hasSetUp, setUpBy, type Platform } from '@ap/control-api'
import { workspaceFacts } from '../apps/console/src/documents-chat.ts'

/**
 * What the setup of a folder does to things that are in the workspace already.
 *
 * An assistant this folder made follows its file: what the file changed since the last setup reaches the workspace,
 * and the setup says so. What a person set on the screen and the file did not touch stays. An assistant or a
 * collection somebody else made is left alone and told about. Nothing is removed.
 *
 * The platform is real. No model is asked.
 */
const T = 'follow-office'
let p: Platform

const articles = { name: 'desk-articles', title: 'Desk articles', why: 'Every answer comes from them.' }
const desk = (settings: Record<string, unknown> = {}, title = 'Desk help') => ({
  assistants: [{ name: 'desk-help', title, why: 'Customers ask it.', workflow: 'assistant-desk-help', settings: { knowledge: ['desk-articles'], show: { customer: 'quotes', admin: 'full' }, api: true, ...settings } }],
})
const setUp = (folder: string, assistants?: unknown, knowledge: unknown[] = [articles]) => applyDocumentsChat(p, T, { folder, files: { ...(knowledge.length ? { knowledge: { knowledge } } : {}), ...(assistants ? { assistants } : {}) } })
const saved = () => p.assistants.get(T, 'desk-help')

beforeAll(async () => {
  p = await createPlatform({ worker: { retryInMs: 0 } })
  await p.services.admin.ensureTenant(T, 'Follow office')
}, 120000)
afterAll(async () => {
  await p.close()
})

describe('an assistant this folder made follows its file', () => {
  it('the first setup makes it and writes down that this folder did', async () => {
    const r = await setUp('desk', desk())
    expect(r.collections.made).toEqual(['desk-articles'])
    expect(r.assistants.made).toEqual(['desk-help'])
    expect(r.assistants.changed).toBeUndefined()
    expect([...(await setUpBy(p, T, 'assistant', 'desk')).keys()]).toEqual(['desk-help'])
    expect([...(await setUpBy(p, T, 'collection', 'desk')).keys()]).toEqual(['desk-articles'])
    expect(await hasSetUp(p, T, 'desk')).toBe(true)
    expect(await hasSetUp(p, T, 'another')).toBe(false)
  })

  it('a setup with the same file changes nothing and says nothing', async () => {
    const r = await setUp('desk', desk())
    expect(r).toEqual({ collections: { made: [], there: ['desk-articles'], notMade: [] }, assistants: { made: [], there: ['desk-help'], waiting: [] }, notes: [] })
  })

  it('what the file changed reaches the workspace, and what a person set on the screen stays', async () => {
    // a person writes two texts on the screen
    await p.assistants.update(T, 'desk-help', { settings: { nothingFound: 'Please ask the desk.', handover: { message: 'A person will answer here.' } } }, 'dana')
    const r = await setUp('desk', desk({ show: { customer: 'none', admin: 'full' }, api: false }, 'Help desk'))
    expect(r.assistants.changed).toEqual(['desk-help'])
    expect(r.assistants.there).toEqual(['desk-help'])
    const a = await saved()
    expect(a.title).toBe('Help desk')
    expect(a.settings).toMatchObject({ show: { customer: 'none', admin: 'full' }, api: false, nothingFound: 'Please ask the desk.', handover: { message: 'A person will answer here.' } })
    const note = r.notes.find((n) => n.includes('"desk-help"'))!
    expect(note).toContain('was changed to what assistants.yaml now says')
    expect(note).toContain('show.customer is now "none"')
    expect(note).toContain('api is now false')
    expect(note).toContain('title is now "Help desk"')
    expect(note).not.toContain('nothingFound')
  })

  it('a setting the file no longer names goes back to its default', async () => {
    await setUp('desk', desk({ grounded: false, show: { customer: 'none', admin: 'full' }, api: false }, 'Help desk'))
    expect((await saved()).settings.grounded).toBe(false)
    const r = await setUp('desk', desk({ show: { customer: 'none', admin: 'full' }, api: false }, 'Help desk'))
    expect((await saved()).settings.grounded).toBe(true)
    expect(r.notes.join(' ')).toContain('grounded is now true')
  })

  it('a value a person set on the screen is not put back while the file stays the same', async () => {
    await p.assistants.update(T, 'desk-help', { settings: { show: { customer: 'titles' } } }, 'dana')
    const r = await setUp('desk', desk({ show: { customer: 'none', admin: 'full' }, api: false }, 'Help desk'))
    expect(r.notes).toEqual([])
    expect((await saved()).settings.show.customer).toBe('titles')
  })

  it('a change the assistant service refuses is told, and the assistant stays as it was', async () => {
    const want = desk({ knowledge: ['desk-articles', 'no-such-collection'], show: { customer: 'none', admin: 'full' }, api: false }, 'Help desk')
    const r = await setUp('desk', want)
    expect(r.assistants.changed).toBeUndefined()
    expect(r.notes.find((n) => n.includes('"desk-help"'))).toMatch(/could not be changed to what assistants\.yaml now says \(knowledge\).*no-such-collection.*It is still as it was\./)
    expect((await saved()).settings.knowledge).toEqual(['desk-articles'])
    // it is tried again, and told again, as long as the file asks for it
    expect((await setUp('desk', want)).notes.find((n) => n.includes('"desk-help"'))).toContain('could not be changed')
  })
})

describe('what this folder made and its files no longer have', () => {
  it('is still in the workspace, and the setup says so: nothing is removed', async () => {
    const r = await setUp('desk', undefined)
    expect(r.notes).toEqual(['The assistant "desk-help" was made by this folder, and assistants.yaml no longer has it. It is still in the workspace, with its conversations. Remove it under Assistants if it is not wanted any more.'])
    expect((await p.assistants.list(T)).map((a) => a.name)).toContain('desk-help')
  })

  it('is told of a collection too, and of an open route', async () => {
    await p.assistants.update(T, 'desk-help', { settings: { api: true } }, 'dana')
    const r = await setUp('desk', undefined, [])
    expect(r.notes).toHaveLength(2)
    expect(r.notes[0]).toContain('with its conversations, and other products can still reach it with a key')
    expect(r.notes[1]).toBe('The collection "desk-articles" was made by this folder, and knowledge.yaml no longer has it. It is still in the workspace, with the documents that were added to it. Remove it under Knowledge if it is not wanted any more.')
  })

  it('says nothing more once a person removed them', async () => {
    await p.assistants.remove(T, 'desk-help', 'dana')
    await p.knowledge.remove(T, 'desk-articles', 'dana')
    expect((await setUp('desk', undefined, [])).notes).toEqual([])
  })

  it('an assistant a person then makes under the same name is not this folder\'s', async () => {
    await setUp('desk', undefined)
    await p.assistants.create(T, { name: 'desk-help', title: 'Made by hand', settings: { knowledge: ['desk-articles'], show: { customer: 'titles', admin: 'full' } } }, 'dana')
    expect([...(await setUpBy(p, T, 'assistant', 'desk')).keys()]).toEqual([])
    const r = await setUp('desk', desk({ show: { customer: 'none', admin: 'full' }, api: false }))
    expect(r.assistants.changed).toBeUndefined()
    expect((await saved()).settings.show.customer).toBe('titles')
    const note = r.notes.find((n) => n.includes('"desk-help"'))!
    expect(note).toContain('was in the workspace before this folder set it up, so it was left as it is')
    expect(note).toContain('show.customer is "titles" (the file says "none")')
    expect(note).toContain('title is "Made by hand" (the file says "Desk help")')
  })
})

describe('a collection of the file that somebody else made under the same name', () => {
  const lists = { name: 'rate-lists', title: 'Public rate lists', why: 'Every rate a customer is told comes from them.' }
  const help = { assistants: [{ name: 'rate-help', title: 'Rate help', why: 'Customers ask it.', workflow: 'assistant-rate-help', settings: { knowledge: ['rate-lists'], show: { customer: 'quotes', admin: 'full' } } }] }
  const made = async () => (await p.assistants.list(T)).some((a) => a.name === 'rate-help')

  it('is left as it is, no assistant of this folder is put on it, and the setup says both', async () => {
    await p.knowledge.create(T, { name: 'rate-lists', title: 'Internal rate lists', access: { readers: 'builders' } }, 'dana')
    const r = await setUp('rates', help, [lists])
    expect(r.collections).toEqual({ made: [], there: ['rate-lists'], notMade: [] })
    expect(r.assistants.waiting).toEqual([{ name: 'rate-help', why: 'it would read the collection "rate-lists", which was in the workspace before this folder was set up' }])
    expect(await made()).toBe(false)
    expect(r.notes[0]).toContain('The collection "rate-lists" was in the workspace before this folder was set up, under the title "Internal rate lists". It was left as it is')
    expect(r.notes[1]).toBe('The assistant "rate-help" is not made yet: it would read the collection "rate-lists", which was in the workspace before this folder was set up. It is made once a person has confirmed that collection for this folder, or once the collection of this system has another name.')
    // and it stays so, however often the folder is set up
    expect((await setUp('rates', help, [lists])).assistants.waiting).toHaveLength(1)
    expect((await p.knowledge.get(T, 'rate-lists')).title).toBe('Internal rate lists')
  })

  it('an assistant the folder made earlier is not moved onto it either', async () => {
    const other = { name: 'rate-notes', title: 'Rate notes', why: 'x' }
    const before = { assistants: [{ ...help.assistants[0]!, name: 'rate-notes-help', workflow: 'assistant-rate-notes-help', settings: { knowledge: ['rate-notes'] } }] }
    expect((await setUp('rates-2', before, [other])).assistants.made).toEqual(['rate-notes-help'])
    const after = { assistants: [{ ...before.assistants[0]!, settings: { knowledge: ['rate-notes', 'rate-lists'] } }] }
    const r = await setUp('rates-2', after, [other, lists])
    expect(r.assistants.changed).toBeUndefined()
    expect((await p.assistants.get(T, 'rate-notes-help')).settings.knowledge).toEqual(['rate-notes'])
    expect(r.notes.find((n) => n.includes('"rate-notes-help"'))).toContain('was not changed to what assistants.yaml now says: it would read the collection "rate-lists"')
  })

  it('once a person has confirmed it for this folder the assistant is made, and the other folder still waits', async () => {
    const r = await applyDocumentsChat(p, T, { folder: 'rates', files: { knowledge: { knowledge: [lists] }, assistants: help }, confirm: ['rate-lists', 'not-in-the-file'] })
    expect(r.assistants.made).toEqual(['rate-help'])
    expect(r.notes[0]).toBe('The collection "rate-lists" was in the workspace before this folder was set up. It is confirmed for this folder now, so its assistants may read it.')
    expect((await p.knowledge.get(T, 'rate-lists')).title).toBe('Internal rate lists')
    // it holds without being said again
    expect(await setUp('rates', help, [lists])).toEqual({ collections: { made: [], there: ['rate-lists'], notMade: [] }, assistants: { made: [], there: ['rate-help'], waiting: [] }, notes: [] })
    expect((await setUp('rates-2', undefined, [lists])).notes[0]).toContain('was in the workspace before this folder was set up')
    // a confirmed collection was never this folder's, so nothing is said of it when the file lets it go
    expect((await setUp('rates', help, [])).notes.join(' ')).not.toContain('was made by this folder, and knowledge.yaml no longer has it')
  })

  it('Ask AI is told the names that are taken, without the ones the folder made, confirmed or has from its blueprint', async () => {
    expect((await workspaceFacts(p, T)).collections).toEqual(expect.arrayContaining(['rate-lists', 'rate-notes']))
    const second = (await workspaceFacts(p, T, { name: 'rates-2' })).collections
    expect(second).toContain('rate-lists')
    expect(second).not.toContain('rate-notes')
    expect((await workspaceFacts(p, T, { name: 'rates' })).collections).not.toContain('rate-lists')
    expect((await workspaceFacts(p, T, { name: 'new-folder', known: ['rate-lists'] })).collections).not.toContain('rate-lists')
  })

  it('a collection the blueprint of the folder brings is the folder\'s own', async () => {
    await p.knowledge.create(T, { name: 'bp-articles', title: 'Articles of the blueprint' }, 'seed')
    const file = { assistants: [{ name: 'bp-help', title: 'Help', why: 'x', workflow: 'assistant-bp-help', settings: { knowledge: ['bp-articles'] } }] }
    const r = await applyDocumentsChat(p, T, { folder: 'from-blueprint', files: { knowledge: { knowledge: [{ name: 'bp-articles', title: 'Articles', why: 'x' }] }, assistants: file }, known: ['bp-articles'] })
    expect(r.assistants.made).toEqual(['bp-help'])
    expect(r.notes).toEqual([])
  })
})

describe('a file that has what the spec of the folder does not ask for', () => {
  const notes = { name: 'mail-notes', title: 'Mail notes', why: 'x' }
  const extra = { name: 'mail-extra', title: 'Mail extra', why: 'x' }
  const help = { assistants: [{ name: 'mail-help', title: 'Mail help', why: 'x', workflow: 'assistant-mail-help', settings: { knowledge: ['mail-notes'], api: true } }] }
  const withSpec = (spec: { collections: string[]; assistants: string[] }, knowledge: unknown[] = [notes, extra]) => applyDocumentsChat(p, T, { folder: 'mail', files: { knowledge: { knowledge }, assistants: help }, spec })
  const there = async () => ({ collections: (await p.knowledge.list(T)).map((k) => k.name).filter((n) => n.startsWith('mail-')), assistants: (await p.assistants.list(T)).map((a) => a.name).filter((n) => n.startsWith('mail-')) })

  it('makes only what the spec has, and names the rest', async () => {
    const r = await withSpec({ collections: ['mail-notes'], assistants: [] })
    expect(r.collections).toEqual({ made: ['mail-notes'], there: [], notMade: [{ name: 'mail-extra', why: 'the spec of this folder does not ask for it' }] })
    expect(r.assistants).toEqual({ made: [], there: [], waiting: [{ name: 'mail-help', why: 'the spec of this folder does not ask for it' }] })
    expect(await there()).toEqual({ collections: ['mail-notes'], assistants: [] })
    expect(r.notes.find((n) => n.includes('"mail-help"'))).toBe('assistants.yaml has the assistant "mail-help", and the spec of this folder has no assistant of that name, so it was not made. The file was changed by hand, or the owner took the assistant out after that and the file was kept because of the change by hand. Add the assistant in Ask AI if it is wanted, or take it out of the file.')
    expect(r.notes.find((n) => n.includes('"mail-extra"'))).toContain('the spec of this folder has no collection of that name, so it was not made')
  })

  it('makes it once the spec asks for it, and without a spec every entry counts', async () => {
    expect((await withSpec({ collections: ['mail-notes'], assistants: ['mail-help'] })).assistants.made).toEqual(['mail-help'])
    const r = await applyDocumentsChat(p, T, { folder: 'mail', files: { knowledge: { knowledge: [notes, extra] }, assistants: help } })
    expect(r.collections.made).toEqual(['mail-extra'])
  })

  it('what the folder made and the spec no longer has is told as still there, whatever the kept file says', async () => {
    const r = await withSpec({ collections: ['mail-notes'], assistants: [] })
    expect(r.assistants).toEqual({ made: [], there: [], waiting: [] })
    expect(r.notes).toEqual([
      'The assistant "mail-help" was made by this folder, and the spec of this folder no longer has it. It is still in the workspace, with its conversations, and other products can still reach it with a key. Remove it under Assistants if it is not wanted any more.',
      'The collection "mail-extra" was made by this folder, and the spec of this folder no longer has it. It is still in the workspace, with the documents that were added to it. Remove it under Knowledge if it is not wanted any more.',
    ])
    // the kept file is not applied to it any more
    const changed = { assistants: [{ ...help.assistants[0]!, settings: { knowledge: ['mail-notes'], api: false } }] }
    await applyDocumentsChat(p, T, { folder: 'mail', files: { knowledge: { knowledge: [notes] }, assistants: changed }, spec: { collections: ['mail-notes'], assistants: [] } })
    expect((await p.assistants.get(T, 'mail-help')).settings.api).toBe(true)
  })
})

describe('an assistant another folder made', () => {
  it('is left as it is, and the setup says where it is not as this file says', async () => {
    const shared = (customer: string) => ({ assistants: [{ name: 'shared-help', title: 'Shared help', why: 'x', workflow: 'assistant-shared-help', settings: { show: { customer, admin: 'full' } } }] })
    expect((await setUp('first', shared('none'), [])).assistants.made).toEqual(['shared-help'])
    const r = await setUp('second', shared('quotes'), [])
    expect(r.assistants.there).toEqual(['shared-help'])
    expect((await p.assistants.get(T, 'shared-help')).settings.show.customer).toBe('none')
    expect(r.notes.find((n) => n.includes('"shared-help"'))).toContain('show.customer is "none" (the file says "quotes")')
    // the folder that made it still changes it
    const again = await setUp('first', shared('quotes'), [])
    expect(again.assistants.changed).toEqual(['shared-help'])
    expect((await p.assistants.get(T, 'shared-help')).settings.show.customer).toBe('quotes')
  })
})
