import { describe, expect, it } from 'vitest'
import { resourceOf, tablesInSql, touchesOf } from '@ap/services'

describe('which table a recorded call used', () => {
  it('reads the tables out of a statement', () => {
    expect(tablesInSql('select id from customers where lower(name) = lower($1)')).toEqual([{ table: 'customers', op: 'read' }])
    expect(tablesInSql('select * from public.order_lines l join "Price List" p on p.item = l.item')).toEqual([{ table: 'order_lines', op: 'read' }, { table: 'Price List', op: 'read' }])
    expect(tablesInSql('insert into credit_notes values ($1) on conflict do update set amount = 1')).toEqual([{ table: 'credit_notes', op: 'write' }])
    expect(tablesInSql('with open as (select * from orders) select * from open where due is distinct from closed for update')).toEqual([{ table: 'orders', op: 'read' }])
    expect(tablesInSql(`select extract(year from created_at), 'from nowhere' from unnest($1::int[]) -- from a comment`)).toEqual([])
    expect(tablesInSql('SELECT * FROM [dbo].[SalesOrders]')).toEqual([{ table: 'SalesOrders', op: 'read' }])
  })

  it('reads what a web address is about', () => {
    expect(resourceOf('POST', '/orders')).toEqual({ table: 'orders', op: 'write', id: null })
    expect(resourceOf('PUT', '/leads/ada%40example.com')).toEqual({ table: 'leads', op: 'write', id: 'ada@example.com' })
    expect(resourceOf('GET', 'https://erp.example.com/api/v2.0/companies(1)/salesOrders(7)?$top=1')).toEqual({ table: 'salesOrders', op: 'read', id: null })
    expect(resourceOf('POST', '/sale.order/search_read')).toEqual({ table: 'sale.order', op: 'read', id: null })
    expect(resourceOf('POST', '/messages/18c2f/modify')).toEqual({ table: 'messages', op: 'write', id: '18c2f' })
    expect(resourceOf('POST', '/send')).toEqual({ table: 'messages', op: 'write', id: null })
  })

  it('says what was written, and what was not', () => {
    const post = (data: object) => touchesOf({ type: 'call.http', nodeId: 'create', data: { name: 'erp-api.POST', input: { url: '/orders', body: {} }, ...data } })[0]
    expect(post({ output: { status: 201, body: { id: 'SO-1001' } } })).toMatchObject({ step: 'create', system: 'erp-api', table: 'orders', op: 'write', id: 'SO-1001', outcome: 'done' })
    expect(post({ output: { status: 500 } })).toMatchObject({ outcome: 'failed' })
    expect(post({ output: { status: 201, body: { id: 'SO-1001' } }, replayed: true })).toMatchObject({ outcome: 'recorded' })
    expect(post({ output: { status: 202, body: { dryRun: true } } })).toMatchObject({ outcome: 'not_sent' })
  })

  it('knows the tools for the own tables of a workspace, and leaves other calls out', () => {
    expect(touchesOf({ type: 'call.tool', nodeId: 'n', data: { name: 'table-find', input: { table: 'orders' }, output: { rows: [1, 2] } } })).toMatchObject([{ system: null, table: 'orders', op: 'read', rows: 2 }])
    expect(touchesOf({ type: 'call.tool', nodeId: 'n', data: { name: 'web-search', input: {} } })).toEqual([])
    expect(touchesOf({ type: 'call.model', nodeId: 'n', data: { name: 'fake-fast' } })).toEqual([])
  })
})
