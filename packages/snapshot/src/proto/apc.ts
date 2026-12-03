/**
 * Hand-written decoder for Chromium `AnnotatedPageContent` (protobuf wire format).
 *
 * Only the fields the renderer needs are read; everything else is skipped. Field numbers
 * come from {@link FIELDS}, generated from the vendored Chromium 157 `.proto`
 * (`vendor/chromium-proto`). No protobuf runtime dependency.
 *
 * @module
 */
import { FIELDS } from "./schema.generated.js";

/** Axis-aligned rectangle in CSS pixels (relative to the main frame viewport). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Form control details (`FormControlData`). */
export interface ApcFormControl {
  /** `FormControlType` enum value. */
  type: number;
  /** `name` attribute. */
  fieldName: string;
  placeholder: string;
  checked: boolean;
}

/** Iframe details (`IframeData`). */
export interface ApcFrame {
  url: string;
  /** `DocumentIdentifier.serialized_token`. */
  documentToken: string;
  /** `RedactedFrameMetadata.reason` when the frame content was redacted, else 0. */
  redactedReason: number;
}

/** One `ContentNode`, flattened with its `ContentAttributes`. */
export interface ApcNode {
  /** `ContentAttributeType` enum value. */
  type: number;
  /** `common_ancestor_dom_node_id` = CDP backendNodeId inside the node's own frame. */
  domId: number;
  /** `AXRole` enum value of an explicit/derived ARIA role, 0 when absent. */
  ariaRole: number;
  /** Accessible label (`aria-label` family). `undefined` when absent. */
  label?: string;
  /** `TextInfo.text_content`. */
  text?: string;
  /** Anchor URL (`AnchorData.url`). */
  url?: string;
  /** Image caption (alt). */
  imageCaption?: string;
  formControl?: ApcFormControl;
  frame?: ApcFrame;
  /** `Geometry.outer_bounding_box`. */
  outer?: Rect;
  /** `Geometry.visible_bounding_box`. */
  visible?: Rect;
  /** True when `InteractionInfo` was present. */
  hasInteraction: boolean;
  focusable: boolean;
  clickable: boolean;
  disabled: boolean;
  tabbable: boolean;
  /** `ClickabilityReason` values. */
  clickabilityReasons: number[];
  /** `AnnotatedRole` values (landmarks such as header/nav/main). */
  annotatedRoles: number[];
  children: ApcNode[];
}

/** Decoded page. */
export interface ApcPage {
  root: ApcNode;
  viewport?: Rect;
  mainFrameUrl?: string;
  mainFrameToken?: string;
}

const F_PAGE = FIELDS.AnnotatedPageContent;
const F_NODE = FIELDS.ContentNode;
const F_ATTR = FIELDS.ContentAttributes;
const F_GEOM = FIELDS.Geometry;
const F_RECT = FIELDS.BoundingRect;
const F_INT = FIELDS.InteractionInfo;
const F_TEXT = FIELDS.TextInfo;
const F_IMG = FIELDS.ImageInfo;
const F_ANCHOR = FIELDS.AnchorData;
const F_FC = FIELDS.FormControlData;
const F_IFRAME = FIELDS.IframeData;
const F_FRAME = FIELDS.FrameData;
const F_DOC = FIELDS.DocumentIdentifier;
const F_RED = FIELDS.RedactedFrameMetadata;

/** Thrown when the payload is not valid protobuf. */
export class ApcDecodeError extends Error {}

/** Minimal protobuf wire reader over a Buffer. */
class Reader {
  pos: number;
  constructor(readonly buf: Buffer, start: number, readonly end: number) {
    this.pos = start;
  }

  /** Reads a varint; returns its low 32 bits as a signed int (int32 / enum semantics). */
  varint(): number {
    const b = this.buf;
    let p = this.pos;
    let byte = b[p++]!;
    let lo = byte & 0x7f;
    if (byte & 0x80) {
      byte = b[p++]!; lo |= (byte & 0x7f) << 7;
      if (byte & 0x80) {
        byte = b[p++]!; lo |= (byte & 0x7f) << 14;
        if (byte & 0x80) {
          byte = b[p++]!; lo |= (byte & 0x7f) << 21;
          if (byte & 0x80) {
            byte = b[p++]!; lo |= (byte & 0x0f) << 28;
            // Up to 5 more bytes for 64-bit / negative values; ignored (high bits).
            while (byte & 0x80) {
              if (p >= this.end) throw new ApcDecodeError("varint overrun");
              byte = b[p++]!;
            }
          }
        }
      }
    }
    if (p > this.end) throw new ApcDecodeError("varint overrun");
    this.pos = p;
    return lo | 0;
  }

  /** Reads a length prefix and returns [start, end) of the payload, advancing past it. */
  bytes(): [number, number] {
    const len = this.varint() >>> 0;
    const s = this.pos;
    const e = s + len;
    if (e > this.end) throw new ApcDecodeError("length overrun");
    this.pos = e;
    return [s, e];
  }

