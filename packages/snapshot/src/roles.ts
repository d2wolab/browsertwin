/**
 * Role words of the compat snapshot grammar, derived from APC fields.
 *
 * Rules (checked by the compat goldens):
 * 1. An explicit ARIA role (`aria_role` other than UNKNOWN/NONE) wins: the AXRole proto name,
 *    lower-cased without the `AX_ROLE_` prefix (`textfield`, `comboboxgrouping`, `navigation`).
 * 2. Otherwise form controls map by `FormControlType` (input type).
 * 3. Otherwise the `ContentAttributeType` name, lower-cased without the prefix (`anchor`, `list_item`,
 *    `dialog_modal`). A `<div role="dialog">` is `dialog` through rule 1.
 *
 * @module
 */
import { AXRole, ContentAttributeType, FormControlType } from "./proto/schema.generated.js";
import type { ApcNode } from "./proto/apc.js";

/** ContentAttributeType values used by the renderer. */
export const CA = {
  UNKNOWN: 0,
  ROOT: 1,
  CONTAINER: 2,
  IFRAME: 3,
  PARAGRAPH: 4,
  HEADING: 5,
  ORDERED_LIST: 6,
  UNORDERED_LIST: 7,
  FORM: 8,
  IMAGE: 9,
  TABLE: 10,
  TABLE_CELL: 11,
  TEXT: 20,
  TABLE_ROW: 21,
  ANCHOR: 22,
  LIST_ITEM: 23,
  FORM_CONTROL: 24,
  SVG_ROOT: 25,
  CANVAS: 26,
  VIDEO: 27,
  DIALOG_MODAL: 28,
  DIALOG_MODELESS: 29,
  MATH: 30,
} as const;

/** AXRole values with special meaning. */
export const AX_UNKNOWN = 181;
export const AX_NONE = 0;

const FORM_CONTROL_ROLE: Record<string, string> = {
  FORM_CONTROL_TYPE_CONTENT_EDITABLE: "textbox",
  FORM_CONTROL_TYPE_INPUT_CHECKBOX: "checkbox",
  FORM_CONTROL_TYPE_INPUT_RADIO: "radio",
  FORM_CONTROL_TYPE_INPUT_NUMBER: "spinbutton",
  FORM_CONTROL_TYPE_INPUT_RANGE: "spinbutton", // the compat grammar prints spinbutton for range
  FORM_CONTROL_TYPE_INPUT_SEARCH: "searchbox",
  FORM_CONTROL_TYPE_SELECT_ONE: "combobox",
  FORM_CONTROL_TYPE_SELECT_MULTIPLE: "listbox",
  FORM_CONTROL_TYPE_BUTTON_BUTTON: "button",
  FORM_CONTROL_TYPE_BUTTON_SUBMIT: "button",
  FORM_CONTROL_TYPE_BUTTON_RESET: "button",
  FORM_CONTROL_TYPE_BUTTON_POPOVER: "button",
  FORM_CONTROL_TYPE_INPUT_BUTTON: "button",
  FORM_CONTROL_TYPE_INPUT_SUBMIT: "button",
  FORM_CONTROL_TYPE_INPUT_RESET: "button",
  FORM_CONTROL_TYPE_INPUT_IMAGE: "button",
  FORM_CONTROL_TYPE_INPUT_COLOR: "button",
  FORM_CONTROL_TYPE_FIELDSET: "group",
  FORM_CONTROL_TYPE_OUTPUT: "status",
};

const roleCache = new Map<number, string>();

/** Lower-cased AXRole name, e.g. 170 -> `textfield`. */
export function axRoleName(value: number): string {
  let s = roleCache.get(value);
  if (s === undefined) {
    s = (AXRole[value] ?? `ax_role_${value}`).replace(/^AX_ROLE_/, "").toLowerCase();
    roleCache.set(value, s);
  }
  return s;
}

/** Role word for one APC node. */
export function roleOf(node: ApcNode): string {
  if (node.ariaRole && node.ariaRole !== AX_UNKNOWN) return axRoleName(node.ariaRole);
  switch (node.type) {
    case CA.FORM_CONTROL: {
      const name = FormControlType[node.formControl?.type ?? 0] ?? "";
      return FORM_CONTROL_ROLE[name] ?? "textbox";
    }
    default:
      return (ContentAttributeType[node.type] ?? "CONTENT_ATTRIBUTE_UNKNOWN").replace(/^CONTENT_ATTRIBUTE_/, "").toLowerCase();
  }
}
