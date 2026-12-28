// Rendu Markdown MINIMAL et sur des reponses de l'IA : tout le texte est echappe AVANT d'ajouter la moindre balise, donc rien venant de l'IA
// n'est jamais interprete comme du HTML. Prend en charge : titres, listes, citations, blocs de code, code en ligne, gras, italique, liens http(s), tableaux.
import { esc } from './views.ts'

const URL_OK = /^https?:\/\/[^\s<>"']+$/

// Mise en forme « en ligne » d'un texte DEJA echappe par morceaux : le code en ligne est isole d'abord pour ne pas etre mis en forme.
export function renderInline(raw: string): string {
  return raw.split(/(`[^`\n]+`)/g).map((part, i) => {
    if (i % 2 === 1) return `<code>${esc(part.slice(1, -1))}</code>`
    let s = esc(part)
    s = s.replace(/\[([^\]\n]{1,200})\]\(([^)\s]{1,500})\)/g, (m, label: string, url: string) => {
      const plain = url.replace(/&amp;/g, '&')
      return URL_OK.test(plain) ? `<a href="${esc(plain)}" target="_blank" rel="noopener noreferrer">${label}</a>` : m
    })
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    s = s.replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?!\w)/g, '$1<em>$2</em>')
    return s
  }).join('')
}

const isTableSep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes('-')
const cells = (l: string) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())

export interface MarkdownOptions {
  /**
   * Rendu des blocs ```rpm-ui (apercus d'interface) : recoit le rang du bloc (0, 1, 2...) et son contenu brut, renvoie du HTML SUR (a la charge de l'appelant).
   * Numerotation identique a celle du Worker (worker/src/preview.ts, scanFences) : seuls les blocs de code de premier niveau comptent.
   */
  uiBlock?: (n: number, raw: string) => string
  /** Rendu des blocs ```rpm-model (modeles 3D) : meme principe, rang compte a part. */
  modelBlock?: (n: number, raw: string) => string
  /** Rendu des blocs ```rpm-page (page HTML autonome ecrite par l'IA, affichee dans un cadre isole) : meme principe, rang compte a part (voir pageBlocks). */
  pageBlock?: (n: number, raw: string) => string
  /** Listes completes (notes des tableaux) : listes imbriquees, et cases a cocher « - [ ] » / « - [x] » dont data-line donne la ligne dans le texte source. */
  tasks?: boolean
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
interface ListLine { indent: number; ordered: boolean; text: string; line: number }

/** Lignes de liste consecutives -> listes imbriquees selon le retrait. */
function nestedList(items: ListLine[]): string {
  let out = ''
  let k = 0
  while (k < items.length) {
    const { ordered, indent } = items[k]
    let lis = ''
    while (k < items.length && items[k].ordered === ordered) {
      const it = items[k++]
      const inner: ListLine[] = []
      while (k < items.length && items[k].indent > indent + 1) inner.push(items[k++])
      const task = /^\[([ xX])\]\s+(.*)$/.exec(it.text)
      lis += `<li${task ? ' class="task"' : ''}>${task ? `<input type="checkbox" data-line="${it.line}"${task[1] === ' ' ? '' : ' checked'}><span>${renderInline(task[2])}</span>` : renderInline(it.text)}${inner.length ? nestedList(inner) : ''}</li>`
    }
    out += ordered ? `<ol>${lis}</ol>` : `<ul>${lis}</ul>`
  }
  return out
}

/** Contenu des blocs ```rpm-page d'un texte, dans l'ordre : meme balayage que renderMarkdown (blocs de premier niveau), donc meme numerotation. */
export function pageBlocks(src: string): string[] {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const fence = /^```([\w+-]*)[ \t]*$/.exec(lines[i])
    if (!fence) continue
    const code: string[] = []
    i++
    while (i < lines.length && !/^```[ \t]*$/.test(lines[i])) code.push(lines[i++])
    if (fence[1] === 'rpm-page') out.push(code.join('\n'))
  }
  return out
}

export function renderMarkdown(src: string, opts: MarkdownOptions = {}): string {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let i = 0
  let uiN = 0
  let modelN = 0
  let pageN = 0
  const startsBlock = (l: string) => /^(```|#{1,6}\s|\s*[-*+]\s|\s*\d+[.)]\s|>\s?|\s*---+\s*$)/.test(l)

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }

    const fence = /^```([\w+-]*)[ \t]*$/.exec(line)
    if (fence) {
      const code: string[] = []
      i++
      while (i < lines.length && !/^```[ \t]*$/.test(lines[i])) code.push(lines[i++])
      i++ // fence fermante (absente : le bloc va jusqu'a la fin)
      if (fence[1] === 'rpm-ui' && opts.uiBlock) { out.push(opts.uiBlock(uiN++, code.join('\n'))); continue }
      if (fence[1] === 'rpm-model' && opts.modelBlock) { out.push(opts.modelBlock(modelN++, code.join('\n'))); continue }
      if (fence[1] === 'rpm-page' && opts.pageBlock) { out.push(opts.pageBlock(pageN++, code.join('\n'))); continue }
      out.push(`<pre class="code md-code"><code>${esc(code.join('\n'))}</code></pre>`)
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) { const level = Math.min(6, h[1].length + 2); out.push(`<h${level} class="md-h">${renderInline(h[2])}</h${level}>`); i++; continue }
    if (/^\s*---+\s*$/.test(line)) { out.push('<hr>'); i++; continue }
    if (/^>\s?/.test(line)) {
      const q: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i])) q.push(lines[i++].replace(/^>\s?/, ''))
      out.push(`<blockquote>${q.map(renderInline).join('<br>')}</blockquote>`)
      continue
    }
    if (opts.tasks && LIST_ITEM.test(line)) {
      const items: ListLine[] = []
      for (let m: RegExpExecArray | null; i < lines.length && (m = LIST_ITEM.exec(lines[i])); i++) items.push({ indent: m[1].replace(/\t/g, '  ').length, ordered: /\d/.test(m[2]), text: m[3], line: i })
      out.push(nestedList(items))
      continue
    }
    const li = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (li) {
      const ordered = /\d/.test(li[1])
      const items: string[] = []
      while (i < lines.length) {
        const m = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i])
        if (!m || /\d/.test(m[1]) !== ordered) break
        items.push(`<li>${renderInline(m[2])}</li>`)
        i++
      }
      out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`)
      continue
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]))
      out.push(`<div class="md-table"><table><thead><tr>${head.map((c) => `<th>${renderInline(c)}</th>`).join('')}</tr></thead><tbody>${
        rows.map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`)
      continue
    }
    const para: string[] = []
    while (i < lines.length && lines[i].trim() && (para.length === 0 || !startsBlock(lines[i]))) para.push(lines[i++])
    out.push(`<p>${para.map(renderInline).join('<br>')}</p>`)
  }
  return out.join('\n')
}