  string(): string {
    const [s, e] = this.bytes();
    return this.buf.toString("utf8", s, e);
  }

  skip(wireType: number): void {
    switch (wireType) {
      case 0: this.varint(); return;
      case 1: this.pos += 8; break;
      case 2: this.bytes(); return;
      case 5: this.pos += 4; break;
      default: throw new ApcDecodeError(`unsupported wire type ${wireType}`);
    }
    if (this.pos > this.end) throw new ApcDecodeError("fixed overrun");
  }
}

function readRect(buf: Buffer, s: number, e: number): Rect {
  const r = new Reader(buf, s, e);
  const out: Rect = { x: 0, y: 0, w: 0, h: 0 };
  while (r.pos < e) {
    const key = r.varint();
    const f = key >>> 3;
    if ((key & 7) !== 0) { r.skip(key & 7); continue; }
    const v = r.varint();
    if (f === F_RECT.x) out.x = v;
    else if (f === F_RECT.y) out.y = v;
    else if (f === F_RECT.width) out.w = v;
    else if (f === F_RECT.height) out.h = v;
  }
  return out;
}

function readGeometry(buf: Buffer, s: number, e: number, node: ApcNode): void {
  const r = new Reader(buf, s, e);
  while (r.pos < e) {
    const key = r.varint();
    const f = key >>> 3;
    const wt = key & 7;
    if (wt === 2 && f === F_GEOM.outer_bounding_box) { const [a, b] = r.bytes(); node.outer = readRect(buf, a, b); }
    else if (wt === 2 && f === F_GEOM.visible_bounding_box) { const [a, b] = r.bytes(); node.visible = readRect(buf, a, b); }
    else r.skip(wt);
  }
}

function readInteraction(buf: Buffer, s: number, e: number, node: ApcNode): void {
  node.hasInteraction = true;
  const r = new Reader(buf, s, e);
  while (r.pos < e) {
    const key = r.varint();
    const f = key >>> 3;
    const wt = key & 7;
    if (f === F_INT.clickability_reasons) {
      if (wt === 2) { const [a, b] = r.bytes(); const pr = new Reader(buf, a, b); while (pr.pos < b) node.clickabilityReasons.push(pr.varint()); }
      else if (wt === 0) node.clickabilityReasons.push(r.varint());
      else r.skip(wt);
    } else if (wt === 0 && f === F_INT.is_focusable) node.focusable = r.varint() !== 0;
    else if (wt === 0 && f === F_INT.is_clickable) node.clickable = r.varint() !== 0;
    else if (wt === 0 && f === F_INT.is_disabled) node.disabled = r.varint() !== 0;
    else if (wt === 0 && f === F_INT.is_tabbable) node.tabbable = r.varint() !== 0;
    else r.skip(wt);
  }
  if (node.clickabilityReasons.length) node.clickable = true;
}

function readSingleString(buf: Buffer, s: number, e: number, field: number): string | undefined {
  const r = new Reader(buf, s, e);
  let out: string | undefined;
  while (r.pos < e) {
    const key = r.varint();
    if ((key >>> 3) === field && (key & 7) === 2) out = r.string();
    else r.skip(key & 7);
  }
  return out;
}

function readFormControl(buf: Buffer, s: number, e: number): ApcFormControl {
  const fc: ApcFormControl = { type: 0, fieldName: "", placeholder: "", checked: false };
  const r = new Reader(buf, s, e);
  while (r.pos < e) {
    const key = r.varint();
    const f = key >>> 3;
    const wt = key & 7;
    if (wt === 2 && f === F_FC.field_name) fc.fieldName = r.string();
    else if (wt === 2 && f === F_FC.placeholder) fc.placeholder = r.string();
    else if (wt === 0 && f === F_FC.form_control_type) fc.type = r.varint();
    else if (wt === 0 && f === F_FC.is_checked) fc.checked = r.varint() !== 0;
    else r.skip(wt);
  }
  return fc;
}

function readFrameData(buf: Buffer, s: number, e: number, out: { url: string; documentToken: string }): void {
  const r = new Reader(buf, s, e);
  while (r.pos < e) {
    const key = r.varint();
    const f = key >>> 3;
    const wt = key & 7;
    if (wt === 2 && f === F_FRAME.url) out.url = r.string();
    else if (wt === 2 && f === F_FRAME.document_identifier) { const [a, b] = r.bytes(); out.documentToken = readSingleString(buf, a, b, F_DOC.serialized_token) ?? ""; }
    else r.skip(wt);
  }
}

