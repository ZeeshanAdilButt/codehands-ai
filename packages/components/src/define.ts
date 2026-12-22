import { defineComponent as define, type ComponentDef } from '@ap/core'
import type { ComponentContext } from '@ap/ports'

/** `defineComponent` with the context type filled in. */
export function defineComponent<C, I, O>(def: ComponentDef<C, I, O, ComponentContext>): ComponentDef<C, I, O, ComponentContext> {
  return define(def)
}
