// Minimal, non-validating XML reader for small, well-formed data files
// (FAA AIXM MVA charts). Untrusted input: DOCTYPE/ENTITY declarations are
// refused (no entity expansion of any kind beyond the five predefined
// entities and numeric references), element nesting and size are bounded.
// Namespace prefixes are dropped: elements and attributes are matched by
// local name ("ns3:Airspace" → "Airspace").

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  text: string;
}

export class XmlError extends Error {}

const MAX_DEPTH = 64;
export const MAX_XML_BYTES = 32 * 1024 * 1024;

const local = (n: string): string => n.slice(n.indexOf(':') + 1);

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e: string) => {
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'amp') return '&';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  });
}

export function parseXml(src: string): XmlElement {
  if (src.length > MAX_XML_BYTES) throw new XmlError('file too large');
  if (/<!DOCTYPE|<!ENTITY/i.test(src))
    throw new XmlError('DTD/entity declarations are not allowed');
  const root: XmlElement = { name: '#root', attrs: {}, children: [], text: '' };
  const stack: XmlElement[] = [root];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf('<', i);
    const top = stack[stack.length - 1]!;
    if (lt < 0) {
      top.text += decode(src.slice(i));
      break;
    }
    if (lt > i) top.text += decode(src.slice(i, lt));
    if (src.startsWith('<?', lt)) {
      const e = src.indexOf('?>', lt);
      if (e < 0) throw new XmlError('unterminated processing instruction');
      i = e + 2;
    } else if (src.startsWith('<!--', lt)) {
      const e = src.indexOf('-->', lt);
      if (e < 0) throw new XmlError('unterminated comment');
      i = e + 3;
    } else if (src.startsWith('<![CDATA[', lt)) {
      const e = src.indexOf(']]>', lt);
      if (e < 0) throw new XmlError('unterminated CDATA');
      top.text += src.slice(lt + 9, e);
      i = e + 3;
    } else if (src[lt + 1] === '/') {
      const e = src.indexOf('>', lt);
      if (e < 0) throw new XmlError('unterminated end tag');
      const name = local(src.slice(lt + 2, e).trim());
      if (stack.length < 2 || top.name !== name)
        throw new XmlError(`mismatched end tag </${name}>`);
      stack.pop();
      i = e + 1;
    } else {
      const e = src.indexOf('>', lt);
      if (e < 0) throw new XmlError('unterminated start tag');
      let body = src.slice(lt + 1, e);
      const selfClosing = body.endsWith('/');
      if (selfClosing) body = body.slice(0, -1);
      const m = /^([A-Za-z_][\w.:-]*)/.exec(body);
      if (!m) throw new XmlError('bad tag name');
      const el: XmlElement = { name: local(m[1]!), attrs: {}, children: [], text: '' };
      const attrRe = /([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
      let a: RegExpExecArray | null;
      const rest = body.slice(m[1]!.length);
      while ((a = attrRe.exec(rest))) el.attrs[local(a[1]!)] = decode(a[3] ?? a[4] ?? '');
      top.children.push(el);
      if (!selfClosing) {
        if (stack.length > MAX_DEPTH) throw new XmlError('nesting too deep');
        stack.push(el);
      }
      i = e + 1;
    }
  }
  if (stack.length !== 1) throw new XmlError(`unclosed element <${stack[stack.length - 1]!.name}>`);
  const doc = root.children[0];
  if (!doc || root.children.length !== 1) throw new XmlError('expected exactly one root element');
  return doc;
}

/** All descendants with local name `name` (depth-first, document order). */
export function findAll(el: XmlElement, name: string, out: XmlElement[] = []): XmlElement[] {
  for (const c of el.children) {
    if (c.name === name) out.push(c);
    findAll(c, name, out);
  }
  return out;
}

/** First descendant with local name `name`, or null. */
export function find(el: XmlElement, name: string): XmlElement | null {
  for (const c of el.children) {
    if (c.name === name) return c;
    const d = find(c, name);
    if (d) return d;
  }
  return null;
}

/** Direct children with local name `name`. */
export function childrenNamed(el: XmlElement, name: string): XmlElement[] {
  return el.children.filter((c) => c.name === name);
}