function readIframe(buf: Buffer, s: number, e: number): ApcFrame {
  const fr: ApcFrame = { url: "", documentToken: "", redactedReason: 0 };
  const r = new Reader(buf, s, e);
  while (r.pos < e) {
    const key = r.varint();
    const f = key >>> 3;
    const wt = key & 7;
    if (wt === 2 && f === F_IFRAME.frame_data) { const [a, b] = r.bytes(); readFrameData(buf, a, b, fr); }
    else if (wt === 2 && f === F_IFRAME.redacted_frame_metadata) {
      const [a, b] = r.bytes();
      const rr = new Reader(buf, a, b);
      while (rr.pos < b) { const k = rr.varint(); if ((k >>> 3) === F_RED.reason && (k & 7) === 0) fr.redactedReason = rr.varint(); else rr.skip(k & 7); }
      if (!fr.redactedReason) fr.redactedReason = -1;
    } else r.skip(wt);
  }
  return fr;
}

function readAttributes(buf: Buffer, s: number, e: number, node: ApcNode): void {
  const r = new Reader(buf, s, e);
  while (r.pos < e) {
    const key = r.varint();
    const f = key >>> 3;
    const wt = key & 7;
    if (wt === 0 && f !== F_ATTR.annotated_roles) {
      if (f === F_ATTR.attribute_type) node.type = r.varint();
      else if (f === F_ATTR.common_ancestor_dom_node_id) node.domId = r.varint();
      else if (f === F_ATTR.aria_role) node.ariaRole = r.varint();
      else r.skip(wt);
      continue;
    }
    if (f === F_ATTR.annotated_roles) {
      if (wt === 2) { const [a, b] = r.bytes(); const pr = new Reader(buf, a, b); while (pr.pos < b) node.annotatedRoles.push(pr.varint()); }
      else if (wt === 0) node.annotatedRoles.push(r.varint());
      else r.skip(wt);
      continue;
    }
    if (wt !== 2) { r.skip(wt); continue; }
    switch (f) {
      case F_ATTR.label: node.label = r.string(); break;
      case F_ATTR.text_data: { const [a, b] = r.bytes(); node.text = readSingleString(buf, a, b, F_TEXT.text_content) ?? ""; break; }
      case F_ATTR.anchor_data: { const [a, b] = r.bytes(); node.url = readSingleString(buf, a, b, F_ANCHOR.url) ?? ""; break; }
      case F_ATTR.image_data: { const [a, b] = r.bytes(); node.imageCaption = readSingleString(buf, a, b, F_IMG.image_caption); break; }
      case F_ATTR.form_control_data: { const [a, b] = r.bytes(); node.formControl = readFormControl(buf, a, b); break; }
      case F_ATTR.iframe_data: { const [a, b] = r.bytes(); node.frame = readIframe(buf, a, b); break; }
      case F_ATTR.geometry: { const [a, b] = r.bytes(); readGeometry(buf, a, b, node); break; }
      case F_ATTR.interaction_info: { const [a, b] = r.bytes(); readInteraction(buf, a, b, node); break; }
      default: r.skip(wt);
    }
  }
}

function newNode(): ApcNode {
  return {
    type: 0, domId: 0, ariaRole: 0, hasInteraction: false, focusable: false, clickable: false,
    disabled: false, tabbable: false, clickabilityReasons: [], annotatedRoles: [], children: [],
  };
}

function readNode(buf: Buffer, s: number, e: number, depth: number): ApcNode {
  if (depth > 4096) throw new ApcDecodeError("tree too deep");
  const node = newNode();
  const r = new Reader(buf, s, e);
  while (r.pos < e) {
    const key = r.varint();
    const f = key >>> 3;
    const wt = key & 7;
    if (wt === 2 && f === F_NODE.children_nodes) { const [a, b] = r.bytes(); node.children.push(readNode(buf, a, b, depth + 1)); }
    else if (wt === 2 && f === F_NODE.content_attributes) { const [a, b] = r.bytes(); readAttributes(buf, a, b, node); }
    else r.skip(wt);
  }
  return node;
}

/**
 * Decodes an `AnnotatedPageContent` payload.
 *
 * @param input Raw bytes or the base64 string CDP returns.
 */
export function decodeApc(input: Buffer | Uint8Array | string): ApcPage {
  const buf = typeof input === "string" ? Buffer.from(input, "base64")
    : Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const r = new Reader(buf, 0, buf.length);
  let root: ApcNode | undefined;
  const page: Partial<ApcPage> = {};
  while (r.pos < buf.length) {
    const key = r.varint();
    const f = key >>> 3;
    const wt = key & 7;
    if (wt === 2 && f === F_PAGE.root_node) { const [a, b] = r.bytes(); root = readNode(buf, a, b, 0); }
    else if (wt === 2 && f === F_PAGE.viewport_geometry) { const [a, b] = r.bytes(); page.viewport = readRect(buf, a, b); }
    else if (wt === 2 && f === F_PAGE.main_frame_data) {
      const [a, b] = r.bytes();
      const fr = { url: "", documentToken: "" };
      readFrameData(buf, a, b, fr);
      page.mainFrameUrl = fr.url;
      page.mainFrameToken = fr.documentToken;
    } else r.skip(wt);
  }
  if (!root) throw new ApcDecodeError("AnnotatedPageContent has no root_node");
  page.root = root;
  return page as ApcPage;
}
