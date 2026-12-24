import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ComponentRegistry, parseWorkflowYaml } from '@ap/core'
import { defineComponent } from '@ap/components'
import { fieldOrder, fieldOrders, toJson } from '@ap/runtime'

const Line = z.object({ sku: z.string(), description: z.string(), quantity: z.number() })
const Order = z.object({ from: z.string(), subject: z.string(), orderNumber: z.string(), total: z.number(), lines: z.array(Line), address: z.object({ street: z.string(), city: z.string() }).nullable() })

describe('the order of the fields of a box', () => {
  it('is the order its contract was written in, also in lists and in fields that may be empty', () => {
    const o = fieldOrder(toJson(Order, 'output'))
    expect(Object.keys(o)).toEqual(['from', 'subject', 'orderNumber', 'total', 'lines', 'address'])
    expect(Object.keys(o.lines!)).toEqual(['sku', 'description', 'quantity'])
    expect(Object.keys(o.address!)).toEqual(['street', 'city'])
  })
  it('joins the shapes of a union and ends for a contract that holds itself', () => {
    expect(Object.keys(fieldOrder(toJson(z.union([z.object({ a: z.string(), b: z.string() }), z.object({ b: z.string(), c: z.string() })]), 'output')))).toEqual(['a', 'b', 'c'])
    type T = { name: string; inside: T[] }
    const Tree: z.ZodType<T> = z.lazy(() => z.object({ name: z.string(), inside: z.array(Tree) }))
    expect(() => fieldOrder(toJson(Tree, 'output'))).not.toThrow()
    expect(fieldOrder(undefined)).toEqual({})
  })
  it('is given for each box that has code, and a box without code is left out', () => {
    const boxes = new ComponentRegistry()
    boxes.register(defineComponent({ kind: 'trigger', name: 'triggers/order', config: z.object({}), input: Order, output: Order, async run({ input }) { return input } }))
    const ir = parseWorkflowYaml('workflow: w\nversion: 1\nnodes:\n  got: { use: triggers/order }\n  next: { use: code/nobody-wrote-it }\nedges:\n  - got -> next\n')
    const f = fieldOrders(ir, boxes)
    expect(Object.keys(f)).toEqual(['got'])
    expect(Object.keys(f.got!.out).slice(0, 3)).toEqual(['from', 'subject', 'orderNumber'])
  })
})
